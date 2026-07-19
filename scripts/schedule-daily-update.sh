#!/usr/bin/env bash
set -euo pipefail

# 建议加入 crontab（北京时间每天 15:00）：
# 0 15 * * * cd /absolute/path/to/bilibili-curator-agent && ./scripts/schedule-daily-update.sh >> logs/cron.log 2>&1

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_dir"

node_bin="${NODE_BIN:-}"
if [[ -z "$node_bin" ]]; then
  node_bin="$(command -v node || true)"
fi
if [[ -z "$node_bin" ]]; then
  echo "找不到 Node.js；请在 cron 中设置 NODE_BIN=/absolute/path/to/node" >&2
  exit 1
fi

"$node_bin" scripts/update-content-pool.mjs
