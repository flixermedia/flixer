terraform {
  required_providers {
    coder = {
      source = "coder/coder"
    }
    proxmox = {
      source = "bpg/proxmox"
    }
    tls = {
      source = "hashicorp/tls"
    }
    random = {
      source = "hashicorp/random"
    }
  }
}

variable "proxmox_api_url" {
  type        = string
  description = "Proxmox VE API URL (e.g. https://192.168.0.3:8006/)."
  default     = "https://192.168.0.3:8006/"
}

variable "proxmox_username" {
  type        = string
  description = "Proxmox VE username (e.g. root@pam, required for privileged LXC CIFS mounts)."
  default     = "root@pam"
}

variable "proxmox_password" {
  type        = string
  description = "Proxmox VE password for proxmox_username."
  sensitive   = true
}

variable "proxmox_node" {
  type        = string
  description = "Proxmox node name where workspace LXC containers are created."
  default     = "pve"
}

variable "proxmox_datastore" {
  type        = string
  description = "Proxmox datastore ID for workspace LXC rootfs."
  default     = "ssd"
}

variable "proxmox_template" {
  type        = string
  description = "Proxmox LXC OS template ID."
  default     = "local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst"
}

variable "proxmox_bridge" {
  type        = string
  description = "Proxmox network bridge for workspace LXC containers."
  default     = "vmbr1"
}

provider "proxmox" {
  endpoint = var.proxmox_api_url
  username = var.proxmox_username
  password = var.proxmox_password
  insecure = true
}

data "coder_provisioner" "me" {}
data "coder_workspace" "me" {}
data "coder_workspace_owner" "me" {}

data "coder_external_auth" "github" {
  id       = "github"
  optional = true
}

data "coder_parameter" "git_base_url" {
  name         = "git_base_url"
  display_name = "Git base URL"
  description  = "Where flixer, flixer-web, flixer-indexer, flixer-streamer and flixer-docs are cloned from."
  type         = "string"
  default      = "https://github.com/flixermedia"
  mutable      = false
}

data "coder_parameter" "public_url" {
  name         = "public_url"
  display_name = "Public URL of the web app"
  description  = "Browser address of the workspace's \"Flixer\" app, e.g. https://web--main--my-workspace--me.coder.gitcloud.org. Leave empty for http://localhost:5173."
  type         = "string"
  default      = ""
  mutable      = true
}

data "coder_parameter" "cores" {
  name         = "cores"
  display_name = "CPU Cores"
  type         = "number"
  default      = "4"
  mutable      = true
}

data "coder_parameter" "memory" {
  name         = "memory"
  display_name = "Memory (MB)"
  type         = "number"
  default      = "12288"
  mutable      = true
}

data "coder_parameter" "disk_size" {
  name         = "disk_size"
  display_name = "Disk Size (GB)"
  type         = "number"
  default      = "24"
  mutable      = false
}

locals {
  workspace_name     = lower("coder-${data.coder_workspace_owner.me.name}-${data.coder_workspace.me.name}")
  access_host        = trimsuffix(replace(data.coder_workspace.me.access_url, "/^https?:///", ""), "/")
  default_public_url = can(regex("^localhost(:|$)|^127\\.", local.access_host)) ? "http://localhost:5173" : "https://web--${lower(data.coder_workspace.me.name)}--${lower(data.coder_workspace_owner.me.name)}.${local.access_host}"
  public_url         = data.coder_parameter.public_url.value != "" ? trimsuffix(data.coder_parameter.public_url.value, "/") : local.default_public_url
  public_host        = regex("^https?://([^/:]+)", local.public_url)[0]
  node_version       = "26.12.0"
  go_version         = "1.26.0"
}

resource "random_integer" "vm_id" {
  min = 160
  max = 239
}

resource "tls_private_key" "workspace_ssh" {
  algorithm = "ED25519"
}

