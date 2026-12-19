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
export PATH="$HOME/bin:$HOME/.local/bin:$PATH"

for repo in flixer flixer-web flixer-indexer flixer-streamer flixer-updater flixer-docs flixer-cloud flixer-ai; do
  if [ ! -d "$ROOT/$repo/.git" ]; then
    if [ "$repo" = flixer-cloud ]; then
      git clone "${GIT_BASE_URL}/$repo.git" "$ROOT/$repo" || \
        echo "Warning: could not clone optional repository $repo; continuing." >&2
    else
      git clone "${GIT_BASE_URL}/$repo.git" "$ROOT/$repo"
    fi
  fi
done

# Logger is not yet published on every Git host. Preserve an existing checkout
# and keep the rest of the workspace usable if provisioning it fails.
if [ ! -e "$ROOT/flixer-logger" ]; then
  git clone "${GIT_BASE_URL}/flixer-logger.git" "$ROOT/flixer-logger" || \
    echo "Warning: could not clone flixer-logger; logger lifecycle is unavailable until a checkout is supplied." >&2
elif [ ! -d "$ROOT/flixer-logger/.git" ]; then
  echo "Warning: $ROOT/flixer-logger exists but is not a Git checkout; preserving it." >&2
fi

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
  for repo in flixer flixer-web flixer-indexer flixer-streamer flixer-docs flixer-cloud flixer-ai flixer-logger; do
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
if ! grep -q '^UPDATER_URL=' "$ROOT/flixer/.env"; then
  printf 'UPDATER_URL=http://127.0.0.1:8093\n' >> "$ROOT/flixer/.env"
fi

cat > "$HOME/bin/flixer-stack" <<'EOS'
#!/usr/bin/env bash
# Usage: flixer-stack [start|stop|restart|status|logs|doctor] [options] [all|service...]
set -uo pipefail
ROOT="$HOME/projects"
RUN="$HOME/.flixer-run"
RUN_LOGS="$RUN/logs"
RUN_PIDS="$RUN/pids"
mkdir -p "$RUN" "$RUN_LOGS" "$RUN_PIDS"
SERVICES="logger api streamer indexer ai updater web"

command_for() {
  case "$1" in
    logger) echo "$ROOT/flixer-logger|$RUN/flixer-logger --data-dir $ROOT/flixer-data --bootstrap-owner-file $RUN/logger/owner-token --listen 127.0.0.1:8098" ;;
    api) echo "$ROOT/flixer|npm start" ;;
    streamer) echo "$ROOT/flixer-streamer|go run ./cmd/flixer-streamer" ;;
    indexer) echo "$ROOT/flixer-indexer|go run ./cmd/flixer-indexer" ;;
    ai) echo "$ROOT/flixer-ai|$ROOT/flixer-ai/.venv/bin/uvicorn flixer_ai.main:app --host 127.0.0.1 --port 8094" ;;
    updater) echo "$ROOT/flixer-updater|go run ./cmd/flixer-updater" ;;
    web) echo "$ROOT/flixer-web|npm run dev -- --port 5175" ;;
  esac
}

match_for() {
  case "$1" in
    logger) echo 'flixer-logger' ;;
    api) echo 'npm start|npm run barrels|tsed' ;;
    streamer) echo 'go run|go-build|flixer-streamer' ;;
    indexer) echo 'go run|go-build|flixer-indexer' ;;
    ai) echo 'uvicorn flixer_ai.main:app|python.*flixer_ai.main' ;;
    updater) echo 'go run|go-build|flixer-updater' ;;
    web) echo 'npm run dev.*5175|vite.*5175' ;;
  esac
}

port_for() {
  case "$1" in
    logger) echo 8098 ;;
    api) echo 8083 ;;
    streamer) echo 8091 ;;
    indexer) echo 8092 ;;
    ai) echo 8094 ;;
    updater) echo 8093 ;;
    web) echo 5175 ;;
  esac
}

health_url_for() {
  case "$1" in
    logger) echo "http://127.0.0.1:8098/healthz" ;;
    api) echo "http://127.0.0.1:8083/healthz" ;;
    updater) echo "http://127.0.0.1:8093/healthz" ;;
    ai) echo "http://127.0.0.1:8094/healthz" ;;
    web) echo "http://127.0.0.1:5175/" ;;
    *) echo "" ;;
  esac
}

