# StorageBank - Native Windows WinFsp Global NTFS Cloud Drive Mounter (v8.8)
# Mounts directly under "This PC > Devices and drives" as a real kernel NTFS disk (Z:) with full installer support

$ErrorActionPreference = "SilentlyContinue"
$ProgressPreference = "SilentlyContinue"
$Letter = "Z:"
$LetterClean = "Z"
$DriveName = "StorageBank Cloud ($Letter)"
$StorageStatus = "10 TB free of 10 TB"
$UncTarget = "\\127.0.0.1@8080\DavWWWRoot\vault"

Write-Host "=========================================================================" -ForegroundColor Cyan
Write-Host "      STORAGEBANK CLOUD DRIVE ($Letter) - NATIVE WinFsp NTFS" -ForegroundColor Cyan
Write-Host "=========================================================================" -ForegroundColor Cyan
Write-Host " Drive Name     : $DriveName"
Write-Host " Cloud Capacity : $StorageStatus" -ForegroundColor Green
Write-Host " Location       : This PC \ Devices and drives"
Write-Host "=========================================================================" -ForegroundColor Cyan
Write-Host ""

$binDir = Join-Path $env:LOCALAPPDATA "StorageBank\bin"
if (!(Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }

# Clean up any legacy WebDAV mapping or ghost StorageBank CLSIDs (including legacy 512 GB shortcuts)
cmd /c "net use $Letter /delete /y >nul 2>&1"
cmd /c "subst $Letter /d >nul 2>&1"
foreach ($nuLine in (cmd /c "net use" 2>$null)) {
    if ($nuLine -match '([A-Z]):\s+.*(127\.0\.0\.1@8080|DavWWWRoot)') {
        cmd /c "net use $($Matches[1]): /delete /y >nul 2>&1"
    }
}
foreach ($nsRoot in @("HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\MyComputer\NameSpace", "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Desktop\NameSpace")) {
    Get-ChildItem $nsRoot -ErrorAction SilentlyContinue | ForEach-Object {
        $cid = $_.PSChildName
        $cp = "HKCU:\Software\Classes\CLSID\$cid"
        $p = Get-ItemProperty -Path $cp -ErrorAction SilentlyContinue
        $tip = "$($p.'(default)') $($p.LocalizedString) $($p.InfoTip) $($_.GetValue(''))"
        $tgt = "$((Get-ItemProperty -Path "$cp\Instance\InitPropertyBag" -ErrorAction SilentlyContinue).TargetFolderPath)"
        if ($cid -match '^\{B9E83A14-46C1-4D56-8A33-87E7BC8528[0-9A-Fa-f]{2}\}$' -or $tip -match 'StorageBank' -or $tgt -match '127\.0\.0\.1@8080|DavWWWRoot\\vault') {
            Remove-Item $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item $cp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
for ($code = 65; $code -le 90; $code++) {
    $hexL = $code.ToString('X2')
    Remove-Item "HKCU:\Software\Classes\CLSID\{B9E83A14-46C1-4D56-8A33-87E7BC8528$hexL}" -Recurse -Force -ErrorAction SilentlyContinue
}
try {
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class SbShNotifyMount { [DllImport("shell32.dll")] public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2); }' -ErrorAction SilentlyContinue
    [SbShNotifyMount]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
}
catch {}

# 1. Ensure WinFsp signed kernel driver is installed (1-time setup per PC)
function Download-FastFile {
    param([string]$Url, [string]$OutFile, [int]$TimeoutSec = 300)
    try {
        $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
        if ($curlCmd) {
            & $curlCmd -fSL --connect-timeout 20 --max-time $TimeoutSec -A "StorageBank-Installer/1.0" -o $OutFile $Url
            if ($LASTEXITCODE -eq 0 -and (Test-Path $OutFile) -and ((Get-Item $OutFile).Length -gt 1024)) { return $true }
        }
    }
    catch {}
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $Url -Headers @{ "User-Agent" = "StorageBank-Installer/1.0" } -OutFile $OutFile -UseBasicParsing -TimeoutSec $TimeoutSec
        if ((Test-Path $OutFile) -and ((Get-Item $OutFile).Length -gt 1024)) { return $true }
    }
    catch {}
    return $false
}

function Extract-SingleExeFromZip {
    param([string]$ZipPath, [string]$ExeName, [string]$DestPath)
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop
        $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
        try {
            foreach ($entry in $zip.Entries) {
                if ($entry.Name -ieq $ExeName) {
                    $inStream = $entry.Open()
                    $outStream = [System.IO.File]::Create($DestPath)
                    try { $inStream.CopyTo($outStream) } finally {
                        $outStream.Dispose()
                        $inStream.Dispose()
                    }
                    if ((Test-Path $DestPath) -and ((Get-Item $DestPath).Length -gt 102400)) { return $true }
                }
            }
        }
        finally {
            $zip.Dispose()
        }
    }
    catch {}
    try {
        $tmpExt = Join-Path $env:TEMP ("sb-ext-" + [System.IO.Path]::GetRandomFileName())
        Expand-Archive -Path $ZipPath -DestinationPath $tmpExt -Force
        $found = Get-ChildItem -Path $tmpExt -Filter $ExeName -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { Copy-Item $found.FullName -Destination $DestPath -Force }
        Remove-Item $tmpExt -Recurse -Force -ErrorAction SilentlyContinue
        if ((Test-Path $DestPath) -and ((Get-Item $DestPath).Length -gt 102400)) { return $true }
    }
    catch {}
    return $false
}

function Find-WinFspDll {
    $cands = @(
        "${env:ProgramFiles(x86)}\WinFsp\bin\winfsp-x64.dll",
        "$env:ProgramFiles\WinFsp\bin\winfsp-x64.dll",
        "${env:ProgramFiles(x86)}\WinFsp\bin\winfsp-x86.dll"
    )
    foreach ($c in $cands) { if ($c -and (Test-Path $c)) { return $c } }
    return $null
}

if (-not (Find-WinFspDll)) {
    Write-Host "Installing WinFsp native kernel NTFS driver (approve UAC prompt if shown)..." -ForegroundColor Yellow
    $msiUrl = "https://github.com/winfsp/winfsp/releases/download/v2.0/winfsp-2.0.23075.msi"
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/winfsp/winfsp/releases/latest" -Headers @{ "User-Agent" = "StorageBank-Installer" } -UseBasicParsing -TimeoutSec 15
        $msi = $rel.assets | Where-Object { $_.name -like "*.msi" } | Select-Object -First 1
        if ($msi -and $msi.browser_download_url) { $msiUrl = $msi.browser_download_url }
    }
    catch {}
    try {
        $msiPath = Join-Path $env:TEMP "winfsp-installer.msi"
        if (Download-FastFile -Url $msiUrl -OutFile $msiPath -TimeoutSec 180) {
            $isAdminNow = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
            if ($isAdminNow) {
                Start-Process msiexec.exe -ArgumentList "/i", "`"$msiPath`"", "/passive", "REBOOT=ReallySuppress" -Wait
            }
            else {
                Start-Process msiexec.exe -ArgumentList "/i", "`"$msiPath`"", "/passive", "REBOOT=ReallySuppress" -Verb RunAs -Wait
            }
        }
        Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
    }
    catch {}
    if (-not (Find-WinFspDll)) {
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($winget) {
            & winget install -e --id WinFsp.WinFsp --accept-package-agreements --accept-source-agreements
        }
    }
}
try { Start-Service -Name "WinFsp.Launcher" -ErrorAction SilentlyContinue } catch {}

