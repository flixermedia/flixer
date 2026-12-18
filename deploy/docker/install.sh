#!/usr/bin/env bash
# Flixer installer for macOS and Debian/Ubuntu Linux.
#
#   curl -fsSL https://raw.githubusercontent.com/flixermedia/flixer/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/flixermedia/flixer/main/install.sh | bash -s -- --yes --dir ~/flixer
#
# Options:
#   --fresh            install fresh; existing data is moved to a backup after confirmation
#   --update           update an existing installation without changing its configuration
#   --confirm-reset    explicitly authorize a fresh reset without an interactive prompt
#   --dir <path>       install directory (default ~/flixer)
#   --data <path>      data folder (default <dir>/data)
#   --media <path>     media folder (default <dir>/media)
#   --port <port>      HTTP port (default 8080)
#   --version <tag>    pin the Flixer image version (default latest)
#   --ref <git ref>    repo ref to download compose files from (default main)
#   --ai / --no-ai     enable or disable AI (default enabled)
#   --gpu <mode>       hardware transcoding passthrough: auto, vaapi, nvidia, or none (default auto)
#   --smb              set up an SMB share (host, share, user and password are asked for)
#   --smb-host/--smb-share/--smb-user/--smb-pass <value>   SMB details (implies --smb)
#   --install-docker   install Docker if it is missing without asking
#   --yes              accept all defaults, never prompt
#   --dry-run          print what would happen without changing anything
#   --no-start         write install files or pull updates without starting the stack
set -euo pipefail

REPO_RAW="https://raw.githubusercontent.com/flixermedia/flixer"
REF="${FLIXER_REF:-main}"
INSTALL_DIR="${FLIXER_DIR:-$HOME/flixer}"
DATA_DIR="${FLIXER_DATA_PATH:-}"
MEDIA_PATH="${FLIXER_MEDIA_PATH:-}"
HTTP_PORT="${FLIXER_HTTP_PORT:-8080}"
HTTP_PORT_CHOSEN=false
[ -z "${FLIXER_HTTP_PORT+x}" ] || HTTP_PORT_CHOSEN=true
FLIXER_VERSION_PIN="${FLIXER_VERSION:-}"
SMB_HOST="${SMB_HOST:-}"
SMB_SHARE="${SMB_SHARE:-}"
SMB_USERNAME="${SMB_USERNAME:-}"
SMB_PASSWORD="${SMB_PASSWORD:-}"
USE_SMB=false
ASSUME_YES=false
DRY_RUN=false
START=true
INSTALL_DOCKER=false
ENABLE_AI=true
AI_EXPLICIT=false
GPU_MODE="${FLIXER_GPU_MODE:-auto}"
MODE=auto
INSTALL_OPTIONS=false
CONFIRM_RESET=false
RESET_EXISTING=false
RESET_PROJECT=""
RESET_COMPOSE_FILE=""