port_listening() {
  local port="$1"
  (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null
}

is_ready() {
  local svc="$1" url port
  url="$(health_url_for "$svc")"
  port="$(port_for "$svc")"
  if [ -n "$url" ]; then
    curl -fsS --max-time 2 "$url" >/dev/null 2>&1 && return 0
  fi
  if [ -n "$port" ]; then
    port_listening "$port" && return 0
  fi
  return 1
}

# Services are found by working directory and command line (plus tracked PID file), so stale/missing pidfiles never hide a process.
find_pids() {
  local dir pat p pid args pidfile tracked=""
  IFS='|' read -r dir _ <<< "$(command_for "$1")"
  pat="$(match_for "$1")"
  pidfile="$RUN_PIDS/$1.pid"
  if [ -f "$pidfile" ]; then
    tracked="$(cat "$pidfile" 2>/dev/null || true)"
    if [[ "$tracked" =~ ^[0-9]+$ ]] && kill -0 "$tracked" 2>/dev/null; then
      echo "$tracked"
    else
      tracked=""
    fi
  fi
  for p in /proc/[0-9]*; do
    pid="${p#/proc/}"
    [ "$pid" = "$$" ] && continue
    [ "$pid" = "$tracked" ] && continue
    [ "$(readlink "$p/cwd" 2>/dev/null)" = "$dir" ] || continue
    args="$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)"
    [[ "$args" =~ $pat ]] && echo "$pid"
  done
}

is_running() { [ -n "$(find_pids "$1")" ]; }

build_logger() {
  local dir="$ROOT/flixer-logger" hash temporary
  if [ ! -f "$dir/go.mod" ]; then
    echo "logger: no source checkout at $dir" >&2
    return 1
  fi
  hash="$(
    cd "$dir" || exit 1
    { go version; printf '%s\n' "${GOFLAGS:-}"; sha256sum go.mod go.sum internal/httpapi/VERSION; find cmd internal pkg -type f -name '*.go' -print0 | sort -z | xargs -0 -r sha256sum; } | sha256sum | cut -d' ' -f1
  )" || return 1
  if [ -x "$RUN/flixer-logger" ] && [ -f "$RUN/logger-build-hash" ] && [ "$(cat "$RUN/logger-build-hash")" = "$hash" ]; then
    return 0
  fi
  temporary="$RUN/flixer-logger-build-$$"
  if ! (cd "$dir" && go build -o "$temporary" ./cmd/flixer-logger); then
    rm -f "$temporary"
    echo "logger: build failed; previous binary was not started" >&2
    return 1
  fi
  mv "$temporary" "$RUN/flixer-logger"
  printf '%s\n' "$hash" > "$RUN/logger-build-hash"
}

# Signals a process, and its whole group when it leads one, so npm/go take their children down with them.
signal_tree() {
  local sig="$1" pid="$2" pgid own
  pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
  own="$(ps -o pgid= -p "$$" | tr -d ' ')"
  [ -n "$pgid" ] || return 0
  if [ "$pgid" = "$pid" ] && [ "$pgid" != "$own" ]; then
    kill "-$sig" -- "-$pgid" 2>/dev/null
  else
    kill "-$sig" "$pid" 2>/dev/null
  fi
}

start_forwarder() {
  local svc="$1" log_file="$2" fwd_pidfile="$RUN_PIDS/$1.fwd.pid"
  [ -w /proc/1/fd/1 ] || return 0
  if [ -f "$fwd_pidfile" ]; then
    local old_fwd; old_fwd="$(cat "$fwd_pidfile" 2>/dev/null || true)"
    [ -n "$old_fwd" ] && kill "$old_fwd" 2>/dev/null || true
  fi
  nohup setsid bash -c "exec tail -n 0 -F \"$log_file\" 2>/dev/null | sed -u \"s/^/[$svc] /\" >> /proc/1/fd/1" </dev/null >/dev/null 2>&1 &
  echo "$!" > "$fwd_pidfile"
}

