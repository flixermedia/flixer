#!/usr/bin/env bash
# Runs on every workspace start: clones the repos, writes .env files, installs dependencies,
# then (re)starts the stack with `flixer-stack`.
set -euo pipefail

ROOT="$HOME/projects"
mkdir -p "$ROOT" "$HOME/bin"
sudo chown "$(id -u):$(id -g)" "$ROOT"
mkdir -p "$ROOT/flixer-data"
sudo chown "$(id -u):$(id -g)" "$ROOT/flixer-data"
mkdir -p "$ROOT/flixer-data/media" "$ROOT/flixer-data/avatars" "$ROOT/flixer-data/config" "$ROOT/flixer-data/cache/images" "$ROOT/flixer-data/cache/people" "$ROOT/flixer-data/cache/theme" "$ROOT/flixer-data/cache/trickplay" "$ROOT/flixer-data/cache/subtitles" "$ROOT/flixer-data/database" "$ROOT/flixer-data/logs" "$ROOT/flixer-data/mounts" "$ROOT/flixer-data/backups" "$ROOT/flixer-data/ai/models"
if [ -L "$ROOT/flixer-data" ] || [ -L "$ROOT/flixer-data/logs" ] || [ -L "$ROOT/flixer-data/logs/logger" ]; then
  echo "Refusing symlinked Flixer Logger data paths." >&2
  exit 1
fi
chmod 0755 "$ROOT/flixer-data" "$ROOT/flixer-data/logs"
mkdir -p "$ROOT/flixer-data/logs/logger"
sudo chown -R "$(id -u):$(id -g)" "$ROOT/flixer-data/logs/logger"
chmod 0700 "$ROOT/flixer-data/logs/logger"
export PATH="$HOME/bin:$PATH"

DEFAULT_BRANCH="${DEFAULT_BRANCH:-dev}"

clone_repo() {
  local repo="$1" optional="${2:-0}"
  local target="$ROOT/$repo"
  [ -d "$target/.git" ] && return 0
  if [ -e "$target" ]; then
    echo "Warning: $target exists but is not a Git checkout; preserving it." >&2
    return 0
  fi
  if git clone --branch "$DEFAULT_BRANCH" "${GIT_BASE_URL}/$repo.git" "$target" 2>/dev/null || \
     git clone "${GIT_BASE_URL}/$repo.git" "$target"; then
    return 0
  fi
  if [ "$optional" = 1 ]; then
    echo "Warning: could not clone optional repository $repo; continuing." >&2
    return 0
  fi
  return 1
}

for repo in flixer flixer-web flixer-indexer flixer-streamer flixer-updater flixer-docs flixer-ai flixer-fetcher; do
  clone_repo "$repo" 0
done

for repo in flixer-cloud flixer-dj flixer-logger; do
  clone_repo "$repo" 1
done

# Repair ownership and tracked file modes in the persistent projects volume once per workspace user.
restore_tracked_modes() {
  local repo_path="$1" entry metadata path mode stage
  while IFS= read -r -d '' entry; do
    metadata="${entry%%$'\t'*}"
    path="${entry:${#metadata}+1}"
    mode="${metadata%% *}"
    stage="${metadata##* }"
    [ "$stage" = 0 ] || continue
    case "$mode" in
      100644) chmod 644 -- "$repo_path/$path" ;;
      100755) chmod 755 -- "$repo_path/$path" ;;
    esac
  done < <(git -C "$repo_path" ls-files --stage -z)
}

OWNERSHIP_MARKER="$ROOT/.flixer-repo-ownership-$(id -u)-$(id -g)-v2"
if [ ! -e "$OWNERSHIP_MARKER" ]; then
  for repo in flixer flixer-web flixer-indexer flixer-streamer flixer-docs flixer-cloud flixer-ai flixer-logger flixer-fetcher flixer-dj; do
    if [ -d "$ROOT/$repo" ]; then
      sudo chown -R "$(id -u):$(id -g)" "$ROOT/$repo"
      if git -C "$ROOT/$repo" rev-parse --git-dir >/dev/null 2>&1; then
        restore_tracked_modes "$ROOT/$repo"
      fi
    fi
  done
  touch "$OWNERSHIP_MARKER"
