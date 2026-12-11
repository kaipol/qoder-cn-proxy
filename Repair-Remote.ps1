$ErrorActionPreference = 'Stop'
$expected = @{ 'manage.sh' = 'd1d62dfb478681dad62f6d4c61d2b6d9adacde842a30d5654038fb2ca4b3a267'; 'tunnel.sh' = 'f12df18ffd7f50bae48db3c3af1504b4adddbed231294e60147554eecc1d7f22' }
$updates = @()
foreach ($name in @('manage.sh','tunnel.sh')) {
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
const updates = JSON.parse(Buffer.from("__PAYLOAD__", "base64").toString("utf8"))
const hash = value => createHash("sha256").update(value).digest("hex")
for (const update of updates) {
  if (!["manage.sh", "tunnel.sh"].includes(update.name)) throw new Error("Unexpected repair target")
  const old = await readFile(update.name, "utf8")
  const current = hash(old)
  if (current !== update.expected && current !== hash(update.content)) throw new Error(`Refusing to overwrite locally modified ${update.name}`)
}
for (const update of updates) {
  const old = await readFile(update.name, "utf8")
  if (hash(old) === hash(update.content)) { console.log(`Already current: ${update.name}`); continue }
  const backup = `${update.name}.pre-detach.bak`
  try { await writeFile(backup, old, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
  const temporary = `${update.name}.${randomUUID()}.tmp`
  await writeFile(temporary, update.content, { flag: "wx", mode: 0o700 })
  await rename(temporary, update.name)
  console.log(`Verified and repaired: ${update.name}`)
}
JS
bash manage.sh start
"$NODE_BIN" --env-file="$HOME/.config/qoder-cn-proxy/gateway.env" healthcheck.mjs
'@
$probe = [IO.Path]::GetTempFileName()
try {
    [IO.File]::WriteAllText($probe, $template.Replace('__PAYLOAD__',$payload).Replace("`r`n","`n") + "`n", (New-Object Text.UTF8Encoding($false)))
    & (Join-Path $PSScriptRoot 'Inspect-Remote.ps1') -ProbeFile $probe -ResultFile (Join-Path $PSScriptRoot 'daemon-repair.json')
    Write-Host 'First SSH session has ended. A new SSH connection will now verify persistence and one streamed completion.'
    & (Join-Path $PSScriptRoot 'Inspect-Remote.ps1') -ProbeFile (Join-Path $PSScriptRoot 'post-login-check.sh') -ResultFile (Join-Path $PSScriptRoot 'live-verification.json')
} finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe }
}
