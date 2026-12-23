require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { Telegram } = require('telegraf');

const sites = require('./sites');
const { extractVideoInfoWithPlaywright } = require('./pornhub');
const { TaskQueue } = require('./queues');

const execFilePromise = promisify(execFile);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// جلوگیری از کرش کل Worker در خطاهای پیش‌بینی‌نشده
process.on('uncaughtException', (err) => console.error('⚠️ Uncaught Exception:', err));
process.on('unhandledRejection', (reason) => console.error('⚠️ Unhandled Rejection:', reason));

// ================= تنظیمات =================
const CENTRAL_URL = (process.env.CENTRAL_URL || '').replace(/\/+$/, '');
const WORKER_ID = process.env.WORKER_ID || '';
const WORKER_SECRET = process.env.WORKER_SECRET || '';
const UPLOADER_BOT_TOKEN = process.env.UPLOADER_BOT_TOKEN || '';
const UPLOADER_API_ROOT = process.env.UPLOADER_API_ROOT || 'http://127.0.0.1:8081';
const STORAGE_CHANNEL_ID = parseInt(process.env.STORAGE_CHANNEL_ID, 10);
const UPLOAD_LOCAL_FILE_URI = process.env.UPLOAD_LOCAL_FILE_URI === 'true';
const DOWNLOAD_CONCURRENCY = parseInt(process.env.DOWNLOAD_CONCURRENCY || '2', 10);
const TEMP_DIR = process.env.TEMP_DIR || path.join(os.tmpdir(), 'pornhub_bot');
const PYTHON_BIN = process.env.PYTHON_BIN || 'python3';
const PB_DOWNLOAD_SCRIPT = path.join(__dirname, 'pb_download.py');
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

if (!CENTRAL_URL || !WORKER_ID || !WORKER_SECRET || !UPLOADER_BOT_TOKEN || !STORAGE_CHANNEL_ID) {
    console.error('❌ متغیرهای CENTRAL_URL / WORKER_ID / WORKER_SECRET / UPLOADER_BOT_TOKEN / STORAGE_CHANNEL_ID الزامی هستند.');
    process.exit(1);
}

if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

function cleanupTempDirOnBoot() {
    try {
        let removed = 0;
        for (const name of fs.readdirSync(TEMP_DIR)) {
            if (name.endsWith('_video.mp4') || name.startsWith('thumb_') || name.startsWith('cookies_') || name.startsWith('pb_jar_')) {
                try { fs.unlinkSync(path.join(TEMP_DIR, name)); removed++; } catch {}
            }
        }
        if (removed > 0) console.log(`🧹 Cleaned ${removed} stale temp files on boot.`);
    } catch {}
}

function resolveYtDlpBin() {
    if (process.env.YT_DLP_BIN) return process.env.YT_DLP_BIN;
    const candidates = ['/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp', path.join(os.homedir(), '.local/bin/yt-dlp')];
    return candidates.find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || 'yt-dlp';
}
const YT_DLP_BIN = resolveYtDlpBin();

const uploader = new Telegram(UPLOADER_BOT_TOKEN, { apiRoot: UPLOADER_API_ROOT });

const downloadQueue = new TaskQueue('worker_download', {
    concurrency: DOWNLOAD_CONCURRENCY,
    maxQueueSize: 150,
    timeoutMs: 25 * 60 * 1000
});
const extractQueue = new TaskQueue('worker_extract', {
    concurrency: 1, // حداکثر ۱ مرورگر/استخراج هم‌زمان
    maxQueueSize: 150,
    timeoutMs: 3 * 60 * 1000
});
const uploadQueue = new TaskQueue('worker_upload', {
    concurrency: 1, // جلوگیری از هم‌زمانی دو آپلود گیگابایتی
    maxQueueSize: 150,
    timeoutMs: 15 * 60 * 1000
});

// ================= ارتباط با سرور مرکزی =================
const authHeaders = {
    'Authorization': `Bearer ${WORKER_SECRET}`,
    'X-Worker-Id': WORKER_ID
};