if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; N=$'\033[0m'; else B=""; G=""; Y=""; R=""; N=""; fi
info() { printf '%s==>%s %s\n' "$B" "$N" "$*"; }
ok() { printf '%s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s!%s %s\n' "$Y" "$N" "$*" >&2; }
die() { printf '%s✗ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }

while [ $# -gt 0 ]; do
    case "$1" in
        --fresh) [ "$MODE" != update ] || die "Choose either --fresh or --update."; MODE=fresh; shift ;;
        --update) [ "$MODE" != fresh ] || die "Choose either --fresh or --update."; MODE=update; shift ;;
        --confirm-reset) CONFIRM_RESET=true; shift ;;
        --dir) INSTALL_DIR="${2:?}"; shift 2 ;;
        --data) DATA_DIR="${2:?}"; INSTALL_OPTIONS=true; shift 2 ;;
        --media) MEDIA_PATH="${2:?}"; INSTALL_OPTIONS=true; shift 2 ;;
        --port) HTTP_PORT="${2:?}"; HTTP_PORT_CHOSEN=true; INSTALL_OPTIONS=true; shift 2 ;;
        --version) FLIXER_VERSION_PIN="${2:?}"; INSTALL_OPTIONS=true; shift 2 ;;
        --ref) REF="${2:?}"; shift 2 ;;
        --ai) ENABLE_AI=true; AI_EXPLICIT=true; INSTALL_OPTIONS=true; shift ;;
        --no-ai) ENABLE_AI=false; AI_EXPLICIT=true; INSTALL_OPTIONS=true; shift ;;
        --gpu) GPU_MODE="${2:?}"; INSTALL_OPTIONS=true; shift 2 ;;
        --smb) USE_SMB=true; INSTALL_OPTIONS=true; shift ;;
        --smb-host) SMB_HOST="${2:?}"; USE_SMB=true; INSTALL_OPTIONS=true; shift 2 ;;
        --smb-share) SMB_SHARE="${2:?}"; USE_SMB=true; INSTALL_OPTIONS=true; shift 2 ;;
        --smb-user) SMB_USERNAME="${2:?}"; USE_SMB=true; INSTALL_OPTIONS=true; shift 2 ;;
        --smb-pass) SMB_PASSWORD="${2:?}"; USE_SMB=true; INSTALL_OPTIONS=true; shift 2 ;;
        --install-docker) INSTALL_DOCKER=true; shift ;;
        --yes | -y) ASSUME_YES=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        --no-start) START=false; shift ;;
        -h | --help) sed -n '2,27p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) die "Unknown option: $1" ;;
    esac
done

# Prompts read from the terminal so the script still works when piped from curl.
CAN_PROMPT=false
if ! $ASSUME_YES && [ -r /dev/tty ] && { : </dev/tty; } 2>/dev/null; then CAN_PROMPT=true; fi

ask() { # ask <prompt> <default> -> echoes the answer
    local reply=""
    if $CAN_PROMPT; then
        read -r -p "$1 [$2]: " reply </dev/tty || true
    fi
    printf '%s' "${reply:-$2}"
}
confirm() { # confirm <prompt> <default y|n>
    local def="$2" reply=""
    if $CAN_PROMPT; then
        read -r -p "$1 [$([ "$def" = y ] && echo Y/n || echo y/N)]: " reply </dev/tty || true
    fi
    reply="${reply:-$def}"
    case "$reply" in y | Y | yes | YES) return 0 ;; *) return 1 ;; esac
}
run() {
    if $DRY_RUN; then printf '  [dry-run] %s\n' "$*"; else "$@"; fi
}
as_root() {
    if [ "$(id -u)" -eq 0 ]; then run "$@"; else run sudo "$@"; fi
}
# shellcheck disable=SC2088 # the tilde is matched literally on purpose
expand() { case "$1" in "~") printf '%s' "$HOME" ;; "~/"*) printf '%s' "$HOME/${1#\~/}" ;; *) printf '%s' "$1" ;; esac; }

OS="$(uname -s)"
case "$OS" in
    Darwin) PLATFORM=mac ;;
    Linux)
        if [ -r /etc/os-release ] && grep -qiE '^ID(_LIKE)?=.*(debian|ubuntu)' /etc/os-release; then
            PLATFORM=debian
        else
            PLATFORM=linux
            warn "Only Debian/Ubuntu is officially supported; automatic Docker install is disabled on this distro."
        fi
        ;;
    *) die "Unsupported OS: $OS. Flixer's installer supports macOS and Linux." ;;
esac

command -v curl >/dev/null 2>&1 || die "curl is required."

printf '\n%sFlixer installer%s (%s)\n\n' "$B" "$N" "$PLATFORM"

# --- Docker -----------------------------------------------------------------
have_compose() { docker compose version >/dev/null 2>&1; }

