$ErrorActionPreference = 'Stop'
$hostAlias = if ($env:QODER_SSH_HOST_ALIAS) { $env:QODER_SSH_HOST_ALIAS } else { 'qoder-server' }
if ($hostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$config = Join-Path $PSScriptRoot 'ssh-remote.conf'
$resultFile = Join-Path $PSScriptRoot 'cloudflare-login-result.json'
Write-Host 'Enter your SSH password in this terminal, then open the Cloudflare authorization URL printed by cloudflared.'
Write-Host 'Sign in to your own Cloudflare account in the browser and select the zone you want to authorize.'
Write-Host 'This step saves a private account certificate only. It does not create DNS records or publish the gateway.'
$command = 'set -eu; cd; umask 077; if test -e .cloudflared/cert.pem; then printf ''%s\n'' ''A Cloudflare certificate already exists. It was not overwritten; inspect the existing authorization first.''; exit 5; fi; command -v cloudflared >/dev/null; cloudflared tunnel login; test -s .cloudflared/cert.pem; chmod 600 .cloudflared/cert.pem; printf ''%s\n'' ''Cloudflare authorization saved privately. No tunnel or DNS record was created.'''
& $ssh -F $config -t $hostAlias $command
$exitCode = $LASTEXITCODE
[ordered]@{ exit_code=$exitCode; utc=[DateTime]::UtcNow.ToString('o'); authorization_saved=($exitCode -eq 0); existing_certificate_preserved=($exitCode -eq 5); dns_published=$false; tunnel_started=$false } | ConvertTo-Json | Set-Content -LiteralPath $resultFile -Encoding UTF8
if ($exitCode -eq 5) { Write-Host 'Existing certificate preserved. No new login was performed.'; return }
if ($exitCode -ne 0) { throw "Cloudflare authorization command failed (exit $exitCode). No DNS publication was attempted." }
Write-Host 'Cloudflare authorization succeeded. Next choose the actual public hostname and named tunnel.'
