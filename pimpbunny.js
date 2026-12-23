const playwright = require('playwright');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');

const execFilePromise = promisify(execFile);

const ORIGIN = 'https://pimpbunny.com';

// ================= توابع کمکی پارس HTML و Astro =================

function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str).replace(/&(#x[0-9a-fA-F]+|#\d+|quot|apos|amp|lt|gt|nbsp);/g, (match, entity) => {
        if (entity === 'quot') return '"';
        if (entity === 'apos') return "'";
        if (entity === 'amp') return '&';
        if (entity === 'lt') return '<';
        if (entity === 'gt') return '>';
        if (entity === 'nbsp') return ' ';
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const cp = parseInt(entity.slice(2), 16);
            return (cp >= 0 && cp <= 0x10ffff) ? String.fromCodePoint(cp) : match;
        }
        if (entity.startsWith('#')) {
            const cp = parseInt(entity.slice(1), 10);
            return (cp >= 0 && cp <= 0x10ffff) ? String.fromCodePoint(cp) : match;
        }
        return match;
    });
}

function getAttr(attrs, name) {
    const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
    const m = attrs.match(re);
    if (!m) return null;
    return decodeHtmlEntities(m[1] !== undefined ? m[1] : m[2]);
}

function getAllMetaContents(html, attrName, attrVal) {
    const results = [];
    const metaRe = /<meta\b([^>]*)>/gi;
    let m;
    while ((m = metaRe.exec(html)) !== null) {
        const keyVal = getAttr(m[1], attrName);
        if (keyVal && keyVal.toLowerCase() === attrVal.toLowerCase()) {
            const content = getAttr(m[1], 'content');
            if (content !== null && content.trim() !== '') {
                results.push(content.trim());
            }
        }
    }
    return results;
}

function getMetaContent(html, attrName, attrVal) {
    return getAllMetaContents(html, attrName, attrVal)[0] || '';
}

function decodeAstroValue(node) {
    if (!Array.isArray(node) || node.length < 2) return node;
    const [type, val] = node;
    if (type === 0) {
        if (val && typeof val === 'object' && !Array.isArray(val)) {
            const obj = {};
            for (const [k, v] of Object.entries(val)) {
                obj[k] = decodeAstroValue(v);
            }
            return obj;
        }
        return val;
    }
    if (type === 1 && Array.isArray(val)) {
        return val.map(decodeAstroValue);
    }
    return val;
}

function decodeAstroProps(rawProps) {
    if (!rawProps || typeof rawProps !== 'object') return {};
    const values = Object.values(rawProps);
    const looksAstroEncoded = values.some(
        v => Array.isArray(v) && v.length === 2 && (v[0] === 0 || v[0] === 1)
    );
    if (!looksAstroEncoded) return rawProps;

    const out = {};
    for (const [k, v] of Object.entries(rawProps)) {
        out[k] = decodeAstroValue(v);
    }
    return out;
}

function extractAstroIslandProps(html, componentName) {
    const islandRe = /<astro-island\b([^>]*)>/gi;
    let m;
    while ((m = islandRe.exec(html)) !== null) {
        const attrs = m[1];
        const componentUrl = getAttr(attrs, 'component-url') || '';
        const optsRaw = getAttr(attrs, 'opts') || '';

        const matchesComponent =
            componentUrl.includes(componentName) ||
            optsRaw.includes(`"${componentName}"`);

        if (!matchesComponent) continue;

        const propsRaw = getAttr(attrs, 'props');
        if (!propsRaw) continue;

        try {
            return decodeAstroProps(JSON.parse(propsRaw));
        } catch (e) {}
    }
    return null;
}