fi
UPDATER_OWNERSHIP_MARKER="$ROOT/.flixer-updater-ownership-$(id -u)-$(id -g)-v1"
if [ ! -e "$UPDATER_OWNERSHIP_MARKER" ] && [ -d "$ROOT/flixer-updater" ]; then
  sudo chown -R "$(id -u):$(id -g)" "$ROOT/flixer-updater"
  if git -C "$ROOT/flixer-updater" rev-parse --git-dir >/dev/null 2>&1; then
    restore_tracked_modes "$ROOT/flixer-updater"
  fi
  touch "$UPDATER_OWNERSHIP_MARKER"
fi

# Secrets are generated once and kept in the home volume.
SECRETS="$HOME/.flixer-dev-secrets"
if [ ! -f "$SECRETS" ]; then
  {
    echo "JWT_SECRET=$(openssl rand -hex 32)"
    echo "APP_SECRET=$(openssl rand -hex 32)"
  } > "$SECRETS"
  chmod 600 "$SECRETS"
fi
# shellcheck disable=SC1090
. "$SECRETS"

# Written only when missing so local edits (provider keys, etc.) survive restarts.
if [ ! -f "$ROOT/flixer/.env" ]; then
  cat > "$ROOT/flixer/.env" <<EOF
JWT_SECRET=$JWT_SECRET
APP_SECRET=$APP_SECRET
PORT=8083
FLIXER_PUBLIC_URL=$PUBLIC_URL
APP_URL=$PUBLIC_URL
PASSKEY_RP_ID=$PUBLIC_HOST
PASSKEY_ORIGINS=$PUBLIC_URL
DATA_DIR=$ROOT/flixer-data
MEDIA_PATH=$ROOT/flixer-data/media
STREAM_MEDIA_ROOT=$ROOT/flixer-data/media
MEILISEARCH_URL=http://meilisearch:7700
SMB_MOUNT_SUDO=true
FLIXER_AI_URL=http://localhost:8094
FLIXER_FETCHER_URL=http://localhost:8099
EOF
fi

if [ ! -f "$ROOT/flixer-streamer/.env" ]; then
  cat > "$ROOT/flixer-streamer/.env" <<EOF
PORT=8091
DATA_DIR=$ROOT/flixer-data
FLIXER_URL=http://127.0.0.1:8083
EOF
fi

if [ ! -f "$ROOT/flixer-indexer/.env" ]; then
  cat > "$ROOT/flixer-indexer/.env" <<EOF
PORT=8092
ROLE=all
DATA_DIR=$ROOT/flixer-data
FLIXER_URL=http://127.0.0.1:8083
EOF
fi

# Existing local env files keep their provider keys. DATA_DIR is the one data root; services derive DATA_PATH and every
# folder under it from it, so stale per-folder overrides are removed.
for env_file in "$ROOT/flixer/.env" "$ROOT/flixer-streamer/.env" "$ROOT/flixer-indexer/.env"; do
  sed -i -E '/^(DATA_PATH|DATA_DIR|LOG_DIR|CACHE_PATH|TRICKPLAY_DIR|TRANSCODE_DIR|SUBTITLE_DIR)=/d' "$env_file"
  printf 'DATA_DIR=%s\n' "$ROOT/flixer-data" >> "$env_file"
done
for env_file in "$ROOT/flixer-streamer/.env" "$ROOT/flixer-indexer/.env"; do
  sed -i 's|^FLIXER_URL=http://localhost:8083$|FLIXER_URL=http://127.0.0.1:8083|' "$env_file"
done
if grep -q '^FLIXER_AI_URL=' "$ROOT/flixer/.env"; then
  sed -i 's|^FLIXER_AI_URL=.*|FLIXER_AI_URL=http://localhost:8094|' "$ROOT/flixer/.env"
else
  printf 'FLIXER_AI_URL=http://localhost:8094\n' >> "$ROOT/flixer/.env"
fi
if grep -q '^FLIXER_FETCHER_URL=' "$ROOT/flixer/.env"; then
  sed -i 's|^FLIXER_FETCHER_URL=.*|FLIXER_FETCHER_URL=http://localhost:8099|' "$ROOT/flixer/.env"
