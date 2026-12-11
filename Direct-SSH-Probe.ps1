param([Parameter(Mandatory=$true)][string]$ProbeFile, [Parameter(Mandatory=$true)][string]$ResultFile, [string]$SshConfig = (Join-Path $PSScriptRoot 'ssh-remote.conf'), [string]$HostAlias = 'qoder-server')
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($env:SSH_PASSWORD)) { throw 'SSH_PASSWORD must be provided in the process environment.' }
if ($HostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
$config = $SshConfig
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$askpass = Join-Path ([IO.Path]::GetTempPath()) ('qoder-probe-askpass-' + [Guid]::NewGuid().ToString('N') + '.exe')
$process = $null
try {
    $source = @'
using System;
public static class Askpass { public static void Main(string[] args) { Console.Write(Environment.GetEnvironmentVariable("SSH_PASSWORD")); } }
'@
    Add-Type -TypeDefinition $source -Language CSharp -OutputAssembly $askpass -OutputType ConsoleApplication -ErrorAction Stop
    $script = (Get-Content -LiteralPath $ProbeFile -Raw -Encoding UTF8).Replace("`r`n", "`n")
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $ssh
    $start.Arguments = '-F "' + $config + '" -T -o PreferredAuthentications=password -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 ' + $HostAlias + ' "bash -s"'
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
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.Write($script)
    $process.StandardInput.Close()
    $process.WaitForExit()
    $stdout = $stdoutTask.Result
    $stderr = $stderrTask.Result
    $exitCode = $process.ExitCode
    if ($stdout) { Write-Host $stdout }
    if ($stderr) { Write-Host $stderr }
    [ordered]@{ exit_code=$exitCode; utc=[DateTime]::UtcNow.ToString('o'); output=$stdout; diagnostics=$stderr } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $ResultFile -Encoding UTF8
    if ($exitCode -ne 0) { throw "SSH probe failed (exit $exitCode)" }
} finally {
    $env:SSH_PASSWORD = $null
    if ($process) { $process.Dispose() }
    if (Test-Path -LiteralPath $askpass) { Remove-Item -LiteralPath $askpass -Force }
}
