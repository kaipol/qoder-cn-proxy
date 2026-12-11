param([string]$SshConfig = (Join-Path $PSScriptRoot 'ssh-remote.conf'), [string]$HostAlias = 'qoder-server')
$ErrorActionPreference = 'Stop'
$expected = @{
    'server.mjs' = '9e2477d4df2e66b0a15746b004a02c7fd7175b20d96c2ad00c7505f822510210'
    'gateway.test.mjs' = 'c6c6208df129d92703f5ae4c9c19ad34b4ceab741452ef424a2d5d9d0d95cce4'
    'README.md' = '03dc8b384340aba6233a8aa1aec12bfb4cc2cacd771cb962f61e47ba3b5edc7a'
    'admin-panel.html' = 'MISSING'
}
$root = $PSScriptRoot
$config = $SshConfig
if ($HostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$scp = Join-Path $env:WINDIR 'System32\OpenSSH\scp.exe'
$tar = Join-Path $env:WINDIR 'System32\tar.exe'
$files = @('server.mjs','runtime.mjs','gateway.test.mjs','README.md','admin-panel.html','install-admin-panel.mjs')
$id = [Guid]::NewGuid().ToString('N')
$remoteArchive = ".qoder-admin-panel-$id.tgz"
$remoteStageName = ".admin-panel-stage-$id"
$archive = Join-Path ([IO.Path]::GetTempPath()) ("qoder-admin-panel-$id.tgz")
$askpass = Join-Path ([IO.Path]::GetTempPath()) ("qoder-ssh-askpass-$id.exe")
$localResult = Join-Path $root 'admin-panel-deployment.json'
$step = 'package'

function Check-ExitCode([string]$name) {
    if ($LASTEXITCODE -ne 0) { throw "$name failed (exit $LASTEXITCODE)" }
}

try {
    if (-not $env:SSH_PASSWORD) { throw 'SSH_PASSWORD must be provided in this process environment; do not put it in command arguments or files.' }
    if (-not (Test-Path -LiteralPath $config)) { throw "SSH config not found: $config" }
    if (-not (Test-Path -LiteralPath $tar)) { throw 'Windows tar.exe unavailable' }
    $askpassSource = @'
using System;
public static class Askpass { public static void Main(string[] args) { Console.Write(Environment.GetEnvironmentVariable("SSH_PASSWORD")); } }
'@
    Add-Type -TypeDefinition $askpassSource -Language CSharp -OutputAssembly $askpass -OutputType ConsoleApplication -ErrorAction Stop
    $env:SSH_ASKPASS = $askpass
    $env:SSH_ASKPASS_REQUIRE = 'force'
    $env:DISPLAY = 'ssh-askpass'
    & $tar -czf $archive -C $root @files
    Check-ExitCode 'Create admin panel archive'
    $step = 'upload'
    & $scp -F $config $archive ($HostAlias + ":" + $remoteArchive)
    Check-ExitCode 'Upload admin panel archive'
    $remoteScript = @"
#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "`$HOME"
archive="`$HOME/$remoteArchive"
stage="`$HOME/qoder-cn-proxy/$remoteStageName"
mkdir -m 700 "`$stage"
cleanup() { rc=`$?; if [[ `$rc -eq 0 ]]; then rm -rf -- "`$stage"; rm -f -- "`$archive"; fi; }
trap cleanup EXIT
tar -xzf "`$archive" -C "`$stage"
cd "`$HOME/qoder-cn-proxy"
source ./node-path.sh
export ADMIN_PANEL_STAGE="`$stage"
"`$NODE_BIN" "`$stage/install-admin-panel.mjs"
"@
    $remoteBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remoteScript))
    $remoteCommand = "bash -lc 'printf %s $remoteBase64 | base64 --decode | bash'"
    $step = 'install-and-restart'
    $output = @(& $ssh -F $config -T $HostAlias $remoteCommand)
    $exitCode = $LASTEXITCODE
    $output | ForEach-Object { Write-Host $_ }
    [ordered]@{ exit_code=$exitCode; utc=[DateTime]::UtcNow.ToString('o'); step=$step; output=$output; remote_test_suite_run=$true } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $localResult -Encoding UTF8
    if ($exitCode -ne 0) { throw "Admin panel install, regression tests, or health checks failed (exit $exitCode)." }
    Write-Host 'Files installed, remote regression tests passed, and the gateway/dashboard health checks completed.'
} catch {
    [ordered]@{ exit_code=1; utc=[DateTime]::UtcNow.ToString('o'); step=$step; error=$_.Exception.Message; remote_test_suite_run=$false } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $localResult -Encoding UTF8
    throw
} finally {
    $env:SSH_PASSWORD = $null
    $env:SSH_ASKPASS = $null
    $env:SSH_ASKPASS_REQUIRE = $null
    $env:DISPLAY = $null
    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive }
    if (Test-Path -LiteralPath $askpass) { Remove-Item -LiteralPath $askpass }
}
