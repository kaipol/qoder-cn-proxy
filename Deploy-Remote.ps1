param([string]$SshConfig = (Join-Path $PSScriptRoot 'ssh-remote.conf'), [string]$HostAlias = 'qoder-server', [switch]$ValidatePackageOnly)
$ErrorActionPreference = 'Stop'
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$scp = Join-Path $env:WINDIR 'System32\OpenSSH\scp.exe'
$tar = Join-Path $env:WINDIR 'System32\tar.exe'
$uploadName = '.qoder-cn-upload-' + [Guid]::NewGuid().ToString('N') + '.tgz'
$archive = Join-Path ([IO.Path]::GetTempPath()) ('qoder-cn-proxy-' + [Guid]::NewGuid().ToString('N') + '.tgz')
$resultFile = Join-Path $PSScriptRoot 'deployment-result.json'
$files = @('server.mjs', 'runtime.mjs', 'logging.mjs', 'admin-lockout.mjs', 'admin-panel.html', 'auth.mjs', 'setup.mjs', 'bootstrap.sh', 'manage.sh', 'login-and-start.sh', 'node-path.sh', 'healthcheck.mjs', 'tunnel.sh', 'configure-tunnel.mjs', 'gateway.test.mjs', 'package.json', 'README.md', 'cloudflared.example.yml', 'UPSTREAM.md', 'vendor')
$step = 'package'
$output = @()

function Check-ExitCode([string]$operation) {
    if ($LASTEXITCODE -ne 0) { throw "$operation failed (exit $LASTEXITCODE). No root access or automatic software installation is attempted." }
}

try {
    if (-not (Test-Path -LiteralPath $SshConfig)) { throw "SSH config not found: $SshConfig" }
    if ($HostAlias -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw 'Invalid SSH alias' }
    if (-not (Test-Path -LiteralPath $tar)) { throw 'Windows built-in tar.exe is unavailable; refusing to use a different tar from PATH' }
    & $tar -czf $archive -C $PSScriptRoot @files
    Check-ExitCode 'Create archive'
    if ($ValidatePackageOnly) {
        $entries = @(& $tar -tzf $archive)
        Check-ExitCode 'List archive'
        if (-not ($entries -contains 'server.mjs') -or -not ($entries -contains 'vendor/qoder.mjs')) { throw 'Archive is missing gateway source files' }
        Write-Host ('Windows archive validation passed (' + $entries.Count + ' entries); no SSH connection made.')
        return
    }
    $step = 'upload'
    Write-Host 'Enter the SSH password only in this terminal. Upload goes to your remote HOME, not a system directory.'
    & $scp -F $SshConfig $archive "${HostAlias}:$uploadName"
    Check-ExitCode 'Upload bundle'
    $step = 'bootstrap'
    # Expand HOME on the remote shell; never infer privileges from the SSH username.
    $command = 'set -eu; umask 077; cd; if test -e qoder-cn-proxy; then printf ''%s\n'' ''Target ~/qoder-cn-proxy already exists; inspect before updating''; exit 3; fi; mkdir qoder-cn-proxy; tar -xzf ' + $uploadName + ' -C qoder-cn-proxy; bash qoder-cn-proxy/bootstrap.sh'
    $output = @(& $ssh -F $SshConfig -T $HostAlias $command)
    $exitCode = $LASTEXITCODE
    $output | ForEach-Object { Write-Host $_ }
    if ($exitCode -ne 0) { throw "Container bootstrap failed (exit $exitCode). See terminal output; existing files were not overwritten." }
    $step = 'gateway-started'
    [ordered]@{ status = $step; utc = [DateTime]::UtcNow.ToString('o'); output = $output; qoder_login_verified = $false; cloudflare_published = $false } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $resultFile -Encoding UTF8
    Write-Host ''
    Write-Host 'Gateway uploaded and health-checked as a user process. Qoder login is still required.'
    Write-Host "Next: ssh -F ssh-remote.conf -t $HostAlias 'bash qoder-cn-proxy/login-and-start.sh'"
    Write-Host 'No sudo, systemd, firewall change or Cloudflare publication was performed.'
    Write-Host "Upload archive retained in remote HOME: $uploadName"
} catch {
    [ordered]@{ status = 'failed'; failed_step = $step; utc = [DateTime]::UtcNow.ToString('o'); error = $_.Exception.Message; output = $output } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $resultFile -Encoding UTF8
    throw
} finally {
    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive }
}
