#!/usr/bin/env bash

# Copyright (c) 2021-2026 community-scripts ORG
# Author: Flixer Media
# License: MIT | https://github.com/community-scripts/ProxmoxVE/raw/main/LICENSE
# Source: https://github.com/flixermedia/flixer

source /dev/stdin <<<"$FUNCTIONS_FILE_PATH"
color
verb_ip6
catch_errors
setting_up_container
network_check
update_os

msg_info "Installing Dependencies"
$STD apt-get install -y \
  ca-certificates \
  curl \
  gnupg \
  lsb-release \
  openssl \
  postgresql \
  redis-server \
  nginx \
  sudo
msg_ok "Installed Dependencies"

msg_info "Installing Meilisearch"
MEILI_VER="v1.12.8"
ARCH="$(dpkg --print-architecture)"
case "$ARCH" in
  amd64) MEILI_ARCH="amd64" ;;
  arm64) MEILI_ARCH="aarch64" ;;
  *) msg_error "Unsupported architecture: $ARCH"; exit 1 ;;
esac
curl -fsSL "https://github.com/meilisearch/meilisearch/releases/download/${MEILI_VER}/meilisearch-linux-${MEILI_ARCH}" -o /usr/local/bin/meilisearch
chmod +x /usr/local/bin/meilisearch
cat <<'EOF' >/etc/systemd/system/meilisearch.service
[Unit]
Description=Meilisearch
After=network.target

[Service]
Type=simple
ExecStart=/bin/sh -c 'export MEILI_MASTER_KEY="$(cat /run/flixer-secrets/app-secret)"; exec /usr/local/bin/meilisearch --db-path /var/lib/flixer/meilisearch --env production --no-analytics'
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
msg_ok "Installed Meilisearch"

msg_info "Configuring Flixer APT Repository"
APT_URL="${FLIXER_APT_URL:-https://apt.flixer.dev}"
curl -fsSL "${APT_URL}/flixer-archive-keyring.gpg" -o /usr/share/keyrings/flixer-archive-keyring.gpg
chmod 0644 /usr/share/keyrings/flixer-archive-keyring.gpg
echo "deb [arch=${ARCH} signed-by=/usr/share/keyrings/flixer-archive-keyring.gpg] ${APT_URL} stable main" >/etc/apt/sources.list.d/flixer.list
$STD apt-get update
msg_ok "Configured Flixer APT Repository"

EXTRA_PKGS=()
if [ "${FLIXER_WITH_AI:-true}" = "true" ]; then
  EXTRA_PKGS+=(flixer-ai)
fi
if [ "${FLIXER_WITH_FETCHER:-true}" = "true" ]; then
  EXTRA_PKGS+=(flixer-fetcher)
fi

msg_info "Installing Flixer Packages"
$STD apt-get -o Dpkg::Options::=--force-unsafe-io install -y flixer flixer-web flixer-streamer flixer-indexer flixer-logger flixer-updater "${EXTRA_PKGS[@]}"
msg_ok "Installed Flixer Packages"

msg_info "Configuring Flixer"
DATA_PATH="/var/lib/flixer"
MEDIA_PATH="/media"
mkdir -p \
  "$DATA_PATH/advertisements" "$DATA_PATH/avatars" "$DATA_PATH/config" \
  "$DATA_PATH/cache/images" "$DATA_PATH/cache/people" "$DATA_PATH/cache/theme" \
  "$DATA_PATH/cache/subtitles" "$DATA_PATH/cache/trickplay" "$DATA_PATH/cache/trailers" \
  "$DATA_PATH/mounts" "$DATA_PATH/backups" "$DATA_PATH/plugins" \
  "$DATA_PATH/mail" "$DATA_PATH/emails" "$DATA_PATH/app-logs" \
  "$DATA_PATH/logs/logger" "$DATA_PATH/ai/models" "$DATA_PATH/nginx" \
  "$DATA_PATH/updater-state" "$DATA_PATH/meilisearch" \
  /etc/flixer /run/flixer-secrets /run/flixer-secrets/logger
