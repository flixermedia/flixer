# Flixer Buddy Federation Protocol & Administration Guide

## 1. Overview & Architecture

Flixer Buddy Federation enables independently operated Flixer servers to pair mutually and share capabilities across seven integrated domains:

1. **User Federation & Blocking** (`users.v1`)
2. **Federated Messaging** (`messaging.v1`)
3. **Federated Watch Parties** (`parties.v1`)
4. **Federated Voice & Video Calls** (`calls.v1`)
5. **Federated Content Payments** (`payments.v1`)
6. **Federated Metadata Synchronisation** (`metadata.sync.v1`)
7. **Admin-Initiated Media Discovery & Transfer** (`media.share.v1`)

All server-to-server (S2S) endpoints live under `/api/federation/v1/*` (`BuddyFederationController`) and reuse `BuddyAuthMiddleware`, `BuddyHttpClient`, and `BuddyReplayService`.

---

## 2. Authentication, Actor Assertions & Security

### Server-to-Server Request Signing
Every signed S2S request includes:
- `x-flixer-server-id`: Sender's `BuddyIdentity.serverId`
- `x-flixer-timestamp`: Unix epoch ms (validated within `±300s`)
- `x-flixer-nonce`: Cryptographic nonce consumed once for `600s` via Redis `SET NX EX` (with PostgreSQL `buddy_nonces` fallback)
- `x-flixer-signature`: Ed25519 signature over `METHOD\nPATH_WITH_QUERY\nTIMESTAMP\nNONCE\nSHA256(BODY)`

### User-Scoped Actor Assertions (`x-flixer-actor`)
When an authenticated local user initiates a cross-server action (search, friend request, DM, call signal, watch party join, checkout), the originating server signs a 60-second Ed25519 assertion (`signActorAssertion`) containing `{ iss, sub, username, displayName, avatarUrl, iat, exp, jti }`.
`BuddyAuthMiddleware` verifies `iss === buddy.remoteServerId` against `buddy.publicKey` so a compromised server can never impersonate users of a third server or local administrators.

### SSRF & Transport Safety
- `BuddyHttpClient` resolves DNS (`verbatim: true`), validates IP ranges via `ipaddr.js` (blocking loopback/RFC1918/link-local unless `allowPrivateNetworks` is explicitly enabled), pins the resolved IP on the socket, rejects 3xx redirects, and enforces `https://` unless `allowInsecureHttp` is enabled.

---

## 3. Federated Content Payments Architecture

Flixer uses embedded card-on-file (`StripeProvider` `SetupIntent`/`PaymentIntent` and `SquareProvider` Web Payments `sourceId`). To preserve merchant-of-record boundaries and domain-bound webhooks:
1. **Server A** calls `POST /api/federation/v1/payments/checkout-sessions` on **Server B** (content owner).
2. **Server B** creates a `FederatedCheckoutSession` with a short-lived `handoffTokenHash` and returns `https://server-b/federated-checkout/<sessionId>?t=<token>`.
3. The buyer completes payment directly on **Server B's domain** using Server B's Stripe/Square credentials.
4. **Server B** verifies the charge server-side via `provider.retrieveCharge()`, records an authoritative `FederatedEntitlement` (`ownerRole = "host"`), and redirects back to Server A.
5. **Server A** never trusts redirect query parameters alone—it calls `GET /api/federation/v1/payments/checkout-sessions/:sessionId` (signed S2S) to confirm `status === "paid"`.
6. **Playback Gate:** `BuddyPlaybackService.createSessionForBuddy` enforces `assertHostPlaybackAllowed()`, returning `402 PaymentRequired` if no active host entitlement exists.

---

## 4. Federated Metadata Sync & Precedence

- Deterministic matching uses `tmdb`, `imdb`, `tvdb`, and `musicbrainz` IDs + `type` + season/episode numbers before falling back to normalized `(title, year)`.
- Only **missing** fields/assets (descriptions, genres, posters/backdrops/logos, theme audio, trickplay manifests) are pulled.
- Locally curated fields listed in `MediaItem.editedFields` are never overwritten unless `force: true` is explicitly passed.
- Provenance is recorded in `MediaItem.metadataProvenance`.
- Raw copyrighted media files are never exposed via metadata endpoints.

---

## 5. Admin Configuration (`Admin -> Buddies`)

Administrators configure each paired Buddy independently:
- **Master & Catalogue:** `sharingEnabled`, `allowCatalogueVisibility`, `allowRemotePlayback`, `allowTranscoding`, `maxConcurrentStreams`, `sharedLibraryIds`.
- **Ecosystem Toggles:** `allowUserFederation`, `allowMessaging`, `allowWatchParties`, `allowCalls`, `allowFederatedPayments`, `allowMetadataSync` (with asset-level `metadataSyncPolicy`), `allowMediaDiscovery`, `allowMediaTransfer` (`approval_required` vs `auto`).
- **Discover & Share Tab:** Browse discoverable media on connected Buddies, request imports into a local library, approve/reject incoming share requests, and cancel/retry transfers.
