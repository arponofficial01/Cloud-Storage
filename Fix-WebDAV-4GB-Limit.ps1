# StorageBank - Raise Windows WebDAV File Size Limit from 50 MB to 4 GB
# Fixes Windows Explorer Error 0x800700DF when opening or copying files > 47 MB on Z:

$ErrorActionPreference = "SilentlyContinue"
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
    Write-Host "Requesting Administrator permission to update Windows WebClient 4 GB limit..." -ForegroundColor Yellow
    $scriptPath = $MyInvocation.MyCommand.Path
    Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`"" -Verb RunAs
    exit 0
}

$regPath = "HKLM:\SYSTEM\CurrentControlSet\Services\WebClient\Parameters"
if (-not (Test-Path $regPath)) {
    New-Item -Path $regPath -Force | Out-Null
}

# 0xFFFFFFFF = 4,294,967,295 bytes (~4 GB, maximum Windows WebClient DWORD limit)
Set-ItemProperty -Path $regPath -Name "FileSizeLimitInBytes" -Value 0xFFFFFFFF -Type DWord -Force

Write-Host "Restarting Windows WebClient service..." -ForegroundColor Cyan
Restart-Service -Name WebClient -Force -ErrorAction SilentlyContinue

$val = (Get-ItemProperty -Path $regPath -Name "FileSizeLimitInBytes").FileSizeLimitInBytes
Write-Host "SUCCESS: Windows WebDAV FileSizeLimitInBytes updated to $val bytes (~4 GB)." -ForegroundColor Green
Write-Host "You can close this window now." -ForegroundColor Gray
Start-Sleep -Seconds 3