resource "coder_agent" "main" {
  arch = data.coder_provisioner.me.arch
  os   = "linux"

  env = {
    GIT_AUTHOR_NAME     = coalesce(data.coder_workspace_owner.me.full_name, data.coder_workspace_owner.me.name)
    GIT_AUTHOR_EMAIL    = data.coder_workspace_owner.me.email
    GIT_COMMITTER_NAME  = coalesce(data.coder_workspace_owner.me.full_name, data.coder_workspace_owner.me.name)
    GIT_COMMITTER_EMAIL = data.coder_workspace_owner.me.email
    GH_TOKEN            = data.coder_external_auth.github.access_token
    GIT_BASE_URL        = trimsuffix(data.coder_parameter.git_base_url.value, "/")
    PUBLIC_URL          = local.public_url
    PUBLIC_HOST         = local.public_host
    LANG                = "C.UTF-8"
    LC_ALL              = "C.UTF-8"
  }

  startup_script_behavior = "non-blocking"

  metadata {
    display_name = "Stack"
    key          = "stack"
    script       = "~/bin/flixer-stack status 2>/dev/null | tr '\\n' ' '"
    interval     = 15
    timeout      = 5
  }

  metadata {
    display_name = "Home disk"
    key          = "home_disk"
    script       = "coder stat disk --path $HOME"
    interval     = 60
    timeout      = 1
  }
}

resource "coder_script" "stack" {
  agent_id           = coder_agent.main.id
  display_name       = "Flixer dev stack"
  icon               = "/icon/play.svg"
  run_on_start       = true
  start_blocks_login = false
  script             = file("${path.module}/scripts/setup.sh")
}

resource "coder_app" "web" {
  agent_id     = coder_agent.main.id
  slug         = "web"
  display_name = "Flixer"
  icon         = "/icon/play.svg"
  url          = "https://localhost:5175"
  subdomain    = true
  share        = "public"
}

resource "coder_app" "cloud" {
  agent_id     = coder_agent.main.id
  slug         = "cloud"
  display_name = "Flixer Cloud"
  icon         = "/icon/play.svg"
  url          = "http://localhost:4173"
  subdomain    = true
  share        = "public"
}

resource "coder_app" "docs" {
  agent_id     = coder_agent.main.id
  slug         = "docs"
  display_name = "Flixer Docs"
  icon         = "/icon/markdown.svg"
  url          = "http://localhost:3000"
  subdomain    = true
  share        = "public"
}

resource "coder_app" "pgboss_dashboard" {
  agent_id     = coder_agent.main.id
  slug         = "pgboss"
  display_name = "Job Queues"
  icon         = "/icon/database.svg"
  url          = "http://localhost:3001"
  subdomain    = true
  share        = "owner"
}

module "code-server" {
  count    = data.coder_workspace.me.start_count
  source   = "registry.coder.com/coder/code-server/coder"
  version  = "~> 1.0"
  agent_id = coder_agent.main.id
  folder   = "/home/coder/projects"
  order    = 1
}

resource "proxmox_virtual_environment_container" "workspace" {
  node_name     = var.proxmox_node
  vm_id         = random_integer.vm_id.result
  unprivileged  = false
  started       = data.coder_workspace.me.start_count > 0
  description   = "Coder workspace ${local.workspace_name}"

  initialization {
    hostname = substr(replace(local.workspace_name, "/[^a-z0-9-]/", "-"), 0, 63)

    dns {
      servers = ["172.16.0.1"]
    }

    ip_config {
      ipv4 {
        address = "172.16.0.${random_integer.vm_id.result}/24"
        gateway = "172.16.0.1"
      }
    }

    user_account {
      keys = [tls_private_key.workspace_ssh.public_key_openssh]
    }
  }

  cpu {
    cores = tonumber(data.coder_parameter.cores.value)
  }

  memory {
    dedicated = tonumber(data.coder_parameter.memory.value)
    swap      = 2048
  }

  disk {
    datastore_id = var.proxmox_datastore
    size         = tonumber(data.coder_parameter.disk_size.value)
  }

  network_interface {
    name   = "eth0"
    bridge = var.proxmox_bridge
  }

  operating_system {
    template_file_id = var.proxmox_template
    type             = "debian"
  }

  features {
    nesting = true
    mount   = ["cifs"]
  }

  mount_point {
    volume = "/tank/coder"
    path   = "/home/coder"
  }

  device_passthrough {
    path = "/dev/nvidia0"
    gid  = 44
  }

  device_passthrough {
    path = "/dev/nvidia1"
    gid  = 44
  }

  device_passthrough {
    path = "/dev/nvidiactl"
    gid  = 44
  }

  device_passthrough {
    path = "/dev/nvidia-modeset"
    gid  = 44
  }

  device_passthrough {
    path = "/dev/nvidia-uvm"
    gid  = 44
  }

  device_passthrough {
    path = "/dev/nvidia-uvm-tools"
    gid  = 44
  }

  device_passthrough {
    path = "/dev/nvidia-caps/nvidia-cap1"
    gid  = 44
  }

  device_passthrough {
    path = "/dev/nvidia-caps/nvidia-cap2"
    gid  = 44
  }
}

