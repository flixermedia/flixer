#!/usr/bin/env bash
# Flixer baremetal installer for Debian 12/13 and Ubuntu 22.04/24.04.
#
#   curl -fsSL https://apt.flixer.dev/install.sh | sudo bash
#   curl -fsSL https://apt.flixer.dev/install.sh | sudo bash -s -- --yes --with-ai
#
# Options:
#   --fresh            reset existing configuration/environment (requires --yes or prompt)
#   --update           update all Flixer packages via apt without overwriting configuration
#   --with-ai          install the optional flixer-ai package (default)
#   --no-ai            skip flixer-ai
#   --with-fetcher     install the default flixer-fetcher package (default)
#   --no-fetcher       skip flixer-fetcher
#   --port <port>      HTTP port for Nginx (default 80)
#   --data <path>      data folder (default /var/lib/flixer)
#   --media <path>     media folder (default /var/lib/flixer/media)
#   --apt-url <url>    apt repository base URL (default https://apt.flixer.dev)
#   --yes, -y          accept defaults, never prompt
#   --dry-run          print actions without making changes
#   --no-start         install and configure without starting systemd services
#   -h, --help         show this help
set -euo pipefail

APT_URL="${FLIXER_APT_URL:-https://apt.flixer.dev}"
DATA_PATH="${FLIXER_DATA_PATH:-/var/lib/flixer}"
MEDIA_PATH="${FLIXER_MEDIA_PATH:-/var/lib/flixer/media}"
HTTP_PORT="${FLIXER_HTTP_PORT:-80}"
WITH_AI=true
WITH_FETCHER=true
MODE=install
ASSUME_YES=false
DRY_RUN=false
START=true

if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; N=$'\033[0m'; else B=""; G=""; Y=""; R=""; N=""; fi
info() { printf '%s==>%s %s\n' "$B" "$N" "$*"; }
ok() { printf '%s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s!%s %s\n' "$Y" "$N" "$*" >&2; }
die() { printf '%s✗ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }

while [ $# -gt 0 ]; do
    case "$1" in
        --fresh) MODE=fresh; shift ;;
        --update) MODE=update; shift ;;
        --with-ai) WITH_AI=true; shift ;;
        --no-ai) WITH_AI=false; shift ;;
        --with-fetcher) WITH_FETCHER=true; shift ;;
        --no-fetcher) WITH_FETCHER=false; shift ;;
        --port) HTTP_PORT="${2:?}"; shift 2 ;;
        --data) DATA_PATH="${2:?}"; shift 2 ;;
        --media) MEDIA_PATH="${2:?}"; shift 2 ;;
        --apt-url) APT_URL="${2:?}"; shift 2 ;;
        --yes | -y) ASSUME_YES=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        --no-start) START=false; shift ;;
        -h | --help) sed -n '2,18p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "Unknown option: $1" ;;
    esac
done

run() {
    if $DRY_RUN; then printf '  [dry-run] %s\n' "$*"; else "$@"; fi
}

as_root() {
    if [ "$(id -u)" -eq 0 ]; then run "$@"; else run sudo "$@"; fi
}

if ! $DRY_RUN && [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || die "Run as root or install sudo."
fi

if [ -r /etc/os-release ]; then
    if ! grep -qiE '^ID(_LIKE)?=.*(debian|ubuntu)' /etc/os-release; then
        die "Unsupported OS: Debian or Ubuntu is required for baremetal installation."
    fi
fi

ARCH="$(dpkg --print-architecture 2>/dev/null || uname -m)"
case "$ARCH" in
    amd64 | x86_64) DEB_ARCH=amd64 ;;
    arm64 | aarch64) DEB_ARCH=arm64 ;;
    *) die "Unsupported architecture: $ARCH (supported: amd64, arm64)" ;;
esac