start_one() {
  if is_running "$1"; then echo "$1 already running"; return; fi
  IFS='|' read -r dir cmd <<< "$(command_for "$1")"
  local log_file="$RUN_LOGS/$1.log" pidfile="$RUN_PIDS/$1.pid"
  : > "$log_file"

  if [ "$1" = logger ]; then
    build_logger || return 1
    mkdir -p -m 700 "$RUN/logger" || return 1
    (cd "$dir" && FLIXER_URL=http://127.0.0.1:8083 nohup setsid "$RUN/flixer-logger" --data-dir "$ROOT/flixer-data" --bootstrap-owner-file "$RUN/logger/owner-token" --listen 127.0.0.1:8098 </dev/null >>"$log_file" 2>&1 & echo "$!" > "$pidfile")
    start_forwarder "$1" "$log_file"
    echo "started logger (log: $log_file)"
    return
  fi

  # The API publishes its app secret here and the streamer and indexer read it, so the three always agree.
  export APP_SECRET_FILE="${APP_SECRET_FILE:-$RUN/app-secret}"
  if [ "$1" = api ]; then
    export FLIXER_LOGGER_LOCAL_OWNER_FILE="$RUN/logger/owner-token"
  fi
  # The workspace has passwordless sudo and SYS_ADMIN, which is how flixer mounts SMB shares without running as root.
  export SMB_MOUNT_SUDO="${SMB_MOUNT_SUDO:-true}"

  if [ "$1" = ai ]; then
    (cd "$dir" && nohup setsid bash -c "set -a; [ -f .env ] && . ./.env; set +a; export FLIXER_DEVELOPMENT_BUILD=true; while [ ! -s \"\$APP_SECRET_FILE\" ]; do sleep 1; done; exec $cmd" </dev/null >>"$log_file" 2>&1 & echo "$!" > "$pidfile")
  elif [ "$1" = updater ]; then
    (cd "$dir" && UPDATER_MODE=development SENTRY_ENVIRONMENT=development LISTEN_HOST=127.0.0.1 PORT=8093 DATA_PATH="$ROOT/flixer-data" STATE_DIR="$ROOT/flixer-data/updater-state" FLIXER_URL=http://127.0.0.1:8083 STREAM_TOKEN_SECRET_FILE="$APP_SECRET_FILE" nohup setsid bash -c 'while [ ! -s "$STREAM_TOKEN_SECRET_FILE" ]; do sleep 1; done; exec go run ./cmd/flixer-updater' </dev/null >>"$log_file" 2>&1 & echo "$!" > "$pidfile")
  elif [ "$1" = streamer ] || [ "$1" = indexer ]; then
    (cd "$dir" && nohup setsid bash -c 'set -a; [ -f .env ] && . ./.env; set +a; version=$(tr -d "[:space:]" < VERSION) || exit 1; [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid VERSION" >&2; exit 1; }; export APP_VERSION="$version-dev"; exec go run ./cmd/flixer-'"$1" </dev/null >>"$log_file" 2>&1 & echo "$!" > "$pidfile")
  elif [ "$1" = api ]; then
    (cd "$dir" && nohup setsid bash -c "set -a; [ -f .env ] && . ./.env; set +a; export FLIXER_DEVELOPMENT_BUILD=true; exec $cmd" </dev/null >>"$log_file" 2>&1 & echo "$!" > "$pidfile")
  else
    (cd "$dir" && nohup setsid bash -c "set -a; [ -f .env ] && . ./.env; set +a; exec $cmd" </dev/null >>"$log_file" 2>&1 & echo "$!" > "$pidfile")
  fi
  start_forwarder "$1" "$log_file"
  echo "started $1 (log: $log_file)"
}

stop_one() {
  local pids pid fwd_pidfile="$RUN_PIDS/$1.fwd.pid"
  if [ -f "$fwd_pidfile" ]; then
    local old_fwd; old_fwd="$(cat "$fwd_pidfile" 2>/dev/null || true)"
    [ -n "$old_fwd" ] && kill "$old_fwd" 2>/dev/null || true
    rm -f "$fwd_pidfile"
  fi
  pids="$(find_pids "$1")"
  rm -f "$RUN_PIDS/$1.pid"
  [ -n "$pids" ] || return 0
  for pid in $pids; do signal_tree TERM "$pid"; done
  for _ in $(seq 1 20); do
    is_running "$1" || break
    sleep 0.5
  done
  for pid in $(find_pids "$1"); do signal_tree KILL "$pid"; done
  echo "stopped $1"
}

wait_ready() {
  local timeout="${1:-45}" svc deadline
  shift
  deadline=$((SECONDS + timeout))
  for svc in "$@"; do
    while [ "$SECONDS" -lt "$deadline" ]; do
      if is_ready "$svc"; then
        echo "$svc is ready (port $(port_for "$svc"))"
        break
      fi
      if ! is_running "$svc"; then
        echo "$svc exited before becoming ready. Last log lines:" >&2
        tail -n 25 "$RUN_LOGS/$svc.log" 2>/dev/null >&2 || true
        return 1
      fi
      sleep 1
    done
    if ! is_ready "$svc"; then
      echo "$svc did not become ready within ${timeout}s. Last log lines:" >&2
      tail -n 25 "$RUN_LOGS/$svc.log" 2>/dev/null >&2 || true
      return 1
    fi
  done
}

# Runs a function for every given service at once and waits, so stopping or starting everything takes as long as the slowest one.
# A secret file left by an earlier run can differ from the one the API publishes on boot, so clear it before the API starts.
# The streamer and indexer wait for the fresh file instead of reading the old value.
reset_secret() {
  case " $* " in *" api "*) is_running api || rm -f "${STREAM_TOKEN_SECRET_FILE:-$RUN/stream-token-secret}" "${APP_SECRET_FILE:-$RUN/app-secret}" ;; esac
}

each_parallel() {
  local fn="$1"; shift
  local s
  for s in "$@"; do "$fn" "$s" & done
  wait
}

format_logs() {
  ruby -rjson -rtty-logger -rpastel -e '
$stdout.sync = true
Encoding.default_external = Encoding::UTF_8
tty = $stdout.tty?
pastel = Pastel.new(enabled: tty)
min_level = (ENV["LOG_LEVEL"] || "debug").downcase.to_sym
min_level = :debug if min_level == :trace

logger = TTY::Logger.new(output: $stdout) do |config|
  config.metadata = [:time]
  config.level = min_level
  config.handlers = [[:console, { enable_color: tty }]]
end

svc_colors = {
  "api" => :cyan,
  "streamer" => :magenta,
  "indexer" => :blue,
  "logger" => :yellow,
  "ai" => :green,
  "updater" => :bright_blue,
  "web" => :bright_cyan,
  "docs" => :white,
}

level_map = {
  "ERROR" => :error, "ERR" => :error, "FATAL" => :fatal,
  "WARN" => :warn, "WARNING" => :warn,
  "INFO" => :info, "DEBUG" => :debug, "TRACE" => :debug,
}

line_re = /^\[([a-z]+)\]\s*(.*)$/
tsed_re = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)\]\s+\[([A-Z]+)\s*\]\s+\[([^\]]+)\]\s+-\s+(.*)$/
py_log_re = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:,\d+)?\s+(INFO|WARNING|WARN|ERROR|CRITICAL|DEBUG)\s+(\S+)\s+(.*)$/
uvicorn_re = /^(INFO|WARNING|WARN|ERROR|CRITICAL|DEBUG):\s+(.*)$/

