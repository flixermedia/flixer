# Flixer Coder Workspace Template (Proxmox LXC)

This template provisions a **Docker-free, all-in-one Debian 13 Proxmox LXC** workspace for the Flixer development stack (`flixer`, `flixer-web`, `flixer-indexer`, `flixer-streamer`, `flixer-docs`).

## Services Inside Each Workspace LXC
- **PostgreSQL** (`127.0.0.1:5432`, user/db/pass `flixer`)
- **Redis** (`127.0.0.1:6379`)
- **Meilisearch v1.12** (`127.0.0.1:7700`)
- **Node.js `26.12.0`**, **Go `1.26.0`**, **FFmpeg**, **GitHub CLI (`gh`)**
- **`pg-boss-dashboard`** (`http://localhost:3001`) + **`code-server`**

## Prerequisites on Proxmox
1. Proxmox VE API token (`root@pam!coder=<secret>` or equivalent LXC admin privileges).
2. Debian 13 LXC template downloaded on `local` (`local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst`).
3. Datastore `ssd` (or override `proxmox_datastore`) and bridge `vmbr1` with DHCP.

## Push Template to Coder
```bash
coder templates push flixer --directory deploy/coder \
  --variable proxmox_api_url="https://192.168.0.3:8006/" \
  --variable proxmox_api_token="root@pam!coder=<SECRET>"
```
