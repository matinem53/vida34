#!/usr/bin/env python3
"""xHamster extractor using curl_cffi — no Playwright, no yt-dlp"""
import sys, json, re

def main():
    url = sys.argv[1]

    try:
        from curl_cffi import requests
    except ImportError:
        print(json.dumps({"error": "curl_cffi not installed"}))
        sys.exit(1)

    try:
        r = requests.get(url, impersonate='chrome', timeout=30)
    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)

    if r.status_code != 200:
        print(json.dumps({"error": f"HTTP {r.status_code}"}))
        sys.exit(1)

    html = r.text
    # 🔥 رفع escape: \/ → /
    html_clean = html.replace('\\/', '/')

    result = {
        "title": "", "duration": 0,
        "hls": [], "mp4": [],
        "thumbnail": "", "uploader": "", "uploadDate": "",
        "categories": [], "tags": [], "pornstars": []
    }

    # ── window.initials ──
    m = re.search(r'window\.initials\s*=\s*(\{.*?\})\s*;', html_clean, re.DOTALL)
    if not m:
        m = re.search(r'initials\s*=\s*(\{.*?\})\s*[,;]', html_clean, re.DOTALL)

    if m:
        raw = m.group(1)

        # Title
        tm = re.search(r'"title"\s*:\s*"([^"]+)"', raw)
        if tm:
            result["title"] = tm.group(1)

        # 🔥 Duration: اولویت با xplayerSettings.duration
        # ساختار: "xplayerSettings":{..."duration":282...}
        xp_dur = re.search(r'"xplayerSettings"\s*:\s*\{[^}]*?"duration"\s*:\s*(\d+)', raw)
        if xp_dur:
            result["duration"] = int(xp_dur.group(1))
        else:
            dm = re.search(r'"duration"\s*:\s*(\d+)', raw)
            if dm:
                result["duration"] = int(dm.group(1))

        # Uploader
        um = re.search(r'"authorUsername"\s*:\s*"([^"]+)"', raw)
        if um:
            result["uploader"] = um.group(1)

    # ── HLS URLs ──
    for hm in re.finditer(r'https?://[^\s"\'<>\\]+\.m3u8[^\s"\'<>\\]*', html_clean):
        u = hm.group(0)
        if u not in result["hls"]:
            result["hls"].append(u)

    # ── MP4 URLs with quality ──
    VALID_QUALITIES = {'144p','240p','360p','480p','720p','1080p','1440p','2160p','4320p'}
    seen_mp4 = set()
    for mm in re.finditer(r'"(https?://[^"]*?\.mp4[^"]*)"', html_clean):
        u = mm.group(1)
        if u in seen_mp4:
            continue
        seen_mp4.add(u)
        # فقط quality های معتبر
        qm = re.search(r'/(144p|240p|360p|480p|720p|1080p|1440p|2160p)[\._]', u)
        if not qm:
            qm = re.search(r'/(144p|240p|360p|480p|720p|1080p|1440p|2160p)\.', u)
        if qm:
            result["mp4"].append({"quality": qm.group(1), "url": u})
        # اگه quality معتبر نداشت، ردش کن (دیگه fallback "unknown" نداریم)

    # ── Thumbnail ──
    thm = re.search(r'<meta\s+property="og:image"\s+content="([^"]+)"', html_clean)
    if thm:
        result["thumbnail"] = thm.group(1)

    # ── Title fallback ──
    if not result["title"]:
        tm2 = re.search(r'<h1[^>]*>(.*?)</h1>', html_clean, re.DOTALL)
        if tm2:
            result["title"] = re.sub(r'<[^>]+>', '', tm2.group(1)).strip()

    # ── Duration fallback ──
    if result["duration"] == 0:
        dm2 = re.search(r'<meta\s+property="og:duration"\s+content="(\d+)"', html_clean)
        if dm2:
            result["duration"] = int(dm2.group(1))

    # ── Tags / Categories / Pornstars ──
    tag_section = re.search(r'videoTagsComponent.*?"tags"\s*:\s*(\[.*?\])', html_clean, re.DOTALL)
    if tag_section:
        try:
            tags_raw = tag_section.group(1)
            for ti in re.finditer(r'"name"\s*:\s*"([^"]*)"', tags_raw):
                name = ti.group(1)
                ctx = tags_raw[max(0, ti.start()-300):ti.end()+300]
                if '"isCategory":true' in ctx or '"isCategory": true' in ctx:
                    result["categories"].append(name)
                elif '"isPornstar":true' in ctx or '"isPornstar": true' in ctx:
                    result["pornstars"].append(name)
                elif '"isTag":true' in ctx or '"isTag": true' in ctx:
                    result["tags"].append(name)
        except Exception:
            pass

    print(json.dumps(result, ensure_ascii=False))

main()