buffers = {}

emit_json = lambda do |svc, svc_tag, obj, fallback_lvl = "INFO"|
  obj = obj.dup
  obj.delete("time")
  obj.delete("timestamp")
  obj.delete("ts")
  obj.delete("app")
  obj.delete("service")
  lvl = (obj.delete("level") || obj.delete("lvl") || fallback_lvl).to_s.upcase
  msg = (obj.delete("msg") || obj.delete("message") || obj.delete("event") || "").to_s
  method = level_map.fetch(lvl, :info)
  fields = obj.each_with_object({}) { |(k, v), h| h[k.to_sym] = v }
  logger.public_send(method, "#{svc_tag} #{msg}".rstrip, **fields)
end

$stdin.each_line do |raw|
  raw = raw.sub(/\r?\n\z/, "")
  m = line_re.match(raw)
  unless m
    puts raw
    next
  end
  svc, rest = m[1], m[2]
  clean = rest.gsub(/\e\[[0-9;]*[mK]/, "")
  color = svc_colors.fetch(svc, :white)
  svc_tag = pastel.bold.public_send(color, "[#{svc}]")

  if buffers.key?(svc)
    buf = buffers[svc]
    buf[:lines] << clean
    if clean.strip == "}"
      buffers.delete(svc)
      begin
        obj = JSON.parse(buf[:lines].join("\n"))
        if obj.is_a?(Hash)
          emit_json.call(svc, svc_tag, obj, buf[:lvl])
          next
        end
      rescue JSON::ParserError
      end
      buf[:lines].each { |l| puts "#{svc_tag} #{l}" }
    end
    next
  end

  if (tm = tsed_re.match(clean))
    lvl, _tag, body = tm[2].upcase, tm[3], tm[4]
    if body.strip == "{"
      buffers[svc] = { lvl: lvl, lines: ["{"] }
      next
    end
    logger.public_send(level_map.fetch(lvl, :info), "#{svc_tag} #{body}")
    next
  end

  if (pm = py_log_re.match(clean))
    lvl, _mod, body = pm[1].upcase, pm[2], pm[3]
    logger.public_send(level_map.fetch(lvl, :info), "#{svc_tag} #{body}")
    next
  end

  if (um = uvicorn_re.match(clean))
    lvl, body = um[1].upcase, um[2]
    logger.public_send(level_map.fetch(lvl, :info), "#{svc_tag} #{body}")
    next
  end

  unless clean.start_with?("{")
    puts "#{svc_tag} #{rest}"
    next
  end
  begin
    obj = JSON.parse(clean)
  rescue JSON::ParserError
    puts "#{svc_tag} #{rest}"
    next
  end
  unless obj.is_a?(Hash)
    puts "#{svc_tag} #{rest}"
    next
  end
  emit_json.call(svc, svc_tag, obj)
end
'
}

