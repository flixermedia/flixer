# Coder template: full Flixer dev stack

A [Coder](https://coder.com) template that gives each workspace the whole stack:

| Service                                                       | Where                                 | Port    | Mode        |
| ------------------------------------------------------------- | ------------------------------------- | ------- | ----------- |
| flixer API (`npm start`)                                      | workspace (`supervisord`)             | 8083    | auto-start  |
| flixer-streamer (`go run`)                                    | workspace (`supervisord`)             | 8091    | auto-start  |
| flixer-indexer (`go run`)                                     | workspace (`supervisord`)             | 8092    | auto-start  |
| flixer-ai (Uvicorn)                                           | workspace (`supervisord`)             | 8094    | auto-start  |
| flixer-fetcher (`tsx watch`)                                  | workspace (`supervisord`)             | 8099    | auto-start  |
| flixer-updater (`go run`)                                     | workspace (`supervisord`)             | 8093    | auto-start  |
| flixer-logger (Go binary)                                     | workspace (`supervisord`), loopback   | 8098    | auto-start  |
| flixer-web (Vite dev server, HTTPS)                           | workspace (`supervisord`)             | 5175    | auto-start  |
| flixer-docs (Astro dev server, **Flixer Docs** app)           | workspace (`supervisord`)             | 3000    | on-demand   |
| flixer-cloud (**Flixer Cloud** app)                           | workspace (`supervisord`)             | 4173    | on-demand   |
| flixer-dj                                                     | workspace (`supervisord`)             | 8095    | on-demand   |
| PostgreSQL 16                                                 | sidecar container (`postgres`)        | 5432    | sidecar     |
| Redis 7                                                       | sidecar container (`redis`)           | 6379    | sidecar     |
| Job Queues (read-only pg-boss dashboard)                      | owner-only Coder app                  | 3000    | sidecar     |
| Redis Insight                                                 | owner-only Coder app                  | 5540    | sidecar     |
| Meilisearch 1.12                                              | sidecar container (`meilisearch`)     | 7700    | sidecar     |
| Tailscale                                                     | sidecar sharing the workspace network | tailnet | sidecar     |
| SMB                                                           | sidecar sharing the Tailscale network | 445     | sidecar     |

In the workspace the indexer and streamer run inside it, so `indexer` and `streamer` resolve to `127.0.0.1` (added to
`/etc/hosts` by the setup script) and default to `localhost`, while Postgres and Redis resolve as `postgres` and `redis`. The setup wizard pre-fills these, and administrators can change all four addresses
under Admin → Settings → Connections.

The workspace image has Node 26, Go 1.26, Python 3.12, Ruby 3.3 (with TTY Toolkit gems for `flixer-stack`), ffmpeg, PostgreSQL 17 client tools (`psql`, `pg_dump`, and `pg_restore`), and the Redis CLI. Postgres, Redis, and Meilisearch run as
sidecars on a per-workspace Docker network. Meilisearch uses the same `APP_SECRET` that Flixer publishes for the
streamer, and its index is persisted in its own Docker volume. Tailscale joins each workspace to your tailnet, and an
authenticated SMB share exposes `~/projects` to tailnet devices. Project repositories are stored in the persistent
workspace home volume mounted at `~/projects`. The workspace and Postgres share the persistent data volume mounted at
`~/projects/flixer-data` and `/data`, respectively; PostgreSQL stores its files under `database/`.

The workspace image also includes Playwright's Ubuntu Chromium system dependencies, fonts, and Xvfb for browser
tests. The browser itself is installed separately: from `~/projects/flixer-web`, run
`npx playwright install chromium` if the required Playwright browser is not already cached. Existing workspaces need
an upgrade to a template version built with these dependencies, or can install them immediately with
`npx playwright install-deps chromium`.

## Use

Requires a Coder deployment with Docker access on the provisioner host.

```sh
cd deploy/coder
coder templates push flixer-dev --directory .
```

By default the workspace image is built from `build/` on the provisioner host. Terraform hides the build output, so if
that build hangs, run `docker buildx build --progress=plain build` from `deploy/coder` on the provisioner host to see
which step stalls.

The **Publish Coder workspace image** GitHub Actions workflow publishes `ghcr.io/flixermedia/coder-flixer-workspace`
for `linux/amd64` and `linux/arm64` when the image build files change on `main`; it can also be run manually from
Actions on `main`. It publishes both `latest` and a tag matching the source commit SHA. To skip the provisioner build,
set the `workspace_image` template variable to one of these tags. The package must be public or pullable by the
provisioner host. A mutable `latest` tag does not automatically update an existing Terraform image resource; use a new
commit SHA tag to select a new image.

Then create a workspace from `flixer-dev`. On every start it clones the repos into `~/projects`, writes a `.env`
in each (random `JWT_SECRET`/`APP_SECRET`, wired to the local Postgres/Redis/Meilisearch), runs `npm ci` / `go mod download`
when needed and starts the services. Existing `.env` files keep provider keys (`TMDB_API_KEY`, `DISCOGS_TOKEN`, ...);
the startup script maintains Flixer's managed service URLs.
The startup script repairs ownership and tracked file modes in existing repository trees on the persistent projects volume
once per workspace user. It deliberately does not recurse into `flixer-data`, which can contain large media libraries.
Set the `tailscale_auth_key` and `smb_password` sensitive template variables in Coder before creating a workspace.
For an initial template push, use `coder templates push flixer-dev --directory . --variables-file /secure/path/flixer-coder.tfvars`
with a protected variables file kept outside the repository rather than putting secrets in shell history.

The workspace has the provisioner's `/var/run/docker.sock` mounted, so Docker CLI commands run from the workspace
use the provisioner's Docker daemon. This is not an isolated daemon: anyone with workspace access can control
containers and other resources managed by that daemon, so use this template only on a trusted deployment.

Open the **Flixer** app in the workspace page. Manage services from the terminal:

```sh
flixer-stack status
flixer-stack doctor
flixer-stack restart indexer
flixer-stack start docs          # start an optional on-demand service
flixer-stack logs ai
flixer-stack logs --local fetcher
flixer-stack reload              # regenerate supervisord.conf without full restart
```

`~/bin/flixer-stack` is symlinked directly to `~/projects/flixer/deploy/coder/bin/flixer-stack`, so `git pull` updates it immediately. Services are supervised by `supervisord` (`~/.flixer-run/supervisord.conf`) with automatic crash restarts, clean process-group teardown, log rotation (`20MB` × 3), and memory guardrails (`NODE_OPTIONS` / `GOMEMLIMIT`).
docker ps
```

After pushing the updated template and updating the workspace, open **Job Queues**
or **Redis Insight** from its Coder apps. The job dashboard uses the bundled
PostgreSQL database and is read-only. In Redis Insight, add a connection to host
`redis` on port `6379`. Redis Insight can modify Redis data; its Coder app is
restricted to the workspace owner. The dashboard version must be updated when
pg-boss changes to an incompatible schema version. If Flixer is configured to
use an external database or Redis server, these tools do not automatically
follow that configuration.

The setup starts `flixer-updater` on loopback in development mode. It exposes
authenticated status and logging, but does not update native checkouts or
restore backups: those operations require an isolated Compose deployment and
must not target the workspace's shared provisioner Docker daemon.

The setup attempts to clone `flixer-logger` without changing an existing
checkout. If the repository is unavailable, the rest of the stack continues
and logger startup reports the missing source. `flixer-stack restart logger`
builds the binary when its Go source, module files, toolchain or `GOFLAGS`
change, then starts it on loopback. Its Pebble data uses the existing
`~/projects/flixer-data/logs/logger` path and its owner bootstrap token is
private under `~/.flixer-run/logger`; back up that token securely. No logger
`.env` file is created. The logger refuses unsafe data-directory permissions.
The API, AI, Indexer, Streamer and Logger report their source version with a `-dev` suffix in
Coder; these are not published releases and are not eligible for Compose updates.
When the Vite development page is open, it also displays its own package version
with a `-dev` suffix if the API cannot query the web server's version endpoint.
The API automatically enrolls the local logger using this private owner file
when no logger connection is already configured. It retries while the logger
starts and keeps an encrypted pending management credential if registration
must be resumed. An expired local pending credential is replaced using the
private owner file for the same deployment. Existing logger connections and
pending manual pairings are never replaced. This bootstrap is loopback-only and grants the local API
access to the owner file; do not enable it for an untrusted workspace.
For connections created by this version of local bootstrap, the API checks
hourly and renews the management credential when fewer than 30 days remain.
Renewal requires the private owner file and validates the replacement before
saving it; an encrypted pending replacement is reused if validation fails.
If that pending replacement has expired, the API requests a new one using the
private owner file. Invalid or mismatched pending state still requires manual
recovery; existing credentials are not overwritten on failure.
Existing producer credentials are retained. Earlier local
connections lack the ownership marker and are not automatically adopted, so
replace those credentials manually before expiry. Manual connections and
pairings are never automatically renewed. An interrupted or failed owner
issuance response can leave an unused management credential that needs owner cleanup;
previous management credentials remain valid until expiry or owner revocation.

Service diagnostics are prefixed and written to the workspace supervisor;
`flixer-stack logs [service]` reads that output through Docker's logs API.
If the default Docker socket is not writable by the workspace user, the command
uses passwordless `sudo` for that local socket only. An explicitly configured
`DOCKER_HOST`, `DOCKER_CONTEXT`, or non-default Docker CLI context is used without this fallback. Docker access,
including through `sudo`, grants control over the provisioner's daemon.
The API, Indexer and Streamer no longer write application-managed log files,
and setup no longer creates or appends to `~/logs/<service>.log`. Existing
`~/logs` or `flixer-data/logs/*.log` files are left untouched; review them
manually before an operator archives or removes them. Logger event search and
live queries are available in Flixer Web > Admin > Logging.
Fresh-workspace and upgrade acceptance have not yet been verified.

## GitHub access

The template uses Coder's GitHub external authentication: `git` authenticates through the agent's credential helper and `gh`
reads `GH_TOKEN`, both as the GitHub account linked to the workspace owner. The Coder deployment needs a GitHub provider
(`CODER_EXTERNAL_AUTH_0_ID=github`, `CODER_EXTERNAL_AUTH_0_TYPE=github`, plus client ID and secret). On first workspace
creation Coder prompts the owner to link their account. Commits use the owner's Coder name and email. Check with `gh auth status`.
The web app installs its generated API client from the public npm registry; no GitHub Packages authentication is needed.

## Parameters

- **Git base URL**: where the repos are cloned from (default `https://github.com/flixermedia`). Private repos use Coder's git authentication.
- **Tailscale auth key**: required sensitive template variable `tailscale_auth_key`. It joins each active workspace to your tailnet as its own node. The Tailscale state persists across workspace restarts. Create a reusable auth key with only the access and lifetime you need; the Coder Docker host must provide `/dev/net/tun` and permit the `NET_ADMIN`/`NET_RAW` capabilities.
- **SMB password**: required sensitive template variable `smb_password`. Connect as user `coder` to `\\<workspace-tailnet-name>\projects` (Windows) or `smb://<workspace-tailnet-name>/projects` (macOS). If the name does not resolve, use the workspace's Tailscale IP instead, or enable MagicDNS and use the exact DNS name shown in the Tailscale admin console.
- **Public URL**: the browser address of the Flixer app, used for passkeys and links. Coder's app URL looks like
  `https://web--<agent>--<workspace>--<owner>.<wildcard-domain>`; it needs a wildcard access URL on your deployment.
  After changing it, update `APP_URL`, `FLIXER_PUBLIC_URL`, `PASSKEY_RP_ID` and `PASSKEY_ORIGINS` in `~/projects/flixer/.env`
  and run `flixer-stack restart api`. Empty means `http://localhost:5173`.
- **Media folder on the Docker host**: optional read-only mount at `/media`. Create libraries from it in the admin dashboard.
  Otherwise use `~/projects/flixer-data/media`. The API, streamer and indexer use
  `DATA_DIR=~/projects/flixer-data` (services inherit it as `DATA_PATH`), so config, avatars, media cache and backups all stay under that root.
  Flixer AI runs as a Python process in the workspace, calls the API at `127.0.0.1:8083`, and caches models under
  `~/projects/flixer-data/ai/models`. Its profile and model-download setting are in
  `~/projects/flixer-ai/.env` (`RECOMMENDER_PROFILE=auto|classic|micro|mini`, `ALLOW_DOWNLOADS=true|false`);
  restart it with `flixer-stack restart ai` after changing those values. The API's AI service URL is maintained as
  `FLIXER_AI_URL=http://localhost:8094` in `~/projects/flixer/.env`.
  Configure AI and logger Sentry reporting in General > Error Monitoring, including their DSNs.
  Restart the corresponding service after changes. The logger starts independently of the API
  and retries loading its monitoring settings until the API becomes available.

If you previously used the Docker host projects folder, it is no longer mounted and its contents are not migrated.
They remain on the host; separately copy or back up anything you need before applying this change.

The SMB service mounts the same persistent home and data volumes as the workspace and forces file operations to UID/GID 1000
(`coder`). Newly created files retain owner read/write/execute permissions, and directories retain owner
read/write/execute permissions, so the workspace user can continue working with them. The SMB service shares the
Tailscale network namespace and does not publish port 445 on the Docker host. It listens on the shared namespace's
interfaces; tailnet access is subject to your Tailscale ACLs, and SMB still requires the separate `coder` password.

Sensitive template variables are redacted in Coder interfaces, but Docker container configuration and Terraform state
can contain the Tailscale auth key and SMB password. Treat access to the Coder deployment, provisioner host, and
Terraform state as access to these credentials.

## Notes

- The Vite dev server uses a self-signed certificate, so the Coder app points at `https://localhost:5173`.
- The indexer watches library folders, which only works for paths inside the workspace; mounted network shares need `WATCH_RESCAN_INTERVAL`. The setup script points both the indexer and streamer at `~/projects/flixer-data/cache/trickplay`; the Vite proxy routes `/trickplay` to the streamer.
- The Tailscale Docker host must provide `/dev/net/tun` and allow the required network capabilities.
