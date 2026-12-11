#!/usr/bin/env bash
set -u
cd -- "$HOME/qoder-cn-proxy" || exit 1
source ./node-path.sh || exit 1
printf 'node_version=%s\n' "$($NODE_BIN --version)"
printf 'gateway_status='; bash manage.sh status 2>&1 || true
for file in server.mjs runtime.mjs logging.mjs manage.sh login-and-start.sh admin-panel.html auth.mjs setup.mjs admin-lockout.mjs gateway.test.mjs README.md; do
  if [[ -f "$file" ]]; then printf '%s ' "$file"; sha256sum "$file" | awk '{print $1}'; else printf '%s MISSING\n' "$file"; fi
done
printf 'health_http='; curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/healthz || true
printf 'models_without_key_http='; curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/v1/models || true
printf 'jsonl_count='; find "$HOME/.local/state/qoder-cn-proxy/requests" -maxdepth 1 -type f -name 'requests-*.jsonl' 2>/dev/null | wc -l
printf '%s\n' '--- gateway log tail ---'
tail -n 30 "$HOME/.local/state/qoder-cn-proxy/gateway.log" 2>&1 | sed -E 's/(sk-qcn-admin-[A-Za-z0-9_-]+|sk-qcn-[A-Za-z0-9_-]+)/[REDACTED_KEY]/g; s/(Bearer )[A-Za-z0-9._~+\/-]+/\\1[REDACTED]/g'
