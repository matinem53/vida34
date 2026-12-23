FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    python3 \
    python3-pip \
    && rm -rf /var/lib/apt/lists/*

# نصب curl_cffi برای xh_extract.py و pb_download.py
RUN pip3 install --no-cache-dir --break-system-packages curl_cffi

# نصب آخرین نسخه yt-dlp
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

# نصب Chromium + وابستگی‌های سیستم برای Playwright
RUN npx playwright install --with-deps chromium

COPY . .

ENV PYTHON_BIN=python3
ENV YT_DLP_BIN=/usr/local/bin/yt-dlp
ENV TEMP_DIR=/tmp/pornhub_bot
RUN mkdir -p /tmp/pornhub_bot

CMD ["node", "worker.js"]