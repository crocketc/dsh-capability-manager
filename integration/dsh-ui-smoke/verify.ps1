[CmdletBinding()]
param(
  [string]$PluginPath = (Join-Path (Split-Path -Parent $PSScriptRoot) '..'),
  [switch]$NoOpenBrowser,
  [switch]$NonInteractive,
  [int]$StartupTimeoutSeconds = 45
)

$ErrorActionPreference = 'Stop'
$pluginRoot = (Resolve-Path -LiteralPath $PluginPath).Path
$profileName = 'agent-capability-smoke'
$token = [Guid]::NewGuid().ToString('N')
$tempBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\')
$tempPrefix = $tempBase + '\'
$verifyHome = [System.IO.Path]::GetFullPath((Join-Path $tempBase "dcm-ui-smoke-$token"))
$stdoutPath = Join-Path $verifyHome 'server.stdout.log'
$stderrPath = Join-Path $verifyHome 'server.stderr.log'
$oldDshHome = $env:DSH_HOME
$server = $null

if (-not $verifyHome.StartsWith($tempPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
    [System.IO.Path]::GetFileName($verifyHome) -ne "dcm-ui-smoke-$token") {
  throw "Refusing unexpected temporary DSH_HOME path: $verifyHome"
}

New-Item -ItemType Directory -Path $verifyHome | Out-Null

try {
  $env:DSH_HOME = $verifyHome
  $dsh = Get-Command dsh -ErrorAction Stop
  if ($dsh.Source -notlike '*.ps1') {
    throw "This smoke runner expects the Windows dsh.ps1 shim; found '$($dsh.Source)'."
  }
  $pwshPath = (Get-Command pwsh.exe -ErrorAction Stop).Source

  & dsh $profileName --from-default-profile web --dump-config *> $null
  if ($LASTEXITCODE -ne 0) {
    throw "Could not create the isolated web profile (exit $LASTEXITCODE)."
  }

  & dsh plugin --profile $profileName add $pluginRoot
  if ($LASTEXITCODE -ne 0) {
    throw "Could not install the local plugin into the isolated profile (exit $LASTEXITCODE)."
  }

  $quotedDshPath = '"' + $dsh.Source + '"'
  $serverArguments = "-NoLogo -NoProfile -NonInteractive -File $quotedDshPath $profileName --host 127.0.0.1 --port 0 --no-open"
  $server = Start-Process -FilePath $pwshPath `
    -ArgumentList $serverArguments `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutPath `
    -RedirectStandardError $stderrPath `
    -PassThru

  $accessUrl = $null
  $ready = $false
  $deadline = [DateTime]::UtcNow.AddSeconds($StartupTimeoutSeconds)
  while ([DateTime]::UtcNow -lt $deadline) {
    [string]$stdout = if (Test-Path -LiteralPath $stdoutPath) { Get-Content -LiteralPath $stdoutPath -Raw } else { '' }
    $urlMatch = [regex]::Match($stdout, 'http://127\.0\.0\.1:\d+/\?token=\S+')
    if ($urlMatch.Success) {
      $accessUrl = $urlMatch.Value
    }
    if ($server.HasExited) {
      [string]$stderr = if (Test-Path -LiteralPath $stderrPath) { Get-Content -LiteralPath $stderrPath -Raw } else { '' }
      $diagnostic = "$stdout $stderr" -replace 'http://127\.0\.0\.1:\d+/\?token=\S+', '[local URL]'
      throw "The isolated DSH host exited before becoming ready. $diagnostic"
    }
    if ($accessUrl) {
      $ready = $true
      break
    }
    Start-Sleep -Milliseconds 300
  }
  if (-not $ready) {
    [string]$stdout = if (Test-Path -LiteralPath $stdoutPath) { Get-Content -LiteralPath $stdoutPath -Raw } else { '' }
    [string]$stderr = if (Test-Path -LiteralPath $stderrPath) { Get-Content -LiteralPath $stderrPath -Raw } else { '' }
    $diagnostic = "$stdout $stderr" -replace 'http://127\.0\.0\.1:\d+/\?token=\S+', '[local URL]'
    throw "The isolated DSH host did not announce its local URL within $StartupTimeoutSeconds seconds. $diagnostic"
  }

  Write-Host "Isolated DSH host is ready: $accessUrl"
  Write-Host 'Use the Agent能力管理 sidebar panel to check preset/workspace selectors and the desktop layout.'
  Write-Host 'A model request is not sent by this smoke runner.'
  if (-not $NoOpenBrowser) {
    Start-Process $accessUrl
  }

  if (-not $NonInteractive) {
    Read-Host 'Finish the UI check, then press Enter to stop the host and remove its temporary profile' | Out-Null
  }
} finally {
  if ($server -and -not $server.HasExited) {
    & taskkill.exe /PID $server.Id /T /F *> $null
  }
  if ($null -eq $oldDshHome) {
    Remove-Item Env:\DSH_HOME -ErrorAction SilentlyContinue
  } else {
    $env:DSH_HOME = $oldDshHome
  }

  $cleanupPath = [System.IO.Path]::GetFullPath($verifyHome)
  if ($cleanupPath.StartsWith($tempPrefix, [System.StringComparison]::OrdinalIgnoreCase) -and
      [System.IO.Path]::GetFileName($cleanupPath) -eq "dcm-ui-smoke-$token") {
    Remove-Item -LiteralPath $cleanupPath -Recurse -Force -ErrorAction SilentlyContinue
  }
}
