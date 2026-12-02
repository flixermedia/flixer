<div align="center">

<img src="https://raw.githubusercontent.com/flixermedia/flixer/main/resources/logo/flixer-logo.png" alt="Flixer logo" width="112" />

# Flixer

**Your media, your server, your rules.**

[Install Flixer](https://get.flixer.dev) · [Documentation](https://docs.flixer.dev) · [Report an issue](https://github.com/flixermedia/flixer/issues) · [Features](FEATURES.md)

</div>

---

> [!WARNING]
> **Under active development.** Flixer components and integration contracts may change. Review release notes and back up your data before upgrading.

Flixer is a self-hosted media platform for organizing and streaming your own movies, shows, and other media. This repository provides the core backend API and the full-stack installer.

## Features

- Manage media libraries, users, and server settings from a web interface.
- Scan, enrich, and stream media through the Flixer web and native apps.
- Guided setup wizard for database, Redis, and initial administrator account.
- Local media folders or managed network shares (NFS, WebDAV, S3/MinIO, SMB).
- Built-in media requests, cross-server invites, in-dashboard updates/backups, centralized logging, optional AI recommendations, and optional monetization.

See [FEATURES.md](FEATURES.md) for the full feature breakdown.

### Flixer vs. Jellyfin vs. Plex

Why stitch together dozens of companion apps when Flixer does it all?

| Capability                                                         | Flixer      | Jellyfin            | Plex                          |
| ------------------------------------------------------------------ | ----------- | ------------------- | ----------------------------- |
| **Request System** (movies, shows, albums → Sonarr/Radarr/Lidarr)  | ✅ Built-in | Requires Jellyseerr | Requires Overseerr            |
| **Cross-Server Invites & Onboarding** (limits, expiry, auto-setup) | ✅ Built-in | Requires Wizarr     | Limited (no automation)       |
| **Media Organization Planner & Duplicate Detection**               | ✅ Built-in | ❌ No               | ❌ No                         |
| **In-Dashboard Updater & Encrypted Backups**                       | ✅ Built-in | Manual / scripts    | Manual                        |
| **Centralized Trace-Correlated Logging & Live Stream**             | ✅ Built-in | ❌ No               | ❌ No                         |
| **Self-Hosted AI Recommendations**                                 | ✅ Built-in | ❌ No               | ❌ No                         |
| **Drag-and-Drop Page Builder** (drafts & version history)          | ✅ Built-in | ❌ No               | ❌ No                         |
| **Managed Network Storage** (SMB, NFS, WebDAV, S3)                 | ✅ Built-in | Requires OS config  | Requires OS config            |
| **In-Player Issue Reports & Auto-Cropping**                        | ✅ Built-in | ❌ No               | ❌ No                         |
| **Optional Monetization** (Stripe, Square, subscriptions, ads)     | ✅ Built-in | ❌ No               | Plex Pass / external ads only |

## Install

Use the official installer at [get.flixer.dev](https://get.flixer.dev) to download the Compose stack, configure storage, and start Flixer.

### macOS and Linux (Docker)

Requires Docker and Docker Compose (on Debian/Ubuntu, the installer can install Docker for you):

```bash
curl -fsSL https://get.flixer.dev | bash
```

### Windows (WSL 2)

Requires WSL 2 with Ubuntu and Docker Engine installed inside WSL (Docker Desktop is not supported by this installer):

```powershell
wsl --install -d Ubuntu
Invoke-WebRequest -UseBasicParsing https://get.flixer.dev/install.ps1 -OutFile install-flixer.ps1
powershell -ExecutionPolicy Bypass -File .\install-flixer.ps1
```

### Baremetal (Debian / Ubuntu)

Native `systemd` installation using `.deb` packages from `apt.flixer.dev` (Debian 12/13 or Ubuntu 22.04/24.04, `amd64` / `arm64`):

```bash
curl -fsSL https://raw.githubusercontent.com/flixermedia/flixer/main/deploy/baremetal/install.sh | sudo bash
```

Pass `--no-ai` to skip `flixer-ai`, or `--update` to upgrade all Flixer packages via `apt`.

### Proxmox VE / Incus LXC

Create a Debian 13 LXC container using the [community-scripts](https://community-scripts.org) template:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/flixermedia/flixer/main/deploy/proxmox/ct/flixer.sh)"
```

Bind-mount host media folders into an unprivileged container with `pct set <CTID> -mp0 /mnt/media,mp=/media,ro=1`.

### Unraid

Deploy the full stack via **Docker Compose Manager** using [`deploy/unraid/docker-compose.yml`](deploy/unraid/docker-compose.yml) and [`deploy/unraid/.env.example`](deploy/unraid/.env.example), or use the Community Applications XML templates in [`deploy/unraid/templates/`](deploy/unraid/templates/). See [`deploy/unraid/README.md`](deploy/unraid/README.md) for setup and GPU passthrough instructions.

### TrueNAS SCALE (24.10+)

Paste [`deploy/truenas/docker-compose.yml`](deploy/truenas/docker-compose.yml) into **Apps → Discover Apps → Custom App → Install via YAML**, or deploy via CLI with [`deploy/truenas/.env.example`](deploy/truenas/.env.example). See [`deploy/truenas/README.md`](deploy/truenas/README.md) for ZFS dataset permissions and hardware transcoding.

### Finish setup

1. Open the URL printed by the installer (default `http://localhost:8080`).
2. Complete the setup wizard to connect PostgreSQL/Redis and create your admin account.
3. Add your media libraries.

AI recommendations are enabled by default and may download models on first use; pass `--no-ai` (macOS/Linux) or `-NoAi` (Windows) to disable them, or toggle `COMPOSE_PROFILES` in `.env` later.

## Manage your server

Use the management script from your installation directory (`start`, `stop`, `restart`, `update`, or `status`):

- **macOS/Linux:** `./manage.sh`
- **Windows:** `powershell -ExecutionPolicy Bypass -File "$HOME\flixer-management\manage.ps1"`

For version selection, database backups, and rollbacks, use **Admin > Updates** in the web dashboard.

> [!IMPORTANT]
> Running the installer with `--fresh` / `-Fresh` (and `--confirm-reset` / `-ConfirmReset` for unattended runs) moves `DATA_DIR` to a sibling `*.flixer-backup-*` directory and starts a fresh stack. Media folders and external databases are not deleted.

## Data locations

| Path                   | Contents                                                                  |
| ---------------------- | ------------------------------------------------------------------------- |
| `DATA_DIR`             | Settings, bundled PostgreSQL database, cache, avatars, backups, and logs. |
| `MEDIA_PATH`           | Media library root.                                                       |
| `DATA_DIR/meilisearch` | Bundled Meilisearch search index.                                         |
| `DATA_DIR/logs/logger` | Private Flixer Logger storage.                                            |

See [`.env.example`](.env.example) for environment configuration and [`docker-compose.yml`](docker-compose.yml) (plus optional overlays in [`deploy/docker/`](deploy/docker/)) for manual Compose setups.

## Troubleshooting

- **Setup stalls after database step:** Ensure Redis is reachable before the API starts.
- **Search authentication error:** Verify `APP_SECRET` matches across services and restart Meilisearch and the API.
- **View logs:** Run `docker compose logs -f` (or `docker compose logs -f <service>`) from your install directory.

For detailed guides, see [docs.flixer.dev](https://docs.flixer.dev) or [open an issue](https://github.com/flixermedia/flixer/issues).

## Ecosystem

| Repository                                                        | Purpose                                                          |
| ----------------------------------------------------------------- | ---------------------------------------------------------------- |
| [Flixer](https://github.com/flixermedia/flixer)                   | Core backend API, authentication, libraries, and administration. |
| [Flixer Web](https://github.com/flixermedia/flixer-web)           | Vue 3 web and Capacitor mobile/TV interface.                     |
| [Flixer Streamer](https://github.com/flixermedia/flixer-streamer) | Authorized media delivery and FFmpeg transcoding.                |
| [Flixer Indexer](https://github.com/flixermedia/flixer-indexer)   | Media discovery, metadata enrichment, probing, and trickplay.    |
| [Flixer Logger](https://github.com/flixermedia/flixer-logger)     | Structured service logs and event search.                        |
| [Flixer Updater](https://github.com/flixermedia/flixer-updater)   | In-dashboard Compose updates, backups, and rollbacks.            |
| [Flixer AI](https://github.com/flixermedia/flixer-ai)             | Optional self-hosted recommendation service.                     |
| [Flixer Plugins](https://github.com/flixermedia/flixer-plugins)   | Official plugin catalogue and JSON schemas.                      |
| [Flixer Invites](https://github.com/flixermedia/flixer-invites)   | Standalone invite management stack.                              |
| [Flixer APT](https://github.com/flixermedia/flixer-apt)           | Debian/Ubuntu `.deb` package repository.                         |
| [Flixer Cloud](https://github.com/flixermedia/flixer-cloud)       | Standalone marketing and account website.                        |
| [Flixer Docs](https://github.com/flixermedia/flixer-docs)         | Platform documentation site.                                     |

See the [ecosystem guide](https://docs.flixer.dev/ecosystem) for more details.

## Contributing

Bug reports, pull requests, and documentation improvements are welcome. For source-based development, clone sibling services and run:

```bash
docker compose -f deploy/docker/docker-compose.dev.yml up --build
```

See [FEATURES.md](FEATURES.md), [VERSION.md](VERSION.md), and [SECURITY.md](SECURITY.md) for more information.

## Licence

Check the applicable licence for each component before redistributing it.

---

<div align="center">

**Your media. Your server. Your rules.**

</div>
