#!/usr/bin/env bash
# Source from lifecycle scripts; NODE_BIN can name a user-installed Linux runtime.
export PATH="$HOME/.local/bin:$PATH"
if [[ -n "${NODE_BIN:-}" ]]; then
  [[ -x "$NODE_BIN" ]] || { printf '%s\n' 'NODE_BIN is not executable'; exit 4; }
else
  NODE_BIN="$(command -v node || true)"
  [[ -n "$NODE_BIN" ]] || { printf '%s\n' 'Node.js 22+ is required. Use a user-space installation or set NODE_BIN; no sudo/installer will be run.'; exit 4; }
fi
node_major="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[[ "$node_major" =~ ^[0-9]+$ && "$node_major" -ge 22 ]] || { printf 'Node.js 22+ is required; found %s\n' "$node_major"; exit 4; }
