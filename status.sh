#!/usr/bin/env bash
set -u
cd -- "$HOME/qoder-cn-proxy" || exit 1
source ./node-path.sh || exit 1
printf 'node_version=%s\n' "$("$NODE_BIN" --version)"
printf 'gateway_status='; bash manage.sh status 2>&1 || true
for file in server.mjs runtime.mjs setup.mjs auth.mjs gateway.test.mjs README.md logging.mjs admin-panel.html; do
  if [[ -f "$file" ]]; then printf '%s ' "$file"; sha256sum "$file" | awk '{print $1}'; else printf '%s MISSING\n' "$file"; fi
done
env="$HOME/.config/qoder-cn-proxy/gateway.env"
if [[ -f "$env" ]]; then
  grep -q '^QODER_PROXY_ADMIN_KEY=' "$env" && printf 'admin_key_present=yes\n' || printf 'admin_key_present=no\n'
else printf 'gateway_env_present=no\n'; fi