install_docker() {
    case "$PLATFORM" in
        mac)
            if command -v brew >/dev/null 2>&1; then
                info "Installing Docker Desktop with Homebrew"
                run brew install --cask docker
                info "Starting Docker Desktop"
                run open -a Docker
            else
                die "Homebrew is not installed. Install Docker Desktop from https://www.docker.com/products/docker-desktop/ (or install Homebrew from https://brew.sh) and re-run this script."
            fi
            ;;
        debian)
            info "Installing Docker Engine with the official convenience script"
            if $DRY_RUN; then
                echo "  [dry-run] curl -fsSL https://get.docker.com | sh"
            else
                curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
                as_root sh /tmp/get-docker.sh
                rm -f /tmp/get-docker.sh
            fi
            as_root systemctl enable --now docker
            if [ "$(id -u)" -ne 0 ]; then as_root usermod -aG docker "$USER"; fi
            ;;
        *) die "Install Docker manually: https://docs.docker.com/engine/install/" ;;
    esac
}

wait_for_docker() {
    for _ in $(seq 1 60); do
        docker info >/dev/null 2>&1 && return 0
        sleep 2
    done
    return 1
}

DOCKER=(docker)
if command -v docker >/dev/null 2>&1 && have_compose; then
    ok "Docker and Compose found"
else
    warn "Docker with the Compose plugin was not found."
    if $INSTALL_DOCKER || confirm "Install Docker now?" "$($ASSUME_YES && echo y || echo n)"; then
        install_docker
    else
        die "Docker is required. Install it and re-run this script."
    fi
fi

if ! $DRY_RUN; then
    if ! docker info >/dev/null 2>&1; then
        if [ "$PLATFORM" = mac ]; then
            info "Waiting for Docker Desktop to start (accept any prompts it shows)"
            wait_for_docker || die "Docker is not running. Start Docker Desktop and re-run."
        elif sudo -n true 2>/dev/null || [ "$(id -u)" -eq 0 ]; then
            # Group membership from a fresh install only applies to new shells.
            DOCKER=(sudo docker)
            "${DOCKER[@]}" info >/dev/null 2>&1 || die "Cannot reach the Docker daemon."
        else
            die "Cannot reach the Docker daemon. Start it, or log out and in again if Docker was just installed."
        fi
    fi
fi

# --- Configuration ----------------------------------------------------------
INSTALL_DIR="$(expand "$INSTALL_DIR")"
$CAN_PROMPT && INSTALL_DIR="$(expand "$(ask "Install directory" "$INSTALL_DIR")")"
if [ "$MODE" = auto ]; then
    if [ -e "$INSTALL_DIR/.env" ] || [ -e "$INSTALL_DIR/docker-compose.yml" ]; then default_mode=update; else default_mode=fresh; fi
    MODE="$(ask "Install fresh or update an existing installation (fresh/update)" "$default_mode")"
fi
case "$MODE" in fresh | update) ;; *) die "Choose fresh or update." ;; esac
if [ "$MODE" = update ]; then
    [ -f "$INSTALL_DIR/.env" ] && [ -f "$INSTALL_DIR/docker-compose.yml" ] || die "Update requires an existing .env and docker-compose.yml in $INSTALL_DIR."
    ! $INSTALL_OPTIONS || die "Install configuration options cannot be used with an update; existing settings are preserved."
    info "Updating the existing installation in $INSTALL_DIR (configuration and pinned image versions are preserved)"
    if $DRY_RUN; then
        echo "  [dry-run] pull configured images"
        $START && echo "  [dry-run] recreate running services"
        exit 0
    fi
    cd "$INSTALL_DIR"
    data_dir=$("${DOCKER[@]}" compose config --environment | sed -n 's/^DATA_DIR=//p')
    [ -n "$data_dir" ] || die "DATA_DIR is not configured."
    COMPOSE=("${DOCKER[@]}" compose)
    if [ -f "$data_dir/updater-state/versions.env" ]; then
        COMPOSE+=(--env-file .env --env-file "$data_dir/updater-state/versions.env")
    fi
    warn "This update does not back up the database or change pinned versions; use Admin > Updates for version selection and rollback."
    "${COMPOSE[@]}" pull
    if $START; then "${COMPOSE[@]}" up -d; ok "Update applied."; else ok "Images pulled; the stack was not started."; fi
    exit 0