async function postCentral(endpoint, body, maxRetries = 3) {
    for (let i = 1; i <= maxRetries; i++) {
        try {
            const res = await fetch(`${CENTRAL_URL}${endpoint}`, {
                method: 'POST',
                headers: { ...authHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(15000)
            });
            if (res.ok) return true;
            if (res.status === 401) throw new Error('401 Unauthorized — WORKER_ID یا WORKER_SECRET با سرور مرکزی مطابقت ندارد.');
        } catch (err) {
            if (i === maxRetries) throw err;
            await sleep(2000);
        }
    }
    return false;
}

// ================= توابع دانلود =================
function writeNetscapeCookies(cookies, filePath) {
    if (!cookies || cookies.length === 0) return null;
    try {
        const lines = cookies.map(c => [
            c.domain,
            c.domain.startsWith('.') ? 'TRUE' : 'FALSE',
            c.path,
            c.secure ? 'TRUE' : 'FALSE',
            (c.expires && c.expires !== -1) ? Math.round(c.expires) : 0,
            c.name,
            c.value
        ].join('\t')).join('\n');
        fs.writeFileSync(filePath, '# Netscape HTTP Cookie File\n' + lines);
        return filePath;
    } catch {
        return null;
    }
}

function pickFormat(formats, requestedRes, requestedHeight) {
    if (!Array.isArray(formats) || formats.length === 0) return null;
    const reqRes = String(requestedRes || '').toLowerCase();
    let hit = formats.find(f => String(f.res || '').toLowerCase() === reqRes);
    if (hit) return hit;

    const h = parseInt(requestedHeight, 10) || parseInt(reqRes.replace('p', ''), 10) || 0;
    if (h > 0) {
        hit = formats.find(f => (f.height || parseInt(String(f.res || '').replace('p', ''), 10)) === h);
        if (hit) return hit;
    }
    return null;
}

function runProcessDownload({ site, url, pageUrl, height, duration, maxDlSize, cookieHeader, cookieFilePath, finalPath, expectedBytes, onProgress }) {
    return new Promise((resolve, reject) => {
        const maxBytes = Math.floor(maxDlSize * 1024 * 1024);
        let child;
        let stderrData = '';
        let lastUpdate = 0;
        let exceededMaxSize = false;
        let settled = false;

        const appendStderr = (chunk) => {
            stderrData += (typeof chunk === 'string' ? chunk : chunk.toString());
            if (stderrData.length > 8000) stderrData = stderrData.slice(-4000);
        };

        const finishErr = (err) => {
            if (settled) return;
            settled = true;
            clearInterval(progressTimer);
            reject(err);
        };
        const finishOk = () => {
            if (settled) return;
            settled = true;
            clearInterval(progressTimer);
            resolve();
        };
        const maybeProgress = (percent, downloadedMB = null, expectedMB = null) => {
            if (Date.now() - lastUpdate < 3000) return;
            lastUpdate = Date.now();
            onProgress(percent, downloadedMB, expectedMB);
        };

        const progressTimer = setInterval(() => {
            fs.stat(finalPath, (err, st) => {
                if (err) return;
                if (st.size > maxBytes) {
                    exceededMaxSize = true;
                    try { child && child.kill('SIGKILL'); } catch {}
                    return;
                }
                if (site.downloadEngine === 'direct-media' && !/\.m3u8(\?|$)/i.test(url)) {
                    const dlMB = (st.size / (1024 * 1024)).toFixed(1);
                    if (expectedBytes > 0) {
                        const expMB = (expectedBytes / (1024 * 1024)).toFixed(0);
                        maybeProgress(Math.min(99, (st.size / expectedBytes) * 100), dlMB, expMB);
                    } else {
                        maybeProgress(null, dlMB, null);
                    }
                }
            });
        }, 4000);

        const onYtdlpProgress = (chunk) => {
            const match = chunk.toString().match(/(\d+\.?\d*)\s*%/);
            if (match && match[1]) {
                const pct = parseFloat(match[1]);
                if (!isNaN(pct)) maybeProgress(pct);
            }
        };

        const onFfmpegProgress = (chunk) => {
            const text = chunk.toString();
            appendStderr(text);
            const timeMatch = text.match(/time=(\d+):(\d+):(\d+)/);
            if (timeMatch && duration > 0) {
                const secs = parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseInt(timeMatch[3], 10);
                maybeProgress(Math.min(100, (secs / duration) * 100));
            }
        };

        if (site.downloadEngine === 'ffmpeg-curl') {
            if (url.includes('.m3u8')) {
                child = spawn('ffmpeg', [
                    '-y', '-user_agent', USER_AGENT,
                    '-headers', `Referer: ${pageUrl}\r\n`,
                    '-i', url, '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
                    '-max_muxing_queue_size', '1024', finalPath
                ]);
                child.stderr.on('data', onFfmpegProgress);
            } else {
                child = spawn('curl', [
                    '-sS', '-L', '--fail', '--max-time', '600',
                    '-A', USER_AGENT, '-H', `Referer: ${pageUrl}`,
                    '-o', finalPath, url
                ]);
                child.stderr.on('data', appendStderr);
            }
        } else if (site.downloadEngine === 'direct-media') {
            if (/\.m3u8(\?|$)/i.test(url)) {
                const headers = [
                    `Referer: ${pageUrl}`,
                    'Origin: https://pimpbunny.com',
                    cookieHeader ? `Cookie: ${cookieHeader}` : ''
                ].filter(Boolean).join('\r\n') + '\r\n';
                child = spawn('ffmpeg', [
                    '-y', '-user_agent', USER_AGENT,
                    '-headers', headers,
                    '-i', url, '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
                    '-max_muxing_queue_size', '1024', finalPath
                ]);
                child.stderr.on('data', onFfmpegProgress);
            } else {
                child = spawn(PYTHON_BIN, [PB_DOWNLOAD_SCRIPT, 'download', url, finalPath, pageUrl, String(maxBytes)]);
                child.stderr.on('data', appendStderr);
            }
        } else if (site.downloadEngine === 'yt-dlp-page') {
            const h = parseInt(height, 10) || 0;
            const selector = h > 0 ? `bestvideo[height<=${h}]+bestaudio/best[height<=${h}]` : 'bestvideo+bestaudio/best';
            const args = [
                '--ignore-config', '--no-cache-dir', '--newline',
                '--js-runtimes', `node:${process.execPath}`,
                '--user-agent', USER_AGENT, '--referer', pageUrl,
                '--max-filesize', `${maxDlSize}M`, '--force-overwrites',
                '-f', selector, '--merge-output-format', 'mp4', '-o', finalPath
            ];
            if (cookieFilePath) args.push('--cookies', cookieFilePath);
            args.push(pageUrl);

            child = spawn(YT_DLP_BIN, args);
            child.stdout.on('data', onYtdlpProgress);
            child.stderr.on('data', appendStderr);
        } else {
            const args = [
                '--ignore-config', '--no-cache-dir', '--newline',
                '--js-runtimes', `node:${process.execPath}`,
                '--downloader', 'm3u8:native',
                '--user-agent', USER_AGENT, '--referer', pageUrl,
                '--max-filesize', `${maxDlSize}M`, '--force-overwrites',
                '-o', finalPath
            ];
            if (cookieFilePath) args.push('--cookies', cookieFilePath);
            args.push(url);

            child = spawn(YT_DLP_BIN, args);
            child.stdout.on('data', onYtdlpProgress);
            child.stderr.on('data', appendStderr);
        }

        child.on('error', finishErr);
        child.on('close', code => {
            if (code !== 0) {
                const isSizeExceeded =
                    exceededMaxSize ||
                    code === 63 ||
                    stderrData.includes('File is larger than') ||
                    stderrData.includes('Maximum file size exceeded');

                const err = new Error(`Download failed (code=${code}): ${stderrData.slice(-500)}`);
                err.isSizeExceeded = isSizeExceeded;
                err.isRetryable =
                    !isSizeExceeded && (
                        stderrData.includes('HTTP Error 410: Gone') ||
                        /\b(403|408|410|429|500|502|503|504)\b/.test(stderrData) ||
                        code === 18 || code === 22 || code === 28 || code === 56
                    );
                return finishErr(err);
            }
            finishOk();
        });
    });
}

async function processJob(job, workerId, report) {
    const site = sites.getSite(job.siteKey);
    if (!site) throw new Error(`سایت نامعتبر: ${job.siteKey}`);

    const safeJobId = String(job.jobId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const finalPath = path.join(TEMP_DIR, `${safeJobId}_video.mp4`);
    const thumbPath = path.join(TEMP_DIR, `thumb_${safeJobId}.jpg`);
    const workerUserDataDir = path.join(TEMP_DIR, `pw-user-data-${workerId}`);
    if (!fs.existsSync(workerUserDataDir)) fs.mkdirSync(workerUserDataDir, { recursive: true });

    const MAX_ATTEMPTS = 3;
    let cookieFilePath = null;

    try {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            let downloadUrl = job.pageUrl;
            let cookieHeader = '';
            let cookies = [];
            let effectiveDuration = job.duration || 0;
            let expectedBytes = 0;

            if (site.downloadEngine !== 'yt-dlp-page') {
                report(attempt === 1 ? 'extracting' : 'retrying', 0);
                // روی سرور دوم، کاربر کیفیت را از قبل انتخاب کرده؛ استعلام حجم همه کیفیت‌ها لازم نیست (فشار و تایم‌اوت زیاد)
                const extractOpts = { PLAYWRIGHT_USER_DATA_DIR: workerUserDataDir, TEMP_DIR, USER_AGENT, YT_DLP_BIN, skipSizeProbe: true };
                let refreshed;
                try {
                    refreshed = await extractQueue.enqueue(async () => {
                        return (site.key === 'pornhub')
                            ? await extractVideoInfoWithPlaywright(job.pageUrl)
                            : await site.extract(job.pageUrl, extractOpts);
                    }).promise;
                } catch (exErr) {
                    if (exErr.isNotFound || attempt >= MAX_ATTEMPTS) throw exErr;
                    console.warn(`[Job ${job.jobId}] extract retry ${attempt + 1}/${MAX_ATTEMPTS}: ${exErr.message}`);
                    await sleep(2500);
                    continue;
                }

                const fmt = pickFormat(refreshed.formats, job.res, job.height);
                if (!fmt || !fmt.url) {
                    const avail = (refreshed.formats || []).map(f => f.res).join(', ');
                    throw new Error(`کیفیت ${job.res} یافت نشد. (موجود: ${avail || 'none'})`);
                }

                downloadUrl = fmt.url;
                cookieHeader = refreshed.cookieHeader || '';
                cookies = refreshed.cookies || [];
                effectiveDuration = refreshed.duration || effectiveDuration;

                if (fmt.estimatedSizeMB > 0) expectedBytes = fmt.estimatedSizeMB * 1024 * 1024;
                else if (effectiveDuration > 0 && fmt.bitrate > 0) expectedBytes = (fmt.bitrate / 8) * effectiveDuration;

                if (expectedBytes > job.maxDlSize * 1024 * 1024) {
                    const err = new Error(`حجم فایل بیشتر از حد مجاز (${job.maxDlSize} MB) است.`);
                    err.isSizeExceeded = true;
                    throw err;
                }
            }

            cookieFilePath = cookies.length > 0
                ? writeNetscapeCookies(cookies, path.join(TEMP_DIR, `cookies_${safeJobId}_${attempt}.txt`))
                : null;

            report('downloading', 0);

            try {
                await runProcessDownload({
                    site,
                    url: downloadUrl,
                    pageUrl: job.pageUrl,
                    height: job.height,
                    duration: effectiveDuration,
                    maxDlSize: job.maxDlSize,
                    cookieHeader,
                    cookieFilePath,
                    finalPath,
                    expectedBytes,
                    onProgress: (percent, downloadedMB, expectedMB) => {
                        report('downloading', percent, { downloadedMB, expectedMB });
                    }
                });
                break;
            } catch (dlErr) {
                if (fs.existsSync(finalPath)) { try { fs.unlinkSync(finalPath); } catch {} }
                if (cookieFilePath && fs.existsSync(cookieFilePath)) { try { fs.unlinkSync(cookieFilePath); } catch {} }
                cookieFilePath = null;

                if (dlErr.isSizeExceeded || !dlErr.isRetryable || attempt >= MAX_ATTEMPTS) throw dlErr;
                console.warn(`[Job ${job.jobId}] retry ${attempt + 1}/${MAX_ATTEMPTS}: ${dlErr.message}`);
            }
        }

        if (!fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
            throw new Error('فایل دانلودشده خالی است.');
        }

        const stats = fs.statSync(finalPath);
        const fileSizeMB = (stats.size / 1024 / 1024).toFixed(1);
        if (parseFloat(fileSizeMB) > job.maxDlSize) {
            const err = new Error(`حجم فایل نهایی (${fileSizeMB} MB) بیشتر از حد مجاز است.`);
            err.isSizeExceeded = true;
            throw err;
        }

        report('uploading', 100);

        try {
            await execFilePromise('ffmpeg', ['-y', '-i', finalPath, '-ss', '00:00:01', '-vframes', '1', '-q:v', '2', thumbPath], { timeout: 20000 });
        } catch {}

        let width, height, duration;
        try {
            const { stdout } = await execFilePromise('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', finalPath], { timeout: 20000 });
            const videoStream = (JSON.parse(stdout).streams || []).find(s => s.codec_type === 'video');
            if (videoStream) {
                width = videoStream.width;
                height = videoStream.height;
                duration = Math.round(parseFloat(videoStream.duration));
            }
        } catch {}

        const botTag = job.botUsername ? `@${job.botUsername}` : '@popcorndownloader_bot';
        const caption = `
🔞 <b>${job.title}</b>

🎬 کیفیت: <code>${job.res}</code>
📦 حجم: <code>${fileSizeMB} MB</code>

📥 ${botTag}`.trim();

        const videoInput = UPLOAD_LOCAL_FILE_URI ? `file://${finalPath}` : { source: finalPath };
        const storageMsg = await uploadQueue.enqueue(async () => {
            return uploader.sendVideo(STORAGE_CHANNEL_ID, videoInput, {
                caption,
                parse_mode: 'HTML',
                supports_streaming: true,
                width,
                height,
                duration,
                thumb: fs.existsSync(thumbPath) ? { source: thumbPath } : undefined
            });
        }).promise;

        console.log(`✅ [Job ${job.jobId}] Uploaded msg_id=${storageMsg.message_id} (${fileSizeMB} MB)`);
        return {
            storageMessageId: storageMsg.message_id,
            fileSizeMB,
            width: width || null,
            height: height || null,
            duration: duration || null
        };
    } finally {
        if (cookieFilePath && fs.existsSync(cookieFilePath)) { try { fs.unlinkSync(cookieFilePath); } catch {} }
        if (fs.existsSync(finalPath)) { try { fs.unlinkSync(finalPath); } catch {} }
        if (fs.existsSync(thumbPath)) { try { fs.unlinkSync(thumbPath); } catch {} }
    }
}