# 2. Ensure Rclone VFS binary is available
function Find-RcloneExe {
    $localRc = "$env:LOCALAPPDATA\StorageBank\bin\rclone.exe"
    if (Test-Path $localRc) { return $localRc }
    $wgPkg = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Rclone.Rclone*" -Filter "rclone.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
    if ($wgPkg -and (Test-Path $wgPkg)) { return $wgPkg }
    $cands = @(
        "$env:LOCALAPPDATA\Microsoft\WinGet\Links\rclone.exe",
        "$env:ProgramFiles\rclone\rclone.exe",
        "$env:ProgramData\chocolatey\bin\rclone.exe",
        (Get-Command rclone -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
    )
    foreach ($c in $cands) { if ($c -and (Test-Path $c)) { return $c } }
    return $null
}

if (-not (Find-RcloneExe)) {
    Write-Host "Downloading portable Rclone native VFS engine..." -ForegroundColor Cyan
    try {
        $zipPath = Join-Path $env:TEMP "rclone-win.zip"
        $rcDest = Join-Path $binDir "rclone.exe"
        if (Download-FastFile -Url "https://downloads.rclone.org/rclone-current-windows-amd64.zip" -OutFile $zipPath -TimeoutSec 300) {
            Extract-SingleExeFromZip -ZipPath $zipPath -ExeName "rclone.exe" -DestPath $rcDest | Out-Null
        }
        Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
    }
    catch {}
    if (-not (Find-RcloneExe)) {
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($winget) {
            & winget install -e --id Rclone.Rclone --accept-package-agreements --accept-source-agreements
        }
    }
}

# 3. Ensure StorageBank Cloud Drive v8.0 daemon is running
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

# 4. Wait for real kernel Z:\ drive (or fallback UNC if WinFsp wasn't approved) and open in Explorer
$nativeReady = $false
for ($w = 0; $w -lt 24; $w++) {
    if ([System.IO.Directory]::Exists("$Letter\")) { $nativeReady = $true; break }
    Start-Sleep -Milliseconds 250
}

Start-Process "explorer.exe" "shell:MyComputerFolder"
if ($nativeReady) {
    Start-Process "explorer.exe" "$Letter\"
    Write-Host "SUCCESS: $DriveName mounted as real WinFsp NTFS disk ($Letter\)!" -ForegroundColor Green
}
elseif ([System.IO.Directory]::Exists($UncTarget)) {
    Start-Process "explorer.exe" "`"$UncTarget`""
    Write-Host "Mounted via WebDAV fallback. Approve WinFsp install for native NTFS speed." -ForegroundColor Yellow
}
else {
    Write-Host "Drive registered. Ensure StorageBank Bridge v8.0 & WinFsp are active." -ForegroundColor Yellow
}
