FROM node:24.24.0-alpine3.24 AS base
WORKDIR /app
RUN apk add --no-cache ffmpeg python3 alpine-sdk yt-dlp=2026.11.23-r0 yt-dlp-ejs=0.8.0-r1
RUN yt-dlp --js-runtimes node --version && python3 -c "import yt_dlp_ejs"
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

FROM base
WORKDIR /app
COPY redis_scripts ./redis_scripts
COPY src ./src
RUN npx tsc && rm -r ./src && npm prune --production
CMD ["node"]