tail_local_logs() {
  local lines="$1" follow="$2"; shift 2
  local s files=()
  for s in "$@"; do
    [ -f "$RUN_LOGS/$s.log" ] && files+=("$RUN_LOGS/$s.log")
  done
  if [ "${#files[@]}" -eq 0 ]; then
    echo "no local log files found in $RUN_LOGS" >&2
    return 1
  fi
  if [ "$follow" = 1 ]; then
    tail -n "$lines" -F "${files[@]}" | awk '
      /^==> .* <==$/ { sub(/^==> .*\//, ""); sub(/\.log <==$/, ""); svc=$0; next }
      { if (svc != "") print "[" svc "] " $0; else print $0 }
    ' | format_logs
  else
    for s in "$@"; do
      [ -f "$RUN_LOGS/$s.log" ] || continue
      tail -n "$lines" "$RUN_LOGS/$s.log" | sed "s/^/[$s] /"
    done | format_logs
  fi
}

# Reads supervisor-managed output or local service logs; service prefixes allow a single service to be selected.
tail_logs() {
  local s pattern context lines="${LOG_LINES:-20}" use_local=0 follow=1
  local -a svcs=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --local) use_local=1; shift ;;
      --no-follow) follow=0; shift ;;
      -n|--lines) lines="${2:-20}"; shift 2 ;;
      *) svcs+=("$1"); shift ;;
    esac
  done
  if ! [[ "$lines" =~ ^[0-9]+$ ]]; then
    echo "LOG_LINES must be a non-negative integer" >&2
    return 2
  fi
  set -- "${svcs[@]+"${svcs[@]}"}"
  for s in "$@"; do
    [ "$s" = all ] && continue
    case " $SERVICES " in
      *" $s "*) ;;
      *) echo "unknown service: $s" >&2; return 2 ;;
    esac
  done

  local container="${WORKSPACE_CONTAINER_NAME:-}"
  if [ "$use_local" = 1 ] || [ -z "$container" ]; then
    if [ "$#" -eq 0 ] || [ "$1" = all ]; then
      tail_local_logs "$lines" "$follow" $SERVICES
    else
      tail_local_logs "$lines" "$follow" "$@"
    fi
    return
  fi

  local -a docker_command=(docker)
  if [ -z "${DOCKER_HOST:-}" ] && [ -z "${DOCKER_CONTEXT:-}" ] && [ -S /var/run/docker.sock ] && [ ! -w /var/run/docker.sock ]; then
    context="$(docker context show)" || return 1
    if [ "$context" = default ]; then
      if ! sudo -n true; then
        echo "Docker socket is not writable and passwordless sudo is unavailable; cannot read supervisor output" >&2
        return 1
      fi
      docker_command=(sudo -n docker --host unix:///var/run/docker.sock)
    fi
  fi
  local -a follow_flag=()
  [ "$follow" = 1 ] && follow_flag=(--follow)
  if [ "$#" -eq 0 ] || [ "$1" = all ]; then
    "${docker_command[@]}" logs --tail "$lines" "${follow_flag[@]+"${follow_flag[@]}"}" "$container" | format_logs
    return
  fi
  pattern="$(printf '%s\n' "$@" | paste -sd'|' -)"
  "${docker_command[@]}" logs --tail "$lines" "${follow_flag[@]+"${follow_flag[@]}"}" "$container" | grep --line-buffered -E "^\[($pattern)\] " | format_logs
}

