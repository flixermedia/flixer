#!/usr/bin/env bash
COMMUNITY_SCRIPTS_URL="${COMMUNITY_SCRIPTS_URL:-https://raw.githubusercontent.com/flixermedia/flixer/main/deploy/proxmox}"
_cs_boot="${COMMUNITY_SCRIPTS_CORE_DIR:-$(dirname "${BASH_SOURCE[0]}")/../../core}/core/build.func"
# shellcheck source=/dev/null
source "$_cs_boot" 2>/dev/null || source <(curl -fsSL "${COMMUNITY_SCRIPTS_CORE_URL:-https://raw.githubusercontent.com/community-scripts/core/main}/core/build.func")
# Copyright (c) 2021-2026 community-scripts ORG
# Author: Flixer Media
# License: MIT | https://github.com/community-scripts/ProxmoxVE/raw/main/LICENSE
# Source: https://github.com/flixermedia/flixer

APP="Flixer"
var_tags="${var_tags:-media;streaming}"
var_cpu="${var_cpu:-4}"
var_ram="${var_ram:-4096}"
var_disk="${var_disk:-16}"
var_os="${var_os:-debian}"
var_version="${var_version:-13}"
var_arm64="${var_arm64:-yes}"
var_unprivileged="${var_unprivileged:-1}"
var_fuse="${var_fuse:-1}"

header_info "$APP"
variables
color
catch_errors

function update_script() {
  header_info
  check_container_storage
  check_container_resources

  if ! dpkg -s flixer >/dev/null 2>&1; then
    msg_error "No ${APP} Installation Found!"
    exit 1
  fi

  msg_info "Updating ${APP} and system packages"
  $STD apt-get update
  $STD apt-get upgrade -y
  msg_ok "Updated ${APP} successfully"
  exit
}

start
build_container
description

msg_ok "Completed successfully!\n"
echo -e "${CREATING}${GN}${APP} setup has been successfully initialized!${CL}"
echo -e "${INFO}${YW} Access it using the following URL:${CL}"
echo -e "${TAB}${GATEWAY}${BGN}http://${IP}${CL}"
echo -e "${INFO}${YW} To mount host media into an unprivileged CT, run on the Proxmox host:${CL}"
echo -e "${TAB}${BGN}pct set <CTID> -mp0 /mnt/media,mp=/media,ro=1${CL}"
if [ -e /dev/dri/renderD128 ]; then
  echo -e "${INFO}${YW} To enable hardware transcoding (VA-API / Quick Sync), pass /dev/dri into the CT:${CL}"
  echo -e "${TAB}${BGN}pct set <CTID> -dev0 /dev/dri/renderD128,gid=$(getent group render 2>/dev/null | cut -d: -f3 || echo 104)${CL}"
fi
