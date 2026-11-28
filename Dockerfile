# Debian-based Node.js image with Debian's own FFmpeg package.
FROM node:22-bookworm-slim

ENV NODE_ENV=production

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -hide_banner -encoders | grep -E "libx264|libvpx-vp9|libmp3lame|libopus"

WORKDIR /usr/src/app

COPY --chown=node:node package*.json ./
RUN npm install --omit=dev --omit=optional && npm cache clean --force

COPY --chown=node:node . ./

USER node
CMD ["npm", "start", "--silent"]
