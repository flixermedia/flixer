#!/usr/bin/env bash
# Builds flixer_<version>_<arch>.deb bundling Node.js v26, compiled dist/, and production node_modules.
# Usage: ./deploy/packaging/deb/build-deb.sh <version> <amd64|arm64> [output_dir]
set -euo pipefail

VERSION="${1:?Usage: $0 <version> <amd64|arm64> [output_dir]}"
ARCH="${2:?Usage: $0 <version> <amd64|arm64> [output_dir]}"
OUT_DIR="${3:-dist-deb}"
NODE_VERSION="${NODE_VERSION:-26.12.0}"

case "$ARCH" in
    amd64) NODE_ARCH="x64" ;;
    arm64) NODE_ARCH="arm64" ;;
    *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

PKG_DIR="$STAGE/flixer_${VERSION}_${ARCH}"
mkdir -p \
    "$PKG_DIR/DEBIAN" \
    "$PKG_DIR/opt/flixer/api" \
    "$PKG_DIR/opt/flixer/node" \
    "$PKG_DIR/usr/share/flixer/nginx" \
    "$PKG_DIR/lib/systemd/system" \
    "$PKG_DIR/usr/lib/tmpfiles.d"

# Download pinned Node.js binary for target architecture
NODE_TAR="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TAR}" -o "$STAGE/node.tar.xz"
tar -xJf "$STAGE/node.tar.xz" -C "$PKG_DIR/opt/flixer/node" --strip-components=1

# Copy compiled API and production dependencies
cp -a "$ROOT/dist" "$PKG_DIR/opt/flixer/api/dist"
cp -a "$ROOT/node_modules" "$PKG_DIR/opt/flixer/api/node_modules"
cp -a "$ROOT/resources" "$PKG_DIR/opt/flixer/api/resources"
cp "$ROOT/package.json" "$ROOT/processes.config.cjs" "$PKG_DIR/opt/flixer/api/"

# Nginx site template & maintenance page
cp "$ROOT/deploy/baremetal/nginx.conf" "$PKG_DIR/usr/share/flixer/nginx/flixer.conf"
cp "$ROOT/deploy/proxy/maintenance.html" "$PKG_DIR/usr/share/flixer/nginx/maintenance.html"

# Ensure /run/flixer-secrets persists across reboots
cat <<'EOF' >"$PKG_DIR/usr/lib/tmpfiles.d/flixer.conf"
d /run/flixer-secrets 0755 flixer flixer -
d /run/flixer-secrets/logger 0700 flixer flixer -
EOF

cat <<'EOF' >"$PKG_DIR/lib/systemd/system/flixer-secrets.service"
[Unit]
Description=Populate Flixer runtime secrets in /run/flixer-secrets
After=systemd-tmpfiles-setup.service
Before=flixer-logger.service flixer-api.service flixer-streamer.service flixer-indexer.service flixer-updater.service meilisearch.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'mkdir -p /run/flixer-secrets/logger && chown -R flixer:flixer /run/flixer-secrets && if [ -s /etc/flixer/app-secret ]; then cp /etc/flixer/app-secret /run/flixer-secrets/app-secret && chown flixer:flixer /run/flixer-secrets/app-secret && chmod 0640 /run/flixer-secrets/app-secret; fi && if [ -s /var/lib/flixer/logs/logger/tls.crt ]; then cp /var/lib/flixer/logs/logger/tls.crt /run/flixer-secrets/logger-ca.crt && chmod 0644 /run/flixer-secrets/logger-ca.crt; fi'

[Install]
WantedBy=multi-user.target
EOF

cat <<EOF >"$PKG_DIR/lib/systemd/system/flixer-api.service"
[Unit]
Description=Flixer Media Server API
After=network.target postgresql.service redis-server.service flixer-secrets.service flixer-logger.service
Wants=postgresql.service redis-server.service flixer-secrets.service flixer-logger.service

[Service]
Type=simple
User=flixer
Group=flixer
WorkingDirectory=/opt/flixer/api
Environment=PORT=8081
Environment=APP_VERSION=${VERSION}
EnvironmentFile=-/etc/flixer/flixer.env
ExecStart=/opt/flixer/node/bin/node /opt/flixer/api/dist/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

cat <<EOF >"$PKG_DIR/DEBIAN/control"
Package: flixer
Version: ${VERSION}
Section: video
Priority: optional
Architecture: ${ARCH}
Maintainer: Flixer Media <hello@flixer.dev>
Depends: flixer-web, flixer-streamer, flixer-indexer, flixer-logger, flixer-updater, ffmpeg, ca-certificates, postgresql-client, redis-server, nginx, cifs-utils, nfs-common, rclone, fuse3, yt-dlp
Description: Flixer self-hosted media server API and stack metapackage
 Flixer API server with bundled Node.js v${NODE_VERSION} runtime and systemd service.
EOF

cat <<'EOF' >"$PKG_DIR/DEBIAN/postinst"
#!/bin/sh
set -e
if ! getent group flixer >/dev/null 2>&1; then
    groupadd --system flixer
fi
if ! getent passwd flixer >/dev/null 2>&1; then
    useradd --system --gid flixer --home-dir /var/lib/flixer --shell /usr/sbin/nologin flixer
fi
if ! getent group 1000 >/dev/null 2>&1; then
    groupadd --gid 1000 node || true
fi
GID1000_GROUP="$(getent group 1000 | cut -d: -f1)"
if [ -n "$GID1000_GROUP" ]; then
    usermod -aG "$GID1000_GROUP" flixer || true
fi
systemd-tmpfiles --create /usr/lib/tmpfiles.d/flixer.conf || true
if [ -d /etc/sudoers.d ]; then
    printf 'Defaults:flixer env_keep += "PASSWD"\nflixer ALL=(root) NOPASSWD: /bin/mount, /usr/bin/mount, /bin/umount, /usr/bin/umount\n' > /etc/sudoers.d/flixer-mounts
    chmod 0440 /etc/sudoers.d/flixer-mounts
fi
systemctl daemon-reload || true
EOF
chmod 0755 "$PKG_DIR/DEBIAN/postinst"

mkdir -p "$OUT_DIR"
dpkg-deb --build --root-owner-group "$PKG_DIR" "$OUT_DIR/flixer_${VERSION}_${ARCH}.deb"