[ -d "$MEDIA_PATH" ] || mkdir -p "$MEDIA_PATH"

if ! getent group 1000 >/dev/null 2>&1; then
  groupadd --gid 1000 node || true
fi
GID1000_GROUP="$(getent group 1000 | cut -d: -f1 || true)"
if [ -n "$GID1000_GROUP" ]; then
  usermod -aG "$GID1000_GROUP" flixer || true
fi
for gpu_grp in video render; do
  if getent group "$gpu_grp" >/dev/null 2>&1; then
    usermod -aG "$gpu_grp" flixer || true
  fi
done
if [ -d /dev/dri ]; then
  msg_info "Installing GPU / VA-API transcoding drivers"
  $STD apt-get install -y --no-install-recommends vainfo mesa-va-drivers || true
  if [ "$ARCH" = "amd64" ]; then
    $STD apt-get install -y --no-install-recommends intel-media-va-driver || true
  fi
  msg_ok "Configured GPU transcoding drivers"
fi

chown flixer:flixer "$DATA_PATH" "$DATA_PATH/mounts"
chown -R flixer:flixer \
  "$DATA_PATH/advertisements" "$DATA_PATH/avatars" "$DATA_PATH/config" \
  "$DATA_PATH/cache" "$DATA_PATH/backups" "$DATA_PATH/plugins" \
  "$DATA_PATH/mail" "$DATA_PATH/emails" "$DATA_PATH/app-logs" \
  "$DATA_PATH/logs" "$DATA_PATH/ai" "$DATA_PATH/nginx" \
  "$DATA_PATH/updater-state" "$DATA_PATH/meilisearch" /run/flixer-secrets
chmod 0700 "$DATA_PATH/logs/logger"
APP_SECRET_VAL="$(openssl rand -hex 32)"
printf '%s' "$APP_SECRET_VAL" >/etc/flixer/app-secret
chmod 0640 /etc/flixer/app-secret
chown root:flixer /etc/flixer/app-secret
cp /etc/flixer/app-secret /run/flixer-secrets/app-secret
chown flixer:flixer /run/flixer-secrets/app-secret

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$DATA_PATH/logs/logger/tls.key" \
  -out "$DATA_PATH/logs/logger/tls.crt" \
  -days 3650 -subj "/CN=127.0.0.1" \
  -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" >/dev/null 2>&1
chmod 0644 "$DATA_PATH/logs/logger/tls.crt"
chmod 0600 "$DATA_PATH/logs/logger/tls.key"
chown flixer:flixer "$DATA_PATH/logs/logger/tls.crt" "$DATA_PATH/logs/logger/tls.key"
cp "$DATA_PATH/logs/logger/tls.crt" /run/flixer-secrets/logger-ca.crt
chmod 0644 /run/flixer-secrets/logger-ca.crt

PG_VER="$(pg_lsclusters -h 2>/dev/null | awk 'NR==1 {print $1}')"
if [ -n "$PG_VER" ] && [ ! -f "$DATA_PATH/database/PG_VERSION" ]; then
  systemctl stop postgresql || true
  mkdir -p "$DATA_PATH/database"
  if [ -f "/var/lib/postgresql/$PG_VER/main/PG_VERSION" ]; then
    cp -a "/var/lib/postgresql/$PG_VER/main/." "$DATA_PATH/database/"
    rm -rf "/var/lib/postgresql/$PG_VER/main"
  else
    chown postgres:postgres "$DATA_PATH/database"
    su - postgres -c "/usr/lib/postgresql/$PG_VER/bin/initdb -D '$DATA_PATH/database'"
  fi
  chown -R postgres:postgres "$DATA_PATH/database"
  chmod 0700 "$DATA_PATH/database"
  mkdir -p "/etc/postgresql/$PG_VER/main/conf.d"
  printf "data_directory = '%s/database'\n" "$DATA_PATH" >"/etc/postgresql/$PG_VER/main/conf.d/99-flixer-data-dir.conf"
  systemctl start postgresql
fi

