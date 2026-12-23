FROM node:24.24.0-alpine3.24 AS base
WORKDIR /app
RUN apk add --no-cache ffmpeg python3 alpine-sdk
# Official Python zipapp includes the matching EJS solver. Never fetch scripts at runtime.
ADD --checksum=sha256:64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp /usr/local/bin/yt-dlp
RUN chmod 755 /usr/local/bin/yt-dlp && yt-dlp --js-runtimes node --version && \
    PYTHONPATH=/usr/local/bin/yt-dlp python3 -c "import yt_dlp_ejs; assert yt_dlp_ejs.version == '0.9.0'"
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

FROM base
WORKDIR /app
COPY redis_scripts ./redis_scripts
COPY src ./src
COPY container/smoke.cjs ./smoke.cjs
RUN npx tsc --rootDir src && rm -r ./src && npm prune --production
CMD ["node"]
