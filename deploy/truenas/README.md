# Flixer on TrueNAS SCALE (24.10+)

TrueNAS SCALE 24.10 (Electric Eel) and newer run native Docker and Docker Compose. [`docker-compose.yml`](docker-compose.yml) is self-contained (with initialization inlined) so it works directly in the TrueNAS UI or via CLI.

## 1. Prepare ZFS Datasets

1. In **Datasets**, create an `apps/flixer` dataset using the **Apps** share preset (POSIX permissions).
    > **Important:** Avoid `SMB` / `NFSv4` restricted ACL modes on `DATA_DIR`, because `data-init` runs `chown` (`1000:1000` for Flixer services and `70:70` for PostgreSQL).
2. Ensure your media dataset (e.g. `/mnt/tank/media`) is readable by UID `1000` (or `apps`, UID `568` if mapped).

## 2. Deploy via TrueNAS UI (Install via YAML)

1. Open **Apps → Discover Apps → Custom App → Install via YAML**.
2. Name the app `flixer`.
3. Paste the contents of [`docker-compose.yml`](docker-compose.yml) and replace `/mnt/tank/apps/flixer` and `/mnt/tank/media` with your dataset paths.
4. Save and wait for all containers to become healthy, then open `http://<truenas-ip>:8080` to complete the setup wizard.

## 3. Deploy via CLI (SSH / Dockge)

```bash
mkdir -p /mnt/tank/apps/flixer-compose && cd /mnt/tank/apps/flixer-compose
curl -fsSL https://raw.githubusercontent.com/flixermedia/flixer/main/deploy/truenas/docker-compose.yml -o docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/flixermedia/flixer/main/deploy/truenas/.env.example -o .env
# Edit .env with your pool paths, then start:
docker compose up -d
```

## Hardware Transcoding

- **Intel Quick Sync / AMD VA-API**: Uncomment `devices` and `group_add` under `streamer` in `docker-compose.yml`.
- **NVIDIA NVENC**: Ensure NVIDIA drivers are enabled in TrueNAS **Apps → Configuration → Settings** and add the GPU reservation block from [`../docker/docker-compose.gpu-nvidia.yml`](../docker/docker-compose.gpu-nvidia.yml) to `streamer`.