su - postgres -c "psql -tc \"SELECT 1 FROM pg_roles WHERE rolname='flixer'\" | grep -q 1 || psql -c \"CREATE USER flixer WITH SUPERUSER PASSWORD 'flixer';\""
su - postgres -c "psql -c \"ALTER USER flixer WITH SUPERUSER;\""
su - postgres -c "psql -tc \"SELECT 1 FROM pg_database WHERE datname='flixer'\" | grep -q 1 || psql -c \"CREATE DATABASE flixer OWNER flixer;\""

cat <<EOF >/etc/flixer/flixer.env
NODE_ENV=production
DATA_PATH=$DATA_PATH
STREAM_MEDIA_ROOT=$MEDIA_PATH
DATABASE_URL=postgres://flixer:flixer@127.0.0.1:5432/flixer
REDIS_URL=redis://127.0.0.1:6379
MEILISEARCH_URL=http://127.0.0.1:7700
APP_SECRET=$APP_SECRET_VAL
APP_SECRET_FILE=/run/flixer-secrets/app-secret
FLIXER_LOGGER_CONTROL_SOCKET=/run/flixer-secrets/logger-control.sock
FLIXER_LOGGER_LOCAL_OWNER_FILE=/var/lib/flixer/logs/logger/owner
FLIXER_LOGGER_LOCAL_ENDPOINT=https://127.0.0.1:8098
FLIXER_LOGGER_CA_FILE=/run/flixer-secrets/logger-ca.crt
NODE_EXTRA_CA_CERTS=/run/flixer-secrets/logger-ca.crt
STREAMER_INTERNAL_URL=http://127.0.0.1:8091
INDEXER_URL=http://127.0.0.1:8092
UPDATER_URL=http://127.0.0.1:8093
UPDATER_MODE=systemd
FLIXER_AI_URL=http://127.0.0.1:8094
FLIXER_FETCHER_URL=http://127.0.0.1:8099
WEB_INTERNAL_URL=http://127.0.0.1
FLIXER_URL=http://127.0.0.1:8081
SMB_MOUNT_SUDO=true
EOF
chmod 0640 /etc/flixer/flixer.env

if [ -d /etc/sudoers.d ]; then
  printf 'Defaults:flixer env_keep += "PASSWD"\nflixer ALL=(root) NOPASSWD: /bin/mount, /usr/bin/mount, /bin/umount, /usr/bin/umount\n' >/etc/sudoers.d/flixer-mounts
  chmod 0440 /etc/sudoers.d/flixer-mounts
fi

if [ -x /opt/flixer/node/bin/node ] && [ ! -e /usr/local/bin/node ]; then
  ln -sf /opt/flixer/node/bin/node /usr/local/bin/node
fi
if curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp; then
  chmod +x /usr/local/bin/yt-dlp
fi

cp /usr/share/flixer/nginx/flixer.conf /etc/nginx/sites-available/flixer.conf
ln -sf /etc/nginx/sites-available/flixer.conf /etc/nginx/sites-enabled/flixer.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

mkdir -p /etc/systemd/system/flixer-api.service.d
printf '[Service]\nEnvironment=PORT=8081\n' >/etc/systemd/system/flixer-api.service.d/port.conf
if [ ! -f /lib/systemd/system/flixer-secrets.service ] && [ ! -f /etc/systemd/system/flixer-secrets.service ]; then
  cat <<'EOF' >/etc/systemd/system/flixer-secrets.service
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
fi

systemctl daemon-reload
systemctl enable -q --now flixer-secrets meilisearch flixer-logger flixer-api flixer-streamer flixer-indexer flixer-updater
if [ "${FLIXER_WITH_AI:-true}" = "true" ]; then
  systemctl enable -q --now flixer-ai
fi
if [ "${FLIXER_WITH_FETCHER:-true}" = "true" ]; then
  systemctl enable -q --now flixer-fetcher
fi
msg_ok "Configured Flixer"

motd_ssh
customize

msg_info "Cleaning up"
$STD apt-get -y autoremove
$STD apt-get -y autoclean
msg_ok "Cleaned"