run_doctor() {
  local ok=0
  echo "=== Flixer Stack Doctor ==="
  for dep in "postgres:5432" "redis:6379" "meilisearch:7700"; do
    local host="${dep%%:*}" port="${dep##*:}"
    if (exec 3<>"/dev/tcp/$host/$port") 2>/dev/null; then
      echo "[ok] $host:$port reachable"
    elif (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
      echo "[ok] 127.0.0.1:$port reachable"
    else
      echo "[fail] $host:$port unreachable"
      ok=1
    fi
  done
  if [ -d "$ROOT/flixer-data" ] && [ -w "$ROOT/flixer-data" ]; then
    echo "[ok] data dir writable ($ROOT/flixer-data)"
  else
    echo "[fail] data dir missing or not writable ($ROOT/flixer-data)"
    ok=1
  fi
  if [ -s "${APP_SECRET_FILE:-$RUN/app-secret}" ]; then
    echo "[ok] app-secret present"
  else
    echo "[warn] app-secret not yet published ($RUN/app-secret)"
  fi
  if [ -f "$ROOT/flixer/.env" ]; then
    echo "[ok] flixer/.env present"
  else
    echo "[warn] flixer/.env missing"
  fi
  for s in $SERVICES; do
    local port; port="$(port_for "$s")"
    if is_ready "$s"; then
      echo "[ok] $s ready on :$port"
    elif is_running "$s"; then
      echo "[warn] $s running (starting/not listening on :$port)"
    else
      echo "[info] $s stopped (:$port)"
    fi
  done
  return "$ok"
}

targets() {
  local -a list=()
  for arg in "$@"; do
    case "$arg" in
      --wait|--timeout=*) ;;
      all) echo $SERVICES; return ;;
      *) list+=("$arg") ;;
    esac
  done
  if [ "${#list[@]}" -eq 0 ]; then echo $SERVICES; else echo "${list[*]}"; fi
}

parse_wait_args() {
  WAIT_FOR_READY=0
  WAIT_TIMEOUT=45
  for arg in "$@"; do
    case "$arg" in
      --wait) WAIT_FOR_READY=1 ;;
      --timeout=*) WAIT_TIMEOUT="${arg#--timeout=}" ;;
    esac
  done
}

case "${1:-status}" in
  start)
    parse_wait_args "${@:2}"
    svcs="$(targets "${@:2}")"
    reset_secret $svcs
    each_parallel start_one $svcs
    [ "$WAIT_FOR_READY" = 1 ] && wait_ready "$WAIT_TIMEOUT" $svcs
    ;;
  stop) each_parallel stop_one $(targets "${@:2}") ;;
  restart)
    parse_wait_args "${@:2}"
    svcs="$(targets "${@:2}")"
    each_parallel stop_one $svcs
    reset_secret $svcs
    each_parallel start_one $svcs
    [ "$WAIT_FOR_READY" = 1 ] && wait_ready "$WAIT_TIMEOUT" $svcs
    ;;
  status) {
    for s in $SERVICES; do
      port="$(port_for "$s")"
      if is_running "$s"; then
        pid="$(find_pids "$s" | head -n 1)"
        if is_ready "$s"; then
          printf '%s\t%s\t%s\n' "$s" "ready" "127.0.0.1:$port (pid $pid)"
        else
          printf '%s\t%s\t%s\n' "$s" "not ready" "127.0.0.1:$port (pid $pid)"
        fi
      else
        printf '%s\t%s\t%s\n' "$s" "stopped" ":$port"
      fi
    done
  } | ruby -rtty-table -rpastel -e '
pastel = Pastel.new(enabled: $stdout.tty?)
rows = $stdin.each_line.map do |line|
  svc, state, details = line.chomp.split("\t", 3)
  badge = case state
          when "ready" then pastel.green.bold("● ready")
          when "running" then pastel.cyan.bold("● running")
          when "not ready" then pastel.yellow.bold("◐ starting")
          else pastel.dim("○ stopped")
          end
  [pastel.bold(svc), badge, details]
