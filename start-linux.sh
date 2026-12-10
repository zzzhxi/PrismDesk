#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

if [[ -f "$ROOT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env"
  set +a
fi

if [[ -x "$ROOT_DIR/runtime/bin/node" ]]; then
  NODE_BIN="$ROOT_DIR/runtime/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  echo "[PrismDesk] 未找到 Node.js 20+。请先安装 Node.js 20.11+ 或放入 ./runtime/bin/node。" >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "Number(process.versions.node.split('.')[0])")"
if (( NODE_MAJOR < 20 )); then
  echo "[PrismDesk] 当前 Node.js 版本过低，需要 20.11 及以上版本。" >&2
  exit 1
fi

exec "$NODE_BIN" "$ROOT_DIR/server.mjs" "$@"