async function pollLoop() {
    console.log(`🔌 Connecting to Central Hub: ${CENTRAL_URL} as WORKER_ID="${WORKER_ID}"`);

    while (true) {
        try {
            if (downloadQueue.active >= DOWNLOAD_CONCURRENCY) {
                await sleep(1000);
                continue;
            }

            const res = await fetch(`${CENTRAL_URL}/internal/worker/poll`, {
                headers: authHeaders,
                signal: AbortSignal.timeout(35000)
            });

            if (res.status === 204) continue;
            if (res.status === 401) {
                console.error('❌ 401 Unauthorized: WORKER_ID یا WORKER_SECRET با سرور مرکزی مطابقت ندارد.');
                await sleep(10000);
                continue;
            }
            if (!res.ok) {
                console.warn(`⚠️ Poll HTTP ${res.status}`);
                await sleep(3000);
                continue;
            }

            const data = await res.json();
            if (!data || !data.job) continue;

            const job = data.job;
            console.log(`📥 Received job ${job.jobId} (${job.siteKey} ${job.res})`);

            downloadQueue.enqueue(async (workerId) => {
                try {
                    const result = await processJob(job, workerId, (stage, percent, extra = {}) => {
                        postCentral('/internal/worker/progress', {
                            jobId: job.jobId,
                            stage,
                            percent: percent !== null ? Math.floor(percent) : null,
                            downloadedMB: extra.downloadedMB || null,
                            expectedMB: extra.expectedMB || null
                        }, 1).catch(() => {});
                    });

                    await postCentral('/internal/worker/complete', {
                        jobId: job.jobId,
                        result
                    }, 5);
                } catch (err) {
                    console.error(`❌ [Job ${job.jobId}] Failed:`, err.message);
                    await postCentral('/internal/worker/fail', {
                        jobId: job.jobId,
                        error: err.message,
                        isSizeExceeded: !!err.isSizeExceeded
                    }, 5).catch(() => {});
                }
            }).promise.catch(() => {});
        } catch (err) {
            console.warn(`⚠️ Poll error: ${err.message}`);
            await sleep(3000);
        }
    }
}

(async () => {
    cleanupTempDirOnBoot();

    const me = await uploader.getMe();
    console.log(`✅ Uploader Bot connected: @${me.username} (API: ${UPLOADER_API_ROOT})`);

    // آزادسازی فوری تسک‌های نیمه‌کاره در صورت کرش/ری‌استارت قبلی
    await postCentral('/internal/worker/boot', { workerId: WORKER_ID }, 2).catch(() => {});

    // ضربان دوره‌ای تا وقتی همه اسلات‌ها پر هستند هم آنلاین محسوب شود
    setInterval(() => {
        postCentral('/internal/worker/heartbeat', { queue: downloadQueue.getStats() }, 1).catch(() => {});
    }, 20000);

    await pollLoop();
})();