end
table = TTY::Table.new(header: [pastel.bold("Service"), pastel.bold("State"), pastel.bold("Details")], rows: rows)
puts table.render($stdout.tty? ? :unicode : :ascii, padding: [0, 1])
' ;;
  logs) tail_logs "${@:2}" ;;
  doctor) run_doctor ;;
  *) echo "usage: flixer-stack [start|stop|restart|status|logs|doctor] [--wait] [--local] [all|service...]"; exit 1 ;;
esac
EOS
chmod +x "$HOME/bin/flixer-stack"

# Dependencies; reinstalled only when the lockfile changes.
install_node() {
  local dir="$ROOT/$1" stamp="$ROOT/$1/node_modules/.lock-hash"
  local hash; hash="$(sha256sum "$dir/package-lock.json" | cut -d' ' -f1)"
  if [ ! -f "$stamp" ] || [ "$(cat "$stamp")" != "$hash" ]; then
    (cd "$dir" && npm ci && echo "$hash" > "$stamp")
  fi
}
install_node flixer
install_node flixer-web
install_node flixer-docs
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

# Install Graphify CLI/MCP and Antigravity integration for codebase knowledge-graph navigation.
grep -qxF 'graphify-out/' "$HOME/.gitignore_global" 2>/dev/null || echo 'graphify-out/' >> "$HOME/.gitignore_global"
git config --global core.excludesfile "$HOME/.gitignore_global"
if ! command -v uv >/dev/null 2>&1; then
  curl -LsSf https://astral.sh/uv/install.sh | sh
fi
if ! command -v graphify >/dev/null 2>&1 || ! command -v graphify-mcp >/dev/null 2>&1; then
  uv tool install --with mcp graphifyy || echo "Warning: failed to install graphifyy; continuing." >&2
fi
if command -v graphify >/dev/null 2>&1; then
  if [ ! -f "$ROOT/.agents/rules/graphify.md" ]; then
    (cd "$ROOT" && graphify antigravity install) || true
  fi
  mkdir -p "$HOME/.gemini/antigravity"
  ROOT="$ROOT" node -e '
    const fs = require("fs");
    const path = process.argv[1];
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(path, "utf8")); } catch {}
    cfg.mcpServers = cfg.mcpServers || {};
    if (!cfg.mcpServers.graphify) {
      cfg.mcpServers.graphify = {
        command: process.env.HOME + "/.local/bin/graphify-mcp",
        args: [process.env.ROOT + "/graphify-out/graph.json"]
      };
      fs.writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
    }
  ' "$HOME/.gemini/antigravity/mcp_config.json" || true

  # Build missing per-repo AST graphs and merge them into the workspace graph without blocking startup.
  if [ ! -f "$ROOT/graphify-out/graph.json" ]; then
    (
      mkdir -p "$ROOT/graphify-out"
      graphs=()
      for repo in flixer flixer-web flixer-indexer flixer-streamer flixer-updater flixer-ai flixer-logger flixer-fetcher; do
        if [ -d "$ROOT/$repo/.git" ]; then
          if [ ! -f "$ROOT/$repo/graphify-out/graph.json" ]; then
            (cd "$ROOT/$repo" && graphify update .) >/dev/null 2>&1 || true
          fi
          if [ -f "$ROOT/$repo/graphify-out/graph.json" ]; then
            graphs+=("$ROOT/$repo/graphify-out/graph.json")
          fi
        fi
      done
      if [ "${#graphs[@]}" -gt 0 ]; then
        graphify merge-graphs "${graphs[@]}" --out "$ROOT/graphify-out/graph.json" >/dev/null 2>&1 || true
      fi
    ) &
  fi
fi

# Existing workspaces were built before ping was added to the image.
command -v ping >/dev/null 2>&1 || { sudo apt-get update -qq && sudo apt-get install -y -qq --no-install-recommends iputils-ping; } || true

# The indexer and streamer run inside this workspace, so their service names resolve to it (as in Compose).
grep -qE '(^|[[:space:]])indexer([[:space:]]|$)' /etc/hosts || echo "127.0.0.1 indexer streamer" | sudo tee -a /etc/hosts >/dev/null

# Wait for the sidecars, then start.
for _ in $(seq 1 60); do
  pg_isready -h postgres -U flixer -q && redis-cli -h redis ping >/dev/null 2>&1 && break
  sleep 1
done

flixer-stack restart
echo "Flixer dev stack started. Use 'flixer-stack status|logs <service>|restart <service>'."
