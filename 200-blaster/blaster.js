// Same client key the sitemap explorer uses to read cross-origin XML and HTML.
const FCORS_BASE = 'https://www.fcors.org/';
const FCORS_API_KEY = 'XiKldIyVZFnouIUO';
const MAX_URLS = 100000;
const MAX_SITEMAP_DEPTH = 8;
const MAX_CONCURRENCY = 500;
const MAX_LIMIT = 100000;
const DEFAULT_CONCURRENCY = 10;
const MAX_VISIBLE_RESULTS = 100;
const PREVIEW_LIMIT = 12;

// Browser pages cannot resolve DNS before fetch. Literal private, loopback,
// and non-default-port targets are rejected here; public hostnames are left
// to the browser network stack.
function rejectionReason(value) {
    let url;
    try {
        url = value instanceof URL ? value : new URL(value);
    } catch {
        return 'Enter a valid http or https URL';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return 'Only http and https URLs are allowed';
    }
    if (url.username || url.password) {
        return 'URLs with credentials are not allowed';
    }
    if (url.port) {
        return 'Only the default http and https ports are allowed';
    }
    if (isBlockedHostname(url.hostname)) {
        return 'That host is not allowed';
    }
    return '';
}

function assertAllowed(value) {
    const reason = rejectionReason(value);
    if (reason) throw new Error(reason);
}

