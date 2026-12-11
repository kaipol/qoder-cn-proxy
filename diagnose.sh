#!/usr/bin/env bash
set -euo pipefail
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --input-type=module - <<'JS'
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"
const state = join(homedir(), ".local", "state", "qoder-cn-proxy")
const result = {}
try {
  const pid = (await readFile(join(state, "gateway.pid"), "utf8")).trim()
  result.pid = /^\d+$/.test(pid) ? Number(pid) : null
  if (result.pid) {
    try {
      process.kill(result.pid, 0)
      const status = await readFile(`/proc/${pid}/stat`, "utf8")
      result.process_state = status.slice(status.lastIndexOf(")") + 2).split(" ")[0]
      const args = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0")
      result.matches_gateway = args.includes(join(homedir(), "qoder-cn-proxy", "server.mjs"))
    } catch (error) { result.process_error = error.code }
  }
} catch (error) { result.pid_file_error = error.code }
try {
  const response = await fetch("http://127.0.0.1:8787/healthz", { signal: AbortSignal.timeout(5000) })
  result.health_http = response.status
} catch (error) { result.health_error = { message: error.message, cause_code: error.cause?.code, address: error.cause?.address, port: error.cause?.port } }
try {
  const info = await stat(join(state, "auth.json"))
  result.auth_file = { exists: true, mode: (info.mode & 0o777).toString(8), modified: info.mtime.toISOString() }
} catch (error) { result.auth_file = { exists: false, code: error.code } }
try {
  const redact = text => text.replace(/sk-qcn-[A-Za-z0-9_-]+/g, "[gateway-key]").replace(/(?:Bearer\s+|(?:jt|pt)-)[A-Za-z0-9._~+\/-]+/gi, "[credential]").replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]").replace(/[A-Za-z0-9_+\/-]{100,}={0,2}/g, "[long-value]")
  const log = (await readFile(join(state, "gateway.log"), "utf8")).slice(-16384)
  result.gateway_log_tail = redact(log).split(/\r?\n/).slice(-45)
} catch (error) { result.log_error = error.code }
console.log(JSON.stringify(result, null, 2))
JS
