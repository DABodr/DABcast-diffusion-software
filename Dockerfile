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

# odr-audioenc is in Debian 'non-free' (fdk-aac): enable it, as install-tools.sh does on trixie.
# odr-dabmux / odr-padenc / odr-dabmod from trixie-backports (newer than trixie: dabmux 5.5, padenc 3.1,
# dabmod 3.2); only these three are taken from there (-t), everything else stays on trixie.
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
 && printf 'Types: deb\nURIs: http://deb.debian.org/debian\nSuites: trixie-backports\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n' \
      > /etc/apt/sources.list.d/backports.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends -t trixie-backports odr-dabmux odr-padenc odr-dabmod \
 && apt-get install -y --no-install-recommends \
      odr-audioenc \
      dablin socat ffmpeg srt-tools imagemagick \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
      gstreamer1.0-plugins-ugly gstreamer1.0-libav \
      vlc-bin vlc-plugin-base \
      soapysdr-tools soapysdr0.8-module-all soapysdr0.8-module-hackrf soapysdr0.8-module-lms7 \
      soapysdr0.8-module-bladerf hackrf limesuite bladerf \
      alsa-utils iproute2 procps psmisc ca-certificates tzdata tini \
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
COPY data/mot/F002 /opt/dabcast/defaults/mot/F002

# Version label last: an ARG declared before a RUN is part of its cache key, so the 900 MB
# packages layer was rebuilt (and downloaded again by every installation) at each release.
ARG DABCAST_VERSION=dev
LABEL org.opencontainers.image.title="DABcast" \
      org.opencontainers.image.description="DAB+ multiplex manager (web UI for ODR-mmbTools)" \
      org.opencontainers.image.source="https://github.com/DABodr/DABcast-diffusion-software" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.version="${DABCAST_VERSION}"

ENV NODE_ENV=production \
    DABCAST_DOCKER=1 \
    DABCAST_DATA_DIR=/var/lib/dabcast
# No PORT here: DABcast listens on 9090 by default and the port stays changeable from its settings
# (a PORT variable locks it; set one in the compose file only to force a port)

VOLUME ["/var/lib/dabcast"]
EXPOSE 9090

# tini = PID 1: forwards SIGTERM to DABcast (clean Stop of the ODR chain) and reaps the ODR
# processes left to it (they are started detached, in their own process group)
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/index.js"]
