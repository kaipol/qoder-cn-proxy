#!/usr/bin/env bash
set -u
printf 'HOME=%s\n' "$HOME"
printf '%s\n' '=== Candidate Node processes ==='
if command -v ps >/dev/null; then ps -eo pid,comm,args | grep -E '[n]ode|qoder-cn-proxy/server' | head -20; fi
printf '%s\n' '=== Existing gateway PID ==='
if [[ -r "$HOME/.local/state/qoder-cn-proxy/gateway.pid" ]]; then
  pid="$(<"$HOME/.local/state/qoder-cn-proxy/gateway.pid")"
  if [[ "$pid" =~ ^[0-9]+$ && -r "/proc/$pid/cmdline" ]]; then
    printf 'pid=%s exe=' "$pid"
    readlink "/proc/$pid/exe" || true
    tr '\0' ' ' < "/proc/$pid/cmdline" | cut -c1-240
    printf '\n'
  fi
fi
printf '%s\n' '=== User-space Node binaries ==='
for root in "$HOME/.local" "$HOME/.cache" /usr/local /usr/bin /opt; do
  [[ -d "$root" ]] || continue
  find "$root" -maxdepth 8 -type f -name node -executable -print 2>/dev/null | head -20
done
printf '%s\n' '=== Gateway origin ==='
if command -v curl >/dev/null; then curl -sS --max-time 5 -o /dev/null -w 'health_http=%{http_code}\n' http://127.0.0.1:8787/healthz || true; fi
