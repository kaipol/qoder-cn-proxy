#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH="$HOME/.local/bin:$PATH"
APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="${QODER_PROXY_STATE_DIR:-$HOME/.local/state/qoder-cn-proxy}"
CONFIG_DIR="$HOME/.config/qoder-cn-proxy"
CONFIG_FILE="$CONFIG_DIR/cloudflared.yml"
TOKEN_FILE="$CONFIG_DIR/tunnel.env"
PID_FILE="$STATE_DIR/cloudflared.pid"
LOG_FILE="$STATE_DIR/cloudflared.log"
METRICS='127.0.0.1:18787'
mkdir -p -- "$STATE_DIR" "$CONFIG_DIR"
chmod 700 -- "$STATE_DIR" "$CONFIG_DIR"

running() {
  [[ -f "$PID_FILE" ]] || return 1
  local pid
  read -r pid < "$PID_FILE"
  [[ "$pid" =~ ^[0-9]+$ && -r "/proc/$pid/cmdline" ]] || return 1
  grep -Fzxq -- "$METRICS" "/proc/$pid/cmdline" && grep -azq -- 'cloudflared' "/proc/$pid/cmdline"
}

case "${1:-status}" in
  set-token)
    [[ ! -e "$TOKEN_FILE" ]] || { printf '%s\n' 'Token environment file exists; stop tunnel and inspect it before rotating'; exit 1; }
    printf '%s' 'Paste the tunnel token here (hidden; never send it to chat): ' > /dev/tty
    IFS= read -rs token < /dev/tty
    printf '\n' > /dev/tty
    [[ "$token" =~ ^[A-Za-z0-9._~+/=-]+$ && "${#token}" -ge 32 ]] || { printf '%s\n' 'Invalid token format'; exit 1; }
    (set -o noclobber; printf 'TUNNEL_TOKEN=%s\n' "$token" > "$TOKEN_FILE")
    unset token
    chmod 600 -- "$TOKEN_FILE"
    printf '%s\n' 'Private environment file created. No tunnel was started.'
    ;;
  start)
    if running; then printf '%s\n' 'Tunnel process already running'; exit 0; fi
    binary="${CLOUDFLARED_BIN:-$(command -v cloudflared || true)}"
    [[ -n "$binary" && -x "$binary" ]] || { printf '%s\n' 'cloudflared is not installed; use a user-space binary or set CLOUDFLARED_BIN. No installer will be run.'; exit 4; }
    mode="${2:-}"
    args=(tunnel --no-autoupdate --metrics "$METRICS" --loglevel info)
    unset TUNNEL_TOKEN TUNNEL_TOKEN_FILE
    case "$mode" in
      config)
        [[ -f "$CONFIG_FILE" ]] || { printf '%s\n' 'Generate the named-tunnel config first'; exit 1; }
        "$binary" tunnel --config "$CONFIG_FILE" ingress validate
        args+=(--config "$CONFIG_FILE" run)
        ;;
      token)
        [[ -f "$TOKEN_FILE" ]] || { printf '%s\n' 'Run bash tunnel.sh set-token first'; exit 1; }
        IFS= read -r setting < "$TOKEN_FILE" || true
        token="${setting#TUNNEL_TOKEN=}"
        [[ "$setting" == TUNNEL_TOKEN=* && "$token" =~ ^[A-Za-z0-9._~+/=-]+$ && "${#token}" -ge 32 ]] || { printf '%s\n' 'Invalid private token environment file'; exit 1; }
        export TUNNEL_TOKEN="$token"
        unset token setting
        # Refuse unrelated default configs rather than changing their routing implicitly.
        for directory in "$HOME/.cloudflared" "$HOME/.cloudflare-warp" "$HOME/cloudflare-warp" /etc/cloudflared /usr/local/etc/cloudflared; do
          for existing in "$directory/config.yml" "$directory/config.yaml"; do
            [[ ! -e "$existing" ]] || { printf 'Existing default config %s must be inspected before token-mode startup; use an explicitly reviewed config instead\n' "$existing"; exit 1; }
          done
        done
        args+=(run)
        ;;
      *) printf '%s\n' 'Choose start config or start token; this may publish the configured route'; exit 2 ;;
    esac
    printf '%s\n' 'Starting this named tunnel may expose its configured routes. API authentication remains required.'
    command -v setsid >/dev/null || { printf '%s\n' 'setsid is required to detach from the container SSH terminal'; exit 4; }
    nohup setsid bash -c 'pid_file=$1; shift; printf "%s\n" "$$" > "$pid_file"; exec "$@"' qoder-tunnel "$PID_FILE" "$binary" "${args[@]}" >> "$LOG_FILE" 2>&1 < /dev/null &
    unset TUNNEL_TOKEN
    sleep 2
    if running; then read -r pid < "$PID_FILE"; printf 'Detached tunnel process started PID %s. This alone does not verify public reachability. Log: %s\n' "$pid" "$LOG_FILE"; else printf 'Tunnel startup failed; inspect %s\n' "$LOG_FILE"; exit 1; fi
    ;;
  status)
    if running; then read -r pid < "$PID_FILE"; printf 'Tunnel process running PID %s; edge readiness is not verified by this command\n' "$pid"; else printf '%s\n' 'Tunnel is not running'; exit 1; fi
    ;;
  stop)
    if ! running; then printf '%s\n' 'Tunnel is not running'; exit 0; fi
    read -r pid < "$PID_FILE"
    kill -TERM "$pid"
    for ((i=0;i<35;i++)); do
      if ! running; then printf '%s\n' 'Tunnel stopped'; exit 0; fi
      sleep 1
    done
    printf '%s\n' 'Tunnel still shutting down; no SIGKILL sent'
    exit 1
    ;;
  *) printf '%s\n' 'Usage: bash tunnel.sh set-token|start config|start token|status|stop'; exit 2 ;;
esac