function resolveHeight(source, url) {
    const candidates = [source && source.name, url, source && source.quality];
    for (const raw of candidates) {
        if (!raw) continue;
        const s = String(raw).toLowerCase();
        const pm = s.match(/(\d{3,4})p\b/);
        if (pm) return parseInt(pm[1], 10);
        const um = s.match(/_(\d{3,4})p?\.(?:mp4|m3u8)/);
        if (um) return parseInt(um[1], 10);
    }
    const labelText = `${(source && source.name) || ''} ${(source && source.quality) || ''}`.toLowerCase();
    if (/\b(4k|uhd)\b/.test(labelText)) return 2160;
    if (/\b(2k|qhd)\b/.test(labelText)) return 1440;
    if (/\bfhd\b/.test(labelText)) return 1080;
    if (/\bhd\b/.test(labelText)) return 720;
    if (/\bsd\b/.test(labelText)) return 480;
    return 0;
}

function parseVAccTokenBitrate(mediaUrl) {
    try {
        const u = new URL(mediaUrl);
        const token = u.searchParams.get('v-acctoken');
        if (!token || token.length < 24) return 0;

        const candidates = [token.slice(0, -16), token];
        for (const payload of candidates) {
            const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
            const decoded = Buffer.from(padded, 'base64').toString('utf8');
            const m = decoded.match(/^(\d+)\|\d+\|\d+\|[0-9a-f]{32}/i);
            if (m) {
                const kbps = parseInt(m[1], 10);
                if (kbps >= 100 && kbps <= 100000) return kbps * 1000;
            }
        }
    } catch (e) {}
    return 0;
}

function pushUnique(arr, val) {
    if (!val) return;
    const clean = String(val).trim();
    if (!clean) return;
    if (!arr.some(item => item.toLowerCase() === clean.toLowerCase())) {
        arr.push(clean);
    }
}

