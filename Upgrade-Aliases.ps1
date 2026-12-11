$ErrorActionPreference = 'Stop'
$expected = @{
    'runtime.mjs' = '1ccf97dae2a2d10d52353f8ded1ebc549ea0d765102f0f6518015249fff0b90f'
    'gateway.test.mjs' = '5fef65e722a9ab832359e09189e5b7e84eb06c26ccf33d16c6b704cf04ad4ca4'
}
$updates = @()
foreach ($name in @('runtime.mjs','gateway.test.mjs')) {
    $content = (Get-Content -LiteralPath (Join-Path $PSScriptRoot $name) -Raw).Replace("`r`n", "`n")
    $updates += @{ name=$name; expected=$expected[$name]; content=$content }
}
$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $updates -Depth 4 -Compress)))
$template = @'
#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --input-type=module - <<'JS'
import { readFile, writeFile, rename } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
const run = promisify(execFile)
const updates = JSON.parse(Buffer.from("__PAYLOAD__", "base64").toString("utf8"))
const hash = value => createHash("sha256").update(value).digest("hex")
const app = join(homedir(), "qoder-cn-proxy")
process.chdir(app)
for (const update of updates) {
  if (!["runtime.mjs", "gateway.test.mjs"].includes(update.name)) throw new Error("Unexpected repair target")
  const current = hash(await readFile(update.name, "utf8"))
  if (current !== update.expected && current !== hash(update.content)) throw new Error(`Refusing to overwrite locally modified ${update.name}`)
}
const replaced = []
for (const update of updates) {
  const old = await readFile(update.name, "utf8")
  if (hash(old) === hash(update.content)) { replaced.push(`${update.name}:already`); continue }
  const backup = `${update.name}.pre-alias.bak`
  try { await writeFile(backup, old, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
  const temporary = `${update.name}.${randomUUID()}.tmp`
  await writeFile(temporary, update.content, { flag: "wx", mode: 0o700 })
  await rename(temporary, update.name)
  replaced.push(`${update.name}:updated`)
}
const stopped = await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })
const started = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
const tests = await run(process.execPath, ["--test", "gateway.test.mjs"], { cwd: app, timeout: 120000, maxBuffer: 2097152 })
const envText = await readFile(join(homedir(), ".config", "qoder-cn-proxy", "gateway.env"), "utf8")
const key = /^QODER_PROXY_API_KEY=(.+)$/m.exec(envText)?.[1]?.trim()
if (!key) throw new Error("Gateway key unavailable in the private environment")
const base = "http://127.0.0.1:8787"
const headers = { Authorization: `Bearer ${key}` }
const listingResponse = await fetch(`${base}/v1/models`, { headers, signal: AbortSignal.timeout(45000) })
if (!listingResponse.ok) throw new Error(`Model catalog failed: HTTP ${listingResponse.status}`)
const catalog = await listingResponse.json()
const mappings = catalog.data.map(model => ({ id: model.id, key: model.qoder_model_key, name: model.name }))
const target = catalog.data.find(model => model.qoder_model_key && model.id !== model.qoder_model_key)
let aliasChat = null
if (target) {
  const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: target.id, messages: [{ role: "user", content: "Reply only OK." }], max_tokens: 32, stream: false }), signal: AbortSignal.timeout(60000) })
  const payload = await response.json().catch(() => null)
  aliasChat = {
    requested_id: target.id,
    internal_key: target.qoder_model_key,
    http_status: response.status,
    response_model: payload?.model,
    finish_reason: payload?.choices?.[0]?.finish_reason,
    content_present: typeof payload?.choices?.[0]?.message?.content === "string" && payload.choices[0].message.content.length > 0,
    ok: response.ok && payload?.model === target.id && payload?.choices?.[0]?.finish_reason === "stop",
  }
}
const summary = {
  replaced,
  stop: stopped.stdout.trim(),
  start: started.stdout.trim(),
  tests: /# pass 6\b/.test(tests.stdout) ? "pass 6" : "unexpected test summary",
  mappings,
  alias_chat: aliasChat,
  note: aliasChat?.ok ? "Friendly-name request mapped to its internal key and returned the display name" : "No unique friendly-name mapping was exercised",
}
console.log(JSON.stringify(summary, null, 2))
if (!aliasChat?.ok) process.exitCode = 1
JS
'@
$probe = [IO.Path]::GetTempFileName()
try {
    [IO.File]::WriteAllText($probe, $template.Replace('__PAYLOAD__',$payload).Replace("`r`n","`n") + "`n", (New-Object Text.UTF8Encoding($false)))
    & (Join-Path $PSScriptRoot 'Inspect-Remote.ps1') -ProbeFile $probe -ResultFile (Join-Path $PSScriptRoot 'alias-upgrade.json')
    Write-Host 'Alias upgrade command finished. Review mappings and alias_chat before updating client configuration.'
} finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe }
}
