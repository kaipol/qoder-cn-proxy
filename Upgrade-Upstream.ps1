$ErrorActionPreference = 'Stop'
# Accept the prior 0.2.91 build, the correct 0.2.92 build, and the known
# mojibake build produced by the earlier ANSI read, so recovery is explicit.
$expectedOld = @(
    'c02c7b1669916fd5430f2b072efe7c0675e519db1f58fc8b9a39ca9867c9da90',
    '1ee033302426a3bf3396a0fbc46d9f7fd4089523f03c6c653ec51ac23180a046',
    'b36935ca53a58b481b6e6b7f4458c74f22887c9cc55ccabb09f4d6be56d7fa61'
)
# Get-Content -Raw on Windows PowerShell 5.1 defaults to ANSI; the adapter is UTF-8.
$content = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'vendor\qoder.mjs') -Raw -Encoding UTF8).Replace("`r`n", "`n")
$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($content))
$template = @'
#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --input-type=module - <<'JS'
import { readFile, writeFile, rename, chmod } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
const run = promisify(execFile)
const hash = value => createHash("sha256").update(value).digest("hex")
const expectedOld = __EXPECTED_OLD__
const content = Buffer.from("__PAYLOAD__", "base64").toString("utf8")
const app = join(homedir(), "qoder-cn-proxy")
process.chdir(app)
const target = join(app, "vendor", "qoder.mjs")
const current = await readFile(target, "utf8")
if (!expectedOld.includes(hash(current)) && hash(current) !== hash(content)) throw new Error("Refusing to overwrite vendor/qoder.mjs: remote content is not a known build")
const replaced = hash(current) === hash(content) ? "already-current" : "updated"
if (replaced === "updated") {
  const backup = join(app, "vendor", "qoder.mjs.pre-0.2.92.bak")
  try { await writeFile(backup, current, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
  const temporary = `${target}.${randomUUID()}.tmp`
  await writeFile(temporary, content, { flag: "wx", mode: 0o700 })
  await chmod(temporary, 0o600)
  await rename(temporary, target)
}
const stopped = await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })
const started = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
const tests = await run(process.execPath, ["--test", "gateway.test.mjs"], { cwd: app, timeout: 120000, maxBuffer: 2097152 })
const envText = await readFile(join(homedir(), ".config", "qoder-cn-proxy", "gateway.env"), "utf8")
const key = /^QODER_PROXY_API_KEY=(.+)$/m.exec(envText)?.[1]?.trim()
if (!key) throw new Error("Gateway key unavailable in the private environment")
const base = "http://127.0.0.1:8787"
const health = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5000) })
const denied = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(5000) })
const catalog = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(45000) })
const listing = catalog.ok ? await catalog.json() : null
const targetModel = Array.isArray(listing?.data) ? (listing.data.find(model => model.qoder_model_key && model.id !== model.qoder_model_key) || listing.data[0]) : null
let inference = null
if (targetModel) {
  const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: targetModel.id, messages: [{ role: "user", content: "Reply only OK." }], max_tokens: 32, stream: true }), signal: AbortSignal.timeout(90000) })
  let text = ""
  let done = false
  let finish = null
  const decoder = new TextDecoder()
  let buffer = ""
  if (response.ok) for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") { done = true; continue }
      const frame = JSON.parse(payload)
      if (typeof frame.choices?.[0]?.delta?.content === "string") text += frame.choices[0].delta.content
      if (frame.choices?.[0]?.finish_reason) finish = frame.choices[0].finish_reason
    }
  }
  inference = { model_id: targetModel.id, http_status: response.status, done_marker: done, finish_reason: finish, content_present: text.length > 0 }
}
console.log(JSON.stringify({
  replaced,
  vendor_sha256: hash(await readFile(target, "utf8")),
  stop: stopped.stdout.trim(),
  start: started.stdout.trim(),
  tests: /# pass 6\b/.test(tests.stdout) ? "pass 6" : "unexpected test summary",
  health_status: health.status,
  unauthenticated_models_status: denied.status,
  authenticated_models_status: catalog.status,
  model_count: Array.isArray(listing?.data) ? listing.data.length : null,
  sample_model_ids: Array.isArray(listing?.data) ? listing.data.slice(0, 5).map(model => model.id) : null,
  inference,
}, null, 2))
if (!health.ok || denied.status !== 401 || !catalog.ok || !inference?.done_marker || !inference?.finish_reason || !inference?.content_present) process.exitCode = 1
JS
'@
$probe = [IO.Path]::GetTempFileName()
try {
    $rendered = $template.Replace('__EXPECTED_OLD__', (ConvertTo-Json -InputObject $expectedOld -Compress)).Replace('__PAYLOAD__', $payload).Replace("`r`n", "`n")
    [IO.File]::WriteAllText($probe, $rendered + "`n", (New-Object Text.UTF8Encoding($false)))
    & (Join-Path $PSScriptRoot 'Inspect-Remote.ps1') -ProbeFile $probe -ResultFile (Join-Path $PSScriptRoot 'upstream-upgrade.json')
    Write-Host 'Upstream 0.2.92 upgrade command finished.'
} finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe }
}
