param([string]$ProbeFile = (Join-Path $PSScriptRoot 'preflight.sh'), [string]$ResultFile = (Join-Path $PSScriptRoot 'remote-inspection.json'), [string]$SshConfig = (Join-Path $PSScriptRoot 'ssh-remote.conf'), [string]$HostAlias = 'qoder-server')
$ErrorActionPreference = 'Stop'
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$config = $SshConfig
$probe = (Get-Content -LiteralPath $ProbeFile -Raw).Replace("`r`n", "`n")
if (-not (Test-Path -LiteralPath $ssh)) { throw 'Windows OpenSSH client is not installed' }
if (-not (Test-Path -LiteralPath $config)) { throw "SSH config not found: $config" }
if ($HostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
Write-Host 'Enter the SSH password only in this terminal. It will not be captured in the output file.'
# PowerShell pipelines append CRLF. Write exact script bytes instead so a trailing CR is not executed as a command.
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $ssh
    $start.Arguments = '-v -E "' + (Join-Path $PSScriptRoot 'ssh-last-debug.log') + '" -F "' + $config + '" -T ' + $HostAlias + ' "bash -s 2>&1"'

$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $false
$process = New-Object System.Diagnostics.Process
$process.StartInfo = $start
try {
    [void]$process.Start()
    $process.StandardInput.Write($probe)
    $process.StandardInput.Close()
    $text = $process.StandardOutput.ReadToEnd()
    $process.WaitForExit()
    $exitCode = $process.ExitCode
    $probeOutput = @($text.TrimEnd("`r", "`n") -split "`r?`n")
} finally {
    $process.Dispose()
}
$probeOutput | ForEach-Object { Write-Host $_ }
$result = [ordered]@{ step = [IO.Path]::GetFileName($ProbeFile); exit_code = $exitCode; utc = [DateTime]::UtcNow.ToString('o'); output = $probeOutput }
$result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $ResultFile -Encoding UTF8
if ($exitCode -ne 0) { throw "SSH probe failed (exit $exitCode). Inspect the reported probe output." }
Write-Host 'SSH probe finished successfully.'
