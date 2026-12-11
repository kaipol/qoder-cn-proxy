param([string]$SshConfig = (Join-Path $PSScriptRoot 'ssh-remote.conf'), [string]$HostAlias = 'qoder-server')
$ErrorActionPreference = 'Stop'
if (-not $env:SSH_PASSWORD) { throw 'SSH_PASSWORD must be supplied via process environment.' }
if ($HostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
if (-not (Test-Path -LiteralPath $SshConfig)) { throw "SSH config not found: $SshConfig" }
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$resultFile = Join-Path $PSScriptRoot 'time-ban-remote-status.json'
$script = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'status-time-ban.sh') -Raw -Encoding UTF8).Replace("`r`n", "`n")
if (-not $env:SSH_PASSWORD) { throw 'SSH_PASSWORD must be supplied via process environment.' }
$askpass = Join-Path ([IO.Path]::GetTempPath()) ('qoder-status-askpass-' + [Guid]::NewGuid().ToString('N') + '.exe')
$source = @'
using System;
public static class Askpass { public static void Main(string[] args) { Console.Write(Environment.GetEnvironmentVariable("SSH_PASSWORD")); } }
'@
$process = $null
try {
    Add-Type -TypeDefinition $source -Language CSharp -OutputAssembly $askpass -OutputType ConsoleApplication -ErrorAction Stop
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $ssh
    $start.Arguments = '-F "' + $SshConfig + '" -T -o PreferredAuthentications=password -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 ' + $HostAlias + ' "bash -s"'
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables['SSH_ASKPASS'] = $askpass
    $start.EnvironmentVariables['SSH_ASKPASS_REQUIRE'] = 'force'
    $start.EnvironmentVariables['DISPLAY'] = 'ssh-askpass'
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $start
    [void]$process.Start()
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.Write($script)
    $process.StandardInput.Close()
    $process.WaitForExit()
    $stdout = $outTask.Result
    $stderr = $errTask.Result
    $exitCode = $process.ExitCode
    if ($stdout) { Write-Host $stdout }
    $result = [ordered]@{ exit_code = $exitCode; utc = [DateTime]::UtcNow.ToString('o'); output = $stdout; diagnostics = $stderr }
    $result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $resultFile -Encoding UTF8
    if ($exitCode -ne 0) { throw "SSH status probe failed (exit $exitCode)" }
} finally {
    $env:SSH_PASSWORD = $null
    if ($process) { $process.Dispose() }
    if (Test-Path -LiteralPath $askpass) { Remove-Item -LiteralPath $askpass -Force }
}
