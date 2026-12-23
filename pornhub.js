const playwright = require('playwright');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

async function extractVideoInfoWithPlaywright(videoUrl) {
    let browser;
    if (!videoUrl.includes('view_video.php')) {
        throw new Error('Unsupported URL type. Only video pages are supported.');
    }

    // 🔥 تایمر ایمنی: قبل از تایم‌اوت ۳ دقیقه‌ای صف، مرورگر را واقعاً می‌بندد تا کروم زامبی باقی نماند
    const killTimer = setTimeout(() => {
        if (browser) browser.close().catch(() => {});
    }, 90000);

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
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
            viewport: { width: 1920, height: 1080 },
            locale: 'en-US',
            timezoneId: 'America/New_York',
            extraHTTPHeaders: {
                'Accept-Language': 'en-US,en;q=0.9',
                'Sec-Ch-Ua': '"Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
                'Sec-Ch-Ua-Mobile': '?0',
                'Sec-Ch-Ua-Platform': '"Windows"'
            }
        });

        await context.addCookies([
            { name: 'platform', value: 'pc', domain: '.pornhub.com', path: '/' },
            { name: 'accessAgeDisclaimerPH', value: '1', domain: '.pornhub.com', path: '/' },
            { name: 'hasVisited', value: '1', domain: '.pornhub.com', path: '/' },
            { name: 'age_verified', value: '1', domain: '.pornhub.com', path: '/' }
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
            Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
        });

        const response = await page.goto(videoUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        const httpStatus = response ? response.status() : 0;
        const finalUrl = page.url();

        const cookies = await context.cookies();
        const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

        let videoTitle = (await page.title()).replace(/ - Pornhub\.com$/i, '').trim();
        const bodyText = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').trim()).catch(() => '');

        if (httpStatus === 404 || httpStatus === 410 || videoTitle.toLowerCase().includes('page not found')) {
            const err = new Error(`Video not found (HTTP ${httpStatus}) at ${finalUrl}`);
            err.isNotFound = true;
            throw err;
        }
        if (httpStatus === 403 || videoTitle.toLowerCase().includes('maintenance 403')) {
            throw new Error(`Pornhub bot detection triggered (HTTP ${httpStatus}).`);
        }
        if (/video has been disabled|video has been removed|video is no longer available|flagged for verification|this video is private|not available in your country/i.test(bodyText)) {
            const err = new Error(`Video unavailable: ${bodyText.slice(0, 200)}`);
            err.isNotFound = true;
            throw err;
        }

        const flashvarsResult = await page.evaluate(() => {
            const scripts = Array.from(document.querySelectorAll('script'));
            const playerScript = scripts.find(s => /(?:var\s+)?flashvars_\d+\s*=/.test(s.textContent));
            if (!playerScript) return { reason: 'no_script', data: null };

            const text = playerScript.textContent;
            const eqIdx = text.search(/(?:var\s+)?flashvars_\d+\s*=/);
            const start = text.indexOf('{', eqIdx);
            if (start === -1) return { reason: 'no_brace', data: null };

            let depth = 0, inStr = false, escape = false, end = -1;
            for (let i = start; i < text.length; i++) {
                const ch = text[i];
                if (inStr) {
                    if (escape) escape = false;
                    else if (ch === '\\') escape = true;
                    else if (ch === '"') inStr = false;
                } else {
                    if (ch === '"') inStr = true;
                    else if (ch === '{') depth++;
                    else if (ch === '}') {
                        depth--;
                        if (depth === 0) { end = i; break; }
                    }
                }
            }
            if (end === -1) return { reason: 'unclosed_brace', data: null };

            const jsonStr = text.slice(start, end + 1);
            try {
                return { reason: 'ok', data: JSON.parse(jsonStr) };
            } catch (e) {
                return { reason: 'json_parse_error', error: e.message, data: null };
            }
        });

        const flashvarsJson = flashvarsResult.data;

        if (!flashvarsJson || !flashvarsJson.mediaDefinitions) {
            const isCaptchaVisible = await page.isVisible('iframe[title="Widget containing a Cloudflare security challenge"]');
            if (isCaptchaVisible) throw new Error('Cloudflare CAPTCHA detected.');
            console.error(`[DEBUG PH] status=${httpStatus} url=${finalUrl} title="${videoTitle}" reason=${flashvarsResult.reason} body="${bodyText.slice(0, 500)}"`);
            throw new Error(`Could not find video metadata (flashvars: ${flashvarsResult.reason}).`);
        }

        const hlsMediaDefinitions = flashvarsJson.mediaDefinitions.filter(m => m.format === 'hls' && m.videoUrl);
        if (hlsMediaDefinitions.length === 0) throw new Error('No HLS media definitions found.');

        const videoDuration = flashvarsJson.video_duration ? parseInt(flashvarsJson.video_duration, 10) : 0;
        const formats = [];

        const HTTP_CODE_MARKER = '\n__HTTP_CODE__:';
        let curlCommandPrefix = `curl -sS -L -4 --retry 2 --retry-delay 1 --max-time 15`;
        curlCommandPrefix += ` -H 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'`;
        curlCommandPrefix += ` -H 'Referer: ${videoUrl}'`;
        if (cookieHeader) {
            const escapedCookie = cookieHeader.replace(/'/g, `'"'"'`);
            curlCommandPrefix += ` --cookie '${escapedCookie}'`;
        }

        await Promise.all(hlsMediaDefinitions.map(async (media) => {
            try {
                const masterManifestUrl = media.videoUrl;
                const { stdout: rawOut } = await execPromise(`${curlCommandPrefix} -w "${HTTP_CODE_MARKER}%{http_code}" "${masterManifestUrl}"`, { timeout: 30000 });
                const codeIdx = rawOut.lastIndexOf(HTTP_CODE_MARKER);
                const hlsManifest = codeIdx !== -1 ? rawOut.slice(0, codeIdx) : rawOut;
                const statusCode = codeIdx !== -1 ? parseInt(rawOut.slice(codeIdx + HTTP_CODE_MARKER.length).trim(), 10) : 0;

                if (statusCode === 404 || statusCode === 410 || statusCode === 403) {
                    console.warn(`[PH Manifest] Skipping HTTP ${statusCode}: ${masterManifestUrl}`);
                    return;
                }
                if (!hlsManifest.includes('#EXTM3U')) {
                    console.warn(`[PH Manifest] Invalid HLS body (HTTP ${statusCode}): ${masterManifestUrl}`);
                    return;
                }

                if (!hlsManifest.includes('#EXT-X-STREAM-INF')) {
                    const qualityMatch = masterManifestUrl.match(/,(\d+),/) || masterManifestUrl.match(/\/(\d+)P_/i);
                    const height = qualityMatch ? qualityMatch[1] : null;
                    if (height && !formats.some(f => f.res === `${height}p`)) {
                        formats.push({ res: `${height}p`, url: masterManifestUrl, bitrate: 0 });
                    }
                    return;
                }

                const lines = hlsManifest.split('\n');
                for (let i = 0; i < lines.length; i++) {
                    if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                        const infoLine = lines[i];
                        const urlLine = lines[i + 1] ? lines[i + 1].trim() : '';
                        const resolutionMatch = infoLine.match(/RESOLUTION=(\d+)x(\d+)/);
                        const bandwidthMatch = infoLine.match(/BANDWIDTH=(\d+)/);

                        if (resolutionMatch && bandwidthMatch && urlLine) {
                            const width = parseInt(resolutionMatch[1], 10);
                            const height = parseInt(resolutionMatch[2], 10);
                            const labelRes = Math.min(width, height); // ویدیوهای عمودی 720x1280 → 720p
                            const bitrate = parseInt(bandwidthMatch[1], 10);
                            if (!formats.some(f => f.res === `${labelRes}p`)) {
                                const streamUrl = urlLine.startsWith('http') ? urlLine : new URL(urlLine, masterManifestUrl).href;
                                formats.push({ res: `${labelRes}p`, url: streamUrl, bitrate });
                            }
                        }
                    }
                }
            } catch (e) {
                const urlMeta = media.videoUrl.match(/\/(\d+)P_(\d+)K_/i);
                const fallbackHeight = urlMeta ? urlMeta[1] : (!Array.isArray(media.quality) && media.quality ? String(media.quality).replace(/p$/i, '') : null);
                const fallbackBitrate = urlMeta ? parseInt(urlMeta[2], 10) * 1000 : 0;
                if (fallbackHeight && !formats.some(f => f.res === `${fallbackHeight}p`)) {
                    formats.push({ res: `${fallbackHeight}p`, url: media.videoUrl, bitrate: fallbackBitrate });
                }
            }
        }));

        if (formats.length === 0) throw new Error('No valid HLS streams found.');

        return { formats, title: videoTitle, duration: videoDuration, cookieHeader, cookies };
    } finally {
        clearTimeout(killTimer);
        if (browser) await browser.close().catch(() => {});
    }
}

module.exports = { extractVideoInfoWithPlaywright };