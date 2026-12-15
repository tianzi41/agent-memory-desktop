# watchdog.ps1 - AgentMemory watchdog: keep Web UI (8430) AND kernel (8420) alive (ASCII only)
# Started at logon via Startup folder vbs (managed by the app UI button).
# - Web UI down  -> relaunch via launcher.ps1 -NoBrowser
# - Web up but kernel /health failing twice in a row -> POST /api/kernel/ensure
#   (server.mjs respects "user stopped kernel", maintenance window and cooldown)
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$webPort = 8430
$kernelPort = 8420

function Test-PortListening($p) {
    $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue
    return ($null -ne $c)
}

function Test-KernelHealthy {
    try {
        $r = Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/health" -f $kernelPort) -TimeoutSec 3 -UseBasicParsing
        return ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300)
    } catch {
        return $false
    }
}

$logFile = Join-Path $root "logs\watchdog.log"
function WLog($msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
    Write-Host $line
    try { Add-Content -Path $logFile -Value $line -Encoding utf8 } catch { /* log write failure is not fatal */ }
}

WLog "[AgentMemory watchdog] started (check every 30s, web $webPort, kernel $kernelPort)"

$stoppedFlag = Join-Path $root ".stopped"
$kernelMiss = 0

while ($true) {
    Start-Sleep -Seconds 30
    # 用户显式停过（stop.bat 写哨兵）：不拉活 web，也不拉内核
    if (Test-Path $stoppedFlag) { $kernelMiss = 0; continue }

    if (-not (Test-PortListening $webPort)) {
        $kernelMiss = 0
        WLog "port $webPort down - relaunching..."
        $launcherPath = Join-Path $root "launcher.ps1"
        # Quote the path explicitly: PS 5.1 does not auto-quote ArgumentList elements
        # containing spaces.
        Start-Process powershell -ArgumentList @(
            "-NoProfile", "-ExecutionPolicy", "Bypass",
            "-File", ('"{0}"' -f $launcherPath), "-NoBrowser"
        ) -WindowStyle Hidden

        # probe instead of blindly sleeping: a failed relaunch costs the full window
        $elapsed = 0
        while ($elapsed -lt 120 -and -not (Test-PortListening $webPort)) {
            Start-Sleep -Seconds 2
            $elapsed += 2
        }
        WLog ("relaunch settled={0} after ~{1}s" -f (Test-PortListening $webPort), $elapsed)
        continue
    }

    # Web 活着，检查内核：http /health 比端口探测更准（端口在但事件循环卡死也算不健康）
    if (Test-KernelHealthy) { $kernelMiss = 0; continue }

    $kernelMiss++
    WLog "kernel $kernelPort health failed (miss=$kernelMiss/2)"
    if ($kernelMiss -lt 2) { continue }

    try {
        $r = Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/api/kernel/ensure" -f $webPort) -Method Post -TimeoutSec 75
        WLog ("kernel ensure -> healthy={0} started={1} reused={2} skipped={3} error={4}" -f `
            $r.healthy, $r.started, $r.reused, $r.skipped, $r.error)
    } catch {
        WLog "kernel ensure call failed: $($_.Exception.Message)"
    }
    $kernelMiss = 0
}
