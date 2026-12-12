$ErrorActionPreference = 'Stop'
$compiled = $false
$shell = New-Object -ComObject Shell.Application
function Find-FolderWindow {
    foreach ($window in $shell.Windows()) {
        try {
            if ($window.Document.Folder.Self.Path.TrimEnd('\') -eq $target) {
                return [IntPtr]$window.HWND
            }
        } catch {
            # Explorer can close a window while the collection is being read.
        }
    }
}

while ($null -ne ($encoded = [Console]::ReadLine())) {
    $target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)).TrimEnd('\')
    $handle = Find-FolderWindow
    if (!$handle) { [Console]::WriteLine('missing') }
    if (!$compiled) {
        $compiled = $true
        Add-Type -Namespace Dcm -Name Explorer -MemberDefinition @"
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetForegroundWindow(IntPtr window);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern IntPtr GetForegroundWindow();
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsIconic(IntPtr window);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool ShowWindowAsync(IntPtr window, int command);
"@
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!$handle -and $timer.ElapsedMilliseconds -lt 3000) {
        Start-Sleep -Milliseconds 60
        $handle = Find-FolderWindow
    }
    if (!$handle) { [Console]::WriteLine('timeout'); continue }
    if ([Dcm.Explorer]::IsIconic($handle)) {
        [void][Dcm.Explorer]::ShowWindowAsync($handle, 9)
        Start-Sleep -Milliseconds 60
    }
    [void][Dcm.Explorer]::SetForegroundWindow($handle)
    Start-Sleep -Milliseconds 60
    if ([Dcm.Explorer]::GetForegroundWindow() -eq $handle) {
        [Console]::WriteLine('focused')
    } else {
        [Console]::WriteLine('background')
    }
}
