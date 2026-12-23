const playwright = require('playwright');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

async function extractVideoInfoWithPlaywright(videoUrl) {
    let browser;
    if (!videoUrl.includes('view_video.php')) {
        throw new Error('Unsupported URL type. Only video pages are supported.');
    }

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

        await page.goto(videoUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

        const cookies = await context.cookies();
        const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

        let videoTitle = await page.title();
        videoTitle = videoTitle.replace(/ - Pornhub\.com$/i, '').trim();

        if (videoTitle.toLowerCase().includes('page not found')) {
            const err = new Error('Video not found (404).');
            err.isNotFound = true;
            throw err;
        }
        if (videoTitle.toLowerCase().includes('maintenance 403')) {
            throw new Error('Pornhub bot detection triggered (403).');
        }

        const flashvarsJson = await page.evaluate(() => {
            const scripts = Array.from(document.querySelectorAll('script'));
            const playerScript = scripts.find(s => s.textContent.includes('var flashvars_'));
            if (!playerScript) return null;
            const match = playerScript.textContent.match(/var flashvars_\d+ = (\{.*\});/);
            if (!match || !match[1]) return null;
            return JSON.parse(match[1]);
        });

        if (!flashvarsJson || !flashvarsJson.mediaDefinitions) {
            const isCaptchaVisible = await page.isVisible('iframe[title="Widget containing a Cloudflare security challenge"]');
            if (isCaptchaVisible) throw new Error('Cloudflare CAPTCHA detected.');
            throw new Error('Could not find video metadata (flashvars).');
        }

        const hlsMediaDefinitions = flashvarsJson.mediaDefinitions.filter(m => m.format === 'hls' && m.videoUrl);
        if (hlsMediaDefinitions.length === 0) throw new Error('No HLS media definitions found.');

        const videoDuration = flashvarsJson.video_duration ? parseInt(flashvarsJson.video_duration, 10) : 0;
        const formats = [];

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
                const { stdout: hlsManifest } = await execPromise(`${curlCommandPrefix} "${masterManifestUrl}"`);

                if (!hlsManifest.includes('#EXT-X-STREAM-INF')) {
                    const qualityMatch = masterManifestUrl.match(/,(\d+),/);
                    const height = qualityMatch ? qualityMatch[1] : 'unknown';
                    if (!formats.some(f => f.res === `${height}p`)) {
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
                            const height = resolutionMatch[2];
                            const bitrate = parseInt(bandwidthMatch[1], 10);
                            if (!formats.some(f => f.res === `${height}p`)) {
                                const streamUrl = urlLine.startsWith('http') ? urlLine : new URL(urlLine, masterManifestUrl).href;
                                formats.push({ res: `${height}p`, url: streamUrl, bitrate });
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
        if (browser) await browser.close().catch(() => {});
    }
}

module.exports = { extractVideoInfoWithPlaywright };