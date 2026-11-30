<div align="center">

<img src="https://raw.githubusercontent.com/flixermedia/flixer/main/resources/logo/flixer-logo.png" alt="Flixer logo" width="112" />

# Flixer Features

**Your media, your server, your rules.**

[README](README.md) · [Install Flixer](https://get.flixer.dev) · [Documentation](https://docs.flixer.dev) · [Report an issue](https://github.com/flixermedia/flixer/issues)

</div>

---

> [!WARNING]
> **Under active development.** Flixer components and capabilities may change. Review release notes before upgrading production installations.

A platform-wide overview of what Flixer does, grouped by component.

| Component | Role |
| --- | --- |
| [Flixer](README.md) | Core Ts.ED/Fastify API: auth, OIDC, libraries, catalogue, playback tokens, chat, requests, payments, admin, backups. |
| [Flixer Web](https://github.com/flixermedia/flixer-web) | Vue 3 web app and Capacitor mobile/TV apps: browsing, players, page builder, chat, settings, admin dashboard. |
| [Flixer Streamer](https://github.com/flixermedia/flixer-streamer) | Go media-delivery service: Direct Play, remux, transcoding, VOD/live HLS, subtitles, lyrics, trickplay. |
| [Flixer Indexer](https://github.com/flixermedia/flixer-indexer) | Go scanner and enrichment pipeline: library scans, metadata, artwork, probing, subtitles, lyrics, themes. |
| [Flixer Logger](https://github.com/flixermedia/flixer-logger) | Go log store: deployment-scoped Pebble persistence, trace correlation, search, analytics, live SSE tailing. |
| [Flixer Updater](https://github.com/flixermedia/flixer-updater) | Go sidecar: pre-update PostgreSQL backups, ordered Compose updates, health checks, rollbacks, restores. |
| [Flixer AI](https://github.com/flixermedia/flixer-ai) | Optional Python service: local TF-IDF and ONNX embedding recommendations. |
| [Flixer Plugins](https://github.com/flixermedia/flixer-plugins) | Official versioned catalogue, JSON schemas, and sandboxed WASI plugins (such as `flixer.oauth`). |

---

## Flixer (Core API)

### Accounts, Auth & Identity

- **Registration & sessions:** Admin-controlled public registration, optional email verification, password login, per-device session listing/revocation, and self-service account deletion.
- **Passkeys (WebAuthn):** Passkey sign-in, registration, removal, second-factor verification, and per-account "passkey required" mode.
- **External OAuth & OIDC Provider:** Sign in via external OAuth2 providers, or use Flixer itself as an **OpenID Connect (OIDC) Identity Provider** with PKCE, consent screens, and resource scopes (`Admin > OAuth Applications`).
- **Users & API keys:** Personal API keys, server-synced user preferences (language, theme), avatars, and full admin user management (roles, password resets, session revocation).

### Invitations

- Shareable invite links (`Admin > Settings > Invites`) that work even when public registration is disabled, with usage limits, expiry dates, library access policies, and optional membership duration.
- **Cross-server provisioning:** Invites can target Flixer or a linked **Jellyfin, Emby, Plex, or custom** server (credentials stored encrypted; failed redemptions roll back).
- Integrates with optional paid registration (waivable per invite).

### Libraries, Storage & Media Organization

- **Library types:** Movies, TV shows, music, and mixed libraries spanning one or more folders, using opaque media root IDs.
- **Network storage:** Encrypted SMB shares managed in the UI, plus Linux Compose support for **NFS, WebDAV, and S3/MinIO** mounts (`deploy/docker/docker-compose.network-storage.yml`).
- **Targeted scans:** Full, forced, trickplay-only, and folder-scoped scans; removing a library cancels its queued/running indexer tasks.
- **Media organization & duplicates:** Preview-first file/folder organization plans with templates, reconciliation/recovery, per-library write/NFO switches (`deploy/docker/docker-compose.media-organization.yml`), and duplicate suggestions.

### Catalogue & Playback

- **Discovery:** Home feed (featured, recently added, continue watching), browse by kind, genre-filtered search, person pages, watch-later/up-next queues, and automatic collections.
- **Admin media editor:** Edit metadata, upload/remove artwork, lock fields against overwrites, and rescan individual items, series, seasons, or albums.
- **Authorized playback:** Short-lived HS256 playback tokens and AES-256-GCM-encrypted media locators, direct-play decisions, and cross-season next-episode lookup.
- **Segments & chapters:** Timestamp-only chapter titles are numbered automatically; skippable segments (`intro`, `recap`, `credits`, `preview`, `break`) resolve from manual overrides, TheIntroDB (with IntroDB fallback), plugins, or chapter titles.
- **Trailers & black-bar cropping:** Optional on-demand YouTube trailer caching via `yt-dlp` (up to 20 min / 250 MiB under `DATA_DIR/cache/trailers`), plus configurable automatic embedded black-bar cropping in the web player.
- **Live TV / IPTV:** EPG guide and authorized IPTV live HLS streaming.

### Social, Chat & Calls

- **Friends & profiles:** Friend requests, configurable one-time/expiring friend-invite links, and public, friends-only, or hidden profile visibility.
- **Encrypted direct chat:** MLS-encrypted direct messaging, presence, and unread counts.
- **Watch & listen parties:** Public, friends-only, or invite-only synchronized playback rooms.
- **E2E-encrypted audio/video calls:** Optional peer-to-peer WebRTC calls in direct chats and mesh voice chat (up to 6 participants) in parties, using MLS-encrypted signalling and admin-configured STUN/TURN.

### Requests, AI & Plugins

- **Media requests:** Optional Jellyseerr-style request workflow searching TMDB (movies/shows) and Discogs (albums) and routing approved requests to **Sonarr, Radarr, or Lidarr** with quotas and auto-approve.
- **AI recommendations:** Optional integration with `flixer-ai` for personalized and similar-title recommendations (`Admin > Settings > AI`).
- **WASI plugins:** Versioned plugin installation with SHA-256 verification and explicit admin permission approval.

### Webhooks, Notifications & Issues

- **Personal playback webhooks:** Disabled by default; users can manage up to 10 personal webhooks (subject to admin regex/URL allowlists) emitting `playback.started`, `paused`, `resumed`, and `stopped`.
- **Notifications:** In-app notification feed and Web Push (VAPID) notifications for new media and server events.
- **Issue reports:** Users can report media or playback issues directly to administrators.

### Analytics, Monetization & Ads

> [!NOTE]
> Payments and video advertisements are **disabled by default** and intended for operators running paid or community servers.

- **Analytics (`Admin > Analytics`):** Watch history and playback duration tracking (90-day retention), video/music rankings, ad view metrics, and payment order/subscription snapshots.
- **Payments (Stripe or Square):** One-time purchases, rentals (from purchase or first play), recurring monthly/yearly subscriptions with free trials and grace periods, paid registration, coupons, tax, refunds, and complimentary access grants.
- **Video advertisements:** Chunked MP4 upload (up to 100 MiB under `DATA_DIR/advertisements`), pre-roll/mid-roll placement, skippable timers, content targeting, and plan/product exemptions.

### Operations & Maintenance

- **Setup & migration:** Guided first-run setup wizard, SMTP email configuration, hardware transcoding settings, and database transfer tools.
- **Backups & updates:** Encrypted `.flxbak` archive creation, download, and restore; version pinning, auto-updates, and rollbacks via `flixer-updater`.
- **Observability:** Background job queue management, live push channel, centralized logging (`flixer-logger`), Sentry error monitoring, and OpenAPI documentation.

---

## Flixer Web (Frontend & Native Apps)

- **Web & TV interface:** Responsive Vue 3 / Tailwind CSS v4 app with desktop/mobile layouts, dark/light/auto themes, i18n (English, German, Spanish), and a dedicated **1280×720 TV mode** with Quick Connect QR sign-in.
- **Native Capacitor apps:** Android, Android TV, and iOS wrappers with persistent revalidated artwork caching and offline audio downloads.
- **Custom page builder:** Drag-and-drop block editor (`Admin > Settings > Appearance > Custom`) for custom sign-in pages and standalone public or private pages with drafts, scheduling, and version history.
- **Video player:** Direct Play/remux/transcode indicator, trickplay hover previews, quality picker, embedded/external subtitles, picture-in-picture, persistent corner mini-player, chapter cards, auto-skip segments, and next-episode countdown.
- **Music player:** Persistent audio queue, shuffle/repeat, equalizer, audio visualizer, and word/line-synced lyrics with click-to-seek and Unison attribution.
- **Admin dashboard:** Overview, activity feed, live log viewer, users, devices, active streams, libraries, indexer queues/tasks, scheduled tasks, transcoding, backups, and updates.

---

## Flixer Streamer

- **Media delivery:** HTTP range requests (`206 Partial Content`), Direct Play, Direct Stream (fragmented MP4/WebM), H.264/AAC transcoding (NVENC, QSV, VAAPI, AMF, x264), VOD HLS, and IPTV live HLS proxying (public upstream IPs only).
- **Security:** Short-lived HS256 JWT validation, AES-256-GCM encrypted media locators, strict media-root containment, and admin session endpoints.
- **Sidecars & trickplay:** Embedded/external WebVTT subtitles, sidecar lyrics, and trickplay HLS image playlists (`tiles.m3u8`) with Jellyscrub `.bif` fallback.
- **Operations:** Runtime settings pulled from Flixer, `/streamer/healthz`, stdout + `flixer-logger` export, Sentry, multi-arch Docker image.

---

## Flixer Indexer

- **Scanning & watching:** Movie, TV, music, and mixed library recognition; filename parsing; filesystem watcher for subtree updates; size/mtime skip checks; and single-item/series/season/album rescans.
- **Asynq pipeline:** Separate Redis-backed queues (`scan`, `identify`, `metadata`, `images`, `probe`, `refresh`, `trickplay`, `intro`, `themes`) with per-queue concurrency, pause/resume, cancel, and retry.
- **Metadata & lyrics:** TMDB, TVDB, OMDb, Fanart.tv, TheAudioDB, Discogs, MusicBrainz, AniDB, AniList, TheIntroDB/IntroDB, and LRCLIB/Unison (with TTML-to-LRC conversion), prioritizing local `.nfo` and artwork.
- **Technical & extras:** FFprobe analysis, trickplay thumbnail generation, OpenSubtitles search/download (hash or ID), and optional ThemerrDB theme songs (`theme.mp3` via `yt-dlp` and `ffmpeg`).
- **Operations:** HMAC-signed internal API, runtime settings reload, stdout + `flixer-logger` export, Sentry, multi-arch Docker image.

---

## Flixer Logger, Updater & AI

- **Flixer Logger:** Deployment-scoped Pebble log store (`DATA_DIR/logs/logger/pebble`), indexed search, trace correlation, analytics, live SSE streaming, retention/quota/rate-limit policies, and `SIGUSR1` checkpoint backups.
- **Flixer Updater:** Internal Compose sidecar that takes a PostgreSQL safety backup, pins versions, rolls out updates (`logger` → `ai` → `streamer` → `indexer` → `web` → `api`), verifies health, and rolls back on failure.
- **Flixer AI:** Stateless Python recommendation service selecting `mini` (≥ 1.2 GiB RAM), `micro` (≥ 512 MiB), or `classic` (TF-IDF) automatically, with models cached under `DATA_DIR/ai/models`.

---

<div align="center">

**Your media. Your server. Your rules.**

</div>
