# StorageBank Cloud Drive - Silent Windows Login Auto-Start Installer
$ErrorActionPreference = "SilentlyContinue"

$projectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$bridgePath = Join-Path $projectDir "virtual-cloud-bridge.cjs"

if (-not (Test-Path $bridgePath)) {
    Write-Host "ERROR: virtual-cloud-bridge.cjs not found at $bridgePath" -ForegroundColor Red
    exit 1
}

$appDataDir = Join-Path $env:APPDATA "StorageBank"
if (-not (Test-Path $appDataDir)) {
    New-Item -ItemType Directory -Path $appDataDir -Force | Out-Null
}

$startupDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup"
if (-not (Test-Path $startupDir)) {
    New-Item -ItemType Directory -Path $startupDir -Force | Out-Null
}

$nodeExe = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
if (-not $nodeExe) { $nodeExe = "node" }

# Create hidden VBScript launcher (0 = completely hidden, no flashing terminal window on boot)
$vbsContent = @"
Set objShell = CreateObject("WScript.Shell")
strCmd = """$nodeExe"" ""$bridgePath"""
objShell.Run strCmd, 0, False
"@

$vbsAppPath = Join-Path $appDataDir "Start-StorageBank-Bridge.vbs"
$vbsStartupPath = Join-Path $startupDir "StorageBank-CloudDrive.vbs"

Set-Content -Path $vbsAppPath -Value $vbsContent -Encoding ASCII -Force
Set-Content -Path $vbsStartupPath -Value $vbsContent -Encoding ASCII -Force

Write-Host "Installed silent Windows Startup launcher:" -ForegroundColor Green
Write-Host "  $vbsStartupPath" -ForegroundColor Gray
