# Local DSH UI smoke check

This Windows-only helper creates a unique temporary `DSH_HOME`, copies the shipped Web profile template, installs the local plugin into that profile, starts DSH on an available loopback port, and opens the page in the default browser. When the user presses Enter in the PowerShell window (or the runner exits), it stops the server process tree and removes only the generated temporary profile.

## Default release-candidate acceptance with the desktop profile

Before publishing a new plugin version, use the system-installed DSH CLI at the same version as the desktop host. Copy the desktop `DSH_HOME` to a separate local directory, rename the copied `desktop` profile so the CLI can manage it, rebuild its pnpm dependencies in the copy, and install the plugin from the repository checkout. Start that copied profile as Web and use its copied workspaces and sessions to review the panel and capture first requests.

The copy is a point-in-time snapshot. Web activity and new request records stay in the copy, and the desktop home remains the source. A full `DSH_HOME` copy includes local credentials and plugin data, so keep the copy on the same machine.

From PowerShell 7 at the repository root:

```powershell
$desktopHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileName = 'desktop-web-repro'
$webHome = Join-Path $env:LOCALAPPDATA "dsh-capability-manager-web-repro-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
$pluginRoot = (Resolve-Path -LiteralPath '.').Path
$profilePath = Join-Path $webHome "profiles/$profileName"

New-Item -ItemType Directory -Path $webHome | Out-Null
robocopy $desktopHome $webHome /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ
if ($LASTEXITCODE -ge 8) { throw "Copy failed with robocopy exit $LASTEXITCODE" }

$desktopProfile = Join-Path $webHome 'profiles/desktop'
Move-Item -LiteralPath $desktopProfile -Destination $profilePath
$env:DSH_HOME = $webHome

Push-Location $profilePath
try {
  pnpm install --force
  if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit $LASTEXITCODE" }
} finally {
  Pop-Location
}

dsh plugin --profile $profileName add $pluginRoot
if ($LASTEXITCODE -ne 0) { throw "Local plugin install failed with exit $LASTEXITCODE" }

dsh $profileName --host 127.0.0.1 --port 0 --no-open
```

Compare `dsh --version` with the desktop host before starting. The final command keeps the Web host in the foreground and prints its local access URL. Check that copied workspaces and sessions appear, that the capability panel loads the local checkout, and that the required preset, workspace, session, and first-request tool-set cases pass. Record host modules that fail to load. A missing MCP or runtime tool that changes the request set leaves that case pending.

This workflow is the default release acceptance path. The smoke helper below remains useful for checking a clean Web profile without desktop data.

Run from the repository root in PowerShell 7 with the DSH CLI installed:

```powershell
pwsh -File integration/dsh-ui-smoke/verify.ps1
```

The helper does not configure credentials or send a model request. Use it to inspect the real host panel, change the preset and workspace selectors, and check the desktop layout. It does not verify model switching; that still requires a DSH model-selection state that is available without credentials.

For a noninteractive host-startup check that does not open a browser:

```powershell
pwsh -File integration/dsh-ui-smoke/verify.ps1 -NoOpenBrowser -NonInteractive
```
