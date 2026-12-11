#!/usr/bin/env bash
set -euo pipefail
umask 077
APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$APP_DIR"
source "$APP_DIR/node-path.sh"
printf 'Deploying as UID %s in %s\n' "$(id -u)" "$APP_DIR"
[[ -w "$HOME" && -w "$APP_DIR" ]] || { printf '%s\n' 'HOME and application directory must be writable'; exit 4; }
"$NODE_BIN" setup.mjs
"$NODE_BIN" --test gateway.test.mjs
NODE_BIN="$NODE_BIN" bash manage.sh start
ENV_FILE="${QODER_PROXY_ENV_FILE:-$HOME/.config/qoder-cn-proxy/gateway.env}"
"$NODE_BIN" --env-file="$ENV_FILE" healthcheck.mjs
