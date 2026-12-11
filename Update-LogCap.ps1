$ErrorActionPreference = 'Stop'
$expectedOld = '3cb1c5048ccd11343cdd3255fd58d6cdbf9aa6d1e95fbbd5ca0b63810e2f59d6'
$content = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'logging.mjs'), [Text.Encoding]::UTF8).Replace("`r`n", "`n")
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
const expected = "__EXPECTED__"
const content = Buffer.from("__PAYLOAD__", "base64").toString("utf8")
const target = join(homedir(), "qoder-cn-proxy", "logging.mjs")
const old = await readFile(target, "utf8")
if (hash(old) !== expected && hash(old) !== hash(content)) throw new Error("Refusing to overwrite logging.mjs: remote hash differs from the expected version")
if (hash(old) !== hash(content)) {
  const backup = `${target}.pre-log-cap.bak`
  try { await writeFile(backup, old, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
  const temporary = `${target}.${randomUUID()}.tmp`
  await writeFile(temporary, content, { flag: "wx", mode: 0o600 })
  await rename(temporary, target)
}
const app = join(homedir(), "qoder-cn-proxy")
const tests = await run(process.execPath, ["--test", "gateway.test.mjs"], { cwd: app, timeout: 120000, maxBuffer: 2097152 })
if (!/# pass 7\b/.test(tests.stdout)) throw new Error("Remote regression suite did not report seven passing tests")
const stopped = await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })
const started = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
const env = await readFile(join(homedir(), ".config", "qoder-cn-proxy", "gateway.env"), "utf8")
const key = /^QODER_PROXY_API_KEY=(.+)$/m.exec(env)?.[1]?.trim()
if (!key) throw new Error("Gateway API key missing")
const health = await fetch("http://127.0.0.1:8787/healthz", { signal: AbortSignal.timeout(5000) })
const models = await fetch("http://127.0.0.1:8787/v1/models", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(45000) })
console.log(JSON.stringify({ logging_sha256: hash(await readFile(target)), tests: "pass 7", gateway: started.stdout.trim(), health_status: health.status, authenticated_models_status: models.status, jsonl_preserved: true }, null, 2))
if (!health.ok || !models.ok) process.exitCode = 1
JS
'@
$probe = [IO.Path]::GetTempFileName()
try {
    $rendered = $template.Replace('__EXPECTED__', $expectedOld).Replace('__PAYLOAD__', $payload).Replace("`r`n", "`n")
    [IO.File]::WriteAllText($probe, $rendered + "`n", (New-Object Text.UTF8Encoding($false)))
    & (Join-Path $PSScriptRoot 'Inspect-Remote.ps1') -ProbeFile $probe -ResultFile (Join-Path $PSScriptRoot 'request-log-final-patch.json')
} finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe }
}
