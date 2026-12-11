#!/usr/bin/env bash
set -euo pipefail
APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$APP_DIR"
source "$APP_DIR/node-path.sh"
NODE_BIN="$NODE_BIN" bash manage.sh stop
NODE_BIN="$NODE_BIN" bash manage.sh login
NODE_BIN="$NODE_BIN" bash manage.sh start
ENV_FILE="${QODER_PROXY_ENV_FILE:-$HOME/.config/qoder-cn-proxy/gateway.env}"
"$NODE_BIN" --env-file="$ENV_FILE" healthcheck.mjs --models
