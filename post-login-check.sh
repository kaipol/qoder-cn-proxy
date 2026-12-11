#!/usr/bin/env bash
set -euo pipefail
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --env-file="$HOME/.config/qoder-cn-proxy/gateway.env" --input-type=module - <<'JS'
import { readFile, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const home = homedir()
const result = { cloudflare: [], inference: { verified: false } }
for (const directory of [join(home, ".cloudflared"), join(home, ".config", "cloudflared"), join(home, ".config", "qoder-cn-proxy"), "/etc/cloudflared", "/usr/local/etc/cloudflared"]) {
  for (const name of ["config.yml", "config.yaml", "cloudflared.yml"]) {
    const file = join(directory, name)
    let text
    try { text = await readFile(file, "utf8") } catch (error) {
      if (!["ENOENT", "EACCES", "ENOTDIR"].includes(error.code)) throw error
      continue
    }
    const fields = { config_path: file, hostnames: [], loopback_origins: [] }
    for (const line of text.split(/\r?\n/)) {
      const tunnel = /^\s*tunnel:\s*["']?([A-Za-z0-9_-]{1,64})["']?\s*(?:#.*)?$/.exec(line)
      if (tunnel) fields.tunnel = tunnel[1]
      const hostname = /^\s*(?:-\s*)?hostname:\s*["']?([A-Za-z0-9.*-]{1,253})["']?\s*(?:#.*)?$/.exec(line)
      if (hostname) fields.hostnames.push(hostname[1])
      const origin = /^\s*service:\s*["']?(https?:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?\/?)["']?\s*(?:#.*)?$/.exec(line)
      if (origin) fields.loopback_origins.push(origin[1])
    }
    result.cloudflare.push(fields)
  }
}
try {
  result.credential_filenames = (await readdir(join(home, ".cloudflared"))).filter(name => /^[a-f0-9-]{36}\.json$/i.test(name))
} catch { result.credential_filenames = [] }
// Only one short streamed request; never retry or rotate accounts for this check.
const base = `http://127.0.0.1:${Number(process.env.QODER_PROXY_PORT || 8787)}`
const headers = { Authorization: `Bearer ${process.env.QODER_PROXY_API_KEY}` }
try {
  const response = await fetch(`${base}/v1/models`, { headers, signal: AbortSignal.timeout(45000) })
  if (!response.ok) throw new Error(`Model catalog HTTP ${response.status}`)
  const listing = await response.json()
  const models = listing.data || []
  const model = models.find(item => item.id === "qfmodel") || models.find(item => item.id === "dfmodel") || models[0]
  if (!model) throw new Error("Account returned no enabled models")
  result.inference.model_id = model.id
  const chat = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: model.id, messages: [{ role: "user", content: "Reply only OK." }], max_tokens: 64, stream: true }), signal: AbortSignal.timeout(45000) })
  result.inference.http_status = chat.status
  if (!chat.ok) throw new Error(`Chat HTTP ${chat.status}`)
  if (!chat.headers.get("content-type")?.includes("text/event-stream")) throw new Error("Chat did not return SSE")
  let buffer = ""
  let completed = false
  let finish = null
  let characters = 0
  const decoder = new TextDecoder()
  for await (const chunk of chat.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") { completed = true; continue }
      const frame = JSON.parse(payload)
      if (frame.error) throw new Error("Upstream returned an SSE error frame; no retry attempted")
      const choice = frame.choices?.[0]
      if (typeof choice?.delta?.content === "string") characters += choice.delta.content.length
      if (choice?.finish_reason) finish = choice.finish_reason
    }
  }
  result.inference = { ...result.inference, done_marker: completed, finish_reason: finish, content_characters: characters, verified: completed && Boolean(finish) && characters > 0 }
  if (!result.inference.verified) throw new Error("No complete visible response within the short check")
} catch (error) {
  result.inference.error = error.name === "TimeoutError" ? "45-second check timeout; inference remains unverified" : error.message
}
console.log(JSON.stringify(result, null, 2))
if (!result.inference.verified) process.exitCode = 1
JS
