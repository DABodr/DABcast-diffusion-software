#!/bin/bash
# DABcast in Docker — lets the web page update the image (Update button, automatic updates).
#
#   sudo ./install-updater.sh [folder of docker-compose.yml, default: current folder] [compose service, default dabcast]
#   sudo ./install-updater.sh --remove [folder]
#
# Installs on the HOST (not in the container): /usr/local/sbin/dabcast-docker-updater and two systemd units,
# dabcast-docker-update.path (watches <folder>/data/.docker-update/request.json) and
# dabcast-docker-update.service (runs the updater once per request). DABcast only writes a request
# { action: pull | install, version: X.Y.Z }; the updater accepts nothing else. Without this, the update window of
# the page shows the docker compose command instead.
set -eu
REMOVE=0
if [ "${1:-}" = "--remove" ]; then REMOVE=1; shift; fi
DIR="$(cd "${1:-.}" && pwd)"
SVC="${2:-dabcast}"
UNIT=dabcast-docker-update
SRC="$(cd "$(dirname "$0")" && pwd)/dabcast-docker-updater"

[ "$(id -u)" = 0 ] || { echo "Run as root: sudo $0 $*" >&2; exit 1; }

if [ "$REMOVE" = 1 ]; then
  systemctl disable --now "$UNIT.path" 2>/dev/null || true
  rm -f "/etc/systemd/system/$UNIT.path" "/etc/systemd/system/$UNIT.service" /usr/local/sbin/dabcast-docker-updater
  rm -f "$DIR/data/.docker-update/agent.json"
  systemctl daemon-reload
  echo "Removed: the page shows the docker compose command again."
  exit 0
fi

[ -f "$DIR/docker-compose.yml" ] || [ -f "$DIR/compose.yaml" ] || [ -f "$DIR/compose.yml" ] \
  || { echo "No docker-compose.yml in $DIR (give its folder as first argument)" >&2; exit 1; }
[[ "$SVC" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "Invalid service name: $SVC" >&2; exit 1; }
[ -f "$SRC" ] || SRC=""
if [ -z "$SRC" ]; then
  # run from a downloaded copy of this script only: fetch the updater next to it
  SRC="$(mktemp)"
  curl -fsSL https://raw.githubusercontent.com/DABodr/DABcast-diffusion-software/main/docker/dabcast-docker-updater -o "$SRC"
fi
install -m 0755 "$SRC" /usr/local/sbin/dabcast-docker-updater
mkdir -p "$DIR/data/.docker-update"
chmod 0700 "$DIR/data/.docker-update"

cat > "/etc/systemd/system/$UNIT.path" <<EOF
[Unit]
Description=DABcast (Docker): watch for update requests from the web page

[Path]
PathExists=$DIR/data/.docker-update/request.json
Unit=$UNIT.service

[Install]
WantedBy=multi-user.target
EOF

cat > "/etc/systemd/system/$UNIT.service" <<EOF
[Unit]
Description=DABcast (Docker): update the image as asked by the web page
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/dabcast-docker-updater "$DIR" "$SVC"
TimeoutStartSec=30min
EOF

printf '{"version":1,"installed":"%s"}\n' "$(date -u +%FT%TZ)" > "$DIR/data/.docker-update/agent.json"
systemctl daemon-reload
systemctl enable --now "$UNIT.path"
echo "Installed for $DIR (service $SVC): the Update button and the automatic updates of the page work now."
echo "Remove: sudo $0 --remove $DIR"
