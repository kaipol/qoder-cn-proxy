param([string]$SshConfig = (Join-Path $PSScriptRoot 'ssh-remote.conf'), [string]$HostAlias = 'qoder-server', [ValidateRange(1024,65535)][int]$LocalPort = 8787)
$ErrorActionPreference = 'Stop'
if ($HostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
Write-Host "Forwarding http://127.0.0.1:$LocalPort to the container origin. Keep this terminal open; Ctrl+C closes the tunnel."
& $ssh -F $SshConfig -N -T -o ExitOnForwardFailure=yes -L "127.0.0.1:${LocalPort}:127.0.0.1:8787" $HostAlias
if ($LASTEXITCODE -ne 0) { throw "SSH tunnel exited with code $LASTEXITCODE" }