if [ "$MODE" = "update" ]; then
    info "Updating Flixer packages via apt"
    as_root apt-get update -qq
    PKGS=(flixer flixer-web flixer-streamer flixer-indexer flixer-logger flixer-updater)
    if dpkg -s flixer-ai >/dev/null 2>&1; then
        PKGS+=(flixer-ai)
    fi
    if dpkg -s flixer-fetcher >/dev/null 2>&1; then
        PKGS+=(flixer-fetcher)
    fi
    as_root env DEBIAN_FRONTEND=noninteractive apt-get -o Dpkg::Options::=--force-unsafe-io install -y --only-upgrade "${PKGS[@]}"
    ok "Flixer packages updated"
    exit 0
fi

if [ "$MODE" = "fresh" ] && [ -f /etc/flixer/flixer.env ] && ! $ASSUME_YES; then
    if [ -r /dev/tty ]; then
        read -r -p "Reset existing Flixer config in /etc/flixer? [y/N]: " reply </dev/tty || true
        case "${reply:-n}" in y | Y | yes | YES) ;; *) die "Reset not confirmed." ;; esac
    else
        die "Reset not confirmed (pass --yes with --fresh)."
    fi
fi

info "Configuring Flixer apt repository ($APT_URL, $DEB_ARCH)"
as_root apt-get update -qq
as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg lsb-release openssl postgresql redis-server nginx

KEYRING="/usr/share/keyrings/flixer-archive-keyring.gpg"
if ! $DRY_RUN; then
    tmp_gpg="$(mktemp)"
    curl -fsSL "$APT_URL/flixer-archive-keyring.gpg" -o "$tmp_gpg"
    as_root mv "$tmp_gpg" "$KEYRING"
    as_root chmod 0644 "$KEYRING"
    printf 'deb [arch=%s signed-by=%s] %s stable main\n' "$DEB_ARCH" "$KEYRING" "$APT_URL" \
        | as_root tee /etc/apt/sources.list.d/flixer.list >/dev/null
else
    run curl -fsSL "$APT_URL/flixer-archive-keyring.gpg" -o "$KEYRING"
fi

info "Installing Flixer packages"
as_root apt-get update -qq
INSTALL_PKGS=(flixer flixer-web flixer-streamer flixer-indexer flixer-logger flixer-updater)
if $WITH_AI; then
    INSTALL_PKGS+=(flixer-ai)
fi
if $WITH_FETCHER; then
    INSTALL_PKGS+=(flixer-fetcher)
fi
as_root env DEBIAN_FRONTEND=noninteractive apt-get -o Dpkg::Options::=--force-unsafe-io install -y "${INSTALL_PKGS[@]}"

info "Initializing Flixer directories and secrets"
as_root mkdir -p \
    "$DATA_PATH/advertisements" "$DATA_PATH/avatars" "$DATA_PATH/config" \
    "$DATA_PATH/cache/images" "$DATA_PATH/cache/people" "$DATA_PATH/cache/theme" \
    "$DATA_PATH/cache/subtitles" "$DATA_PATH/cache/trickplay" "$DATA_PATH/cache/trailers" \
    "$DATA_PATH/mounts" "$DATA_PATH/backups" "$DATA_PATH/plugins" \
    "$DATA_PATH/mail" "$DATA_PATH/emails" "$DATA_PATH/app-logs" \
    "$DATA_PATH/logs/logger" "$DATA_PATH/ai/models" "$DATA_PATH/nginx" \
    "$DATA_PATH/updater-state" "$DATA_PATH/meilisearch" /etc/flixer /run/flixer-secrets /run/flixer-secrets/logger
[ -d "$MEDIA_PATH" ] || as_root mkdir -p "$MEDIA_PATH"

