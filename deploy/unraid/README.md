# Flixer on Unraid

Flixer can be deployed on Unraid using either **Docker Compose Manager** (recommended for a single-click full-stack setup) or the **Community Applications (CA) XML templates** in [`templates/`](templates/).

## Option 1: Docker Compose Manager (Recommended)

1. Install the **Docker Compose Manager** plugin from Community Applications.
2. In Unraid **Docker → Compose**, click **Add New Stack** and name it `flixer`.
3. Paste the contents of [`docker-compose.yml`](docker-compose.yml) into the Compose file editor.
4. Paste [` .env.example`](.env.example) into the `.env` editor and adjust `DATA_DIR` (default `/mnt/user/appdata/flixer`) and `MEDIA_PATH` (default `/mnt/user/media`).
5. Click **Compose Up** and open `http://<unraid-ip>:8080` to complete the setup wizard.

### Hardware Transcoding on Unraid

- **Intel Quick Sync / AMD VA-API**: Uncomment the `devices` and `group_add` sections under `streamer` in `docker-compose.yml`. Check your Unraid `/dev/dri` group IDs with `stat -c '%g' /dev/dri/renderD128`.
- **NVIDIA NVENC**: Install the **Nvidia Driver** plugin from Community Applications and merge the GPU reservation block from [`../docker/docker-compose.gpu-nvidia.yml`](../docker/docker-compose.gpu-nvidia.yml) into `streamer`.

---

## Option 2: Community Applications (CA) XML Templates

Because Flixer is a multi-container stack, individual CA XML templates require a shared custom Docker network and supporting datastores (`postgres`, `redis`, `meilisearch`):

1. Create the shared Docker network in the Unraid terminal:
    ```bash
    docker network create flixer
    ```
2. Copy the XML files from [`templates/`](templates/) to `/boot/config/plugins/dockerMan/templates-user/` on your Unraid flash drive (or add them via Community Applications).
3. Ensure PostgreSQL 16, Redis 7, and Meilisearch v1.12 are running on the `flixer` network, and initialize `/mnt/user/appdata/flixer` and `/mnt/user/appdata/flixer/nginx/nginx.conf`.
4. Deploy the Flixer containers from **Docker → Add Container** using the user templates (`flixer-logger`, `flixer-api`, `flixer-streamer`, `flixer-indexer`, `flixer-web`, `flixer-proxy`, and optionally `flixer-ai`).
