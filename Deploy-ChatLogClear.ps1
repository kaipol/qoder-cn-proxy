param([string]$SshConfig = (Join-Path $PSScriptRoot 'ssh-remote.conf'), [string]$HostAlias = 'qoder-server')
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$config = $SshConfig
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$tar = Join-Path $env:WINDIR 'System32\tar.exe'
$files = @('server.mjs','logging.mjs','admin-panel.html','README.md','install-chat-log-clear.mjs')
$id = [Guid]::NewGuid().ToString('N')
$stageName = '.qoder-chat-log-' + $id
$archive = Join-Path ([IO.Path]::GetTempPath()) ('qoder-chat-log-' + $id + '.tgz')
$askpass = Join-Path ([IO.Path]::GetTempPath()) ('qoder-ssh-ask-' + $id + '.exe')
$resultFile = Join-Path $root 'chat-log-clear-deployment.json'
$step = 'package'
$process = $null
try {
    if ([string]::IsNullOrWhiteSpace($env:SSH_PASSWORD)) { throw 'SSH_PASSWORD must be supplied by the caller environment; it is never placed in arguments or files.' }
    if ($HostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
    if (-not (Test-Path -LiteralPath $config) -or -not (Test-Path -LiteralPath $tar)) { throw 'SSH config or Windows tar.exe is missing' }
    $askpassSource = @'
using System;
public static class Askpass { public static void Main(string[] args) { Console.Write(Environment.GetEnvironmentVariable("SSH_PASSWORD")); } }
'@
    Add-Type -TypeDefinition $askpassSource -Language CSharp -OutputAssembly $askpass -OutputType ConsoleApplication -ErrorAction Stop
    & $tar -czf $archive -C $root @files
    if ($LASTEXITCODE -ne 0) { throw "Create deployment archive failed ($LASTEXITCODE)" }
    $archiveBytes = [IO.File]::ReadAllBytes($archive)
    $remoteCommand = "bash -lc 'set -euo pipefail; stage=`"`$HOME/$stageName`"; mkdir -m 700 `"`$stage`"; cleanup(){ rc=`$?; if [[ `$rc -eq 0 ]]; then rm -rf -- `"`$stage`"; fi; }; trap cleanup EXIT; tar -xz -C `"`$stage`"; cd `"`$HOME/qoder-cn-proxy`"; source ./node-path.sh; CHAT_LOG_STAGE=`"`$stage`" `"`$NODE_BIN`" `"`$stage/install-chat-log-clear.mjs`"; rm -rf -- `"`$stage`"; trap - EXIT'"
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $ssh
    $start.Arguments = '-F "' + $config + '" -T -o PreferredAuthentications=password -o PubkeyAuthentication=no ' + $HostAlias + ' "' + $remoteCommand + '"'
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables['SSH_ASKPASS'] = $askpass
    $start.EnvironmentVariables['SSH_ASKPASS_REQUIRE'] = 'force'
    $start.EnvironmentVariables['DISPLAY'] = 'ssh-askpass'
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $start
    Write-Host 'Direct SSH upload. The supplied password is read only by the temporary askpass helper; no tests will be run.'
    $step = 'ssh-deploy'
    [void]$process.Start()
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.BaseStream.Write($archiveBytes, 0, $archiveBytes.Length)
    $process.StandardInput.BaseStream.Flush()
    $process.StandardInput.Close()
    $process.WaitForExit()
    $stdout = $stdoutTask.Result
    $stderr = $stderrTask.Result
    $exitCode = $process.ExitCode
    if ($stdout) { Write-Host $stdout }
    if ($stderr) { Write-Host $stderr }
    [ordered]@{ exit_code=$exitCode; utc=[DateTime]::UtcNow.ToString('o'); step=$step; stdout=$stdout; stderr=$stderr; remote_tests_run=$false } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $resultFile -Encoding UTF8
    if ($exitCode -ne 0) { throw "Remote deployment failed ($exitCode); no remote test suite was run." }
    Write-Host 'Chat-only logging and clear action deployed. No tests were run, as requested.'
} catch {
    [ordered]@{ exit_code=1; utc=[DateTime]::UtcNow.ToString('o'); step=$step; error=$_.Exception.Message; remote_tests_run=$false } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $resultFile -Encoding UTF8
    throw
} finally {
    if ($process) { $process.Dispose() }
    $env:SSH_PASSWORD = $null
    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
    if (Test-Path -LiteralPath $askpass) { Remove-Item -LiteralPath $askpass -Force }
}
