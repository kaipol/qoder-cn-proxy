param([string]$SshConfig = (Join-Path $PSScriptRoot 'ssh-remote.conf'), [string]$HostAlias = 'qoder-server')
$ErrorActionPreference = 'Stop'
if ($HostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
$root = $PSScriptRoot
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$scp = Join-Path $env:WINDIR 'System32\OpenSSH\scp.exe'
$tar = Join-Path $env:WINDIR 'System32\tar.exe'
$id = [Guid]::NewGuid().ToString('N')
$archive = Join-Path ([IO.Path]::GetTempPath()) ("qoder-time-ban-$id.tgz")
$remoteArchive = ".qoder-time-ban-$id.tgz"
$askpass = Join-Path ([IO.Path]::GetTempPath()) ("qoder-ssh-ask-$id.exe")
$resultFile = Join-Path $root 'time-ban-deployment.json'
$files = @('server.mjs','logging.mjs','admin-panel.html','auth.mjs','setup.mjs','admin-lockout.mjs','gateway.test.mjs','README.md','install-time-ban.mjs')
$step = 'package'

function Check-ExitCode([string]$name) {
    if ($LASTEXITCODE -ne 0) { throw "$name failed (exit $LASTEXITCODE)" }
}

try {
    if ([string]::IsNullOrWhiteSpace($env:SSH_PASSWORD)) { throw 'SSH_PASSWORD must be supplied in the caller process environment.' }
    if (-not (Test-Path -LiteralPath $SshConfig) -or -not (Test-Path -LiteralPath $tar)) { throw 'SSH config or Windows tar.exe is missing.' }
    $askpassSource = @'
using System;
public static class Askpass { public static void Main(string[] args) { Console.Write(Environment.GetEnvironmentVariable("SSH_PASSWORD")); } }
'@
    Add-Type -TypeDefinition $askpassSource -Language CSharp -OutputAssembly $askpass -OutputType ConsoleApplication -ErrorAction Stop
    $env:SSH_ASKPASS = $askpass
    $env:SSH_ASKPASS_REQUIRE = 'force'
    $env:DISPLAY = 'ssh-askpass'
    & $tar -czf $archive -C $root @files
    Check-ExitCode 'Create source archive'
    $step = 'upload'
    Write-Host 'Uploading only source/configuration files; no credentials or JSONL logs are included.'
    & $scp -F $SshConfig $archive "${HostAlias}:$remoteArchive"
    Check-ExitCode 'Upload temporary archive'
    $stage = '.cache/qoder-time-ban-' + $id
    $remote = 'set -euo pipefail; cd; umask 077; mkdir -p -m 700 .cache; mkdir -m 700 ' + $stage + '; trap ''rc=$?; if [[ $rc -eq 0 ]]; then rm -rf -- ' + $stage + '; rm -f -- ' + $remoteArchive + '; fi'' EXIT; tar -xzf ' + $remoteArchive + ' -C ' + $stage + '; cd qoder-cn-proxy; source ./node-path.sh; TIME_BAN_STAGE="$HOME/' + $stage + '" "$NODE_BIN" "$HOME/' + $stage + '/install-time-ban.mjs"'
    $step = 'deploy'
    & $ssh -F $SshConfig -T -o PreferredAuthentications=password -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 $HostAlias $remote
    Check-ExitCode 'Hash-checked install and restart'
    [ordered]@{ exit_code=0; utc=[DateTime]::UtcNow.ToString('o'); step=$step; remote_tests_run=$true; real_inference_sent=$false } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $resultFile -Encoding UTF8
    Write-Host 'Timezone and Admin IP lockout deployment completed.'
} catch {
    [ordered]@{ exit_code=1; utc=[DateTime]::UtcNow.ToString('o'); step=$step; error=$_.Exception.Message; remote_tests_run=$false; real_inference_sent=$false } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $resultFile -Encoding UTF8
    throw
} finally {
    $env:SSH_PASSWORD = $null
    $env:SSH_ASKPASS = $null
    $env:SSH_ASKPASS_REQUIRE = $null
    $env:DISPLAY = $null
    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
    if (Test-Path -LiteralPath $askpass) { Remove-Item -LiteralPath $askpass -Force }
}