resource "terraform_data" "bootstrap" {
  count = data.coder_workspace.me.start_count

  triggers_replace = [
    proxmox_virtual_environment_container.workspace.id,
    coder_agent.main.id,
  ]

  connection {
    type        = "ssh"
    host        = "172.16.0.${random_integer.vm_id.result}"
    user        = "root"
    private_key = tls_private_key.workspace_ssh.private_key_openssh
    timeout     = "5m"
  }

  provisioner "remote-exec" {
    inline = [
      <<-EOT
      set -euo pipefail

      if [ ! -f /var/lib/coder-provisioned-v2 ]; then
        export DEBIAN_FRONTEND=noninteractive
        apt-get update
        apt-get install -y --no-install-recommends \
          curl ca-certificates gnupg xz-utils sudo git unzip \
          ffmpeg postgresql postgresql-client redis-server \
          iputils-ping build-essential cifs-utils openssl \
          python3 python3-venv python3-pip ruby

        # Ruby gems used by flixer-stack status/logs
        gem install --no-document tty-table tty-logger pastel

        # GitHub CLI (gh)
        if ! command -v gh >/dev/null 2>&1; then
          curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
            | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg
          chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg
          echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
            > /etc/apt/sources.list.d/github-cli.list
          apt-get update && apt-get install -y --no-install-recommends gh
        fi

        # Node.js ${local.node_version}
        ARCH="$(dpkg --print-architecture)"
        NODE_ARCH="$([ "$ARCH" = "arm64" ] && echo arm64 || echo x64)"
        curl -fsSL "https://nodejs.org/dist/v${local.node_version}/node-v${local.node_version}-linux-$${NODE_ARCH}.tar.xz" \
          | tar -xJ -C /usr/local --strip-components=1

        # Go ${local.go_version}
        curl -fsSL "https://go.dev/dl/go${local.go_version}.linux-$${ARCH}.tar.gz" \
          | tar -xz -C /usr/local
        ln -sf /usr/local/go/bin/go /usr/local/bin/go
        ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt

        # Meilisearch v1.12
        MEILI_ARCH="$([ "$ARCH" = "arm64" ] && echo aarch64 || echo amd64)"
        curl -fsSL "https://github.com/meilisearch/meilisearch/releases/download/v1.12.8/meilisearch-linux-$${MEILI_ARCH}" \
          -o /usr/local/bin/meilisearch
        chmod +x /usr/local/bin/meilisearch
        mkdir -p /var/lib/meilisearch

        # @pg-boss/dashboard
        npm install -g @pg-boss/dashboard@1.13.1

        # coder user with passwordless sudo
        if ! id -u coder >/dev/null 2>&1; then
          useradd -m -s /bin/bash coder
        fi
        echo "coder ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/coder
        chmod 0440 /etc/sudoers.d/coder
        usermod -aG video,render coder || true

        # Configure PostgreSQL user/db for Flixer
        systemctl enable --now postgresql
        su - postgres -c "psql -tc \"SELECT 1 FROM pg_roles WHERE rolname='flixer'\" | grep -q 1 || psql -c \"CREATE USER flixer WITH PASSWORD 'flixer' SUPERUSER;\""
        su - postgres -c "psql -tc \"SELECT 1 FROM pg_database WHERE datname='flixer'\" | grep -q 1 || psql -c \"CREATE DATABASE flixer OWNER flixer;\""

        # Configure Redis
        systemctl enable --now redis-server

        # Local service aliases
        grep -qE '(^|[[:space:]])postgres([[:space:]]|$)' /etc/hosts \
          || echo "127.0.0.1 postgres redis meilisearch indexer streamer" >> /etc/hosts

        touch /var/lib/coder-provisioned-v2
      fi

      cat > /etc/default/locale <<'LOCALE_EOF'
LANG=C.UTF-8
LC_ALL=C.UTF-8
LOCALE_EOF

      cat > /etc/profile.d/go.sh <<'GO_PATH_EOF'
export PATH="/usr/local/go/bin:$HOME/go/bin:$PATH"
GO_PATH_EOF

      # Allow unprivileged users (coder) to run ping inside Debian 13 LXC
      printf 'net.ipv4.ping_group_range = 0 65535\n' > /etc/sysctl.d/99-ping.conf
      sysctl -q -w net.ipv4.ping_group_range="0 65535" || true

      # NVIDIA userspace libraries (NVDEC/NVENC/CUDA) matching Proxmox host driver 580.142
      usermod -aG video,render coder || true
      if [ ! -x /usr/bin/nvidia-smi ]; then
        curl -fsSL "https://us.download.nvidia.com/XFree86/Linux-x86_64/580.142/NVIDIA-Linux-x86_64-580.142.run" -o /tmp/nvidia.run
        chmod +x /tmp/nvidia.run
        /tmp/nvidia.run --no-kernel-module --silent --no-questions --accept-license
        rm -f /tmp/nvidia.run
      fi
      if [ ! -f /var/lib/nvidia-patched-580.142 ]; then
        curl -fsSL "https://raw.githubusercontent.com/keylase/nvidia-patch/master/patch.sh" -o /tmp/nvidia-patch.sh
        chmod +x /tmp/nvidia-patch.sh
        /tmp/nvidia-patch.sh && touch /var/lib/nvidia-patched-580.142
        rm -f /tmp/nvidia-patch.sh
      fi

      # Meilisearch systemd unit (uses APP_SECRET once setup.sh creates it)
      cat > /etc/systemd/system/meilisearch.service <<'MEILI_EOF'
[Unit]
Description=Meilisearch
After=network.target

[Service]
Type=simple
ExecStart=/bin/sh -c 'while [ ! -s /home/coder/.flixer-run/app-secret ]; do sleep 1; done; export MEILI_MASTER_KEY="$(cat /home/coder/.flixer-run/app-secret)"; exec /usr/local/bin/meilisearch --db-path /var/lib/meilisearch --http-addr 127.0.0.1:7700 --env development --no-analytics'
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
MEILI_EOF

      # pg-boss-dashboard systemd unit on port 3001
      cat > /etc/systemd/system/pgboss-dashboard.service <<'PGBOSS_EOF'
[Unit]
Description=pg-boss Dashboard
After=postgresql.service

[Service]
Type=simple
Environment=PORT=3001
Environment=PGBOSS_DATABASE_URL=postgres://flixer:flixer@127.0.0.1:5432/flixer
ExecStart=/usr/local/bin/pg-boss-dashboard
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
PGBOSS_EOF

      # Coder agent init script
      cat > /usr/local/bin/coder-agent-start.sh <<'AGENT_EOF'
#!/usr/bin/env bash
set -euo pipefail
export CODER_AGENT_TOKEN="${coder_agent.main.token}"
${replace(coder_agent.main.init_script, "/\\r/", "")}
AGENT_EOF
      chmod +x /usr/local/bin/coder-agent-start.sh
      chown coder:coder /usr/local/bin/coder-agent-start.sh

      cat > /etc/systemd/system/coder-agent.service <<'SVC_EOF'
[Unit]
Description=Coder Workspace Agent
After=network-online.target postgresql.service redis-server.service
Wants=network-online.target

[Service]
Type=simple
User=coder
WorkingDirectory=/home/coder
Environment=HOME=/home/coder
Environment=CODER_AGENT_TOKEN=${coder_agent.main.token}
ExecStart=/usr/local/bin/coder-agent-start.sh
OOMPolicy=continue
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
SVC_EOF

      systemctl daemon-reload
      systemctl enable --now meilisearch pgboss-dashboard coder-agent
      EOT
    ]
  }
}
