#!/usr/bin/env bash
set -euo pipefail
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --env-file="$HOME/.config/qoder-cn-proxy/gateway.env" --input-type=module - <<'JS'
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
const result = { public_api_verified: false, dns_changed: false, routes_changed: false }
const key = process.env.QODER_PROXY_API_KEY
try {
  if (!key) throw new Error("Gateway key is unavailable in the private environment")
  const log = (await readFile(join(homedir(), ".local", "state", "qoder-cn-proxy", "cloudflared.log"), "utf8")).slice(-262144)
  let configuration = null
  for (const line of log.split("\n")) {
    const match = /\bconfig=("(?:\\.|[^"\\])*")/.exec(line)
    try {
      if (match) configuration = JSON.parse(JSON.parse(match[1]))
      else if (line.trim().startsWith("{")) {
        const record = JSON.parse(line)
        if (record.config) configuration = typeof record.config === "string" ? JSON.parse(record.config) : record.config
      }
    } catch {}
  }
  if (!configuration || !Array.isArray(configuration.ingress)) throw new Error("No remote-managed ingress configuration was found in the connector log; provide the exact public hostname")
  const routes = configuration.ingress
  const validHost = host => typeof host === "string" && host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host)
  result.configured_hostnames = routes.map(route => route.hostname).filter(validHost)
  const port = Number(process.env.QODER_PROXY_PORT || 8787)
  const candidates = routes.filter(route => validHost(route.hostname) && new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost):${port}/?$`).test(route.service || ""))
  result.qoder_hostnames = candidates.map(route => route.hostname)
  if (!candidates.length) throw new Error("No configured hostname routes to the HTTP loopback gateway on port 8787; check the dashboard service URL")
  const hostname = candidates[0].hostname
  const base = `https://${hostname}`
  result.hostname = hostname
  result.base_url = `${base}/v1`
  const request = (path, options = {}) => fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(20000), ...options })
  const health = await request("/healthz")
  result.health_status = health.status
  if (health.status !== 200 || !health.headers.get("content-type")?.includes("application/json")) throw new Error(`Public health check did not return gateway JSON (HTTP ${health.status})`)
  if ((await health.json()).status !== "ok") throw new Error("Public health response did not match the gateway")
  const denied = await request("/v1/models")
  result.unauthenticated_models_status = denied.status
  if (denied.status !== 401) throw new Error("Public model endpoint did not refuse a missing API key")
  const headers = { Authorization: `Bearer ${key}` }
  const models = await request("/v1/models", { headers })
  result.authenticated_models_status = models.status
  if (!models.ok) throw new Error(`Authenticated public model catalog failed (HTTP ${models.status})`)
  const listing = await models.json()
  if (listing.object !== "list" || !Array.isArray(listing.data) || !listing.data.length) throw new Error("Public model catalog was empty or invalid")
  result.model_count = listing.data.length
  result.sample_model_ids = listing.data.slice(0, 8).map(item => item.id)
  const model = listing.data.find(item => item.id === "qfmodel") || listing.data.find(item => item.id === "dfmodel") || listing.data[0]
  const started = Date.now()
  const chat = await request("/v1/chat/completions", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: model.id, messages: [{ role: "user", content: "Reply only OK." }], max_tokens: 64, stream: true }), signal: AbortSignal.timeout(90000) })
  result.inference = { model_id: model.id, http_status: chat.status, sse_content_type: Boolean(chat.headers.get("content-type")?.includes("text/event-stream")), verified: false }
  if (!chat.ok || !result.inference.sse_content_type) throw new Error("Public completion did not return a successful SSE response")
  let buffer = ""
  let done = false
  let finish = null
  let characters = 0
  let firstText = null
  const decoder = new TextDecoder()
  for await (const chunk of chat.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") { done = true; continue }
      const frame = JSON.parse(payload)
      if (frame.error) throw new Error("Public completion returned an SSE error frame; no retry was attempted")
      const choice = frame.choices?.[0]
      const text = choice?.delta?.content
      if (typeof text === "string" && text.length) { characters += text.length; firstText ??= Date.now() - started }
      if (choice?.finish_reason) finish = choice.finish_reason
    }
  }
  const verified = done && Boolean(finish) && characters > 0
  Object.assign(result.inference, { done_marker: done, finish_reason: finish, content_characters: characters, first_text_ms: firstText, total_ms: Date.now() - started, verified })
  if (!verified) throw new Error("Public stream ended without a complete visible answer")
  result.public_api_verified = true
} catch (error) {
  result.error = error.name === "TimeoutError" ? "Public verification timed out; no automatic retry attempted" : String(error.message).split(key || "not-a-key").join("[gateway-key]")
  if (error.cause?.code) result.network_error = error.cause.code
  process.exitCode = 1
}
console.log(JSON.stringify(result, null, 2))
JS
