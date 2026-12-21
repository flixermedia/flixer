terraform {
  required_providers {
    coder = {
      source = "coder/coder"
    }
    docker = {
      source = "kreuzwerker/docker"
    }
  }
}

provider "docker" {}

variable "tailscale_auth_key" {
  type        = string
  description = "Tailscale auth key used to join each workspace to the tailnet."
  sensitive   = true
}

variable "smb_password" {
  type        = string
  description = "Password for the coder account on the workspace SMB share."
  sensitive   = true
}

variable "workspace_image" {
  type        = string
  description = "Prebuilt workspace image to pull instead of building build/Dockerfile on the provisioner, e.g. ghcr.io/flixermedia/coder-flixer-workspace:latest. Leave empty to build locally."
  default     = ""
}

data "coder_provisioner" "me" {}
data "coder_workspace" "me" {}
data "coder_workspace_owner" "me" {}

# Uses the GitHub external auth provider (id "github") of the Coder deployment when it is configured; the owner links their account once.
data "coder_external_auth" "github" {
  id       = "github"
  optional = true
}

data "coder_parameter" "git_base_url" {
  name         = "git_base_url"
  display_name = "Git base URL"
  description  = "Where Flixer repositories, including flixer-logger, are cloned from."
  type         = "string"
  default      = "https://github.com/flixermedia"
  mutable      = false
}

data "coder_parameter" "default_branch" {
  name         = "default_branch"
  display_name = "Default Git branch"
  description  = "Branch checked out when cloning missing Flixer repositories (falls back to the repo default if absent)."
  type         = "string"
  default      = "dev"
  mutable      = true
}

data "coder_parameter" "public_url" {
  name         = "public_url"
  display_name = "Public URL of the web app"
  description  = "Browser address of the workspace's \"Flixer\" app, e.g. https://web--main--my-workspace--me.coder.example.com. Used for links, passkeys and CORS. Leave empty for http://localhost:5175 (port-forward)."
  type         = "string"
  default      = ""
  mutable      = true
}

data "coder_parameter" "media_host_path" {
  name         = "media_host_path"
  display_name = "Media folder on the Docker host"
  description  = "Optional absolute path on the Docker host mounted read-only at /media for libraries. Leave empty to use ~/projects/flixer-data/media."
  type         = "string"
  default      = ""
  mutable      = true
}

locals {
  workspace_name = lower("coder-${data.coder_workspace_owner.me.name}-${data.coder_workspace.me.name}")
  public_url     = data.coder_parameter.public_url.value != "" ? trimsuffix(data.coder_parameter.public_url.value, "/") : "http://localhost:5175"
  public_host    = regex("^https?://([^/:]+)", local.public_url)[0]
}

resource "coder_agent" "main" {
  arch = data.coder_provisioner.me.arch
  os   = "linux"

  env = {
    GIT_AUTHOR_NAME     = coalesce(data.coder_workspace_owner.me.full_name, data.coder_workspace_owner.me.name)
    GIT_AUTHOR_EMAIL    = data.coder_workspace_owner.me.email
    GIT_COMMITTER_NAME  = coalesce(data.coder_workspace_owner.me.full_name, data.coder_workspace_owner.me.name)
    GIT_COMMITTER_EMAIL = data.coder_workspace_owner.me.email
    GH_TOKEN                 = data.coder_external_auth.github.access_token
    GIT_BASE_URL             = trimsuffix(data.coder_parameter.git_base_url.value, "/")
    DEFAULT_BRANCH           = data.coder_parameter.default_branch.value
    PUBLIC_URL               = local.public_url
    PUBLIC_HOST              = local.public_host
    WORKSPACE_CONTAINER_NAME = local.workspace_name
  }

  startup_script_behavior = "non-blocking"

  display_apps {
    vscode                 = false
    vscode_insiders        = false
    web_terminal           = true
    port_forwarding_helper = true
    ssh_helper             = true
  }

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

# Clones repositories, installs dependencies and starts the available development services.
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
  url          = "http://pgboss-dashboard:3000"
  subdomain    = true
  share        = "owner"
}