else
  printf 'FLIXER_FETCHER_URL=http://localhost:8099\n' >> "$ROOT/flixer/.env"
fi
if grep -q '^MEILISEARCH_URL=' "$ROOT/flixer/.env"; then
  sed -i 's|^MEILISEARCH_URL=.*|MEILISEARCH_URL=http://meilisearch:7700|' "$ROOT/flixer/.env"
else
  printf 'MEILISEARCH_URL=http://meilisearch:7700\n' >> "$ROOT/flixer/.env"
fi

# The AI process runs in the workspace alongside the API. Keep the model cache on the persistent data volume.
if [ ! -f "$ROOT/flixer-ai/.env" ]; then
  cat > "$ROOT/flixer-ai/.env" <<EOF
PORT=8094
DATA_DIR=$ROOT/flixer-data
MODELS_DIR=$ROOT/flixer-data/ai/models
FLIXER_URL=http://127.0.0.1:8083
FLIXER_INTERNAL_TOKEN_FILE=$HOME/.flixer-run/app-secret
RECOMMENDER_PROFILE=auto
ALLOW_DOWNLOADS=true
EOF
fi
set_managed_env() {
  local env_file="$1" key="$2" value="$3"
  if grep -q "^${key}=" "$env_file"; then
    sed -i "s#^${key}=.*#${key}=${value}#" "$env_file"
  else
    printf '%s=%s\n' "$key" "$value" >> "$env_file"
  fi
}
set_managed_env "$ROOT/flixer-ai/.env" PORT 8094
set_managed_env "$ROOT/flixer-ai/.env" DATA_DIR "$ROOT/flixer-data"
set_managed_env "$ROOT/flixer-ai/.env" MODELS_DIR "$ROOT/flixer-data/ai/models"
set_managed_env "$ROOT/flixer-ai/.env" FLIXER_URL http://127.0.0.1:8083
set_managed_env "$ROOT/flixer-ai/.env" FLIXER_INTERNAL_TOKEN_FILE "$HOME/.flixer-run/app-secret"

if [ ! -f "$ROOT/flixer-fetcher/.env" ]; then
  cat > "$ROOT/flixer-fetcher/.env" <<EOF
PORT=8099
DATABASE_URL=postgres://flixer:flixer@postgres:5432/flixer
DATABASE_SCHEMA=fetcher
FLIXER_URL=http://127.0.0.1:8083
INDEXER_URL=http://127.0.0.1:8092
FLIXER_INTERNAL_TOKEN_FILE=$HOME/.flixer-run/app-secret
DOWNLOAD_DIR=$ROOT/flixer-data/fetcher/downloads
STAGING_DIR=$ROOT/flixer-data/fetcher/staging
EOF
fi
set_managed_env "$ROOT/flixer-fetcher/.env" PORT 8099
set_managed_env "$ROOT/flixer-fetcher/.env" DATABASE_URL postgres://flixer:flixer@postgres:5432/flixer
set_managed_env "$ROOT/flixer-fetcher/.env" DATABASE_SCHEMA fetcher
set_managed_env "$ROOT/flixer-fetcher/.env" FLIXER_URL http://127.0.0.1:8083
set_managed_env "$ROOT/flixer-fetcher/.env" INDEXER_URL http://127.0.0.1:8092
set_managed_env "$ROOT/flixer-fetcher/.env" FLIXER_INTERNAL_TOKEN_FILE "$HOME/.flixer-run/app-secret"
set_managed_env "$ROOT/flixer-fetcher/.env" DOWNLOAD_DIR "$ROOT/flixer-data/fetcher/downloads"
set_managed_env "$ROOT/flixer-fetcher/.env" STAGING_DIR "$ROOT/flixer-data/fetcher/staging"

if ! grep -q '^UPDATER_URL=' "$ROOT/flixer/.env"; then
  printf 'UPDATER_URL=http://127.0.0.1:8093\n' >> "$ROOT/flixer/.env"
fi

