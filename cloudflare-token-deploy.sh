#!/usr/bin/env bash
set -euo pipefail
umask 077
# The parent SSH command preserves its encrypted stdin on FD 3. Never echo it.
IFS= read -r incoming <&3
[[ "$incoming" == TUNNEL_TOKEN=* ]] || { printf '%s\n' 'Missing token environment input'; exit 1; }
export TUNNEL_TOKEN="${incoming#TUNNEL_TOKEN=}"
unset incoming
exec 3<&-
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --env-file="$HOME/.config/qoder-cn-proxy/gateway.env" --input-type=module - <<'JS'
import { readFile, writeFile, readdir, readlink, lstat, mkdir, chmod } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
const execute = promisify(execFile)
const home = homedir()
const app = join(home, "qoder-cn-proxy")
const state = join(home, ".local", "state", "qoder-cn-proxy")
const directory = join(home, ".config", "qoder-cn-proxy")
const file = join(directory, "tunnel.env")
const token = process.env.TUNNEL_TOKEN || ""
delete process.env.TUNNEL_TOKEN
const result = { token_printed: false, dns_changed: false, routes_changed: false, connector: {}, qoder_hostnames: [] }
const redact = text => (token ? String(text).split(token).join("[token]") : String(text)).replace(/sk-qcn-[A-Za-z0-9_-]+/g, "[gateway-key]")
try {
  if (token.length < 32 || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) throw new Error("Invalid token input format")
  try {
    const data = JSON.parse(Buffer.from(token, "base64").toString("utf8"))
    if (typeof data.t === "string" && /^[a-f0-9-]{36}$/i.test(data.t)) result.tunnel_id = data.t
  } catch {}
  const port = Number(process.env.QODER_PROXY_PORT || 8787)
  const origin = `http://127.0.0.1:${port}`
  const health = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(5000) })
  if (!health.ok || (await health.json()).status !== "ok") throw new Error("Origin gateway health check failed; tunnel was not started")
  result.origin_health_verified = true
  const denied = await fetch(`${origin}/v1/models`, { signal: AbortSignal.timeout(5000) })
  if (denied.status !== 401) throw new Error("Origin authentication check failed; tunnel was not started")
  result.origin_unauthenticated_status = denied.status
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  let stored = null
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Token environment path is not a regular file")
    stored = await readFile(file, "utf8")
  } catch (error) { if (error.code !== "ENOENT") throw error }
  if (stored !== null && stored.trim() !== `TUNNEL_TOKEN=${token}`) throw new Error("A different token environment file already exists; it was not overwritten")
  if (stored === null) await writeFile(file, `TUNNEL_TOKEN=${token}\n`, { flag: "wx", mode: 0o600 })
  await chmod(file, 0o600)
  result.token_environment_saved = true
  let managedPid = null
  try { managedPid = Number((await readFile(join(state, "cloudflared.pid"), "utf8")).trim()) } catch {}
  const candidates = []
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      if ((await readFile(`/proc/${name}/comm`, "utf8")).trim() !== "cloudflared") continue
      const args = (await readFile(`/proc/${name}/cmdline`, "utf8")).split("\0").filter(Boolean)
      const index = args.indexOf("--token")
      const sameToken = (index >= 0 && args[index + 1] === token) || args.some(argument => argument === `--token=${token}`)
      const managed = Number(name) === managedPid && args.includes("127.0.0.1:18787")
      if (sameToken || managed) candidates.push({ pid: Number(name), args, managed })
    } catch {}
  }
  let connector = candidates.find(item => item.managed) || candidates[0]
  if (connector) {
    result.connector = { action: "reused", pid: connector.pid, project_managed: connector.managed }
  } else {
    let startup
    try { startup = await execute("bash", [join(app, "tunnel.sh"), "start", "token"], { cwd: app, timeout: 15000, maxBuffer: 65536 }) }
    catch { throw new Error("cloudflared startup failed; inspect the private server log (no token was printed)") }
    const pid = Number((await readFile(join(state, "cloudflared.pid"), "utf8")).trim())
    if (!Number.isInteger(pid) || pid < 1) throw new Error("Invalid connector PID")
    const args = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean)
    if (!args.includes("127.0.0.1:18787")) throw new Error("Connector PID did not match the project listener")
    connector = { pid, args, managed: true }
    result.connector = { action: "started", pid, project_managed: true }
  }
  // Read only this process's listening sockets, not its environment or token values.
  const metricsPorts = new Set()
  const metricsIndex = connector.args.indexOf("--metrics")
  const metricArgument = metricsIndex >= 0 ? connector.args[metricsIndex + 1] : connector.args.find(value => value.startsWith("--metrics="))?.slice(10)
  const explicitPort = /^(?:127\.0\.0\.1|localhost|0\.0\.0\.0):([0-9]{1,5})$/.exec(metricArgument || "")
  if (explicitPort) metricsPorts.add(Number(explicitPort[1]))
  try {
    const sockets = new Set()
    for (const fd of await readdir(`/proc/${connector.pid}/fd`)) {
      try { const match = /^socket:\[([0-9]+)\]$/.exec(await readlink(`/proc/${connector.pid}/fd/${fd}`)); if (match) sockets.add(match[1]) } catch {}
    }
    for (const protocol of ["tcp", "tcp6"]) {
      let text
      try { text = await readFile(`/proc/${connector.pid}/net/${protocol}`, "utf8") } catch { continue }
      for (const line of text.split("\n").slice(1)) {
        const columns = line.trim().split(/\s+/)
        if (columns[3] === "0A" && sockets.has(columns[9])) metricsPorts.add(parseInt(columns[1].split(":")[1], 16))
      }
    }
  } catch {}
  result.connector.edge_ready = false
  const deadline = Date.now() + 30000
  do {
    for (const port of metricsPorts) {
      if (!(port > 0 && port <= 65535)) continue
      try {
        const response = await fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(1500) })
        if (response.status === 200) { result.connector.edge_ready = true; result.connector.readiness_port = port; break }
      } catch {}
    }
    if (result.connector.edge_ready || !metricsPorts.size) break
    await delay(1000)
  } while (Date.now() < deadline)
  if (connector.managed) {
    try {
      const text = (await readFile(join(state, "cloudflared.log"), "utf8")).slice(-131072)
      for (const line of text.split("\n")) {
        const match = /\bconfig=("(?:\\.|[^"\\])*")/.exec(line)
        if (!match) continue
        try {
          const configuration = JSON.parse(JSON.parse(match[1]))
          result.qoder_hostnames = (configuration.ingress || []).filter(route => new RegExp(`^https?://(?:127\\.0\\.0\\.1|localhost):${port}/?$`).test(route.service || "")).map(route => route.hostname).filter(host => typeof host === "string" && /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(host))
        } catch {}
      }
    } catch {}
  }
  if (!result.connector.edge_ready) result.warning = "Connector process exists, but edge readiness was not verified; no public API success is claimed"
} catch (error) {
  result.error = redact(error.message)
  process.exitCode = 1
}
console.log(JSON.stringify(result, null, 2))
JS
