# DABcast in Docker

One image for amd64 and arm64 (Raspberry Pi OS 64-bit), based on Debian 13 "trixie":
Node.js 24 + the DABcast server and web page + the ODR-mmbTools from the Debian archive
(`odr-dabmux`, `odr-padenc`, `odr-dabmod` from *trixie-backports*, `odr-audioenc` from *non-free*), dablin, ffmpeg,
srt-tools, ImageMagick, GStreamer / VLC decoders, SoapySDR + HackRF.

Published with each release as `ghcr.io/dabodr/dabcast:<version>` and `:latest`.

## Start

```sh
mkdir dabcast && cd dabcast
curl -O https://raw.githubusercontent.com/DABodr/DABcast-diffusion-software/main/docker/docker-compose.yml
docker compose up -d
```

Web page: `http://<machine>:9090` (admin / dabcast, a new password is asked at the first login).
Everything that must be kept (settings, presets, logos, logs) is in `./data` (`/var/lib/dabcast` in the container).

Moving from the .deb: stop the service (`sudo systemctl disable --now dabcast`), then copy
`/var/lib/dabcast` into `./data` before the first `docker compose up -d`.

## Update

```sh
docker compose pull && docker compose up -d
```

The one-click update and the automatic updates of the web page are turned off in the container
(`DABCAST_DOCKER=1`): a package installed inside the container would be lost when it is recreated.
The update window shows the command above instead. The multiplex stops while the container is
recreated (a few seconds) and goes back on air by itself when *Start mux at boot* is ON.

Pin a version (`image: ghcr.io/dabodr/dabcast:1.29.0`) to choose when to change. Watchtower-like
tools update without warning: not advised on a transmitter on air.

The .deb and this container (host network) use the same ports (web page 9090, odr-dabmux, outputs):
run only one of them at a time. To try the container beside an installed .deb, use the test instance below.

## Production + test on one machine

`docker-compose.prod-test.yml`: production (host network, port 9090) and a test instance
(another image version, its own `./data-test`, bridge network, web page on 9190, no devices).
Read the warning at the top of the file: turn the transmitter outputs OFF in the test copy.

## Notes

- `network_mode: host` (production): EDI / ZMQ / ETI outputs, SRT listeners, AES67 multicast and the
  ODR tools' local ports behave exactly as with the .deb.
- Sound card / SDR: uncomment `devices:` (`/dev/snd`, `/dev/bus/usb`).
- Real-time priority of odr-dabmux / odr-dabmod: `cap_add: SYS_NICE` + `ulimits: rtprio: 99`.
- Stop: `tini` is PID 1, DABcast receives SIGTERM and stops the ODR chain cleanly (`stop_grace_period: 20s`).
- Not available in the container: *Restart DABcast* from the page (use `docker compose restart`),
  the *Launch Dablin* window button, *Sys. info* components marked from apt are those of the image.

Build locally: `docker build -t dabcast .` (from the repository root), then set `image: dabcast` in the compose file.
