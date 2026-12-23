const playwright = require('playwright');
const path = require('path');
const fs = require('fs');
const { exec, execFile } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const execFilePromise = util.promisify(execFile);

async function extract(videoUrl, options) {
    let browser, cookieFilePath;
    const { PLAYWRIGHT_USER_DATA_DIR, TEMP_DIR, USER_AGENT, YT_DLP_BIN } = options;

    try {
        const context = await playwright.chromium.launchPersistentContext(PLAYWRIGHT_USER_DATA_DIR, {
            headless: true,
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
            userAgent: USER_AGENT
        });
        browser = context;

        const page = await context.newPage();
        await page.goto(videoUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

        const cookies = await context.cookies();
        const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

        let videoTitle = await page.title();
        videoTitle = videoTitle.replace(/ - XNXX\.COM$/i, '').trim();

        const pageMetadata = await page.evaluate(() => {
            let meta = { categories: [], tags: [], pornstars: [], thumbnailUrl: '', uploadDate: '', description: '' };
            try {
                const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
                for (const s of scripts) {
                    const parsed = JSON.parse(s.textContent);
                    if (parsed['@type'] === 'VideoObject') {
                        if (parsed.thumbnailUrl) meta.thumbnailUrl = parsed.thumbnailUrl;
                        if (parsed.uploadDate) meta.uploadDate = parsed.uploadDate;
                        if (parsed.description) meta.description = parsed.description;
                        break;
                    }
                }
                const tagEls = document.querySelectorAll('div.video-tags a, div.video-tags-list a');
                tagEls.forEach(el => {
                    const text = el.textContent.trim();
                    if (text && text.toLowerCase() !== 'edit tags' && text !== '+') meta.tags.push(text);
                });
            } catch (e) {}
            return meta;
        });

        let videoData = await page.evaluate(() => {
            const scripts = Array.from(document.querySelectorAll('script'));
            const playerScript = scripts.find(s => s.textContent.includes('html5player.setVideoUrl'));
            if (!playerScript) return null;
            const text = playerScript.textContent;
            return {
                hls: text.match(/setVideoHLS\('(.*?)'\)/)?.[1] || null,
                high: text.match(/setVideoUrlHigh\('(.*?)'\)/)?.[1] || null,
                low: text.match(/setVideoUrlLow\('(.*?)'\)/)?.[1] || null
            };
        });

        let videoDuration = await page.evaluate(() => {
            const metaDuration = document.querySelector('meta[property="og:duration"]');
            return metaDuration ? parseInt(metaDuration.content, 10) : 0;
        });

        const formats = [];
        let curlCommandPrefix = `curl -s -L --max-time 20 -H 'User-Agent: ${USER_AGENT}' -H 'Referer: ${videoUrl}'`;
        if (cookieHeader) curlCommandPrefix += ` --cookie '${cookieHeader.replace(/'/g, `'"'"'`)}'`;

        if (videoData && videoData.hls) {
            try {
                const { stdout: hlsManifest } = await execPromise(`${curlCommandPrefix} "${videoData.hls}"`);
                const lines = hlsManifest.split('\n');
                for (let i = 0; i < lines.length; i++) {
                    if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                        const resolutionMatch = lines[i].match(/RESOLUTION=(\d+)x(\d+)/);
                        const bandwidthMatch = lines[i].match(/BANDWIDTH=(\d+)/);
                        const urlLine = lines[i + 1] ? lines[i + 1].trim() : '';

                        if (resolutionMatch && bandwidthMatch && urlLine) {
                            const height = parseInt(resolutionMatch[2], 10);
                            const bitrate = parseInt(bandwidthMatch[1], 10);
                            
                            if (!formats.some(f => f.height === height)) {
                                let estimatedSizeMB = (videoDuration > 0 && bitrate > 0) ? ((bitrate / 8) * videoDuration) / (1024 * 1024) : 0;
                                formats.push({
                                    res: `${height}p`,
                                    url: urlLine.startsWith('http') ? urlLine : new URL(urlLine, videoData.hls).href,
                                    bitrate: bitrate,
                                    estimatedSizeMB: estimatedSizeMB,
                                    height: height
                                });
                            }
                        }
                    }
                }
            } catch (e) { console.error('XNXX HLS Parse Error:', e.message); }
        }

        // Fallback yt-dlp اگر پیدا نشد
        if (formats.length === 0) {
            if (cookies && cookies.length > 0) {
                const netscapeCookies = cookies.map(c => [c.domain, c.domain.startsWith('.') ? 'TRUE' : 'FALSE', c.path, c.secure ? 'TRUE' : 'FALSE', (c.expires && c.expires !== -1) ? Math.round(c.expires) : 0, c.name, c.value].join('\t')).join('\n');
                cookieFilePath = path.join(TEMP_DIR, `cookies_xn_${Date.now()}.txt`);
                fs.writeFileSync(cookieFilePath, "# Netscape HTTP Cookie File\n" + netscapeCookies);
            }
            const ytDlpBin = YT_DLP_BIN || process.env.YT_DLP_BIN || 'yt-dlp';
            const ytArgs = [
                '--ignore-config', '--no-cache-dir',
                '--js-runtimes', `node:${process.execPath}`,
                '-J', '--no-warnings',
                '--user-agent', USER_AGENT
            ];
            if (cookieFilePath) ytArgs.push('--cookies', cookieFilePath);
            ytArgs.push(videoUrl);

            try {
                const { stdout } = await execFilePromise(ytDlpBin, ytArgs, {
                    timeout: 25000,
                    maxBuffer: 10 * 1024 * 1024
                });
                const info = JSON.parse(stdout);
                if (info.formats) {
                    info.formats.forEach(f => {
                        if (f.vcodec !== 'none' && f.resolution && f.resolution !== 'audio only') {
                            let height = f.height || (typeof f.resolution === 'string' && f.resolution.includes('x') ? parseInt(f.resolution.split('x')[1], 10) : null);
                            if (height && !formats.some(existing => existing.height === height)) {
                                let estimatedSizeMB = (videoDuration && f.tbr) ? (((videoDuration * f.tbr * 1000) / 8) / (1024 * 1024)) : 0;
                                formats.push({
                                    res: `${height}p`,
                                    url: f.url,
                                    bitrate: f.tbr ? f.tbr * 1000 : 0,
                                    estimatedSizeMB: estimatedSizeMB,
                                    height: height
                                });
                            }
                        }
                    });
                }
            } catch (e) {}
        }

        return {
            title: videoTitle,
            duration: videoDuration,
            cookieHeader,
            cookies,
            metadata: pageMetadata,
            formats
        };

    } finally {
        if (browser) await browser.close();
        if (cookieFilePath && fs.existsSync(cookieFilePath)) fs.unlinkSync(cookieFilePath);
    }
}

module.exports = { extract };