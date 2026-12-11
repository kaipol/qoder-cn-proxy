#!/usr/bin/env bash
set -euo pipefail
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
[[ -s "$HOME/.cloudflared/cert.pem" ]] || { printf '%s\n' 'No non-empty Cloudflare account certificate found'; exit 5; }
# cloudflared uses the existing private certificate; only selected tunnel metadata is returned.
cloudflared tunnel list --output json | "$NODE_BIN" --input-type=module -e '
let text = ""
for await (const chunk of process.stdin) text += chunk
let tunnels
try { tunnels = JSON.parse(text) } catch { console.error("Cloudflare returned no readable tunnel metadata; authorization remains unverified"); process.exit(1) }
if (!Array.isArray(tunnels)) throw new Error("Unexpected tunnel-list shape")
console.log(JSON.stringify({ authorization_verified: true, total: tunnels.length, tunnels: tunnels.slice(0, 30).map(item => ({ id: item.id, name: item.name, created_at: item.created_at, connections: Array.isArray(item.connections) ? item.connections.length : 0 })), dns_published: false, tunnel_started: false }, null, 2))
'
