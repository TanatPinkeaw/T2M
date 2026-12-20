FROM node:22-bookworm-slim

# Pin yt-dlp so builds are reproducible; bump this argument on purpose when a
# YouTube change needs a newer release (see README).
ARG YTDLP_VERSION=2026.12.12

# ffmpeg for transcoding, python3 for yt-dlp, curl for healthchecks
# bgutil-ytdlp-pot-provider: yt-dlp plugin that fetches YouTube PO tokens
# from the optional `pot` sidecar (see docker-compose.yml).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages "yt-dlp==${YTDLP_VERSION}" bgutil-ytdlp-pot-provider==2.0.2 \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

COPY src ./src
COPY public ./public

# TMP_DIR is a subfolder, not the volume root: the app wipes TMP_DIR on boot
# and a mount point cannot be removed (EBUSY).
ENV NODE_ENV=production \
    PORT=8080 \
    TMP_DIR=/data/tmp/work

RUN mkdir -p /data/tmp/work && chown -R node:node /data
VOLUME ["/data/tmp"]
EXPOSE 8080

# Run as the unprivileged `node` user, not root.
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