function parseVideoPageHtml(html, videoUrl) {
    const openPlayerProps = extractAstroIslandProps(html, 'OpenPlayer');
    const similarListProps = extractAstroIslandProps(html, 'SimilarList');
    const downloadBarProps = extractAstroIslandProps(html, 'DownloadBar');

    // ۱. عنوان ویدیو
    let title = '';
    const h1Match = html.match(/id="video-title"[^>]*>([\s\S]*?)<\/div>/i);
    if (h1Match) {
        title = decodeHtmlEntities(h1Match[1].replace(/<[^>]*>/g, '').trim());
    }
    if (!title) {
        title = getMetaContent(html, 'property', 'og:title')
            || getMetaContent(html, 'name', 'twitter:title');
    }
    if (!title) {
        const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        if (titleTag) title = decodeHtmlEntities(titleTag[1].trim());
    }
    title = title.replace(/\s*\|\s*PimpBunny\s*$/i, '').trim() || 'PimpBunny Video';

    // ۲. مدت زمان (ثانیه)
    const durationRaw = getMetaContent(html, 'property', 'video:duration');
    const duration = durationRaw ? (parseInt(durationRaw, 10) || 0) : 0;

    // ۳. متادیتا
    const metadata = {
        categories: [],
        tags: [],
        pornstars: [],
        thumbnailUrl: getMetaContent(html, 'property', 'og:image') || getMetaContent(html, 'name', 'twitter:image') || '',
        uploadDate: getMetaContent(html, 'property', 'video:release_date') || '',
        description: getMetaContent(html, 'property', 'og:description') || getMetaContent(html, 'name', 'description') || ''
    };

    const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    const mainHtml = mainMatch ? mainMatch[1] : html;

    // Categories
    const catBlock = mainHtml.match(/>\s*Categories\s*<\/div>([\s\S]*?)<\/div>/i);
    if (catBlock) {
        const aRe = /<a\b[^>]*href="[^"]*\/categories\/[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
        let am;
        while ((am = aRe.exec(catBlock[1])) !== null) {
            pushUnique(metadata.categories, decodeHtmlEntities(am[1].replace(/<[^>]*>/g, '')));
        }
    }
    if (metadata.categories.length === 0) {
        const dataCatMatch = mainHtml.match(/data-categories="([^"]+)"/i);
        if (dataCatMatch) {
            decodeHtmlEntities(dataCatMatch[1])
                .split(',')
                .forEach(c => pushUnique(metadata.categories, c));
        }
    }

    // Tags
    getAllMetaContents(html, 'property', 'video:tag').forEach(t => pushUnique(metadata.tags, t));
    const tagBlock = mainHtml.match(/>\s*Tags\s*<\/div>([\s\S]*?)<\/div>/i);
    if (tagBlock) {
        const aRe = /<a\b[^>]*href="[^"]*\/tags\/[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
        let am;
        while ((am = aRe.exec(tagBlock[1])) !== null) {
            pushUnique(metadata.tags, decodeHtmlEntities(am[1].replace(/<[^>]*>/g, '')));
        }
    }

    // Models / Pornstars
    if (similarListProps && Array.isArray(similarListProps.models)) {
        similarListProps.models.forEach(model => {
            if (model && model.name) pushUnique(metadata.pornstars, model.name);
        });
    }
    if (metadata.pornstars.length === 0 && openPlayerProps && Array.isArray(openPlayerProps.models)) {
        openPlayerProps.models.forEach(model => {
            if (typeof model === 'string') pushUnique(metadata.pornstars, model);
            else if (model && model.name) pushUnique(metadata.pornstars, model.name);
        });
    }
    if (metadata.pornstars.length === 0) {
        const catIdx = mainHtml.search(/>\s*Categories\s*<\/div>/i);
        const headerSection = catIdx > 0 ? mainHtml.slice(0, catIdx) : '';
        const modelRe = /<a\b[^>]*href="[^"]*\/(?:onlyfans-creators|models)\/[^"]*"[^>]*class="[^"]*_name_[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
        let mm;
        while ((mm = modelRe.exec(headerSection)) !== null) {
            pushUnique(metadata.pornstars, decodeHtmlEntities(mm[1].replace(/<[^>]*>/g, '')));
        }
    }

    // ۴. استخراج سورس‌های ویدیو
    const rawSources = [];
    if (openPlayerProps && Array.isArray(openPlayerProps.sources)) {
        rawSources.push(...openPlayerProps.sources);
    }
    if (downloadBarProps && Array.isArray(downloadBarProps.downloadFormats)) {
        rawSources.push(...downloadBarProps.downloadFormats);
    }
    if (rawSources.length === 0 && openPlayerProps && openPlayerProps.initialSource) {
        rawSources.push({ name: '', quality: '', src: openPlayerProps.initialSource });
    }

    // ۵. آیدی عددی ویدیو برای ساخت viewkey کوتاه (pb_<id>)
    let videoId = null;
    if (openPlayerProps && openPlayerProps.videoId) {
        videoId = String(openPlayerProps.videoId);
    } else if (downloadBarProps && downloadBarProps.videoId) {
        videoId = String(downloadBarProps.videoId);
    } else if (metadata.thumbnailUrl) {
        const tm = metadata.thumbnailUrl.match(/\/videos_screenshots\/\d+\/(\d+)\//);
        if (tm) videoId = tm[1];
    }
    if (!videoId && rawSources.length > 0) {
        const firstSrc = String(rawSources[0].src || rawSources[0].url || '');
        const sm = firstSrc.match(/\/get_video\/\d+\/[^/]+\/\d+\/(\d+)\//);
        if (sm) videoId = sm[1];
    }
    if (!videoId) {
        const em = html.match(/&quot;entityId&quot;:\[0,(\d+)\]/);
        if (em) videoId = em[1];
    }

    return {
        videoId: videoId && /^\d+$/.test(videoId) ? videoId : null,
        title,
        duration,
        metadata,
        rawSources
    };
}

// ================= دریافت کوکی و صفحه =================

function parseNetscapeCookieJar(jarPath) {
    const cookies = [];
    if (!jarPath || !fs.existsSync(jarPath)) return { cookies, cookieHeader: '' };

    try {
        const lines = fs.readFileSync(jarPath, 'utf8').split(/\r?\n/);
        for (const rawLine of lines) {
            if (!rawLine.trim()) continue;
            let line = rawLine;
            if (line.startsWith('#HttpOnly_')) {
                line = line.slice('#HttpOnly_'.length);
            } else if (line.startsWith('#')) {
                continue;
            }
            const parts = line.split('\t');
            if (parts.length < 7) continue;
            const [domain, , cookiePath, secure, expires, name, value] = parts;
            if (!name) continue;
            cookies.push({
                name,
                value,
                domain,
                path: cookiePath || '/',
                secure: secure.toUpperCase() === 'TRUE',
                expires: parseInt(expires, 10) || 0
            });
        }
    } catch (e) {}

    if (!cookies.some(c => c.name === 'ageVerified')) {
        cookies.push({
            name: 'ageVerified',
            value: 'true',
            domain: '.pimpbunny.com',
            path: '/',
            secure: true,
            expires: 0
        });
    }

    const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');
    return { cookies, cookieHeader };
}

async function fetchWithCurl(videoUrl, tempDir, userAgent) {
    const baseDir = (tempDir && fs.existsSync(tempDir)) ? tempDir : os.tmpdir();
    const jarPath = path.join(baseDir, `pb_jar_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
    const marker = '\n__PB_HTTP_STATUS__:';

    try {
        const args = [
            '-sS', '-L', '--compressed',
            '--max-redirs', '5',
            '--max-time', '30',
            '-A', userAgent,
            '-H', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            '-H', 'Accept-Language: en-US,en;q=0.9',
            '-H', 'Sec-Ch-Ua: "Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
            '-H', 'Sec-Ch-Ua-Mobile: ?0',
            '-H', 'Sec-Ch-Ua-Platform: "Windows"',
            '-b', 'ageVerified=true',
            '-c', jarPath,
            '-w', `${marker}%{http_code}`,
            videoUrl
        ];

        const { stdout } = await execFilePromise('curl', args, {
            timeout: 35000,
            maxBuffer: 15 * 1024 * 1024
        });

        const idx = stdout.lastIndexOf(marker);
        const html = idx !== -1 ? stdout.slice(0, idx) : stdout;
        const status = idx !== -1 ? parseInt(stdout.slice(idx + marker.length).trim(), 10) : 0;
        const { cookies, cookieHeader } = parseNetscapeCookieJar(jarPath);

        return { html, status, cookies, cookieHeader };
    } finally {
        if (fs.existsSync(jarPath)) {
            try { fs.unlinkSync(jarPath); } catch (e) {}
        }
    }
}

async function fetchWithPlaywright(videoUrl, userAgent) {
    let browser;
    try {
        browser = await playwright.chromium.launch({
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--disable-blink-features=AutomationControlled',
                '--disable-infobars',
                '--window-size=1920,1080'
            ],
            ignoreDefaultArgs: ['--enable-automation']
        });

        const context = await browser.newContext({
            userAgent,
            viewport: { width: 1920, height: 1080 },
            locale: 'en-US',
            extraHTTPHeaders: {
                'Accept-Language': 'en-US,en;q=0.9'
            }
        });

        await context.addCookies([
            { name: 'ageVerified', value: 'true', domain: '.pimpbunny.com', path: '/' }
        ]);

        const page = await context.newPage();
        await page.route('**/*', (route) => {
            const type = route.request().resourceType();
            if (type === 'image' || type === 'stylesheet' || type === 'font' || type === 'media') {
                return route.abort();
            }
            return route.continue();
        });
        await page.addInitScript(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
            window.chrome = { runtime: {} };
        });

        const response = await page.goto(videoUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        const status = response ? response.status() : 0;

        await page.waitForSelector('astro-island[component-url*="OpenPlayer"], video#videoplayer, video[src]', {
            timeout: 8000
        }).catch(() => {});

        const html = await page.content();
        const cookies = await context.cookies();
        const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

        const domFallback = await page.evaluate(() => {
            const video = document.querySelector('video#videoplayer, video[src]');
            const slider = document.querySelector('[role="slider"][aria-label="Video progress"]');
            const maxDur = slider ? parseFloat(slider.getAttribute('aria-valuemax')) : 0;
            return {
                videoSrc: video ? (video.getAttribute('src') || video.currentSrc || '') : '',
                duration: (!isNaN(maxDur) && maxDur > 0) ? Math.round(maxDur) : 0
            };
        }).catch(() => ({ videoSrc: '', duration: 0 }));

        return { html, status, cookies, cookieHeader, domFallback };
    } finally {
        if (browser) await browser.close();
    }
}

// ================= استعلام دقیق حجم هر کیفیت =================

const PYTHON_BIN = process.env.PYTHON_BIN || 'python3.10';
const PB_DOWNLOAD_SCRIPT = path.join(__dirname, 'pb_download.py');

async function getRemoteFileSizeMB(mediaUrl, pageUrl) {
    try {
        const { stdout } = await execFilePromise(
            PYTHON_BIN,
            [PB_DOWNLOAD_SCRIPT, 'size', mediaUrl, pageUrl],
            { timeout: 18000, maxBuffer: 1024 * 1024 }
        );
        const bytes = parseInt(stdout.trim(), 10);
        if (bytes > 1024) {
            return bytes / (1024 * 1024);
        }
    } catch (e) {}
    return 0;
}

async function normalizeFormats(rawSources, videoUrl, duration, cookieHeader, userAgent, skipSizeProbe = false) {
    const deduped = [];
    const seenHeights = new Set();
    const seenUrls = new Set();

    for (const srcObj of rawSources) {
        if (!srcObj) continue;
        const rawUrl = srcObj.src || srcObj.url || '';
        if (!rawUrl || /_preview\.mp4/i.test(rawUrl)) continue;

        let absoluteUrl;
        try {
            absoluteUrl = new URL(rawUrl, videoUrl).href;
        } catch (e) {
            continue;
        }
        if (!/^https?:\/\//i.test(absoluteUrl)) continue;
        if (seenUrls.has(absoluteUrl)) continue;

        const height = resolveHeight(srcObj, absoluteUrl);
        if (height > 0 && seenHeights.has(height)) continue;

        seenUrls.add(absoluteUrl);
        if (height > 0) seenHeights.add(height);

        const isHls = /\.m3u8(\?|$)/i.test(absoluteUrl);
        const tokenBitrate = parseVAccTokenBitrate(absoluteUrl);

        deduped.push({
            res: height > 0 ? `${height}p` : 'default',
            url: absoluteUrl,
            height,
            bitrate: tokenBitrate,
            estimatedSizeMB: 0,
            protocol: isHls ? 'm3u8' : 'https',
            ext: 'mp4'
        });
    }

    // استعلام موازی حجم واقعی فایل‌ها (برای MP4) — روی سرور دوم (skipSizeProbe=true) اجرا نمی‌شود
    if (!skipSizeProbe) {
        await Promise.all(deduped.map(async (fmt) => {
            if (fmt.protocol === 'https') {
                const exactMB = await getRemoteFileSizeMB(fmt.url, videoUrl, cookieHeader, userAgent);
                if (exactMB > 0) {
                    fmt.estimatedSizeMB = exactMB;
                    if (duration > 0) {
                        fmt.bitrate = Math.round((exactMB * 1024 * 1024 * 8) / duration);
                    }
                }
            }
        }));
    }

    // Fallback: تخمین از روی بیت‌ریت داخل v-acctoken
    for (const fmt of deduped) {
        if (fmt.estimatedSizeMB > 0) continue;
        if (duration > 0 && fmt.bitrate > 0) {
            fmt.estimatedSizeMB = ((fmt.bitrate / 8) * duration) / (1024 * 1024);
        }
    }

    deduped.sort((a, b) => b.height - a.height);
    return deduped;
}

function makeNotFoundError(message) {
    const err = new Error(message);
    err.isNotFound = true;
    return err;
}

// ================= تابع اصلی اکسترکتور =================

async function extract(videoUrl, options = {}) {
    const {
        TEMP_DIR,
        USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        skipSizeProbe = false
    } = options;

    let parsed = null;
    let cookies = [];
    let cookieHeader = '';

    // ۱. تلاش اول: دریافت سریع SSR با curl (بدون راه‌اندازی مرورگر)
    try {
        const curlRes = await fetchWithCurl(videoUrl, TEMP_DIR, USER_AGENT);
        if (curlRes.status === 404) {
            throw makeNotFoundError('Video not found (404) on PimpBunny.');
        }

        if (curlRes.status >= 200 && curlRes.status < 400 && curlRes.html) {
            const candidate = parseVideoPageHtml(curlRes.html, videoUrl);
            if (/page not found|404\s*not\s*found/i.test(candidate.title)) {
                throw makeNotFoundError('Video not found (404) on PimpBunny.');
            }
            if (candidate.rawSources.length > 0) {
                parsed = candidate;
                cookies = curlRes.cookies;
                cookieHeader = curlRes.cookieHeader;
            } else {
                console.warn(`[PimpBunny] curl HTTP ${curlRes.status} returned no OpenPlayer sources, falling back to Playwright.`);
            }
        } else {
            console.warn(`[PimpBunny] curl returned HTTP ${curlRes.status}, falling back to Playwright.`);
        }
    } catch (e) {
        if (e.isNotFound) throw e;
        console.warn(`[PimpBunny] curl fetch failed (${e.message}), falling back to Playwright.`);
    }

    // ۲. تلاش دوم (Fallback): Playwright در صورت نیاز
    if (!parsed) {
        const pwRes = await fetchWithPlaywright(videoUrl, USER_AGENT);
        if (pwRes.status === 404) {
            throw makeNotFoundError('Video not found (404) on PimpBunny.');
        }

        parsed = parseVideoPageHtml(pwRes.html, videoUrl);
        if (/page not found|404\s*not\s*found/i.test(parsed.title)) {
            throw makeNotFoundError('Video not found (404) on PimpBunny.');
        }

        if (!parsed.duration && pwRes.domFallback && pwRes.domFallback.duration > 0) {
            parsed.duration = pwRes.domFallback.duration;
        }
        if (parsed.rawSources.length === 0 && pwRes.domFallback && pwRes.domFallback.videoSrc) {
            parsed.rawSources.push({ name: '', quality: '', src: pwRes.domFallback.videoSrc });
        }

        cookies = pwRes.cookies;
        cookieHeader = pwRes.cookieHeader;
    }

    if (!parsed || parsed.rawSources.length === 0) {
        throw new Error('Could not find PimpBunny video sources (OpenPlayer).');
    }

    const formats = await normalizeFormats(parsed.rawSources, videoUrl, parsed.duration, cookieHeader, USER_AGENT, skipSizeProbe);
    if (formats.length === 0) {
        throw new Error('No valid PimpBunny video formats found.');
    }

    const viewkey = parsed.videoId ? `pb_${parsed.videoId}` : null;
    console.log(`[PimpBunny] ✅ "${parsed.title}" | id=${viewkey || 'slug-fallback'} | ${formats.length} formats | ${parsed.duration}s`);

    return {
        viewkey,
        title: parsed.title,
        duration: parsed.duration,
        cookieHeader,
        cookies,
        metadata: parsed.metadata,
        formats
    };
}

module.exports = { extract };