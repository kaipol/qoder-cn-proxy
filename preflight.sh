#!/usr/bin/env bash
set -u
printf '=== Identity and container ===\n'
id
uname -sm
printf 'Home: %s\n' "$HOME"
printf 'Working directory: %s\n' "$PWD"
printf 'PID1: '
if [[ -r /proc/1/comm ]]; then IFS= read -r pid1 < /proc/1/comm; printf '%s\n' "$pid1"; else printf 'unavailable\n'; fi
if [[ -d "$HOME" && -w "$HOME" ]]; then printf 'Home writable: yes\n'; else printf 'Home writable: no\n'; fi
printf '\n=== Existing executables ===\n'
for tool in node python3 cloudflared curl tar nohup setsid flock ss; do
  command -v "$tool" || true
done
if command -v node >/dev/null; then node --version; fi
if command -v cloudflared >/dev/null; then cloudflared --version; fi
for candidate in "$HOME/.local/bin/node" "$HOME/.nvm/current/bin/node"; do
  if [[ -x "$candidate" ]]; then printf 'User Node: %s\n' "$candidate"; "$candidate" --version; fi
done
printf '\n=== User-scoped Node runtime paths (read-only) ===\n'
for directory in "$HOME/.nvm/versions/node" "$HOME/.local/share/nodejs" /usr/local/lib/nodejs /opt/nodejs; do
  if [[ -d "$directory" ]]; then find "$directory" -maxdepth 7 -type f -name node -executable -print 2>/dev/null || true; fi
done
printf '\n=== Existing app and origin port ===\n'
if [[ -e "$HOME/qoder-cn-proxy" ]]; then
  printf 'Target exists; deployment must not overwrite it blindly.\n'
  ls -ld -- "$HOME/qoder-cn-proxy"
  ls -A -- "$HOME/qoder-cn-proxy"
else
  printf 'Target absent: %s/qoder-cn-proxy\n' "$HOME"
fi
if command -v ss >/dev/null; then ss -lnt '( sport = :8787 )'; fi
printf '\nNo credentials inspected; no system configuration changed.\n'
