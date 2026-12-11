#!/usr/bin/env bash
set -u
cd -- "$HOME/qoder-cn-proxy" || exit 1
source ./node-path.sh || exit 1
printf 'gateway_pid='; bash manage.sh status 2>&1 || true
printf 'proxy_env_names='; env | cut -d= -f1 | grep -i 'proxy' | tr '\n' ','; printf '\n'
printf 'health_http='; curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/healthz || true
printf 'models_without_key_http='; curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/v1/models || true
printf 'admin_api_without_admin_key_http='; curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/admin/api/logs || true
printf 'request_log_files='; find "$HOME/.local/state/qoder-cn-proxy/requests" -maxdepth 1 -type f -name 'requests-*.jsonl' 2>/dev/null | wc -l
