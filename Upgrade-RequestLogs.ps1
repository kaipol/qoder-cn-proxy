$ErrorActionPreference = 'Stop'
$expected = @{
    'server.mjs' = '2675bf4fe78fd7b04f6f21a440c10efbf1905dc4075e42e3e4adb1e3298ee7ab'
    'runtime.mjs' = 'e9a5bb90b698698e517b6e14e163124e34283c2e7ea05816b56fbe9d6ab19e92'
    'setup.mjs' = '205f515b24a796a966845b8a9080fbcc8ace56df8d2febd72b3ef1f9395722f4'
    'auth.mjs' = '8f4f97a2f034051eeac89fab40d3a94954092a1402fcebdcb6d83c18c18fb4a4'
    'gateway.test.mjs' = '62e6069608ed7174ea2c0a68b43d49877f912c15b2a42759e69f75ee1d9775a8'
    'README.md' = 'c77d9809976d47696bafff0ee38e1d524567ba355300b641e6b2b1f58fb92b95'
    'logging.mjs' = 'MISSING'
}
$updates = @()
foreach ($name in @('server.mjs','runtime.mjs','setup.mjs','auth.mjs','gateway.test.mjs','README.md','logging.mjs')) {
    $content = [IO.File]::ReadAllText((Join-Path $PSScriptRoot $name), [Text.Encoding]::UTF8).Replace("`r`n", "`n")
    $updates += @{ name=$name; expected=$expected[$name]; content=$content }
}
$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $updates -Depth 5 -Compress)))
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
import { stat } from "node:fs/promises"
const run = promisify(execFile)
const updates = JSON.parse(Buffer.from("__PAYLOAD__", "base64").toString("utf8"))
const hash = value => createHash("sha256").update(value).digest("hex")
const app = join(homedir(), "qoder-cn-proxy")
process.chdir(app)
for (const update of updates) {
  if (!["server.mjs", "runtime.mjs", "setup.mjs", "auth.mjs", "gateway.test.mjs", "README.md", "logging.mjs"].includes(update.name)) throw new Error("Unexpected update target")
  let old
  try { old = await readFile(update.name, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  if (update.expected === "MISSING" ? old !== undefined : old === undefined || hash(old) !== update.expected) {
    if (old === undefined || hash(old) !== hash(update.content)) throw new Error(`Refusing to overwrite locally modified ${update.name}`)
  }
}
const changed = []
for (const update of updates) {
  let old
  try { old = await readFile(update.name, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  if (old !== undefined && hash(old) === hash(update.content)) { changed.push(`${update.name}:already`); continue }
  if (old !== undefined) {
    const backup = `${update.name}.pre-request-log.bak`
    try { await writeFile(backup, old, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
  }
  const temporary = `${update.name}.${randomUUID()}.tmp`
  await writeFile(temporary, update.content, { flag: "wx", mode: 0o600 })
  await rename(temporary, update.name)
  changed.push(`${update.name}:updated`)
}
await run(process.execPath, ["setup.mjs"], { cwd: app, timeout: 15000, maxBuffer: 65536 })
const tests = await run(process.execPath, ["--test", "gateway.test.mjs"], { cwd: app, timeout: 120000, maxBuffer: 2097152 })
if (!/# pass 7\b/.test(tests.stdout)) throw new Error("Remote regression suite did not report seven passing tests")
const stopped = await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })
const started = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
const envFile = join(homedir(), ".config", "qoder-cn-proxy", "gateway.env")
const envText = await readFile(envFile, "utf8")
const gatewayKey = /^QODER_PROXY_API_KEY=(.+)$/m.exec(envText)?.[1]?.trim()
const adminKey = /^QODER_PROXY_ADMIN_KEY=(.+)$/m.exec(envText)?.[1]?.trim()
if (!gatewayKey || !adminKey || gatewayKey === adminKey) throw new Error("Separate gateway/admin keys are not configured")
const base = "http://127.0.0.1:8787"
const health = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5000) })
const unauth = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(5000) })
const normalKeyAdmin = await fetch(`${base}/admin/logs`, { headers: { Authorization: `Bearer ${gatewayKey}` }, signal: AbortSignal.timeout(5000) })
const models = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${gatewayKey}` }, signal: AbortSignal.timeout(45000) })
if (!health.ok || unauth.status !== 401 || normalKeyAdmin.status !== 401 || !models.ok) throw new Error("Post-start health, auth isolation or model check failed")
const listed = await models.json()
const logResponse = await fetch(`${base}/admin/logs?limit=5&path=%2Fv1%2Fmodels`, { headers: { "X-Admin-Key": adminKey }, signal: AbortSignal.timeout(15000) })
if (!logResponse.ok) throw new Error(`Admin log query failed: HTTP ${logResponse.status}`)
const logResult = await logResponse.json()
const loggedModelRead = logResult.data.some(item => item.path === "/v1/models" && item.status === 200 && item.model_count === listed.data.length)
const directory = join(homedir(), ".local", "state", "qoder-cn-proxy", "requests")
const directoryMode = (await stat(directory)).mode & 0o777
console.log(JSON.stringify({
  changed,
  tests: "pass 7",
  gateway: started.stdout.trim(),
  health_status: health.status,
  unauthenticated_models_status: unauth.status,
  gateway_key_cannot_read_admin_logs_status: normalKeyAdmin.status,
  admin_key_separate: gatewayKey !== adminKey,
  authenticated_model_count: listed.data.length,
  admin_log_query_status: logResponse.status,
  model_read_written_to_jsonl: loggedModelRead,
  log_directory_mode: directoryMode.toString(8),
  request_log_directory: directory,
  actual_billed_cost_available: false,
}, null, 2))
if (!loggedModelRead || directoryMode !== 0o700) process.exitCode = 1
JS
'@
$probe = [IO.Path]::GetTempFileName()
try {
    $rendered = $template.Replace('__PAYLOAD__', $payload).Replace("`r`n", "`n")
    [IO.File]::WriteAllText($probe, $rendered + "`n", (New-Object Text.UTF8Encoding($false)))
    & (Join-Path $PSScriptRoot 'Inspect-Remote.ps1') -ProbeFile $probe -ResultFile (Join-Path $PSScriptRoot 'request-log-deployment.json')
    Write-Host 'Request logging deployment complete; see the summary for validation.'
} finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe }
}
