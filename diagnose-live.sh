#!/usr/bin/env bash
set -u
cd -- "$HOME/qoder-cn-proxy" || exit 1
printf '%s\n' '=== manager ==='
bash manage.sh status 2>&1 || true
pid=""
if [[ -r "$HOME/.local/state/qoder-cn-proxy/gateway.pid" ]]; then read -r pid < "$HOME/.local/state/qoder-cn-proxy/gateway.pid"; fi
printf 'pid_file=%s\n' "$pid"
if [[ "$pid" =~ ^[0-9]+$ ]]; then
  printf 'pid_state='; if [[ -r "/proc/$pid/stat" ]]; then awk '{print $3}' "/proc/$pid/stat"; else printf 'missing\n'; fi
  printf 'pid_exe='; readlink "/proc/$pid/exe" 2>&1 || true
  printf 'pid_cmd='; tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | cut -c1-300; printf '\n'
  printf 'pid_netns='; readlink "/proc/$pid/ns/net" 2>&1 || true
fi
printf '%s\n' '=== local listeners ==='
if command -v ss >/dev/null; then ss -ltnp 2>&1 | grep -E '(:8787|State)' || true; fi
printf '%s\n' '=== loopback response ==='
curl -sS --max-time 5 -D - http://127.0.0.1:8787/healthz -o /tmp/qoder-health-body 2>&1 || true
if [[ -f /tmp/qoder-health-body ]]; then head -c 200 /tmp/qoder-health-body; printf '\n'; rm -f /tmp/qoder-health-body; fi
printf '%s\n' '=== recent gateway log ==='
tail -n 18 "$HOME/.local/state/qoder-cn-proxy/gateway.log" 2>&1 | sed -E 's/(sk-qcn-admin-[A-Za-z0-9_-]+|sk-qcn-[A-Za-z0-9_-]+)/[REDACTED_KEY]/g; s/(Bearer )[A-Za-z0-9._~+\/-]+/\\1[REDACTED]/g'
printf '%s\n' '=== runtime source hash ==='
sha256sum server.mjs logging.mjs admin-lockout.mjs
