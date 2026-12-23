import os
import re
import sys
from curl_cffi import requests


def build_headers(referer):
    # User-Agent را عمداً دستی ست نمی‌کنیم تا دقیقاً با impersonate="chrome" هماهنگ باشد
    return {
        "Referer": referer,
        "Accept": "*/*",
        "Sec-Fetch-Dest": "video",
        "Sec-Fetch-Mode": "no-cors",
        "Sec-Fetch-Site": "same-origin",
    }


def safe_remove(path):
    try:
        if path and os.path.exists(path):
            os.remove(path)
    except Exception:
        pass


def cmd_size(url, referer):
    headers = build_headers(referer)
    headers["Range"] = "bytes=0-0"
    r = None
    try:
        r = requests.get(
            url,
            headers=headers,
            impersonate="chrome",
            stream=True,
            allow_redirects=True,
            timeout=15,
        )
        ct = (r.headers.get("content-type") or "").lower()
        if r.status_code not in (200, 206) or "html" in ct:
            sys.stderr.write(f"HTTP {r.status_code} CT={ct}\n")
            print(0)
            return 22

        cr = r.headers.get("content-range") or ""
        m = re.search(r"/(\d+)\s*$", cr)
        if m:
            print(int(m.group(1)))
            return 0

        cl = r.headers.get("content-length") or ""
        if r.status_code == 200 and cl.isdigit():
            print(int(cl))
            return 0

        print(0)
        return 1
    except Exception as e:
        sys.stderr.write(f"Size probe error: {e}\n")
        print(0)
        return 1
    finally:
        if r is not None:
            try:
                r.close()
            except Exception:
                pass


def cmd_download(url, out_path, referer, max_bytes):
    headers = build_headers(referer)
    r = None
    exceeded = False
    written = 0

    try:
        r = requests.get(
            url,
            headers=headers,
            impersonate="chrome",
            stream=True,
            allow_redirects=True,
            timeout=900,
        )

        ct = (r.headers.get("content-type") or "").lower()
        if r.status_code not in (200, 206):
            sys.stderr.write(f"The requested URL returned error: {r.status_code}\n")
            return 22

        if "html" in ct or "text/" in ct or "json" in ct:
            sys.stderr.write(f"Unexpected content-type: {ct} (HTTP {r.status_code})\n")
            return 22

        cl_raw = r.headers.get("content-length") or ""
        expected_len = int(cl_raw) if cl_raw.isdigit() else 0
        if expected_len > max_bytes:
            sys.stderr.write("Maximum file size exceeded\n")
            return 63

        parent = os.path.dirname(out_path)
        if parent:
            os.makedirs(parent, exist_ok=True)

        with open(out_path, "wb") as f:
            for chunk in r.iter_content(chunk_size=512 * 1024):
                if not chunk:
                    continue
                written += len(chunk)
                if written > max_bytes:
                    exceeded = True
                    break
                f.write(chunk)

        if exceeded:
            safe_remove(out_path)
            sys.stderr.write("Maximum file size exceeded\n")
            return 63

        if written == 0:
            safe_remove(out_path)
            sys.stderr.write("Empty response body\n")
            return 18

        if r.status_code == 200 and expected_len > 0 and written < expected_len:
            safe_remove(out_path)
            sys.stderr.write(f"Incomplete download: {written}/{expected_len} bytes\n")
            return 18

        return 0
    except Exception as e:
        safe_remove(out_path)
        sys.stderr.write(f"Download error: {e}\n")
        return 18
    finally:
        if r is not None:
            try:
                r.close()
            except Exception:
                pass


def main():
    if len(sys.argv) < 4:
        sys.stderr.write("Usage: pb_download.py size <url> <referer> | download <url> <out> <referer> <max_bytes>\n")
        return 1

    mode = sys.argv[1]
    if mode == "size" and len(sys.argv) >= 4:
        return cmd_size(sys.argv[2], sys.argv[3])
    if mode == "download" and len(sys.argv) >= 6:
        return cmd_download(sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5]))

    sys.stderr.write("Invalid arguments\n")
    return 1


if __name__ == "__main__":
    sys.exit(main())
