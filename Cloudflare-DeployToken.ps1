$ErrorActionPreference = 'Stop'
$token = [Environment]::GetEnvironmentVariable('TUNNEL_TOKEN', 'Process')
[Environment]::SetEnvironmentVariable('TUNNEL_TOKEN', $null, 'Process')
if ([string]::IsNullOrWhiteSpace($token)) { throw 'TUNNEL_TOKEN must be supplied through the environment; do not put it in script arguments.' }
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$config = Join-Path $PSScriptRoot 'ssh-remote.conf'
$hostAlias = if ($env:QODER_SSH_HOST_ALIAS) { $env:QODER_SSH_HOST_ALIAS } else { 'qoder-server' }
if ($hostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
$script = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'cloudflare-token-deploy.sh') -Raw).Replace("`r`n", "`n")
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script))
# Only the non-secret deployment script is in the SSH command. The token travels on encrypted stdin.
$remote = 'exec 3<&0; printf %s ' + $encoded + ' | base64 --decode | bash'
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $ssh
$start.Arguments = '-F "' + $config + '" -T ' + $hostAlias + ' "' + $remote + '"'
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $false
$process = New-Object System.Diagnostics.Process
$process.StartInfo = $start
Write-Host 'Enter the SSH password in this terminal. The supplied tunnel token will not be displayed.'
try {
    [void]$process.Start()
    $process.StandardInput.Write('TUNNEL_TOKEN=' + $token + "`n")
    $process.StandardInput.Close()
    $token = $null
    $text = $process.StandardOutput.ReadToEnd()
    $process.WaitForExit()
    $exitCode = $process.ExitCode
    $lines = @($text.TrimEnd("`r", "`n") -split "`r?`n")
    $lines | ForEach-Object { Write-Host $_ }
    [ordered]@{ step='cloudflare-token-deploy'; exit_code=$exitCode; utc=[DateTime]::UtcNow.ToString('o'); output=$lines } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'cloudflare-token-deployment.json') -Encoding UTF8
    if ($exitCode -ne 0) { throw "Token connector deployment failed (exit $exitCode). The token was not printed or written to local files." }
    Write-Host 'Connector command completed. Consult edge_ready and qoder_hostnames; this is not automatically a public API verification.'
} finally {
    $token = $null
    $process.Dispose()
}