resource "coder_app" "redis_insight" {
  agent_id     = coder_agent.main.id
  slug         = "redis-insight"
  display_name = "Redis Insight"
  icon         = "/icon/database.svg"
  url          = "http://redis-insight:5540"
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

module "vscode-desktop" {
  count    = data.coder_workspace.me.start_count
  source   = "registry.coder.com/coder/vscode-desktop/coder"
  version  = "~> 1.0"
  agent_id = coder_agent.main.id
  folder   = "/home/coder/projects/flixer/flixer.code-workspace"
  order    = 2
}

resource "docker_image" "workspace" {
  name = var.workspace_image != "" ? var.workspace_image : "coder-flixer-workspace:${substr(sha1(file("${path.module}/build/Dockerfile")), 0, 12)}"

  dynamic "build" {
    for_each = var.workspace_image == "" ? [1] : []
    content {
      context = "${path.module}/build"
    }
  }
  keep_locally = true

  timeouts {
    create = "60m"
  }
}

resource "docker_image" "samba" {
  name = "coder-flixer-samba:${substr(sha1(join("", [file("${path.module}/samba/Dockerfile"), file("${path.module}/samba/entrypoint.sh"), file("${path.module}/samba/smb.conf")])), 0, 12)}"
  build {
    context = "${path.module}/samba"
  }
  keep_locally = true
}

resource "docker_image" "pgboss_dashboard" {
  name = "coder-flixer-pgboss-dashboard:${substr(sha1(file("${path.module}/pgboss/Dockerfile")), 0, 12)}"
  build {
    context = "${path.module}/pgboss"
  }
  keep_locally = true
}

resource "docker_network" "stack" {
  name = "${local.workspace_name}-${data.coder_workspace.me.id}"
}

resource "docker_volume" "home" {
  name = "${local.workspace_name}-${data.coder_workspace.me.id}-home"
  lifecycle {
    ignore_changes = all
  }
}

resource "docker_volume" "data" {
  name = "${local.workspace_name}-${data.coder_workspace.me.id}-data"
  lifecycle {
    ignore_changes = all
  }
}

resource "docker_volume" "redis" {
  name = "${local.workspace_name}-${data.coder_workspace.me.id}-redis"
  lifecycle {
    ignore_changes = all
  }
}

resource "docker_volume" "redis_insight" {
  name = "${local.workspace_name}-${data.coder_workspace.me.id}-redis-insight"
  lifecycle {
    ignore_changes = all
  }
}

resource "docker_volume" "meilisearch" {
  name = "${local.workspace_name}-${data.coder_workspace.me.id}-meilisearch"
  lifecycle {
    ignore_changes = all
  }
}

resource "docker_volume" "tailscale" {
  name = "${local.workspace_name}-${data.coder_workspace.me.id}-tailscale"
  lifecycle {
    ignore_changes = all
  }
}

resource "docker_container" "postgres" {
  count   = data.coder_workspace.me.start_count
  image   = "postgres:16-alpine"
  name    = "${local.workspace_name}-postgres"
  restart = "unless-stopped"
  env = [
    "POSTGRES_USER=flixer",
    "POSTGRES_PASSWORD=flixer",
    "POSTGRES_DB=flixer",
    "PGDATA=/data/database",
  ]
  networks_advanced {
    name    = docker_network.stack.name
    aliases = ["postgres"]
  }
  volumes {
    volume_name    = docker_volume.data.name
    container_path = "/data"
  }
  healthcheck {
    test     = ["CMD-SHELL", "pg_isready -U flixer -d flixer"]
    interval = "10s"
    timeout  = "5s"
    retries  = 5
  }
}

resource "docker_container" "redis" {
  count   = data.coder_workspace.me.start_count
  image   = "redis:7-alpine"
  name    = "${local.workspace_name}-redis"
  restart = "unless-stopped"
  command = ["redis-server", "--appendonly", "yes"]
  networks_advanced {
    name    = docker_network.stack.name
    aliases = ["redis"]
  }
  volumes {
    volume_name    = docker_volume.redis.name
    container_path = "/data"
  }
  healthcheck {
    test     = ["CMD", "redis-cli", "ping"]
    interval = "10s"
    timeout  = "5s"
    retries  = 5
  }
}

resource "docker_container" "pgboss_dashboard" {
  count   = data.coder_workspace.me.start_count
  image   = docker_image.pgboss_dashboard.name
  name    = "${local.workspace_name}-pgboss-dashboard"
  restart = "unless-stopped"
  env = [
    "DATABASE_URL=postgres://flixer:flixer@postgres:5432/flixer",
    "PGBOSS_DASHBOARD_READ_ONLY=1",
  ]
  networks_advanced {
    name    = docker_network.stack.name
    aliases = ["pgboss-dashboard"]
  }
  depends_on = [docker_container.postgres]
}

resource "docker_container" "redis_insight" {
  count   = data.coder_workspace.me.start_count
  image   = "redis/redisinsight:latest"
  name    = "${local.workspace_name}-redis-insight"
  restart = "unless-stopped"
  networks_advanced {
    name    = docker_network.stack.name
    aliases = ["redis-insight"]
  }
  volumes {
    volume_name    = docker_volume.redis_insight.name
    container_path = "/data"
  }
  depends_on = [docker_container.redis]
}

resource "docker_container" "meilisearch" {
  count   = data.coder_workspace.me.start_count
  image   = "getmeili/meilisearch:v1.12"
  name    = "${local.workspace_name}-meilisearch"
  restart = "unless-stopped"
  env = [
    "MEILI_ENV=development",
    "MEILI_NO_ANALYTICS=true",
    "MEILI_EXPERIMENTAL_DISABLE_VECTOR_STORE=true",
  ]
  command = [
    "/bin/sh",
    "-c",
    "while [ ! -s /shared-home/.flixer-run/app-secret ]; do sleep 1; done; export MEILI_MASTER_KEY=\"$(cat /shared-home/.flixer-run/app-secret)\"; exec /bin/meilisearch",
  ]
  networks_advanced {
    name    = docker_network.stack.name
    aliases = ["meilisearch"]
  }
  volumes {
    volume_name    = docker_volume.meilisearch.name
    container_path = "/meili_data"
  }
  volumes {
    volume_name    = docker_volume.home.name
    container_path = "/shared-home"
    read_only      = true
  }
  healthcheck {
    test     = ["CMD-SHELL", "wget -qO- http://127.0.0.1:7700/health >/dev/null || exit 1"]
    interval = "15s"
    timeout  = "5s"
    retries  = 5
  }
}

resource "docker_container" "workspace" {
  count    = data.coder_workspace.me.start_count
  image    = docker_image.workspace.name
  name     = local.workspace_name
  hostname = data.coder_workspace.me.name
  # Reach the Coder server when its access URL is localhost.
  entrypoint = ["sh", "-c", replace(coder_agent.main.init_script, "/localhost|127\\.0\\.0\\.1/", "host.docker.internal")]
  env        = ["CODER_AGENT_TOKEN=${coder_agent.main.token}"]

  # Lets flixer mount SMB shares (via sudo, see SMB_MOUNT_SUDO). mount.cifs also needs
  # DAC_READ_SEARCH, or it fails with "Unable to apply new capability set".
  capabilities {
    add = ["SYS_ADMIN", "DAC_READ_SEARCH"]
  }

  host {
    host = "host.docker.internal"
    ip   = "host-gateway"
  }

  # Flixer's built-in mail server (inbound SMTP). The firewall forwards public port 25 to this host port.
  ports {
    internal = 2525
    external = 2525
    protocol = "tcp"
  }

  networks_advanced {
    name = docker_network.stack.name
  }

  volumes {
    host_path      = "/var/run/docker.sock"
    container_path = "/var/run/docker.sock"
  }

  volumes {
    volume_name    = docker_volume.home.name
    container_path = "/home/coder"
  }

  volumes {
    volume_name    = docker_volume.data.name
    container_path = "/home/coder/projects/flixer-data"
  }

  dynamic "volumes" {
    for_each = data.coder_parameter.media_host_path.value != "" ? [data.coder_parameter.media_host_path.value] : []
    content {
      host_path      = volumes.value
      container_path = "/media"
      read_only      = true
    }
  }

  depends_on = [docker_container.postgres, docker_container.redis, docker_container.meilisearch]
}

resource "docker_container" "tailscale" {
  count   = data.coder_workspace.me.start_count
  image   = "tailscale/tailscale:stable"
  name    = "${local.workspace_name}-tailscale"
  restart = "unless-stopped"

  network_mode = "container:${docker_container.workspace[count.index].id}"

  env = [
    "TS_AUTHKEY=${var.tailscale_auth_key}",
    "TS_AUTH_ONCE=true",
    "TS_HOSTNAME=${local.workspace_name}",
    "TS_STATE_DIR=/var/lib/tailscale",
    "TS_USERSPACE=false",
    "TS_EXTRA_ARGS=--accept-dns=false",
  ]

  capabilities {
    add = ["NET_ADMIN", "NET_RAW"]
  }

  devices {
    host_path      = "/dev/net/tun"
    container_path = "/dev/net/tun"
    permissions    = "rwm"
  }

  volumes {
    volume_name    = docker_volume.tailscale.name
    container_path = "/var/lib/tailscale"
  }

  depends_on = [docker_container.workspace]
}

resource "docker_container" "samba" {
  count   = data.coder_workspace.me.start_count
  image   = docker_image.samba.name
  name    = "${local.workspace_name}-samba"
  restart = "unless-stopped"

  network_mode = "container:${docker_container.tailscale[count.index].id}"

  env = ["SMB_PASSWORD=${var.smb_password}"]

  volumes {
    volume_name    = docker_volume.home.name
    container_path = "/home/coder"
  }

  volumes {
    volume_name    = docker_volume.data.name
    container_path = "/home/coder/projects/flixer-data"
  }

  depends_on = [docker_container.tailscale]
}