if id flixer >/dev/null 2>&1; then
    if ! getent group 1000 >/dev/null 2>&1; then
        as_root groupadd --gid 1000 node || true
    fi
    if ! $DRY_RUN; then
        GID1000_GROUP="$(getent group 1000 | cut -d: -f1 || true)"
        if [ -n "$GID1000_GROUP" ]; then
            as_root usermod -aG "$GID1000_GROUP" flixer || true
        fi
    fi
    for gpu_grp in video render; do
        if getent group "$gpu_grp" >/dev/null 2>&1; then
            as_root usermod -aG "$gpu_grp" flixer || true
        fi
    done
    if [ -d /dev/dri ]; then
        info "Detected /dev/dri; installing VA-API / Quick Sync transcoding drivers"
        as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends vainfo mesa-va-drivers || true
        if [ "$DEB_ARCH" = "amd64" ]; then
            as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends intel-media-va-driver || true
        fi
    fi
    if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
        ok "NVIDIA GPU detected (NVENC available in Admin > Transcoding)"
    elif ls /dev/dri/renderD* >/dev/null 2>&1; then
        ok "Render device detected (VA-API / Quick Sync available in Admin > Transcoding)"
    fi
    as_root chown flixer:flixer "$DATA_PATH" "$DATA_PATH/mounts"
    as_root chown -R flixer:flixer \
        "$DATA_PATH/advertisements" "$DATA_PATH/avatars" "$DATA_PATH/config" \
        "$DATA_PATH/cache" "$DATA_PATH/backups" "$DATA_PATH/plugins" \
        "$DATA_PATH/mail" "$DATA_PATH/emails" "$DATA_PATH/app-logs" \
        "$DATA_PATH/logs" "$DATA_PATH/ai" "$DATA_PATH/nginx" \
        "$DATA_PATH/updater-state" "$DATA_PATH/meilisearch" /run/flixer-secrets
fi
as_root chmod 0700 "$DATA_PATH/logs/logger"

if [ ! -s /etc/flixer/app-secret ]; then
    if ! $DRY_RUN; then
        printf '%s' "$(openssl rand -hex 32)" | as_root tee /etc/flixer/app-secret >/dev/null
        as_root chmod 0640 /etc/flixer/app-secret
        if id flixer >/dev/null 2>&1; then
            as_root chown root:flixer /etc/flixer/app-secret
        fi
    else
        run openssl rand -hex 32
    fi
fi

if ! $DRY_RUN; then
    APP_SECRET_VAL="$(tr -d '\r\n' < /etc/flixer/app-secret)"
    printf '%s' "$APP_SECRET_VAL" | as_root tee /etc/flixer/app-secret >/dev/null
    as_root chmod 0640 /etc/flixer/app-secret
    if id flixer >/dev/null 2>&1; then
        as_root chown root:flixer /etc/flixer/app-secret
    fi
    as_root cp /etc/flixer/app-secret /run/flixer-secrets/app-secret
    as_root chmod 0640 /run/flixer-secrets/app-secret
    if id flixer >/dev/null 2>&1; then
        as_root chown flixer:flixer /run/flixer-secrets/app-secret
    fi
fi

if [ ! -s "$DATA_PATH/logs/logger/tls.crt" ]; then
    if ! $DRY_RUN; then
        as_root openssl req -x509 -newkey rsa:2048 -nodes \
            -keyout "$DATA_PATH/logs/logger/tls.key" \
            -out "$DATA_PATH/logs/logger/tls.crt" \
            -days 3650 -subj "/CN=127.0.0.1" \
            -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" >/dev/null 2>&1
        as_root chmod 0644 "$DATA_PATH/logs/logger/tls.crt"
        as_root chmod 0600 "$DATA_PATH/logs/logger/tls.key"
        if id flixer >/dev/null 2>&1; then
            as_root chown flixer:flixer "$DATA_PATH/logs/logger/tls.crt" "$DATA_PATH/logs/logger/tls.key"
        fi
    else
        run openssl req -x509 -newkey rsa:2048 -nodes -out "$DATA_PATH/logs/logger/tls.crt"
    fi
fi