function isBlockedHostname(hostname) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
        return true;
    }
    if (host.includes(':')) {
        return host === '::1'
            || host === '0:0:0:0:0:0:0:1'
            || host.startsWith('fe80:')
            || host.startsWith('fc')
            || host.startsWith('fd');
    }
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!match) return false;
    const parts = match.slice(1).map(Number);
    if (parts.some((part) => part > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
}

function fcorsUrl(targetUrl) {
    const params = new URLSearchParams({
        url: targetUrl,
        key: FCORS_API_KEY,
    });
    return `${FCORS_BASE}?${params.toString()}`;
}

function parseRobotsSitemaps(text, baseHref) {
    const urls = [];
    const seen = new Set();
    text.split('\n').forEach((line) => {
        const match = line.match(/^\s*sitemap\s*:\s*(\S+)/i);
        if (!match) return;
        try {
            const next = new URL(match[1], baseHref);
            assertAllowed(next);
            if (!seen.has(next.href)) {
                seen.add(next.href);
                urls.push(next.href);
            }
        } catch {
            /* skip a bad Sitemap line and keep reading */
        }
    });
    return urls;
}

function extractMediaUrls(html, pageUrl) {
    const pageHost = new URL(pageUrl).hostname;
    const source = html.replace(/\\\//g, '/').replace(/&amp;/gi, '&');
    const pattern = /https?:\/\/[^\s"'<>]*?media_[0-9a-f]{8,}[^\s"'<>]*|\/media_[0-9a-f]{8,}[^\s"'<>]*|(?:^|[\s"'=])(media_[0-9a-f]{8,}[^\s"'<>]*)/gi;
    const found = new Set();
    let match = pattern.exec(source);
    while (match) {
        let raw = (match[1] || match[0]).trim().replace(/[),.;]+$/g, '');
        if (!raw.startsWith('http://') && !raw.startsWith('https://') && !raw.startsWith('/')) {
            raw = `/${raw}`;
        }
        try {
            const absolute = new URL(raw, pageUrl);
            const sameHost = absolute.hostname === pageHost;
            if (sameHost && !rejectionReason(absolute) && /\/media_[0-9a-f]{8,}/i.test(absolute.pathname)) {
                found.add(absolute.href);
            }
        } catch {
            /* ignore a malformed media reference */
        }
        match = pattern.exec(source);
    }
    return [...found];
}

function childByLocalName(element, name) {
    if (!element?.children) return [];
    return [...element.children].filter((child) => child.localName === name);
}

function clampInt(value, min, max, fallback) {
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

function formatTime(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '0ms';
    if (ms < 1000) return `${ms.toFixed(0)}ms`;
    return `${(ms / 1000).toFixed(2)}s`;
}

function formatRate(rate) {
    if (!rate) return '0/s';
    if (rate >= 100) return `${rate.toFixed(0)}/s`;
    return `${rate.toFixed(1)}/s`;
}

function peakOverlap(intervals) {
    const events = [];
    intervals.forEach(([start, end]) => {
        events.push([start, 1]);
        events.push([end, -1]);
    });
    events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let current = 0;
    let peak = 0;
    events.forEach(([, delta]) => {
        current += delta;
        if (current > peak) peak = current;
    });
    return peak;
}

function measureWirePeak(urls) {
    if (typeof performance === 'undefined' || !performance.getEntriesByType) return null;
    const wanted = new Set(urls);
    const intervals = [];
    let matched = 0;
    let detailed = 0;
    performance.getEntriesByType('resource').forEach((entry) => {
        if (!wanted.has(entry.name)) return;
        matched += 1;
        if (entry.requestStart > 0 && entry.responseEnd > entry.requestStart) {
            detailed += 1;
            intervals.push([entry.requestStart, entry.responseEnd]);
        }
    });
    if (!matched || detailed < matched) return null;
    return peakOverlap(intervals);
}

function init() {
    const mode = document.body.dataset.mode === 'media' ? 'media' : 'pages';
    const siteUrlInput = document.getElementById('siteUrl');
    const limitInput = document.getElementById('limit');
    const concurrencyInput = document.getElementById('concurrency');
    const collectBtn = document.getElementById('collectBtn');
    const collectMediaBtn = document.getElementById('collectMediaBtn');
    const blastBtn = document.getElementById('blastBtn');
    const stopBtn = document.getElementById('stopBtn');
    const clearBtn = document.getElementById('clearBtn');
    const statusEl = document.getElementById('status');
    const previewEl = document.getElementById('preview');
    const pageCountEl = document.getElementById('pageCount');
    const mediaCountEl = document.getElementById('mediaCount');

    const state = {
        phase: 'idle',
        stop: false,
        abort: null,
        pageUrls: [],
        mediaUrls: [],
        active: 0,
        completed: 0,
        ok: 0,
        opaque: 0,
        totalTime: 0,
        peak: 0,
        runTotal: 0,
        runStartedAt: 0,
    };

    function setStatus(message) {
        statusEl.textContent = message;
    }

    function readConcurrency() {
        return clampInt(concurrencyInput.value, 1, MAX_CONCURRENCY, DEFAULT_CONCURRENCY);
    }

    function readLimit() {
        const raw = limitInput.value.trim();
        if (!raw) return null;
        return clampInt(raw, 1, MAX_LIMIT, 1);
    }

    function limited(urls) {
        const limit = readLimit();
        if (limit == null) return urls.slice();
        return urls.slice(0, limit);
    }

    function targets() {
        return mode === 'media' ? state.mediaUrls : state.pageUrls;
    }

    function updateButtons() {
        const running = state.phase !== 'idle';
        collectBtn.disabled = running;
        if (collectMediaBtn) collectMediaBtn.disabled = running || state.pageUrls.length === 0;
        blastBtn.disabled = running || targets().length === 0;
        stopBtn.disabled = !running;
        siteUrlInput.disabled = running;
        limitInput.disabled = running;
        concurrencyInput.disabled = running;
        const sendCount = limited(targets()).length;
        blastBtn.textContent = mode === 'media'
            ? `Blast ${sendCount.toLocaleString()} media URLs`
            : `Blast ${sendCount.toLocaleString()} page URLs`;
    }

    function updateCounts() {
        pageCountEl.textContent = state.pageUrls.length.toLocaleString();
        if (mediaCountEl) mediaCountEl.textContent = state.mediaUrls.length.toLocaleString();
    }

    function renderPreview(urls) {
        previewEl.replaceChildren();
        urls.slice(0, PREVIEW_LIMIT).forEach((url) => {
            const item = document.createElement('li');
            item.textContent = url;
            previewEl.appendChild(item);
        });
        if (urls.length > PREVIEW_LIMIT) {
            const item = document.createElement('li');
            item.textContent = `… ${(urls.length - PREVIEW_LIMIT).toLocaleString()} more`;
            previewEl.appendChild(item);
        }
    }

    function syncUrlFromForm() {
        const params = new URLSearchParams();
        const rawUrl = siteUrlInput.value.trim();
        const concurrency = readConcurrency();
        const limit = readLimit();
        if (rawUrl) params.set('url', rawUrl.slice(0, 2048));
        if (limit != null) params.set('limit', String(limit));
        if (concurrency !== DEFAULT_CONCURRENCY) params.set('concurrency', String(concurrency));
        const query = params.toString();
        const next = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
        const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        if (next !== current) history.replaceState(null, '', next);
        document.querySelectorAll('[data-mode-link]').forEach((link) => {
            const file = link.dataset.modeLink === 'media' ? 'media.html' : 'index.html';
            link.href = query ? `${file}?${query}` : file;
        });
    }

    function loadFormFromUrl() {
        const params = new URLSearchParams(window.location.search);
        const url = (params.get('url') || '').trim().slice(0, 2048);
        if (url) siteUrlInput.value = url;
        concurrencyInput.value = String(params.has('concurrency')
            ? clampInt(params.get('concurrency'), 1, MAX_CONCURRENCY, DEFAULT_CONCURRENCY)
            : DEFAULT_CONCURRENCY);
        if (params.has('limit')) {
            limitInput.value = String(clampInt(params.get('limit'), 1, MAX_LIMIT, 1));
        }
        syncUrlFromForm();
    }

    function beginPhase(phase) {
        state.phase = phase;
        state.stop = false;
        state.abort = new AbortController();
        updateButtons();
    }

    function endPhase() {
        state.phase = 'idle';
        state.abort = null;
        updateButtons();
    }

    function stopWork() {
        state.stop = true;
        state.abort?.abort();
        setStatus('Stopping…');
    }

    async function fetchText(targetUrl) {
        assertAllowed(targetUrl);
        let resp;
        try {
            resp = await fetch(fcorsUrl(targetUrl), {
                cache: 'no-store',
                credentials: 'omit',
                signal: state.abort.signal,
            });
        } catch (err) {
            if (err.name === 'AbortError' || state.stop) throw err;
            throw new Error('Collection request failed');
        }
        if (!resp.ok) throw new Error(`Collection request failed (${resp.status})`);
        return resp.text();
    }

    async function collectSitemap(startValue) {
        assertAllowed(startValue);
        const start = new URL(startValue);
        const visited = new Set();
        const seenPages = new Set();
        const pages = [];
        let skipped = 0;

        function addPage(loc, base) {
            if (pages.length >= MAX_URLS) return false;
            let page;
            try {
                page = new URL(loc, base);
                assertAllowed(page);
            } catch {
                return true;
            }
            if (seenPages.has(page.href)) return true;
            seenPages.add(page.href);
            pages.push(page.href);
            return true;
        }

        async function readSitemap(sitemapUrl, depth, isRoot) {
            if (state.stop || pages.length >= MAX_URLS) return;
            if (depth > MAX_SITEMAP_DEPTH) throw new Error('Sitemap index is nested too deeply');
            const normalized = new URL(sitemapUrl);
            assertAllowed(normalized);
            if (visited.has(normalized.href)) return;
            visited.add(normalized.href);
            setStatus(`Reading ${normalized.href}`);
            let xml;
            try {
                xml = await fetchText(normalized.href);
            } catch (err) {
                if (isRoot || err.name === 'AbortError' || state.stop) throw err;
                skipped += 1;
                return;
            }
            const doc = new DOMParser().parseFromString(xml, 'text/xml');
            if (!doc.documentElement || doc.documentElement.localName === 'parsererror' || doc.querySelector('parsererror')) {
                if (isRoot) throw new Error('Could not parse the sitemap');
                skipped += 1;
                return;
            }
            const nested = [...doc.getElementsByTagNameNS('*', 'sitemap')];
            for (let i = 0; i < nested.length; i += 1) {
                if (state.stop || pages.length >= MAX_URLS) return;
                const loc = childByLocalName(nested[i], 'loc')[0]?.textContent?.trim();
                if (!loc) continue;
                try {
                    const next = new URL(loc, normalized.href);
                    // Sequential on purpose: sitemap indexes are trees, not a fan-out.
                    // eslint-disable-next-line no-await-in-loop
                    await readSitemap(next.href, depth + 1, false);
                } catch (err) {
                    if (err.name === 'AbortError' || state.stop) throw err;
                    skipped += 1;
                }
            }
            const urlNodes = [...doc.getElementsByTagNameNS('*', 'url')];
            for (let i = 0; i < urlNodes.length; i += 1) {
                if (state.stop || pages.length >= MAX_URLS) break;
                const loc = childByLocalName(urlNodes[i], 'loc')[0]?.textContent?.trim();
                if (loc) addPage(loc, normalized.href);
                if (pages.length % 200 === 0) {
                    state.pageUrls = pages.slice();
                    updateCounts();
                }
            }
            state.pageUrls = pages.slice();
            updateCounts();
        }

        if (start.pathname === '/') {
            setStatus('Reading robots.txt');
            const robots = await fetchText(new URL('/robots.txt', start).href);
            const sitemaps = parseRobotsSitemaps(robots, start.href);
            if (!sitemaps.length) throw new Error('No Sitemap entries in robots.txt');
            for (let i = 0; i < sitemaps.length; i += 1) {
                if (state.stop || pages.length >= MAX_URLS) break;
                // eslint-disable-next-line no-await-in-loop
                await readSitemap(sitemaps[i], 0, false);
            }
        } else {
            await readSitemap(start.href, 0, true);
        }

        state.pageUrls = pages;
        state.mediaUrls = [];
        updateCounts();
        renderPreview(pages);
        const cap = pages.length >= MAX_URLS ? ` Stopped at ${MAX_URLS.toLocaleString()}.` : '';
        const skip = skipped ? ` Skipped ${skipped.toLocaleString()} unreadable sitemap${skipped === 1 ? '' : 's'}.` : '';
        setStatus(`${pages.length.toLocaleString()} page URLs.${cap}${skip}`);
    }

    async function collectMedia() {
        const pages = limited(state.pageUrls);
        const media = new Set();
        let cursor = 0;
        let done = 0;
        let failed = 0;
        const workerCount = Math.min(readConcurrency(), pages.length);

        async function worker() {
            while (!state.stop) {
                const index = cursor;
                cursor += 1;
                if (index >= pages.length || media.size >= MAX_URLS) return;
                const pageUrl = pages[index];
                try {
                    const html = await fetchText(pageUrl);
                    extractMediaUrls(html, pageUrl).forEach((url) => {
                        if (media.size < MAX_URLS) media.add(url);
                    });
                } catch (err) {
                    if (err.name === 'AbortError' || state.stop) return;
                    failed += 1;
                }
                done += 1;
                if (done % 5 === 0 || done === pages.length) {
                    state.mediaUrls = [...media];
                    updateCounts();
                    setStatus(`Scanned ${done.toLocaleString()} / ${pages.length.toLocaleString()} pages · ${media.size.toLocaleString()} media URLs`);
                }
            }
        }

        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        state.mediaUrls = [...media];
        updateCounts();
        renderPreview(state.mediaUrls);
        const fail = failed ? ` ${failed.toLocaleString()} page${failed === 1 ? '' : 's'} failed.` : '';
        const capped = pages.length < state.pageUrls.length
            ? ` Limited to ${pages.length.toLocaleString()} of ${state.pageUrls.length.toLocaleString()} pages.`
            : '';
        setStatus(`${state.mediaUrls.length.toLocaleString()} media URLs from ${done.toLocaleString()} pages.${capped}${fail}`);
    }

    function resetRun(total) {
        state.active = 0;
        state.completed = 0;
        state.ok = 0;
        state.opaque = 0;
        state.totalTime = 0;
        state.peak = 0;
        state.runTotal = total;
        state.runStartedAt = 0;
        document.getElementById('wirePeak').textContent = '';
        updateRunStats();
        const results = document.getElementById('results');
        results.replaceChildren();
    }

    function updateRunStats() {
        document.getElementById('completed').textContent = state.completed.toLocaleString();
        document.getElementById('completedGoal').textContent = state.runTotal ? `of ${state.runTotal.toLocaleString()}` : '';
        document.getElementById('inProgress').textContent = state.active.toLocaleString();
        document.getElementById('peakConcurrency').textContent = state.peak.toLocaleString();
        const elapsed = state.runStartedAt ? performance.now() - state.runStartedAt : 0;
        const rate = state.completed && elapsed > 0 ? state.completed / (elapsed / 1000) : 0;
        document.getElementById('reqRate').textContent = formatRate(rate);
        document.getElementById('avgTime').textContent = formatTime(state.completed ? state.totalTime / state.completed : 0);
        const known = state.completed - state.opaque;
        if (state.completed && known === 0) {
            document.getElementById('okRate').textContent = 'n/a';
        } else {
            const okRate = known ? (state.ok / known) * 100 : 0;
            document.getElementById('okRate').textContent = `${okRate.toFixed(1)}%`;
        }
    }

    function statusBadge(status) {
        if (status === 'opaque') return 'opaque';
        if (typeof status === 'number' && status >= 200 && status < 400) return 'ok';
        if (typeof status === 'number' && status >= 400 && status < 500) return 'missing';
        return 'bad';
    }

    function addResult(url, status, duration) {
        const results = document.getElementById('results');
        const row = document.createElement('div');
        row.className = 'result';
        const badge = document.createElement('span');
        badge.className = `badge ${statusBadge(status)}`;
        badge.textContent = String(status);
        const time = document.createElement('span');
        time.textContent = formatTime(duration);
        const label = document.createElement('span');
        label.className = 'result-url';
        label.textContent = url;
        row.append(badge, time, label);
        results.prepend(row);
        while (results.children.length > MAX_VISIBLE_RESULTS) {
            results.lastChild.remove();
        }
    }

    function durationFor(url, jsStart, jsEnd) {
        const entries = performance.getEntriesByName(url);
        const entry = entries.length ? entries[entries.length - 1] : null;
        if (!entry) return jsEnd - jsStart;
        const start = entry.requestStart > 0 ? entry.requestStart : entry.fetchStart;
        const duration = entry.responseEnd - start;
        return duration > 0 ? duration : jsEnd - jsStart;
    }

    async function blast() {
        const urls = limited(targets());
        const concurrency = Math.min(readConcurrency(), urls.length);
        resetRun(urls.length);
        if (performance.setResourceTimingBufferSize) {
            performance.setResourceTimingBufferSize(Math.max(urls.length + 50, 250));
        }
        if (performance.clearResourceTimings) performance.clearResourceTimings();
        let cursor = 0;

        async function worker() {
            while (!state.stop) {
                const index = cursor;
                cursor += 1;
                if (index >= urls.length) return;
                const url = urls[index];
                state.active += 1;
                if (state.active > state.peak) state.peak = state.active;
                updateRunStats();
                const jsStart = performance.now();
                let status = 'error';
                let ok = false;
                try {
                    const response = await fetch(url, {
                        method: 'GET',
                        mode: 'no-cors',
                        cache: 'no-store',
                        credentials: 'omit',
                        signal: state.abort.signal,
                    });
                    if (response.type === 'opaque') {
                        status = 'opaque';
                    } else {
                        status = response.status;
                        ok = response.status >= 200 && response.status < 400;
                    }
                } catch (err) {
                    if (err.name === 'AbortError' || state.stop) {
                        state.active -= 1;
                        updateRunStats();
                        return;
                    }
                    status = 'error';
                }
                const duration = durationFor(url, jsStart, performance.now());
                state.active -= 1;
                state.completed += 1;
                if (status === 'opaque') state.opaque += 1;
                if (ok) state.ok += 1;
                state.totalTime += duration;
                updateRunStats();
                addResult(url, status, duration);
            }
        }

        state.runStartedAt = performance.now();
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        const wirePeak = measureWirePeak(urls);
        document.getElementById('wirePeak').textContent = wirePeak == null
            ? 'on wire: needs Timing-Allow-Origin'
            : `on wire: ${wirePeak}`;
        updateRunStats();
        setStatus(state.stop
            ? `Stopped after ${state.completed.toLocaleString()} of ${urls.length.toLocaleString()}.`
            : `Finished ${state.completed.toLocaleString()} requests.`);
    }

    collectBtn.addEventListener('click', async () => {
        const rawUrl = siteUrlInput.value.trim();
        if (!rawUrl) {
            setStatus('Enter a site or sitemap URL');
            return;
        }
        concurrencyInput.value = String(readConcurrency());
        syncUrlFromForm();
        beginPhase('sitemap');
        state.pageUrls = [];
        state.mediaUrls = [];
        updateCounts();
        previewEl.replaceChildren();
        try {
            await collectSitemap(rawUrl);
        } catch (err) {
            if (err.name !== 'AbortError' && !state.stop) setStatus(err.message || 'Sitemap collection failed');
            else setStatus(`Stopped with ${state.pageUrls.length.toLocaleString()} page URLs.`);
        } finally {
            endPhase();
        }
    });

    collectMediaBtn?.addEventListener('click', async () => {
        if (!state.pageUrls.length) return;
        concurrencyInput.value = String(readConcurrency());
        syncUrlFromForm();
        beginPhase('media');
        try {
            await collectMedia();
        } catch (err) {
            if (err.name !== 'AbortError' && !state.stop) setStatus(err.message || 'Media collection failed');
        } finally {
            endPhase();
        }
    });

    blastBtn.addEventListener('click', async () => {
        if (!targets().length) return;
        concurrencyInput.value = String(readConcurrency());
        syncUrlFromForm();
        beginPhase('blast');
        try {
            await blast();
        } catch (err) {
            if (err.name !== 'AbortError' && !state.stop) setStatus(err.message || 'Blast failed');
        } finally {
            endPhase();
        }
    });

    stopBtn.addEventListener('click', stopWork);

    clearBtn.addEventListener('click', () => {
        if (state.phase !== 'idle') return;
        resetRun(0);
        const results = document.getElementById('results');
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'Results cleared.';
        results.replaceChildren(empty);
    });

    siteUrlInput.addEventListener('input', syncUrlFromForm);
    limitInput.addEventListener('input', () => {
        updateButtons();
        syncUrlFromForm();
    });
    limitInput.addEventListener('change', () => {
        const limit = readLimit();
        limitInput.value = limit == null ? '' : String(limit);
        updateButtons();
        syncUrlFromForm();
    });
    concurrencyInput.addEventListener('input', syncUrlFromForm);
    concurrencyInput.addEventListener('change', () => {
        concurrencyInput.value = String(readConcurrency());
        syncUrlFromForm();
    });

    loadFormFromUrl();
    updateButtons();
    updateCounts();
}

if (typeof document !== 'undefined') {
    init();
}
