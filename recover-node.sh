#!/usr/bin/env bash
set -euo pipefail
umask 077
home="$HOME"
app="$home/qoder-cn-proxy"
pid_file="$home/.local/state/qoder-cn-proxy/gateway.pid"
read -r pid < "$pid_file"
[[ "$pid" =~ ^[0-9]+$ ]] || { printf '%s\n' 'Invalid gateway PID file'; exit 1; }
[[ -r "/proc/$pid/cmdline" && -r "/proc/$pid/exe" ]] || { printf '%s\n' 'Existing gateway process no longer owns a recoverable executable'; exit 1; }
comm="$(tr -d '\n' < "/proc/$pid/comm")"
cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline")"
[[ "$comm" == node && "$cmdline" == *"$app/server.mjs"* ]] || { printf '%s\n' 'Refusing to copy an executable not owned by the expected gateway process'; exit 1; }
target="$home/.local/bin/node"
mkdir -p -- "$home/.local/bin"
chmod 700 -- "$home/.local/bin"
if [[ -e "$target" ]]; then
  printf '%s\n' 'A user Node binary already exists; not overwriting it'
  "$target" --version
  exit 0
fi
temporary="$target.recovered.$$"
trap 'rm -f -- "$temporary"' EXIT
cat "/proc/$pid/exe" > "$temporary"
chmod 700 -- "$temporary"
version="$("$temporary" --version)"
major="${version#v}"
major="${major%%.*}"
[[ "$major" =~ ^[0-9]+$ && "$major" -ge 22 ]] || { printf 'Recovered runtime %s is too old\n' "$version"; exit 1; }
mv -- "$temporary" "$target"
trap - EXIT
printf 'Recovered existing gateway runtime: %s\n' "$version"
printf 'sha256='; sha256sum "$target" | awk '{print $1}'