if [ -f "$DATA_PATH/logs/logger/tls.crt" ]; then
    as_root cp "$DATA_PATH/logs/logger/tls.crt" /run/flixer-secrets/logger-ca.crt
    as_root chmod 0644 /run/flixer-secrets/logger-ca.crt
fi

info "Configuring PostgreSQL database"
if ! $DRY_RUN && command -v pg_lsclusters >/dev/null 2>&1; then
    PG_VER="$(pg_lsclusters -h 2>/dev/null | awk 'NR==1 {print $1}')"
    if [ -n "$PG_VER" ] && [ ! -f "$DATA_PATH/database/PG_VERSION" ]; then
        as_root systemctl stop postgresql || true
        as_root mkdir -p "$DATA_PATH/database"
        if [ -f "/var/lib/postgresql/$PG_VER/main/PG_VERSION" ]; then
            as_root cp -a "/var/lib/postgresql/$PG_VER/main/." "$DATA_PATH/database/"
            as_root rm -rf "/var/lib/postgresql/$PG_VER/main"
        else
            as_root chown postgres:postgres "$DATA_PATH/database"
            as_root su - postgres -c "/usr/lib/postgresql/$PG_VER/bin/initdb -D '$DATA_PATH/database'"
        fi
        as_root chown -R postgres:postgres "$DATA_PATH/database"
        as_root chmod 0700 "$DATA_PATH/database"
        as_root mkdir -p "/etc/postgresql/$PG_VER/main/conf.d"
        printf "data_directory = '%s/database'\n" "$DATA_PATH" | as_root tee "/etc/postgresql/$PG_VER/main/conf.d/99-flixer-data-dir.conf" >/dev/null
    fi
fi
as_root systemctl enable --now postgresql
if command -v psql >/dev/null 2>&1 && ! $DRY_RUN; then
    su - postgres -c "psql -tc \"SELECT 1 FROM pg_roles WHERE rolname='flixer'\" | grep -q 1 || psql -c \"CREATE USER flixer WITH SUPERUSER PASSWORD 'flixer';\""
    su - postgres -c "psql -c \"ALTER USER flixer WITH SUPERUSER;\""
    su - postgres -c "psql -tc \"SELECT 1 FROM pg_database WHERE datname='flixer'\" | grep -q 1 || psql -c \"CREATE DATABASE flixer OWNER flixer;\""
else
    run psql -c "CREATE DATABASE flixer OWNER flixer;"
fi

if [ ! -f /etc/flixer/flixer.env ] || [ "$MODE" = "fresh" ]; then
    info "Writing /etc/flixer/flixer.env"
    if ! $DRY_RUN; then
        cat <<EOF | as_root tee /etc/flixer/flixer.env >/dev/null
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
WEB_INTERNAL_URL=http://127.0.0.1:$HTTP_PORT
FLIXER_URL=http://127.0.0.1:8081
SMB_MOUNT_SUDO=true
EOF
        as_root chmod 0640 /etc/flixer/flixer.env
    fi
fi

if [ -d /etc/sudoers.d ] && ! $DRY_RUN; then
    printf 'Defaults:flixer env_keep += "PASSWD"\nflixer ALL=(root) NOPASSWD: /bin/mount, /usr/bin/mount, /bin/umount, /usr/bin/umount\n' \
        | as_root tee /etc/sudoers.d/flixer-mounts >/dev/null
    as_root chmod 0440 /etc/sudoers.d/flixer-mounts
fi

if ! $DRY_RUN; then
    if [ -x /opt/flixer/node/bin/node ] && [ ! -e /usr/local/bin/node ]; then
        as_root ln -sf /opt/flixer/node/bin/node /usr/local/bin/node
    fi
    if curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /tmp/yt-dlp.new 2>/dev/null; then
        as_root install -m 0755 /tmp/yt-dlp.new /usr/local/bin/yt-dlp
        rm -f /tmp/yt-dlp.new
    fi
fi

