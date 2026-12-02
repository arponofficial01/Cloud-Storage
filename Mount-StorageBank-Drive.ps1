# StorageBank - Windows "This PC > Devices and drives" Cloud Drive Mounter
# Integrates directly under "Devices and drives" with custom Name, Logo & Web Cloud Storage Quota

$ErrorActionPreference = "SilentlyContinue"
$Letter = "Z:"
$LetterClean = "Z"
$DriveName = "StorageBank Cloud ($Letter)"
$StorageStatus = "1 TB free of 1 TB"
$UncTarget = "\\127.0.0.1@8080\DavWWWRoot\vault"
$Clsid = "{B9E83A14-46C1-4D56-8A33-87E7BC85285A}"

Write-Host "=========================================================================" -ForegroundColor Cyan
Write-Host "      STORAGEBANK CLOUD DRIVE ($Letter)" -ForegroundColor Cyan
Write-Host "=========================================================================" -ForegroundColor Cyan
Write-Host " Drive Name     : $DriveName"
Write-Host " Cloud Capacity : $StorageStatus" -ForegroundColor Green
Write-Host " Location       : This PC \ Devices and drives"
Write-Host "=========================================================================" -ForegroundColor Cyan
Write-Host ""

# Remove any stale network mapping or legacy StorageBank CLSIDs
cmd /c "net use $Letter /delete /y >nul 2>&1"
cmd /c "subst $Letter /d >nul 2>&1"
Remove-Item -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\DriveIcons\$LetterClean" -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\MyComputer\NameSpace" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.PSChildName -match '^\{B9E83A14-46C1-4D56-8A33-87E7BC8528[0-9A-Fa-f]{2}\}$' -and $_.PSChildName -ne $Clsid) {
        Remove-Item $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item "HKCU:\Software\Classes\CLSID\$($_.PSChildName)" -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# Ensure Windows WebClient service + 4 GB limit + fast timeouts
$wc = Get-Service -Name WebClient -ErrorAction SilentlyContinue
$webClientLimit = (Get-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Services\WebClient\Parameters" -Name "FileSizeLimitInBytes" -ErrorAction SilentlyContinue).FileSizeLimitInBytes
if ((-not $wc) -or ($wc.Status -ne "Running") -or ($null -eq $webClientLimit) -or ([uint32]$webClientLimit -lt 100000000)) {
    Write-Host "Configuring Windows WebClient service & 4 GB large-file support (click Yes on prompt)..." -ForegroundColor Yellow
    try {
        $wcCmd = '$p="HKLM:\SYSTEM\CurrentControlSet\Services\WebClient\Parameters"; if(!(Test-Path $p)){New-Item -Path $p -Force|Out-Null}; Set-ItemProperty -Path $p -Name "FileSizeLimitInBytes" -Value 0xFFFFFFFF -Type DWord -Force; Set-ItemProperty -Path $p -Name "FileAttributesLimitInBytes" -Value 0x04000000 -Type DWord -Force; Set-ItemProperty -Path $p -Name "SendReceiveTimeoutInSec" -Value 86400 -Type DWord -Force; Set-ItemProperty -Path $p -Name "LocalServerTimeoutInSec" -Value 120 -Type DWord -Force; Set-ItemProperty -Path $p -Name "ServerNotFoundCacheLifeTimeInSec" -Value 5 -Type DWord -Force; Set-Service -Name WebClient -StartupType Automatic -ErrorAction SilentlyContinue; Start-Service -Name WebClient -ErrorAction SilentlyContinue; Restart-Service -Name WebClient -Force -ErrorAction SilentlyContinue'
        Start-Process powershell.exe -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", $wcCmd -Verb RunAs -Wait
    }
    catch {}
}

# Ensure StorageBank Cloud Drive daemon is active
$bridgeActive = Test-NetConnection -ComputerName 127.0.0.1 -Port 8080 -InformationLevel Quiet -WarningAction SilentlyContinue
if (-not $bridgeActive) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $bridgeFile = Join-Path $scriptDir "virtual-cloud-bridge.cjs"
    if (Test-Path $bridgeFile) {
        Start-Process -FilePath "node" -ArgumentList "`"$bridgeFile`"" -WindowStyle Hidden
        for ($i = 0; $i -lt 20; $i++) {
            Start-Sleep -Milliseconds 250
            if (Test-NetConnection -ComputerName 127.0.0.1 -Port 8080 -InformationLevel Quiet -WarningAction SilentlyContinue) { break }
        }
    }
}

try {
    $mountBody = @{ driveLetter = $Letter; driveName = "StorageBank Cloud"; openExplorer = $false } | ConvertTo-Json
    Invoke-RestMethod -Uri "http://127.0.0.1:8080/api/mount" -Method Post -ContentType "application/json" -Body $mountBody | Out-Null
}
catch {}

# Warm WebDAV share and open Vault directly
$ready = $false
for ($w = 0; $w -lt 10; $w++) {
    if ([System.IO.Directory]::Exists($UncTarget)) { $ready = $true; break }
    Start-Sleep -Milliseconds 300
}

Start-Process "explorer.exe" "shell:MyComputerFolder"
if ($ready) {
    Start-Process "explorer.exe" "`"$UncTarget`""
    Write-Host "SUCCESS: $DriveName mounted and opened directly in Cloud Vault!" -ForegroundColor Green
} else {
    Write-Host "Drive registered under This PC. Ensure StorageBank Bridge & WebClient are running." -ForegroundColor Yellow
}
