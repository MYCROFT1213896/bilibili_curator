#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="${0:A:h}"
PROJECT_ROOT="${SCRIPT_DIR:h}"
LABEL="com.local.bilibili-curator.profile-refresh"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="${PROJECT_ROOT}/logs/profile-refresh"
NODE_PATH="$(command -v node)"

mkdir -p "${HOME}/Library/LaunchAgents" "${LOG_DIR}"

sed \
  -e "s|__LABEL__|${LABEL}|g" \
  -e "s|__NODE_PATH__|${NODE_PATH}|g" \
  -e "s|__PROJECT_ROOT__|${PROJECT_ROOT}|g" \
  -e "s|__LOG_DIR__|${LOG_DIR}|g" \
  "${SCRIPT_DIR}/weekly-profile-refresh.plist.template" > "${PLIST_PATH}"

launchctl bootout "gui/${UID}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID}" "${PLIST_PATH}"
launchctl enable "gui/${UID}/${LABEL}"

echo "已安排每周日 00:00 刷新画像；Mac 当时休眠时，launchd 会在唤醒后补跑。"
echo "配置文件：${PLIST_PATH}"