info "Configuring Nginx"
NGINX_SITE_SRC="/usr/share/flixer/nginx/flixer.conf"
if [ -f "$NGINX_SITE_SRC" ] && ! $DRY_RUN; then
    as_root cp "$NGINX_SITE_SRC" /etc/nginx/sites-available/flixer.conf
    if [ "$HTTP_PORT" != "80" ]; then
        as_root sed -i "s/listen 80 default_server;/listen ${HTTP_PORT} default_server;/g; s/listen \[::\]:80 default_server;/listen [::]:${HTTP_PORT} default_server;/g" /etc/nginx/sites-available/flixer.conf
    fi
    as_root ln -sf /etc/nginx/sites-available/flixer.conf /etc/nginx/sites-enabled/flixer.conf
    as_root rm -f /etc/nginx/sites-enabled/default
    as_root nginx -t
    if systemctl is-active --quiet nginx; then
        as_root systemctl reload nginx
    else
        as_root systemctl enable --now nginx
    fi
else
    run nginx -t
fi

info "Installing Meilisearch"
MEILI_VER="v1.12.8"
MEILI_ARCH="amd64"
if [ "$DEB_ARCH" = "arm64" ]; then
    MEILI_ARCH="aarch64"
fi
if [ ! -x /usr/local/bin/meilisearch ]; then
    if ! $DRY_RUN; then
        tmp_meili="$(mktemp)"
        curl -fsSL "https://github.com/meilisearch/meilisearch/releases/download/${MEILI_VER}/meilisearch-linux-${MEILI_ARCH}" -o "$tmp_meili"
        as_root mv "$tmp_meili" /usr/local/bin/meilisearch
        as_root chmod 0755 /usr/local/bin/meilisearch
    else
        run curl -fsSL "https://github.com/meilisearch/meilisearch/releases/download/${MEILI_VER}/meilisearch-linux-${MEILI_ARCH}" -o /usr/local/bin/meilisearch
    fi
fi
if ! $DRY_RUN; then
    cat <<EOF | as_root tee /etc/systemd/system/meilisearch.service >/dev/null
[Unit]
Description=Meilisearch
After=network.target flixer-secrets.service
Wants=flixer-secrets.service

[Service]
Type=simple
ExecStart=/bin/sh -c 'export MEILI_MASTER_KEY="\$(cat /run/flixer-secrets/app-secret)"; exec /usr/local/bin/meilisearch --db-path $DATA_PATH/meilisearch --env production --no-analytics'
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
fi

if $START; then
    if ! $DRY_RUN; then
        as_root mkdir -p /etc/systemd/system/flixer-api.service.d
        printf '[Service]\nEnvironment=PORT=8081\n' | as_root tee /etc/systemd/system/flixer-api.service.d/port.conf >/dev/null
        if [ ! -f /lib/systemd/system/flixer-secrets.service ] && [ ! -f /etc/systemd/system/flixer-secrets.service ]; then
            cat <<'EOF' | as_root tee /etc/systemd/system/flixer-secrets.service >/dev/null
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
    fi
    info "Enabling and starting Flixer systemd services"
    SERVICES=(redis-server)
    if [ -f /lib/systemd/system/flixer-secrets.service ] || [ -f /etc/systemd/system/flixer-secrets.service ]; then
        SERVICES+=(flixer-secrets)
    fi
    SERVICES+=(meilisearch flixer-logger flixer-api flixer-streamer flixer-indexer flixer-updater)
    if $WITH_AI; then
        SERVICES+=(flixer-ai)
    fi
    if $WITH_FETCHER; then
        SERVICES+=(flixer-fetcher)
    fi
    as_root systemctl daemon-reload
    as_root systemctl enable "${SERVICES[@]}"
    as_root systemctl restart "${SERVICES[@]}"
    ok "Flixer is running on http://localhost:${HTTP_PORT}"
else
    ok "Flixer installed (--no-start); start services with: systemctl start flixer-secrets meilisearch flixer-logger flixer-api flixer-streamer flixer-indexer flixer-updater"
fi
