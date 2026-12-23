/**
 * =============================================================================
 *  رجیستری سایت‌های پشتیبانی‌شده: Pornhub / XNXX / XVideos / xHamster / PimpBunny
 * -----------------------------------------------------------------------------
 *  برای هر سایت، منطق و الگوریتم مخصوص خود همان سایت تعریف شده است:
 *    • تشخیص و نرمال‌سازی لینک  → regex / normalizeUrl / isValidVideoPage
 *    • استخراج کیفیت‌ها            → extract (اکسترکتور اختصاصی همان سایت)
 *    • ساخت Viewkey               → buildViewkey (با پیشوند اختصاصی برای جلوگیری از تداخل)
 *    • جدول کش و متادیتا           → cacheTable / metadataTable (کاملاً جدا برای هر سایت)
 *    • موتور دانلود                → downloadEngine
 * =============================================================================
 */

const crypto = require('crypto');
const xnxxExtractor = require('./xnxx');
const xvideosExtractor = require('./xvideos');
const xhamsterExtractor = require('./xhamster');
const pimpbunnyExtractor = require('./pimpbunny');

const SITES = {
    // ================= Pornhub =================
    // جداول این سایت همان جداول قدیمی ربات هستند (کش موجود و سابقه کاربران از بین نمی‌رود)
    pornhub: {
        key: 'pornhub',
        label: 'Pornhub',
        viewkeyPrefix: '', // بدون پیشوند (سازگار با کش و سابقه قدیمی)
        cacheTable: 'cached_videos',
        metadataTable: 'video_metadata',
        downloadEngine: 'yt-dlp-direct', // لینک مستقیم کیفیت انتخابی + yt-dlp
        regex: /^(https?:\/\/)?([a-z0-9-]+\.)*(pornhub\.(com|net|org)|phncdn\.com)/i,

        normalizeUrl(url) {
            let out = url.replace(/^(https?:\/\/)?([a-z0-9-]+\.)*(pornhub\.(com|net|org))/i, 'https://www.pornhub.com');

            // 🔥 تبدیل لینک‌های embed به لینک‌های استاندارد view_video.php
            const embedMatch = out.match(/\/embed\/([a-zA-Z0-9]+)/);
            if (embedMatch && embedMatch[1]) {
                out = `https://www.pornhub.com/view_video.php?viewkey=${embedMatch[1]}`;
                console.log(`🔄 لینک embed به ${out} تبدیل شد.`);
            }

            // 🔥 تبدیل لینک‌های shorties به لینک‌های استاندارد
            const shortiesMatch = out.match(/\/shorties\/([a-zA-Z0-9]+)/);
            if (shortiesMatch && shortiesMatch[1]) {
                out = `https://www.pornhub.com/view_video.php?viewkey=${shortiesMatch[1]}`;
                console.log(`🔄 لینک shorties به ${out} تبدیل شد.`);
            }

            return out;
        },

        isValidVideoPage(url) {
            return url.includes('view_video.php?viewkey=') ||
                   url.includes('/embed/') ||
                   url.includes('/shorties/');
        },

        buildViewkey(pageUrl) {
            const m = pageUrl.match(/viewkey=([a-zA-Z0-9]+)/);
            return m ? m[1] : null;
        },

        // 🔥 استخراج این سایت داخل corn.js انجام می‌شود (extractVideoInfoWithPlaywright)
        extract: null
    },

    // ================= XNXX =================
    xnxx: {
        key: 'xnxx',
        label: 'XNXX',
        viewkeyPrefix: 'xn_',
        cacheTable: 'cached_videos_xnxx',
        metadataTable: 'video_metadata_xnxx',
        downloadEngine: 'yt-dlp-page', // yt-dlp خودش از روی صفحه ویدیو لینک را استخراج می‌کند
        regex: /^(https?:\/\/)?([a-z0-9-]+\.)*(xnxx\.com|xnxx\.tv)/i,

        normalizeUrl(url) {
            let out = url.replace(/^(https?:\/\/)?([a-z0-9-]+\.)*(xnxx\.(com|tv))/i, 'https://www.xnxx.com');

            const embedMatch = out.match(/\/(?:embed|embedframe)\/(?:video[-.])?([a-zA-Z0-9_]+)/);
            if (embedMatch && embedMatch[1]) {
                out = `https://www.xnxx.com/video-${embedMatch[1]}/video`;
                console.log(`🔄 لینک embed به ${out} تبدیل شد.`);
            }

            return out;
        },

        isValidVideoPage(url) {
            return !!url.match(/\/(?:video|videos)(?:[-.\/])?[a-zA-Z0-9_]+/) ||
                   !!url.match(/\/(?:embed|embedframe)\//);
        },

        buildViewkey(pageUrl) {
            const m = pageUrl.match(/\/(?:video|videos)(?:[-.\/])?([a-zA-Z0-9_]+)/);
            return m ? `${this.viewkeyPrefix}${m[1]}` : null;
        },

        extract: (url, options) => xnxxExtractor.extract(url, options)
    },

    // ================= XVideos =================
    xvideos: {
        key: 'xvideos',
        label: 'XVideos',
        viewkeyPrefix: 'xv_',
        cacheTable: 'cached_videos_xvideos',
        metadataTable: 'video_metadata_xvideos',
        downloadEngine: 'yt-dlp-page',
        regex: /^(https?:\/\/)?([a-z0-9-]+\.)*(xvideos\.com)/i,

        normalizeUrl(url) {
            let out = url.replace(/^(https?:\/\/)?([a-z0-9-]+\.)*(xvideos\.com)/i, 'https://www.xvideos.com');

            const embedMatch = out.match(/\/(?:embed|embedframe)\/(?:video[-.])?([a-zA-Z0-9_]+)/);
            if (embedMatch && embedMatch[1]) {
                out = `https://www.xvideos.com/video.${embedMatch[1]}/video`;
                console.log(`🔄 لینک embed به ${out} تبدیل شد.`);
            }

            return out;
        },

        isValidVideoPage(url) {
            return !!url.match(/\/(?:video|videos)(?:[-.\/])?[a-zA-Z0-9_]+/) ||
                   !!url.match(/\/(?:embed|embedframe)\//);
        },

        buildViewkey(pageUrl) {
            const m = pageUrl.match(/\/(?:video|videos)(?:[-.\/])?([a-zA-Z0-9_]+)/);
            return m ? `${this.viewkeyPrefix}${m[1]}` : null;
        },

        extract: (url, options) => xvideosExtractor.extract(url, options)
    },

    // ================= xHamster =================
    xhamster: {
        key: 'xhamster',
        label: 'xHamster',
        viewkeyPrefix: 'xh_',
        cacheTable: 'cached_videos_xhamster',
        metadataTable: 'video_metadata_xhamster',
        downloadEngine: 'ffmpeg-curl', // دانلود HLS با ffmpeg و MP4 با curl
        regex: /^(https?:\/\/)?([a-z0-9-]+\.)*(xhamster\.com|xhamster\d*\.com|xhamster\.desi)/i,

        normalizeUrl(url) {
            return url.replace(/^(https?:\/\/)?([a-z0-9-]+\.)*(xhamster[^\/]*)/i, 'https://xhamster2.com');
        },

        isValidVideoPage(url) {
            return !!url.match(/\/(?:video|videos)(?:[-.\/])?[a-zA-Z0-9_]+/) ||
                   !!url.match(/\/(?:embed|embedframe)\//);
        },

        buildViewkey(pageUrl) {
            const m = pageUrl.match(/-([a-zA-Z0-9_]+)\/?(?:[?#].*)?$/);
            if (m) return `${this.viewkeyPrefix}${m[1]}`;

            const m2 = pageUrl.match(/\/(?:video|videos)(?:[-.\/])?([a-zA-Z0-9_]+)/);
            return m2 ? `${this.viewkeyPrefix}${m2[1]}` : null;
        },

        extract: (url, options) => xhamsterExtractor.extract(url, options)
    },

    // ================= PimpBunny =================
    pimpbunny: {
        key: 'pimpbunny',
        label: 'PimpBunny',
        viewkeyPrefix: 'pb_',
        cacheTable: 'cached_videos_pimpbunny',
        metadataTable: 'video_metadata_pimpbunny',
        downloadEngine: 'direct-media', // دانلود مستقیم MP4 با curl (ایمن با آرگومان) و HLS با ffmpeg
        regex: /^(https?:\/\/)?([a-z0-9-]+\.)*pimpbunny\.com/i,

        normalizeUrl(url) {
            let out = url.trim();
            out = out.replace(/^(https?:\/\/)?([a-z0-9-]+\.)*pimpbunny\.com/i, 'https://pimpbunny.com');
            // حذف query string و hash (مثل #comments)
            out = out.split(/[?#]/)[0];
            // یکسان‌سازی لینک‌های چندزبانه (/es/videos/... یا /pt-BR/videos/... -> /videos/...)
            out = out.replace(/^https:\/\/pimpbunny\.com\/[a-z]{2}(?:-[a-zA-Z]{2})?\/videos\//i, 'https://pimpbunny.com/videos/');
            if (!out.endsWith('/')) out += '/';
            return out;
        },

        isValidVideoPage(url) {
            // رد کردن لینک مستقیم فایل ویدیو، تصویر یا اسکریپت
            if (/\/(get_video|contents|_astro|_images|static|js)\//i.test(url)) return false;
            if (/\.(mp4|m3u8|webm|jpg|jpeg|png|webp|gif|svg)(\?|#|$)/i.test(url)) return false;

            const cleanPath = url
                .trim()
                .replace(/^(https?:\/\/)?([a-z0-9-]+\.)*pimpbunny\.com/i, '')
                .split(/[?#]/)[0];

            // فقط مسیر دقیق /videos/<slug>/ یا /<lang>/videos/<slug>/
            const match = cleanPath.match(/^\/(?:[a-z]{2}(?:-[a-zA-Z]{2})?\/)?videos\/([^/]+)\/?$/i);
            if (!match) return false;

            const slug = match[1];
            // رد کردن صفحه‌بندی مثل /videos/2/
            if (/^\d+$/.test(slug)) return false;

            return /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(slug);
        },

        // Fallback کوتاه (۱۹ کاراکتر)؛ مقدار اصلی pb_<videoId> توسط pimpbunny.js برگردانده می‌شود
        buildViewkey(pageUrl) {
            const cleanPath = String(pageUrl || '')
                .replace(/^(https?:\/\/)?([a-z0-9-]+\.)*pimpbunny\.com/i, '')
                .split(/[?#]/)[0];
            const m = cleanPath.match(/^\/(?:[a-z]{2}(?:-[a-zA-Z]{2})?\/)?videos\/([^/]+)\/?$/i);
            if (!m) return null;
            const slug = m[1].toLowerCase();
            const hash = crypto.createHash('sha1').update(slug).digest('hex').slice(0, 16);
            return `${this.viewkeyPrefix}${hash}`;
        },

        extract: (url, options) => pimpbunnyExtractor.extract(url, options)
    }
};

// 🔥 لیست سایت‌ها به ترتیب اولویت تشخیص
const SITE_ORDER = ['pornhub', 'xnxx', 'xvideos', 'xhamster', 'pimpbunny'];

// 🔥 الگوی کلی لینک‌های پشتیبانی‌شده (برای بررسی اولیه)
const SUPPORTED_SITES_REGEX = /^(https?:\/\/)?([a-z0-9-]+\.)*(xnxx\.com|xnxx\.tv|xvideos\.com|xhamster\.com|xhamster\d*\.com|xhamster\.desi|pornhub\.(com|net|org)|phncdn\.com|pimpbunny\.com)/i;

function allSites() {
    return SITE_ORDER.map(key => SITES[key]);
}

function getSite(key) {
    return SITES[key] || null;
}

// 🔥 تشخیص سایت مربوط به لینک ارسالی
function detectSite(url) {
    if (!url || typeof url !== 'string') return null;
    if (!SUPPORTED_SITES_REGEX.test(url)) return null;

    for (const key of SITE_ORDER) {
        if (SITES[key].regex.test(url)) return SITES[key];
    }
    return null;
}

function allCacheTables() {
    return allSites().map(site => site.cacheTable);
}

function allMetadataTables() {
    return allSites().map(site => site.metadataTable);
}

// 🔥 تشخیص سایت مربوط به یک Viewkey کش‌شده (بر اساس پیشوند اختصاصی هر سایت)
function siteOfViewkey(viewkey) {
    if (!viewkey) return SITES.pornhub;
    for (const key of SITE_ORDER) {
        const site = SITES[key];
        if (site.viewkeyPrefix && viewkey.startsWith(site.viewkeyPrefix)) return site;
    }
    return SITES.pornhub; // بدون پیشوند → Pornhub (سازگار با کش و سابقه قدیمی)
}

function cacheTableOfViewkey(viewkey) {
    return siteOfViewkey(viewkey).cacheTable;
}

function metadataTableOfViewkey(viewkey) {
    return siteOfViewkey(viewkey).metadataTable;
}

module.exports = {
    SITES,
    SITE_ORDER,
    SUPPORTED_SITES_REGEX,
    allSites,
    getSite,
    detectSite,
    allCacheTables,
    allMetadataTables,
    siteOfViewkey,
    cacheTableOfViewkey,
    metadataTableOfViewkey
};
