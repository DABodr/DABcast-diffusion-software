# DABcast — Docker image (Debian 13 "trixie", amd64 / arm64)
#
# One image for both architectures: Node.js 24 runs the server sources (no pkg binary),
# the ODR-mmbTools and the stream decoders come from the Debian archive (odr-audioenc is in
# 'non-free': it uses fdk-aac). Data (settings, presets, logos, logs) live in the volume
# /var/lib/dabcast — the container itself holds nothing that must survive an update.
#
# Updating = replacing the image (docker compose pull && docker compose up -d): the one-click
# update of the web page is turned off in the container (DABCAST_DOCKER=1).
#
# Build:  docker build -t dabcast .
# Run:    see docker/docker-compose.yml (network_mode: host for the transmitter outputs)

FROM node:24-trixie-slim

ARG DABCAST_VERSION=dev
LABEL org.opencontainers.image.title="DABcast" \
      org.opencontainers.image.description="DAB+ multiplex manager (web UI for ODR-mmbTools)" \
      org.opencontainers.image.source="https://github.com/DABodr/DABcast-diffusion-software" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.version="${DABCAST_VERSION}"

# odr-audioenc is in Debian 'non-free' (fdk-aac): enable it, as install-tools.sh does on trixie
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      odr-dabmux odr-audioenc odr-padenc odr-dabmod \
      dablin ffmpeg srt-tools imagemagick \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
      gstreamer1.0-plugins-ugly gstreamer1.0-libav \
      vlc-bin vlc-plugin-base \
      soapysdr-tools soapysdr0.8-module-hackrf hackrf \
      alsa-utils iproute2 procps ca-certificates tzdata tini \
 && rm -rf /var/lib/apt/lists/*

# Same layout as the .deb (/opt/dabcast/{web,defaults}); the server runs from /opt/dabcast/server
# (appDir = its parent directory = /opt/dabcast)
WORKDIR /opt/dabcast/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server/src ./src
COPY web /opt/dabcast/web
COPY data/presets/demo.json /opt/dabcast/defaults/demo.json
COPY data/mot/F001 /opt/dabcast/defaults/mot/F001

ENV NODE_ENV=production \
    DABCAST_DOCKER=1 \
    DABCAST_DATA_DIR=/var/lib/dabcast \
    PORT=9090

VOLUME ["/var/lib/dabcast"]
EXPOSE 9090

# tini = PID 1: forwards SIGTERM to DABcast (clean Stop of the ODR chain) and reaps the ODR
# processes left to it (they are started detached, in their own process group)
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/index.js"]
