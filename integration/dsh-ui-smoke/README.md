# Local DSH UI smoke check

This Windows-only helper creates a unique temporary `DSH_HOME`, copies the shipped Web profile template, installs the local plugin into that profile, starts DSH on an available loopback port, and opens the page in the default browser. When the user presses Enter in the PowerShell window (or the runner exits), it stops the server process tree and removes only the generated temporary profile.

Run from the repository root in PowerShell 7 with the DSH CLI installed:

```powershell
pwsh -File integration/dsh-ui-smoke/verify.ps1
```

The helper does not configure credentials or send a model request. Use it to inspect the real host panel, change the preset and workspace selectors, and check the desktop layout. It does not verify model switching; that still requires a DSH model-selection state that is available without credentials.

For a noninteractive host-startup check that does not open a browser:

```powershell
pwsh -File integration/dsh-ui-smoke/verify.ps1 -NoOpenBrowser -NonInteractive
```
