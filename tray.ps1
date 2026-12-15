# tray.ps1 - AgentMemory system tray icon (ASCII only, PS 5.1 + WinForms)
# Left-click: open Web UI. Right-click menu: Open / Exit.
# Started/Stopped together with watchdog via the autostart toggle in Web UI.
$ErrorActionPreference = "Continue"
# Single-instance guard: named Mutex. Autostart + manual double-start used to
# spawn two tray icons, and exiting only closed one of them.
$mutex = New-Object System.Threading.Mutex($true, "AgentMemoryDesktopTray")
if (-not $mutex.WaitOne(0, $false)) { Write-Host "[AgentMemory tray] already running, exiting"; exit }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$URL = "http://127.0.0.1:8430"

$ni = New-Object System.Windows.Forms.NotifyIcon
$iconFile = Join-Path $PSScriptRoot "tray.ico"
if (Test-Path $iconFile) { $ni.Icon = New-Object System.Drawing.Icon($iconFile) }
else { $ni.Icon = [System.Drawing.SystemIcons]::Information }
$ni.Text = "AgentMemory Desktop"
$ni.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miOpen = $menu.Items.Add("Open Web UI")
$miOpen.Add_Click({ Start-Process $URL })
$miExit = $menu.Items.Add("Exit")
$miExit.Add_Click({
    $script:ni.Visible = $false
    $script:ni.Dispose()
    [System.Windows.Forms.Application]::Exit()
})
$ni.ContextMenuStrip = $menu

# left click opens the Web UI (right click shows the menu)
$ni.Add_MouseClick({
    if ($_.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Start-Process $URL }
})

Write-Host "[AgentMemory tray] running"

# ---- LLM health alert balloon ----
# Polls the existing Web UI API (no new popup window). The kernel already
# dedupes alerts (threshold + cooldown), so the tray only needs to remember
# the last shown alert id. When the alert clears, the marker is removed and
# the next incident will notify again.
$script:alertStateFile = Join-Path $PSScriptRoot "logs\.tray-alert-id"
$alertTimer = New-Object System.Windows.Forms.Timer
$alertTimer.Interval = 60000
$alertTimer.Add_Tick({
    try {
        $s = Invoke-RestMethod -Uri "http://127.0.0.1:8430/api/status" -TimeoutSec 3
        $list = @($s.alerts)
        if ($list.Count -gt 0) {
            $id = [string]$list[0].id
            $last = ""
            if (Test-Path $script:alertStateFile) { $last = (Get-Content $script:alertStateFile -Raw -ErrorAction SilentlyContinue) }
            if ($last) { $last = $last.Trim() }
            if ($id -and $id -ne $last) {
                $script:ni.ShowBalloonTip(8000, "AgentMemory", [string]$list[0].message, [System.Windows.Forms.ToolTipIcon]::Warning)
                $logDir = Split-Path -Parent $script:alertStateFile
                if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
                Set-Content -Path $script:alertStateFile -Value $id -Encoding ascii
            }
        } else {
            if (Test-Path $script:alertStateFile) { Remove-Item $script:alertStateFile -Force -ErrorAction SilentlyContinue }
        }
    } catch { /* web not up yet - retry next tick */ }
})
$alertTimer.Start()

[System.Windows.Forms.Application]::Run()