fi
if [ -e "$INSTALL_DIR/.env" ] || [ -e "$INSTALL_DIR/docker-compose.yml" ]; then
    [ -f "$INSTALL_DIR/.env" ] && [ -f "$INSTALL_DIR/docker-compose.yml" ] || die "Existing installation is incomplete; both .env and docker-compose.yml are required for a fresh reset."
    RESET_EXISTING=true
    for override in COMPOSE_PROJECT_NAME COMPOSE_FILE DATA_DIR MEDIA_PATH MEILISEARCH_STORAGE; do
        if printenv "$override" >/dev/null; then
            die "Unset exported $override before resetting; it could override the installation configuration."
        fi
    done
    RESET_COMPOSE=("${DOCKER[@]}" compose)
    if grep -Fq '"xCMD-SHELL"' "$INSTALL_DIR/docker-compose.yml"; then
        if grep -Eq '^[[:space:]]*(export[[:space:]]+)?COMPOSE_FILE[[:space:]]*=' "$INSTALL_DIR/.env"; then
            die "The existing Compose file has an invalid xCMD-SHELL healthcheck and uses a custom COMPOSE_FILE. Correct that healthcheck before resetting."
        fi
        RESET_COMPOSE_FILE=$(mktemp "$INSTALL_DIR/.flixer-reset-compose.XXXXXXXX")
        trap 'rm -f "$RESET_COMPOSE_FILE"' EXIT
        sed 's/"xCMD-SHELL"/"CMD-SHELL"/g' "$INSTALL_DIR/docker-compose.yml" >"$RESET_COMPOSE_FILE"
        RESET_COMPOSE+=(-f "$RESET_COMPOSE_FILE")
        warn "Using a temporary correction for the existing invalid Compose healthcheck."
    fi
    old_environment=$(cd "$INSTALL_DIR" && "${RESET_COMPOSE[@]}" config --environment) || die "Cannot inspect the existing Compose configuration; no reset was performed."
    old_data=$(printf '%s\n' "$old_environment" | sed -n 's/^DATA_DIR=//p')
    old_media=$(printf '%s\n' "$old_environment" | sed -n 's/^MEDIA_PATH=//p')
    old_port=$(printf '%s\n' "$old_environment" | sed -n 's/^HTTP_PORT=//p')
    if ! $HTTP_PORT_CHOSEN && [ -n "$old_port" ]; then HTTP_PORT=$old_port; fi
    [ -n "$old_data" ] && [ -n "$old_media" ] || die "Cannot determine existing DATA_DIR and MEDIA_PATH safely."
    [ -z "$DATA_DIR" ] || die "Do not change --data during a fresh reset; reset the existing installation first."
    [ -z "$MEDIA_PATH" ] || die "Do not change --media during a fresh reset; reset the existing installation first."
    case "$old_data" in /*) ;; *) old_data="$INSTALL_DIR/$old_data" ;; esac
    case "$old_media" in /*) ;; *) old_media="$INSTALL_DIR/$old_media" ;; esac
    [ -d "$old_data" ] && [ ! -L "$old_data" ] || die "Existing DATA_DIR must be an existing directory, not a symlink."
    [ -d "$old_media" ] || die "Existing MEDIA_PATH must be an accessible directory for safety checks."
    DATA_DIR=$(cd "$old_data" && pwd -P)
    MEDIA_PATH=$(cd "$old_media" && pwd -P)
    install_path=$(cd "$INSTALL_DIR" && pwd -P)
    home_path=$(cd "$HOME" && pwd -P)
    current_path=$(pwd -P)
    case "$DATA_DIR" in /|"$home_path"|"$install_path") die "Refusing to reset a broad or installation directory." ;; esac
    [ ! -e "$DATA_DIR/.git" ] || die "DATA_DIR is a repository root; refusing reset."
    case "$install_path/" in "$DATA_DIR/"*) die "DATA_DIR contains the installation directory; refusing reset." ;; esac
    case "$home_path/" in "$DATA_DIR/"*) die "DATA_DIR contains the home directory; refusing reset." ;; esac
    case "$current_path/" in "$DATA_DIR/"*) die "DATA_DIR contains the current working directory; refusing reset." ;; esac
    case "$MEDIA_PATH/" in "$DATA_DIR/"*) die "DATA_DIR contains MEDIA_PATH; refusing reset." ;; esac
    case "$DATA_DIR/" in "$MEDIA_PATH/"*) die "DATA_DIR is inside MEDIA_PATH; refusing reset." ;; esac
    if [ "$OS" = Linux ]; then
        [ -r /proc/self/mountinfo ] || die "Cannot inspect mounted filesystems."
        while read -r _ _ _ _ mount_path _; do
            printf -v mount_path '%b' "$mount_path"
            case "$mount_path/" in "$DATA_DIR/"*) die "DATA_DIR contains a mount point ($mount_path); refusing reset." ;; esac
        done </proc/self/mountinfo
    else
        mounts=$(mount) || die "Cannot inspect mounted filesystems."
        while IFS= read -r mount_line; do
            case "$mount_line" in *" on "*" ("*) ;; *) die "Cannot parse mounted filesystems safely." ;; esac
            mount_path=${mount_line#* on }
            mount_path=${mount_path% (*}
            case "$mount_path/" in "$DATA_DIR/"*) die "DATA_DIR contains a mount point ($mount_path); refusing reset." ;; esac
        done <<EOF
$mounts
EOF
    fi
    backup="${DATA_DIR}.flixer-backup-$(date +%Y%m%d%H%M%S)-$(od -An -N 8 -tx1 /dev/urandom | tr -d ' \n')"
    [ ! -e "$backup" ] && [ ! -L "$backup" ] || die "Backup destination already exists: $backup"
    warn "Fresh reset will stop and remove the existing Compose containers, move $DATA_DIR to $backup, and create a new empty data directory."
    warn "The backup includes the bundled PostgreSQL database and all Flixer data. Old named volumes and external databases remain unchanged. Media is not deleted."
    if ! $CONFIRM_RESET && ! confirm "Proceed with this fresh reset?" n; then
        die "Fresh reset not confirmed; no data was changed. Use --confirm-reset for unattended execution."
    fi
    RESET_PROJECT="flixer-reset-$(date +%s)-$(od -An -N 8 -tx1 /dev/urandom | tr -d ' \n')"
fi
DATA_DIR="$(expand "${DATA_DIR:-$INSTALL_DIR/data}")"
MEDIA_PATH="$(expand "${MEDIA_PATH:-$INSTALL_DIR/media}")"
if $CAN_PROMPT; then
    if ! $RESET_EXISTING; then
        DATA_DIR="$(expand "$(ask "Data folder (database, config, cache, avatars, logs and backups)" "$DATA_DIR")")"
        MEDIA_PATH="$(expand "$(ask "Media folder (your movies and shows)" "$MEDIA_PATH")")"
    fi
    HTTP_PORT="$(ask "HTTP port" "$HTTP_PORT")"
    if ! $AI_EXPLICIT; then
        if confirm "Enable Flixer AI (may download models)?" y; then ENABLE_AI=true; else ENABLE_AI=false; fi
    fi
    if ! $USE_SMB && confirm "Connect a network (SMB) share for media?" n; then USE_SMB=true; fi
fi
case "$HTTP_PORT" in '' | *[!0-9]*) die "Invalid port: $HTTP_PORT" ;; esac
if ! $RESET_EXISTING && [ -d "$DATA_DIR" ]; then
    data_contents=$(ls -A "$DATA_DIR")
    [ -z "$data_contents" ] || die "Fresh installation cannot use a nonempty data directory: $DATA_DIR. No data was removed."
elif ! $RESET_EXISTING && [ -e "$DATA_DIR" ]; then
    die "Data path is not a directory: $DATA_DIR."
fi

if $USE_SMB; then
    if $CAN_PROMPT; then
        SMB_HOST="$(ask "SMB server IP address" "${SMB_HOST:-192.168.1.10}")"
        SMB_SHARE="$(ask "SMB share name" "${SMB_SHARE:-media}")"
        SMB_USERNAME="$(ask "SMB username (guest for none)" "${SMB_USERNAME:-guest}")"
        if [ "$SMB_USERNAME" != guest ] && [ -z "$SMB_PASSWORD" ]; then
            read -r -s -p "SMB password: " SMB_PASSWORD </dev/tty || true
            echo
        fi
    fi
    [ -n "$SMB_HOST" ] && [ -n "$SMB_SHARE" ] || die "SMB needs --smb-host and --smb-share."
    case "$SMB_PASSWORD" in *,*) die "SMB passwords containing a comma are not supported." ;; esac
fi

info "Installing into $INSTALL_DIR"
if $RESET_EXISTING; then
    info "Backing up the existing installation before fresh setup"
    if ! $DRY_RUN; then
        cp "$INSTALL_DIR/.env" "$backup.env"
        cp "$INSTALL_DIR/docker-compose.yml" "$backup.compose.yml"
        (cd "$INSTALL_DIR" && "${RESET_COMPOSE[@]}" --profile '*' down)
        mv "$DATA_DIR" "$backup" || die "Could not move $DATA_DIR. The old stack has been stopped; its configuration remains in $INSTALL_DIR."
        warn "Previous data is retained at $backup. Existing external PostgreSQL databases are not reset."
    else
        echo "  [dry-run] stop existing stack and move $DATA_DIR to $backup"
    fi
fi
run mkdir -p "$INSTALL_DIR/deploy/docker" "$DATA_DIR" "$MEDIA_PATH"

fetch() { # fetch <repo-path> [dest-path]
    local dest="${2:-$1}"
    info "Downloading $dest"
    if $DRY_RUN; then echo "  [dry-run] $REPO_RAW/$REF/$1 -> $INSTALL_DIR/$dest"; return; fi
    curl -fsSL "$REPO_RAW/$REF/$1" -o "$INSTALL_DIR/$dest.tmp" && mv "$INSTALL_DIR/$dest.tmp" "$INSTALL_DIR/$dest"
}
fetch docker-compose.yml
fetch deploy/docker/init-data.sh
fetch deploy/docker/manage.sh manage.sh
fetch deploy/docker/manage.ps1 manage.ps1
run chmod +x "$INSTALL_DIR/manage.sh"
case "$GPU_MODE" in
    auto|vaapi|nvidia|none) ;;
    *) die "Invalid --gpu mode: $GPU_MODE (use auto, vaapi, nvidia, or none)." ;;
esac
EFFECTIVE_GPU="$GPU_MODE"
if [ "$EFFECTIVE_GPU" = "auto" ]; then
    EFFECTIVE_GPU="none"
    if [ "$OS" = "Linux" ]; then
        if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
            EFFECTIVE_GPU="nvidia"
        elif ls /dev/dri/renderD* >/dev/null 2>&1; then
            EFFECTIVE_GPU="vaapi"
        fi
    fi
fi

$USE_SMB && fetch deploy/docker/docker-compose.smb-volume.yml docker-compose.smb-volume.yml
[ "$EFFECTIVE_GPU" = "vaapi" ] && fetch deploy/docker/docker-compose.gpu-vaapi.yml docker-compose.gpu-vaapi.yml
[ "$EFFECTIVE_GPU" = "nvidia" ] && fetch deploy/docker/docker-compose.gpu-nvidia.yml docker-compose.gpu-nvidia.yml

# --- .env -------------------------------------------------------------------
ENV_FILE="$INSTALL_DIR/.env"
write_env=true
if [ -f "$ENV_FILE" ] && ! $RESET_EXISTING; then
    if confirm ".env already exists. Overwrite it (a backup is kept)?" n; then
        run cp "$ENV_FILE" "$ENV_FILE.bak.$(date +%s)"
    else
        write_env=false
        warn "Keeping existing .env"
    fi
fi

if $write_env; then
    info "Writing .env"
    if $DRY_RUN; then
        echo "  [dry-run] $ENV_FILE with DATA_DIR=$DATA_DIR MEDIA_PATH=$MEDIA_PATH HTTP_PORT=$HTTP_PORT AI=$ENABLE_AI"
    else
        umask 077
        {
            echo "# Generated by the Flixer installer"
            echo "DATA_DIR=$DATA_DIR"
            echo "MEDIA_PATH=$MEDIA_PATH"
            echo "HTTP_PORT=$HTTP_PORT"
            echo "PROJECT_DIR=$INSTALL_DIR"
            [ -n "$RESET_PROJECT" ] && echo "COMPOSE_PROJECT_NAME=$RESET_PROJECT"
            $ENABLE_AI && echo "COMPOSE_PROFILES=ai"
            [ -n "$FLIXER_VERSION_PIN" ] && echo "FLIXER_VERSION=$FLIXER_VERSION_PIN"
            COMPOSE_FILES="docker-compose.yml"
            if $USE_SMB; then
                COMPOSE_FILES="$COMPOSE_FILES:docker-compose.smb-volume.yml"
                echo "SMB_HOST=$SMB_HOST"
                echo "SMB_SHARE=$SMB_SHARE"
                echo "SMB_USERNAME=${SMB_USERNAME:-guest}"
                echo "SMB_PASSWORD=$SMB_PASSWORD"
            fi
            if [ "$EFFECTIVE_GPU" = "vaapi" ]; then
                COMPOSE_FILES="$COMPOSE_FILES:docker-compose.gpu-vaapi.yml"
                VIDEO_GID="$(getent group video 2>/dev/null | cut -d: -f3 || true)"
                RENDER_GID="$(getent group render 2>/dev/null | cut -d: -f3 || true)"
                [ -n "$VIDEO_GID" ] && echo "VIDEO_GID=$VIDEO_GID"
                [ -n "$RENDER_GID" ] && echo "RENDER_GID=$RENDER_GID"
            elif [ "$EFFECTIVE_GPU" = "nvidia" ]; then
                COMPOSE_FILES="$COMPOSE_FILES:docker-compose.gpu-nvidia.yml"
            fi
            if [ "$COMPOSE_FILES" != "docker-compose.yml" ]; then
                echo "COMPOSE_FILE=$COMPOSE_FILES"
            fi
        } >"$ENV_FILE"
        chmod 600 "$ENV_FILE"
    fi
fi

# --- Start ------------------------------------------------------------------
if ! $START; then
    ok "Files written. Start Flixer with: $INSTALL_DIR/manage.sh start"
    exit 0
fi

info "Pulling images and starting Flixer (this can take a few minutes)"
if $DRY_RUN; then
    echo "  [dry-run] cd $INSTALL_DIR && docker compose up -d --pull always"
    exit 0
fi
cd "$INSTALL_DIR"
compose_environment=$("${DOCKER[@]}" compose config --environment)
effective_data_dir=$(printf '%s\n' "$compose_environment" | sed -n 's/^DATA_DIR=//p')
[ -n "$effective_data_dir" ] || die "DATA_DIR is not configured."
COMPOSE=("${DOCKER[@]}" compose)
if [ -f "$effective_data_dir/updater-state/versions.env" ]; then
    COMPOSE+=(--env-file .env --env-file "$effective_data_dir/updater-state/versions.env")
fi
"${COMPOSE[@]}" up -d --pull always

info "Waiting for Flixer to become healthy"
HTTP_PORT=$(printf '%s\n' "$compose_environment" | sed -n 's/^HTTP_PORT=//p')
HTTP_PORT=${HTTP_PORT:-8080}
URL="http://localhost:$HTTP_PORT"
for _ in $(seq 1 90); do
    if curl -fsS "$URL/healthz" >/dev/null 2>&1 && curl -fsS "$URL/api/v1/setup/status" >/dev/null 2>&1 \
        && "${COMPOSE[@]}" exec -T meilisearch curl -fsS http://127.0.0.1:7700/health >/dev/null 2>&1; then
        printf '\n%sFlixer is running!%s\n  Open %s to create your admin account.\n' "$G$B" "$N" "$URL"
        printf '  Manage:  %s/manage.sh\n' "$INSTALL_DIR"
        printf '  If the database is ever lost, check "docker compose logs api" for a recovery code.\n\n'
        exit 0
    fi
    sleep 2
done
warn "Flixer did not respond in time. Check: cd $INSTALL_DIR && docker compose ps && docker compose logs"
exit 1
