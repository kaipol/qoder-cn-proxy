#!/usr/bin/env bash
set -euo pipefail
umask 077
APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="${QODER_PROXY_STATE_DIR:-$HOME/.local/state/qoder-cn-proxy}"
ENV_FILE="${QODER_PROXY_ENV_FILE:-$HOME/.config/qoder-cn-proxy/gateway.env}"
PID_FILE="$STATE_DIR/gateway.pid"
LOG_FILE="$STATE_DIR/gateway.log"
mkdir -p -- "$STATE_DIR"
chmod 700 -- "$STATE_DIR"
source "$APP_DIR/node-path.sh"
node_bin="$NODE_BIN"

running() {
  [[ -f "$PID_FILE" ]] || return 1
  local pid
  read -r pid < "$PID_FILE"
  [[ "$pid" =~ ^[0-9]+$ && -r "/proc/$pid/cmdline" ]] || return 1
  grep -Fzq -- "$APP_DIR/server.mjs" "/proc/$pid/cmdline"
}

case "${1:-status}" in
  start)
    [[ -f "$ENV_FILE" ]] || { printf '%s\n' 'Run node setup.mjs first'; exit 1; }
    if running; then printf '%s\n' 'Already running'; exit 0; fi
    command -v setsid >/dev/null || { printf '%s\n' 'setsid is required to detach from the container SSH terminal'; exit 4; }
    QODER_PROXY_STATE_DIR="$STATE_DIR" nohup setsid bash -c 'pid_file=$1; shift; printf "%s\n" "$$" > "$pid_file"; exec "$@"' qoder-daemon "$PID_FILE" "$node_bin" --env-file="$ENV_FILE" "$APP_DIR/server.mjs" >> "$LOG_FILE" 2>&1 < /dev/null &
    sleep 1
    if running; then read -r pid < "$PID_FILE"; printf 'Started detached PID %s; log: %s\n' "$pid" "$LOG_FILE"; else printf 'Startup failed; inspect %s\n' "$LOG_FILE"; exit 1; fi
    ;;
  stop)
    if ! running; then printf '%s\n' 'Not running'; exit 0; fi
    read -r pid < "$PID_FILE"
    kill -TERM "$pid"
    for ((i=0;i<12;i++)); do
      if ! running; then printf '%s\n' 'Stopped'; exit 0; fi
      sleep 1
    done
    printf '%s\n' 'Process did not stop in 12 seconds; not sending SIGKILL automatically'
    exit 1
    ;;
  status)
    if running; then read -r pid < "$PID_FILE"; printf 'Running PID %s\n' "$pid"; else printf '%s\n' 'Not running'; exit 1; fi
    ;;
  login)
    shift
    QODER_PROXY_STATE_DIR="$STATE_DIR" QODER_PROXY_ENV_FILE="$ENV_FILE" "$node_bin" "$APP_DIR/auth.mjs" login "$@"
    ;;
  accounts)
    QODER_PROXY_STATE_DIR="$STATE_DIR" QODER_PROXY_ENV_FILE="$ENV_FILE" "$node_bin" "$APP_DIR/auth.mjs" accounts
    ;;
  *) printf '%s\n' 'Usage: bash manage.sh start|stop|status|login [account label]|accounts'; exit 2 ;;
esac
