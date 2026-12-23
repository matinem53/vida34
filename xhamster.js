const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

const PYTHON_BIN = process.env.PYTHON_BIN || 'python3.10';
const EXTRACT_SCRIPT = path.join(__dirname, 'xh_extract.py');

/**
 * xHamster Extractor — curl_cffi only (no Playwright, no yt-dlp)
 */
async function extract(videoUrl, options) {
    const { TEMP_DIR, USER_AGENT } = options;

    // ۱. اجرای Python script
    let data;
    try {
        const { stdout } = await execPromise(
            `${PYTHON_BIN} "${EXTRACT_SCRIPT}" "${videoUrl}"`,
            { timeout: 45000 }
        );
        data = JSON.parse(stdout.trim());
    } catch (e) {
        console.error('[xHamster] Python extract failed:', e.message);
        throw new Error(`xHamster extraction failed: ${e.message}`);
    }

    if (data.error) {
        throw new Error(`xHamster: ${data.error}`);
    }

    const duration = data.duration || 0;
    const formats = [];

    console.log(`[xHamster] Page loaded: "${data.title}" | ${data.hls.length} HLS, ${data.mp4.length} MP4, ${duration}s`);

    // ۲. Parse HLS Manifest
    if (data.hls.length > 0) {
        const hlsUrl = data.hls[0];
        let curlCmd = `curl -s -L --max-time 20`;
        curlCmd += ` -H 'User-Agent: ${USER_AGENT}'`;
        curlCmd += ` -H 'Referer: ${videoUrl}'`;
        curlCmd += ` -H 'Origin: https://xhamster2.com'`;

        try {
            const { stdout: manifest } = await execPromise(`${curlCmd} "${hlsUrl}"`);
            const lines = manifest.split('\n');

            for (let i = 0; i < lines.length; i++) {
                if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                    const resMatch = lines[i].match(/RESOLUTION=(\d+)x(\d+)/);
                    const bwMatch = lines[i].match(/BANDWIDTH=(\d+)/);
                    const urlLine = lines[i + 1] ? lines[i + 1].trim() : '';

                    if (resMatch && bwMatch && urlLine) {
                        const height = parseInt(resMatch[2], 10);
                        const bitrate = parseInt(bwMatch[1], 10);

                        if (!formats.some(f => f.height === height)) {
                            const estimatedSizeMB = (duration > 0 && bitrate > 0)
                                ? ((bitrate / 8) * duration) / (1024 * 1024)
                                : 0;

                            formats.push({
                                res: `${height}p`,
                                url: urlLine.startsWith('http')
                                    ? urlLine
                                    : new URL(urlLine, hlsUrl).href,
                                bitrate,
                                estimatedSizeMB,
                                height,
                                protocol: 'm3u8',
                                ext: 'mp4'
                            });
                        }
                    }
                }
            }
            console.log(`[xHamster HLS] ✅ Parsed ${formats.length} qualities from manifest`);
        } catch (e) {
            console.error('[xHamster HLS] Parse error:', e.message);
        }
    }

    // ۳. MP4 Direct URLs (fallback / supplement)
    const VALID_HEIGHTS = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];
    for (const mp4 of data.mp4) {
        const height = parseInt(mp4.quality, 10);
        if (height && VALID_HEIGHTS.includes(height) && !formats.some(f => f.height === height)) {
            formats.push({
                res: mp4.quality,
                url: mp4.url,
                bitrate: 0,
                estimatedSizeMB: 0,
                height,
                protocol: 'https',
                ext: 'mp4'
            });
        }
    }

    formats.sort((a, b) => b.height - a.height);

    // ۴. Metadata
    const metadata = {
        categories: data.categories || [],
        tags: data.tags || [],
        pornstars: data.pornstars || [],
        channels: [],
        users: [],
        thumbnailUrl: data.thumbnail || '',
        uploadDate: data.uploadDate || '',
        description: '',
        uploader: data.uploader || ''
    };

    console.log(`[xHamster] ✅ "${data.title}" | ${formats.length} formats | ${duration}s`);

    return {
        title: data.title || 'xHamster Video',
        duration,
        cookieHeader: '',
        cookies: [],
        metadata,
        formats
    };
}

module.exports = { extract };