# Install the repo-backed flixer-stack CLI so git pulls update it immediately.
ln -sfn "$ROOT/flixer/deploy/coder/bin/flixer-stack" "$HOME/bin/flixer-stack"

# Ensure supervisor is installed on existing workspace images.
if ! command -v supervisord >/dev/null 2>&1; then
  sudo apt-get update -qq && sudo apt-get install -y -qq --no-install-recommends supervisor
fi

# Clean up any legacy non-supervisord background processes from older flixer-stack versions.
if [ ! -S "$HOME/.flixer-run/supervisor.sock" ]; then
  for pf in "$HOME/.flixer-run"/*.pid "$HOME/.flixer-run/pids"/*.pid; do
    [ -f "$pf" ] || continue
    pid="$(cat "$pf" 2>/dev/null || true)"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
    rm -f "$pf"
  done
fi

# Dependencies; reinstalled only when the lockfile changes.
install_node() {
  local dir="$ROOT/$1" stamp="$ROOT/$1/node_modules/.lock-hash"
  [ -f "$dir/package-lock.json" ] || return 0
  local hash; hash="$(sha256sum "$dir/package-lock.json" | cut -d' ' -f1)"
  if [ ! -f "$stamp" ] || [ "$(cat "$stamp")" != "$hash" ]; then
    (cd "$dir" && npm ci && echo "$hash" > "$stamp")
  fi
}
install_node flixer
install_node flixer-web
install_node flixer-docs
install_node flixer-fetcher
install_node flixer-cloud
install_node flixer-dj
(cd "$ROOT/flixer-indexer" && go mod download)
(cd "$ROOT/flixer-streamer" && go mod download)
(cd "$ROOT/flixer-updater" && go mod download)

# Python dependencies are isolated from the workspace image and refreshed when the AI manifest changes.
AI_VENV="$ROOT/flixer-ai/.venv"
AI_STAMP="$AI_VENV/.requirements-hash"
if ! python3 -c 'import sys; raise SystemExit(sys.version_info < (3, 12))'; then
  echo "flixer-ai requires Python 3.12 or newer." >&2
  exit 1
fi
AI_PYTHON_VERSION="$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
if [ ! -x "$AI_VENV/bin/uvicorn" ]; then
  python3 -m venv "$AI_VENV"
fi
AI_VENV_PYTHON_VERSION="$(sed -n 's/^version = \([0-9]*\.[0-9]*\).*/\1/p' "$AI_VENV/pyvenv.cfg")"
if [ "$AI_VENV_PYTHON_VERSION" != "$AI_PYTHON_VERSION" ]; then
  python3 -m venv --upgrade "$AI_VENV"
fi
AI_HASH="$(printf '%s\n' "$AI_PYTHON_VERSION" "$(sha256sum "$ROOT/flixer-ai/pyproject.toml" "$ROOT/flixer-ai/VERSION" | sha256sum | cut -d' ' -f1)" | sha256sum | cut -d' ' -f1)"
if [ ! -f "$AI_STAMP" ] || [ "$(cat "$AI_STAMP")" != "$AI_HASH" ]; then
  "$AI_VENV/bin/pip" install --upgrade pip
  "$AI_VENV/bin/pip" install -e "$ROOT/flixer-ai"
  printf '%s\n' "$AI_HASH" > "$AI_STAMP"
fi

# Existing workspaces were built before ping was added to the image.
command -v ping >/dev/null 2>&1 || { sudo apt-get update -qq && sudo apt-get install -y -qq --no-install-recommends iputils-ping; } || true

# The indexer and streamer run inside this workspace, so their service names resolve to it (as in Compose).
grep -qE '(^|[[:space:]])indexer([[:space:]]|$)' /etc/hosts || echo "127.0.0.1 indexer streamer" | sudo tee -a /etc/hosts >/dev/null

# Wait for the sidecars, then start under supervisord.
for _ in $(seq 1 60); do
  pg_isready -h postgres -U flixer -q && redis-cli -h redis ping >/dev/null 2>&1 && break
  sleep 1
done

flixer-stack up </dev/null
echo "Flixer dev stack started. Use 'flixer-stack status|logs <service>|restart <service>'."
