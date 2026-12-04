import React, { useState, useEffect, useCallback } from 'react';
import { useStorage } from '../context/StorageContext';
import { useAuth } from '../context/AuthContext';
import { getPlanQuota, formatBytes } from '../utils/planQuotas';
import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from '../lib/supabaseClient';
import {
  X,
  Trash2,
  Monitor,
  Download,
  CheckCircle2,
  AlertTriangle,
  Terminal,
  Cloud,
  RefreshCw,
  Zap,
  Loader2,
  Laptop,
  ShieldCheck,
  HardDrive
} from 'lucide-react';

const BRIDGE_API = 'http://127.0.0.1:8080';

export function WindowsDriveModal() {
  const {
    isDriveModalOpen,
    setIsDriveModalOpen,
    mountedDrives,
    localDeviceInfo,
    unmountDrive,
    registerDrive,
    disconnectWindowsFolder,
    reconnectBridge,
    addToast,
    cachePolicy,
    webCacheStats,
    updateCachePolicy,
    runAutomatedCacheCleanup,
    refreshWebCacheStats
  } = useStorage();
  const { user } = useAuth();

  const [driveName, setDriveName] = useState('StorageBank Cloud');
  const [selectedLetter, setSelectedLetter] = useState('Z:');
  const [justMounted, setJustMounted] = useState(null);
  const [bridgeOnline, setBridgeOnline] = useState(false);
  const [bridgeStatus, setBridgeStatus] = useState(null);
  const [mountingLive, setMountingLive] = useState(false);
  const [syncingBridge, setSyncingBridge] = useState(false);
  const [cleaningDrives, setCleaningDrives] = useState(false);
  const [cleaningCache, setCleaningCache] = useState(false);
  const [updatingPolicy, setUpdatingPolicy] = useState(false);

  const localDrives = mountedDrives.filter(
    d => !d.deviceId || d.deviceId === localDeviceInfo?.deviceId || d.deviceId === 'local'
  );
  const activeLocalDrive = localDrives[0] || null;

  const planInfo = getPlanQuota(user?.plan);
  const usedBytes = bridgeStatus?.usedBytes ?? activeLocalDrive?.usedBytes ?? 0;
  const quotaBytes = planInfo.pcQuotaBytes;
  const freeBytes = Math.max(0, quotaBytes - usedBytes);
  const activeFilesCount = bridgeStatus?.fileCount ?? activeLocalDrive?.syncedFilesCount ?? 0;
  const activeFoldersCount = bridgeStatus?.folderCount ?? 0;

  const buildBridgeConfig = useCallback(async () => {
    let accessToken = null;
    let refreshToken = null;
    try {
      const { data } = await supabase.auth.getSession();
      accessToken = data?.session?.access_token || null;
      refreshToken = data?.session?.refresh_token || null;
    } catch { }
    return {
      apiOrigin: typeof window !== 'undefined' ? window.location.origin : '',
      supabaseUrl: SUPABASE_URL,
      supabaseAnonKey: SUPABASE_ANON_KEY,
      userId: user?.id || null,
      userEmail: user?.email || null,
      accessToken,
      refreshToken,
      planName: planInfo.displayName,
      quotaBytes,
      cachePolicy
    };
  }, [user?.id, user?.email, planInfo.displayName, quotaBytes, cachePolicy]);

  const checkAndSyncBridge = useCallback(async () => {
    refreshWebCacheStats?.().catch(() => { });
    try {
      const res = await fetch(`${BRIDGE_API}/api/status?peek=1`);
      if (!res.ok) throw new Error('Offline');
      const statusData = await res.json().catch(() => null);
      setBridgeOnline(true);
      if (statusData) setBridgeStatus(statusData);

      const config = await buildBridgeConfig();

      const syncRes = await fetch(`${BRIDGE_API}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: user?.id || null,
          config,
          quotaBytes,
          planName: planInfo.displayName,
          cachePolicy
        })
      });
      const syncJson = await syncRes.json().catch(() => null);
      if (syncJson?.ok) {
        setBridgeStatus(prev => ({
          ...(prev || {}),
          fileCount: syncJson.syncedFiles ?? prev?.fileCount ?? 0,
          folderCount: syncJson.syncedFolders ?? prev?.folderCount ?? 0,
          usedBytes: syncJson.usedBytes ?? prev?.usedBytes ?? 0,
          quotaBytes: syncJson.quotaBytes ?? quotaBytes,
          cacheStats: syncJson.cacheStats ?? statusData?.cacheStats ?? prev?.cacheStats,
          cachePolicy: syncJson.cachePolicy ?? statusData?.cachePolicy ?? prev?.cachePolicy
        }));
      }
    } catch {
      setBridgeOnline(false);
    }
  }, [quotaBytes, planInfo.displayName, user?.id, buildBridgeConfig, cachePolicy, refreshWebCacheStats]);

  useEffect(() => {
    if (isDriveModalOpen) {
      if (reconnectBridge) reconnectBridge();
      checkAndSyncBridge();
    }
  }, [isDriveModalOpen, reconnectBridge, checkAndSyncBridge]);

  if (!isDriveModalOpen) return null;

  const driveLetters = ['Z:', 'Y:', 'X:', 'W:', 'V:', 'U:', 'T:', 'S:', 'R:', 'P:', 'O:', 'N:', 'M:', 'L:'];
  const usedLetters = localDrives.map(d => d.driveLetter);
  const isSelectedLetterUsed = usedLetters.includes(selectedLetter);
  const isSwitchingPcLetter = Boolean(activeLocalDrive && activeLocalDrive.driveLetter !== selectedLetter);

  const handleLiveMountNow = async () => {
    const cleanName = driveName.trim() || 'StorageBank Cloud';
    setMountingLive(true);
    try {
      const config = await buildBridgeConfig();
      await checkAndSyncBridge();

      const res = await fetch(`${BRIDGE_API}/api/mount`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          driveLetter: selectedLetter,
          driveName: cleanName,
          quotaBytes,
          planName: planInfo.displayName,
          config,
          openExplorer: true
        })
      });

      if (!res.ok) throw new Error('Bridge mount endpoint did not respond');
      const mountData = await res.json();

      if (reconnectBridge) reconnectBridge();
      registerDrive(cleanName, selectedLetter, {
        deviceId: mountData?.deviceId || localDeviceInfo?.deviceId,
        deviceName: mountData?.deviceName || localDeviceInfo?.deviceName,
        usedBytes: mountData?.drive?.usedBytes ?? usedBytes,
        syncedFilesCount: mountData?.drive?.syncedFilesCount ?? activeFilesCount,
        bridgeOnline: true
      });
      setJustMounted({ name: cleanName, letter: selectedLetter, mode: 'live' });
      addToast(`Mounted "${cleanName} (${selectedLetter})" under This PC > Devices and drives!`, 'success');
    } catch {
      await handleGenerateBat();
    } finally {
      setMountingLive(false);
    }
  };

  const handleManualSyncBridge = async () => {
    setSyncingBridge(true);
    if (reconnectBridge) reconnectBridge();
    await checkAndSyncBridge();
    setSyncingBridge(false);
    addToast('Synchronized vault files & storage quota with Windows Cloud Drive', 'success');
  };

  const handleCleanSafeCachesNow = async () => {
    setCleaningCache(true);
    try {
      const res = await runAutomatedCacheCleanup({ aggressive: true });
      await checkAndSyncBridge();
      const webFreed = res?.web?.freedBytes || 0;
      const pcFreed = res?.pc?.freedBytes || 0;
      const totalFreed = webFreed + pcFreed;
      const msg = totalFreed > 0
        ? `Cleared ${formatBytes(totalFreed)} of safe temporary cache (main files & queued uploads kept 100% safe).`
        : 'Safe caches are already clean (active & queued uploads untouched).';
      addToast(msg, 'success');
    } catch {
      addToast('Cache cleaner could not reach local engine.', 'warning');
    } finally {
      setCleaningCache(false);
    }
  };

  const handleChangeCachePolicy = async (patch) => {
    setUpdatingPolicy(true);
    try {
      await updateCachePolicy(patch);
      setTimeout(() => { checkAndSyncBridge().catch(() => { }); }, 350);
    } finally {
      setUpdatingPolicy(false);
    }
  };

  const handleUnmountDrive = async (drive) => {
    await unmountDrive(drive);
  };

  const handleRemoveAllEverywhere = async () => {
    setCleaningDrives(true);
    try {
      await disconnectWindowsFolder();
      try {
        await fetch(`${BRIDGE_API}/api/cleanup`, { method: 'POST' });
      } catch { }
    } finally {
      setCleaningDrives(false);
    }
  };

  const getClsidForLetter = (letter) => {
    const clean = (letter || 'Z').replace(':', '').trim().toUpperCase();
    const hexCode = clean.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
    return `{B9E83A14-46C1-4D56-8A33-87E7BC8528${hexCode}}`;
  };

  const buildPs1 = (letter, name, sessionTokens = {}) => {
    const safeName = (name || 'StorageBank Cloud').trim().replace(/['"`]/g, '');
    const letterClean = letter.replace(':', '').trim().toUpperCase();
    const clsid = getClsidForLetter(letterClean);
    const statusStr = `${formatBytes(freeBytes)} free of ${formatBytes(quotaBytes)}`;
    const appOrigin = typeof window !== 'undefined' ? window.location.origin : '';
    const embeddedConfig = JSON.stringify({
      apiOrigin: appOrigin,
      supabaseUrl: SUPABASE_URL,
      supabaseAnonKey: SUPABASE_ANON_KEY,
      userId: user?.id || null,
      userEmail: user?.email || null,
      accessToken: sessionTokens.accessToken || null,
      refreshToken: sessionTokens.refreshToken || null,
      planName: planInfo.displayName,
      quotaBytes,
      driveName: safeName,
      driveLetter: letter,
      cachePolicy
    });
    const cfgBytes = new TextEncoder().encode(embeddedConfig);
    let cfgBin = '';
    for (let i = 0; i < cfgBytes.length; i++) cfgBin += String.fromCharCode(cfgBytes[i]);
    const configB64 = btoa(cfgBin);

    return [
      `# StorageBank Universal Cloud Drive Installer (${letter})`,
      `$ErrorActionPreference = "SilentlyContinue"`,
      `$ProgressPreference = "SilentlyContinue"`,
      `$Letter = "${letter}"`,
      `$LetterClean = "${letterClean}"`,
      `$DriveName = "${safeName} (${letter})"`,
      `$StorageStatus = "${statusStr}"`,
      `$UncTarget = "\\\\127.0.0.1@8080\\DavWWWRoot\\vault"`,
      `$Clsid = "${clsid}"`,
      `$AppOrigin = "${appOrigin}"`,
      `$ConfigB64 = "${configB64}"`,
      ``,
      `Write-Host "=========================================================================" -ForegroundColor Cyan`,
      `Write-Host "  STORAGEBANK CLOUD DRIVE INSTALLER ($DriveName)" -ForegroundColor Cyan`,
      `Write-Host "  Cloud Plan: ${planInfo.displayName} ($StorageStatus)" -ForegroundColor Green`,
      `Write-Host "=========================================================================" -ForegroundColor Cyan`,
      ``,
      `$appDir = Join-Path $env:APPDATA "StorageBank"`,
      `if (!(Test-Path $appDir)) { New-Item -ItemType Directory -Path $appDir -Force | Out-Null }`,
      ``,
      `# Save user cloud credentials & proxy config so Explorer syncs cleanly on ANY PC`,
      `$cfgPath = Join-Path $appDir "bridge-config.json"`,
      `$cfgBytes = [System.Convert]::FromBase64String($ConfigB64)`,
      `[System.IO.File]::WriteAllBytes($cfgPath, $cfgBytes)`,
      ``,
      `# Phase 0: Stop stale bridge/rclone processes & purge ALL old/ghost StorageBank shortcuts (e.g. legacy 512 GB N:/W:/X:)`,
      `Write-Host "Cleaning any old/stuck StorageBank drives..." -ForegroundColor Cyan`,
      `$sysSpecInit = Join-Path $env:ProgramData "StorageBank\\state\\mount-spec.json"`,
      `if (Test-Path $sysSpecInit) { try { Set-Content -Path $sysSpecInit -Value '{"enabled":false,"letter":""}' -Encoding ASCII -Force } catch {} }`,
      `$curRcPort = 5572 + ([int][char]$LetterClean - 65)`,
      `foreach ($rp in @($curRcPort, 5597)) { try { Invoke-RestMethod -Uri ("http://127.0.0.1:" + $rp + "/core/quit") -Method Post -TimeoutSec 1 | Out-Null } catch {} }`,
      `try { Invoke-RestMethod -Uri "http://127.0.0.1:8080/api/shutdown" -Method Post -TimeoutSec 2 | Out-Null; Start-Sleep -Milliseconds 450 } catch {}`,
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*virtual-cloud-bridge.cjs*' -or $_.CommandLine -like '*storagebank-bridge.cjs*' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }`,
      `Get-CimInstance Win32_Process -Filter "Name='rclone.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*127.0.0.1:8080*' -or $_.CommandLine -like '*StorageBank*' -or $_.CommandLine -like '*:webdav:*' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }`,
      `$conn8080 = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue`,
      `if ($conn8080) { try { Stop-Process -Id $conn8080.OwningProcess -Force -ErrorAction SilentlyContinue } catch {} }`,
      `Start-Sleep -Milliseconds 350`,
      `$stuck8080 = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue`,
      `$stuckRc = Get-CimInstance Win32_Process -Filter "Name='rclone.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*127.0.0.1:8080*' -or $_.CommandLine -like '*StorageBank*' -or $_.CommandLine -like '*:webdav:*' }`,
      `if ($stuck8080 -or $stuckRc) {`,
      `    Write-Host "Stopping previous elevated StorageBank process (click Yes on UAC prompt)..." -ForegroundColor Yellow`,
      `    $killScript = @'`,
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*virtual-cloud-bridge.cjs*' -or $_.CommandLine -like '*storagebank-bridge.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      `Get-CimInstance Win32_Process -Filter "Name='rclone.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*127.0.0.1:8080*' -or $_.CommandLine -like '*StorageBank*' -or $_.CommandLine -like '*:webdav:*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      `$c = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue`,
      `if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }`,
      `'@`,
      `    $killB64 = [System.Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($killScript))`,
      `    try { Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $killB64 -Verb RunAs -Wait -WindowStyle Hidden } catch {}`,
      `    Start-Sleep -Milliseconds 500`,
      `}`,
      `cmd /c "net use $Letter /delete /y >nul 2>&1"`,
      `cmd /c "subst $Letter /d >nul 2>&1"`,
      `foreach ($nuLine in (cmd /c "net use" 2>$null)) {`,
      `    if ($nuLine -match '([A-Z]):\\s+.*(127\\.0\\.0\\.1@8080|DavWWWRoot)') {`,
      `        cmd /c "net use $($Matches[1]): /delete /y >nul 2>&1"`,
      `    }`,
      `}`,
      `foreach ($nsRoot in @("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace", "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace")) {`,
      `    Get-ChildItem $nsRoot -ErrorAction SilentlyContinue | ForEach-Object {`,
      `        $cid = $_.PSChildName`,
      `        $cp = "HKCU:\\Software\\Classes\\CLSID\\$cid"`,
      `        $p = Get-ItemProperty -Path $cp -ErrorAction SilentlyContinue`,
      `        $tip = "$($p.'(default)') $($p.LocalizedString) $($p.InfoTip) $($_.GetValue(''))"`,
      `        $tgt = "$((Get-ItemProperty -Path "$cp\\Instance\\InitPropertyBag" -ErrorAction SilentlyContinue).TargetFolderPath)"`,
      `        if ($cid -match '^\\{B9E83A14-46C1-4D56-8A33-87E7BC8528[0-9A-Fa-f]{2}\\}$' -or $tip -match 'StorageBank' -or $tgt -match '127\\.0\\.0\\.1@8080|DavWWWRoot\\\\vault') {`,
      `            Remove-Item $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue`,
      `            Remove-Item $cp -Recurse -Force -ErrorAction SilentlyContinue`,
      `        }`,
      `    }`,
      `}`,
      `for ($code = 65; $code -le 90; $code++) {`,
      `    $hexL = $code.ToString('X2')`,
      `    Remove-Item "HKCU:\\Software\\Classes\\CLSID\\{B9E83A14-46C1-4D56-8A33-87E7BC8528$hexL}" -Recurse -Force -ErrorAction SilentlyContinue`,
      `}`,
      `Get-ChildItem "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons" -ErrorAction SilentlyContinue | ForEach-Object {`,
      `    $icoDef = "$((Get-ItemProperty "$($_.PSPath)\\DefaultIcon" -ErrorAction SilentlyContinue).'(default)')"`,
      `    $lblDef = "$((Get-ItemProperty "$($_.PSPath)\\DefaultLabel" -ErrorAction SilentlyContinue).'(default)')"`,
      `    if ($_.PSChildName -eq $LetterClean -or $icoDef -match 'StorageBank' -or $lblDef -match 'StorageBank') {`,
      `        Remove-Item $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue`,
      `    }`,
      `}`,
      `Get-ChildItem "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup" -Filter "*StorageBank*" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue`,
      `try {`,
      `    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class SbShNotifyInit { [DllImport("shell32.dll")] public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2); }' -ErrorAction SilentlyContinue`,
      `    [SbShNotifyInit]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)`,
      `} catch {}`,
      ``,
      `function Refresh-EnvPath {`,
      `    try {`,
      `        $mPath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")`,
      `        $uPath = [System.Environment]::GetEnvironmentVariable("Path", "User")`,
      `        $env:Path = @($mPath, $uPath) -join ";"`,
      `    } catch {}`,
      `}`,
      `function Download-FastFile {`,
      `    param([string]$Url, [string]$OutFile, [int]$TimeoutSec = 300)`,
      `    try {`,
      `        $curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source`,
      `        if ($curlCmd) {`,
      `            & $curlCmd -fSL --connect-timeout 20 --max-time $TimeoutSec -A "StorageBank-Installer/1.0" -o $OutFile $Url`,
      `            if ($LASTEXITCODE -eq 0 -and (Test-Path $OutFile) -and ((Get-Item $OutFile).Length -gt 1024)) { return $true }`,
      `        }`,
      `    } catch {}`,
      `    try {`,
      `        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12`,
      `        Invoke-WebRequest -Uri $Url -Headers @{ "User-Agent" = "StorageBank-Installer/1.0" } -OutFile $OutFile -UseBasicParsing -TimeoutSec $TimeoutSec`,
      `        if ((Test-Path $OutFile) -and ((Get-Item $OutFile).Length -gt 1024)) { return $true }`,
      `    } catch {}`,
      `    return $false`,
      `}`,
      `function Extract-SingleExeFromZip {`,
      `    param([string]$ZipPath, [string]$ExeName, [string]$DestPath)`,
      `    try {`,
      `        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop`,
      `        $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)`,
      `        try {`,
      `            foreach ($entry in $zip.Entries) {`,
      `                if ($entry.Name -ieq $ExeName) {`,
      `                    $inStream = $entry.Open()`,
      `                    $outStream = [System.IO.File]::Create($DestPath)`,
      `                    try { $inStream.CopyTo($outStream) } finally {`,
      `                        $outStream.Dispose()`,
      `                        $inStream.Dispose()`,
      `                    }`,
      `                    if ((Test-Path $DestPath) -and ((Get-Item $DestPath).Length -gt 102400)) { return $true }`,
      `                }`,
      `            }`,
      `        } finally {`,
      `            $zip.Dispose()`,
      `        }`,
      `    } catch {}`,
      `    try {`,
      `        $tmpExt = Join-Path $env:TEMP ("sb-ext-" + [System.IO.Path]::GetRandomFileName())`,
      `        Expand-Archive -Path $ZipPath -DestinationPath $tmpExt -Force`,
      `        $found = Get-ChildItem -Path $tmpExt -Filter $ExeName -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1`,
      `        if ($found) { Copy-Item $found.FullName -Destination $DestPath -Force }`,
      `        Remove-Item $tmpExt -Recurse -Force -ErrorAction SilentlyContinue`,
      `        if ((Test-Path $DestPath) -and ((Get-Item $DestPath).Length -gt 102400)) { return $true }`,
      `    } catch {}`,
      `    return $false`,
      `}`,
      ``,
      `$binDir = Join-Path $env:LOCALAPPDATA "StorageBank\\bin"`,
      `if (!(Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }`,
      ``,
      `# [2/6] Locate Node.js (>=18) or auto-download portable Node LTS (zero UAC / zero WinGet dependency)`,
      `function Test-NodeValid($exePath) {`,
      `    if (-not $exePath -or !(Test-Path $exePath)) { return $false }`,
      `    try {`,
      `        $verRaw = & $exePath -p "process.versions.node.split('.')[0]" 2>$null`,
      `        return ([int]$verRaw -ge 18)`,
      `    } catch { return $false }`,
      `}`,
      `function Find-NodeExe {`,
      `    $cands = @(`,
      `        (Join-Path $binDir "node.exe"),`,
      `        (Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source),`,
      `        "$env:ProgramFiles\\nodejs\\node.exe",`,
      `        "\${env:ProgramFiles(x86)}\\nodejs\\node.exe",`,
      `        "$env:LOCALAPPDATA\\Programs\\nodejs\\node.exe"`,
      `    )`,
      `    foreach ($c in $cands) { if (Test-NodeValid $c) { return $c } }`,
      `    $wgPkg = Get-ChildItem "$env:LOCALAPPDATA\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS*" -Filter "node.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName`,
      `    if (Test-NodeValid $wgPkg) { return $wgPkg }`,
      `    return $null`,
      `}`,
      `$nodeExe = Find-NodeExe`,
      `if (-not $nodeExe) {`,
      `    Write-Host "[2/6] Downloading portable Node.js LTS runtime (no Admin required)..." -ForegroundColor Yellow`,
      `    try {`,
      `        $nodeZip = Join-Path $env:TEMP "sb-node-win-x64.zip"`,
      `        $nodeDest = Join-Path $binDir "node.exe"`,
      `        if (Download-FastFile -Url "https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip" -OutFile $nodeZip -TimeoutSec 300) {`,
      `            Extract-SingleExeFromZip -ZipPath $nodeZip -ExeName "node.exe" -DestPath $nodeDest | Out-Null`,
      `        }`,
      `        Remove-Item $nodeZip -Force -ErrorAction SilentlyContinue`,
      `        $nodeExe = Find-NodeExe`,
      `    } catch {`,
      `        Write-Host "Portable Node download failed: $($_.Exception.Message)" -ForegroundColor Yellow`,
      `    }`,
      `    if (-not $nodeExe) {`,
      `        $winget = Get-Command winget -ErrorAction SilentlyContinue`,
      `        if ($winget) {`,
      `            & winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements`,
      `            Refresh-EnvPath`,
      `            $nodeExe = Find-NodeExe`,
      `        }`,
      `    }`,
      `    if (-not $nodeExe) {`,
      `        Write-Host "ERROR: Could not install Node.js >=18. Install Node LTS from https://nodejs.org and re-run." -ForegroundColor Red`,
      `        return`,
      `    }`,
      `}`,
      `Write-Host "[OK] Node.js ready: $nodeExe" -ForegroundColor Green`,
      ``,
      `# [3/6] Install or update standalone virtual-cloud-bridge.cjs (v8.8 Smooth Full VFS + Non-C: Cache + 6-Ch Direct) from StorageBank web app`,
      `$installedBridge = Join-Path $appDir "virtual-cloud-bridge.cjs"`,
      `$scriptFolder = if ($env:SB_SCRIPT_DIR) { $env:SB_SCRIPT_DIR.TrimEnd('\\') } elseif ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }`,
      `$localBridge = Join-Path $scriptFolder "virtual-cloud-bridge.cjs"`,
      `if (Test-Path $localBridge) {`,
      `    Copy-Item -Path $localBridge -Destination $installedBridge -Force`,
      `} elseif ($AppOrigin) {`,
      `    Write-Host "[3/6] Downloading StorageBank Cloud Bridge v8.8 engine..." -ForegroundColor Cyan`,
      `    try {`,
      `        Download-FastFile -Url "$AppOrigin/storagebank-bridge.cjs?v=8.8" -OutFile $installedBridge -TimeoutSec 60 | Out-Null`,
      `    } catch {`,
      `        Write-Host "Could not download bridge from $AppOrigin/storagebank-bridge.cjs : $($_.Exception.Message)" -ForegroundColor Red`,
      `    }`,
      `}`,
      `if (!(Test-Path $installedBridge) -or (Get-Item $installedBridge).Length -lt 50000) {`,
      `    Write-Host "ERROR: Cloud Bridge engine file missing or incomplete. Check internet access and retry." -ForegroundColor Red`,
      `    return`,
      `}`,
      `Write-Host "[OK] Cloud Bridge v8.8 ready" -ForegroundColor Green`,
      ``,
      `# [4/6] Ensure WinFsp native kernel NTFS driver is installed (direct MSI download + UAC)`,
      `function Find-WinFspDll {`,
      `    $cands = @(`,
      `        "\${env:ProgramFiles(x86)}\\WinFsp\\bin\\winfsp-x64.dll",`,
      `        "$env:ProgramFiles\\WinFsp\\bin\\winfsp-x64.dll",`,
      `        "\${env:ProgramFiles(x86)}\\WinFsp\\bin\\winfsp-x86.dll"`,
      `    )`,
      `    foreach ($c in $cands) { if ($c -and (Test-Path $c)) { return $c } }`,
      `    return $null`,
      `}`,
      `if (-not (Find-WinFspDll)) {`,
      `    Write-Host "[4/6] Installing WinFsp native Virtual NTFS driver (click Yes on UAC prompt)..." -ForegroundColor Yellow`,
      `    $msiUrl = "https://github.com/winfsp/winfsp/releases/download/v2.0/winfsp-2.0.23075.msi"`,
      `    try {`,
      `        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12`,
      `        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/winfsp/winfsp/releases/latest" -Headers @{ "User-Agent" = "StorageBank-Installer" } -UseBasicParsing -TimeoutSec 15`,
      `        $msi = $rel.assets | Where-Object { $_.name -like "*.msi" } | Select-Object -First 1`,
      `        if ($msi -and $msi.browser_download_url) { $msiUrl = $msi.browser_download_url }`,
      `    } catch {}`,
      `    try {`,
      `        $msiPath = Join-Path $env:TEMP "winfsp-installer.msi"`,
      `        if (Download-FastFile -Url $msiUrl -OutFile $msiPath -TimeoutSec 180) {`,
      `            $isAdminNow = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`,
      `            if ($isAdminNow) {`,
      `                Start-Process msiexec.exe -ArgumentList "/i", "\`"$msiPath\`"", "/passive", "REBOOT=ReallySuppress" -Wait`,
      `            } else {`,
      `                Start-Process msiexec.exe -ArgumentList "/i", "\`"$msiPath\`"", "/passive", "REBOOT=ReallySuppress" -Verb RunAs -Wait`,
      `            }`,
      `        } else {`,
      `            Write-Host "WinFsp MSI download failed from $msiUrl" -ForegroundColor Red`,
      `        }`,
      `        Remove-Item $msiPath -Force -ErrorAction SilentlyContinue`,
      `    } catch {`,
      `        Write-Host "WinFsp MSI install failed: $($_.Exception.Message)" -ForegroundColor Red`,
      `    }`,
      `    if (-not (Find-WinFspDll)) {`,
      `        $winget = Get-Command winget -ErrorAction SilentlyContinue`,
      `        if ($winget) {`,
      `            & winget install -e --id WinFsp.WinFsp --accept-package-agreements --accept-source-agreements`,
      `            Refresh-EnvPath`,
      `        }`,
      `    }`,
      `}`,
      `try { Start-Service -Name "WinFsp.Launcher" -ErrorAction SilentlyContinue } catch {}`,
      `if (Find-WinFspDll) {`,
      `    Write-Host "[OK] WinFsp NTFS driver ready" -ForegroundColor Green`,
      `} else {`,
      `    Write-Host "[WARN] WinFsp driver not detected - approve the UAC prompt so native Z: drive can mount." -ForegroundColor Yellow`,
      `}`,
      ``,
      `# [5/6] Ensure Rclone VFS streaming engine is installed (portable zip direct FIRST - zero Admin needed)`,
      `function Find-RcloneExe {`,
      `    $localRc = Join-Path $binDir "rclone.exe"`,
      `    if (Test-Path $localRc) { return $localRc }`,
      `    $wgPkg = Get-ChildItem "$env:LOCALAPPDATA\\Microsoft\\WinGet\\Packages\\Rclone.Rclone*" -Filter "rclone.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName`,
      `    if ($wgPkg -and (Test-Path $wgPkg)) { return $wgPkg }`,
      `    $cands = @(`,
      `        "$env:LOCALAPPDATA\\Microsoft\\WinGet\\Links\\rclone.exe",`,
      `        "$env:ProgramFiles\\rclone\\rclone.exe",`,
      `        "$env:ProgramData\\chocolatey\\bin\\rclone.exe",`,
      `        (Get-Command rclone -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)`,
      `    )`,
      `    foreach ($c in $cands) { if ($c -and (Test-Path $c)) { return $c } }`,
      `    return $null`,
      `}`,
      `$rcExe = Find-RcloneExe`,
      `if (-not $rcExe) {`,
      `    Write-Host "[5/6] Downloading portable Rclone VFS engine (no Admin required)..." -ForegroundColor Cyan`,
      `    try {`,
      `        $zipPath = Join-Path $env:TEMP "rclone-win.zip"`,
      `        $rcDest = Join-Path $binDir "rclone.exe"`,
      `        if (Download-FastFile -Url "https://downloads.rclone.org/rclone-current-windows-amd64.zip" -OutFile $zipPath -TimeoutSec 300) {`,
      `            Extract-SingleExeFromZip -ZipPath $zipPath -ExeName "rclone.exe" -DestPath $rcDest | Out-Null`,
      `        }`,
      `        Remove-Item $zipPath -Force -ErrorAction SilentlyContinue`,
      `        $rcExe = Find-RcloneExe`,
      `    } catch {`,
      `        Write-Host "Portable Rclone download failed: $($_.Exception.Message)" -ForegroundColor Yellow`,
      `    }`,
      `    if (-not $rcExe) {`,
      `        $winget = Get-Command winget -ErrorAction SilentlyContinue`,
      `        if ($winget) {`,
      `            & winget install -e --id Rclone.Rclone --accept-package-agreements --accept-source-agreements`,
      `            Refresh-EnvPath`,
      `            $rcExe = Find-RcloneExe`,
      `        }`,
      `    }`,
      `}`,
      `if ($rcExe) {`,
      `    Write-Host "[OK] Rclone VFS engine ready: $rcExe" -ForegroundColor Green`,
      `} else {`,
      `    Write-Host "[ERROR] Could not install Rclone VFS engine. Check internet access and retry." -ForegroundColor Red`,
      `}`,
      ``,
      `$sysMountActive = $false`,
      `$sysLogsDir = Join-Path $env:ProgramData "StorageBank\\logs"`,
      `$isElevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`,
      `if ((Find-WinFspDll) -and $rcExe) {`,
      `    $sysRoot = Join-Path $env:ProgramData "StorageBank"`,
      `    $sysStateDir = Join-Path $sysRoot "state"`,
      `    $sysScriptPath = Join-Path $sysRoot "run-system-mount.ps1"`,
      `    $sysRcloneExe = Join-Path $sysRoot "bin\\rclone.exe"`,
      `    $userIcoPath = Join-Path $appDir "storagebank_logo.ico"`,
      `    if (!(Test-Path $userIcoPath) -and $nodeExe -and (Test-Path $installedBridge)) {`,
      `        try { & $nodeExe $installedBridge "--ensure-ico" 2>&1 | Out-Null } catch {}`,
      `    }`,
      `    $gmTaskName = "StorageBank-GlobalMount"`,
      `    $gmInstalledOk = $false`,
      `    try {`,
      `        if ((Test-Path $sysScriptPath) -and (Test-Path $sysRcloneExe) -and (Test-Path $sysStateDir)) {`,
      `            $curSysTxt = Get-Content $sysScriptPath -Raw -ErrorAction SilentlyContinue`,
      `            & schtasks.exe /Query /TN $gmTaskName 2>&1 | Out-Null`,
      `            if (($LASTEXITCODE -eq 0) -and $curSysTxt -and ($curSysTxt -match 'SB_GLOBAL_MOUNT_V88')) {`,
      `                $gmInstalledOk = $true`,
      `            }`,
      `        }`,
      `    } catch {}`,
      `    if (-not $gmInstalledOk) {`,
      `        Write-Host "[5b] Configuring Global NTFS Driver Service for Software Installers (1-time UAC prompt)..." -ForegroundColor Cyan`,
      `        $sysLines = @(`,
      `            '# SB_GLOBAL_MOUNT_V88 - StorageBank Global Native NTFS Mount Service (NT AUTHORITY\\SYSTEM)',`,
      `            '$ErrorActionPreference = "SilentlyContinue"',`,
      `            '$sysRoot = Join-Path $env:ProgramData "StorageBank"',`,
      `            '$sysBin = Join-Path $sysRoot "bin"',`,
      `            '$sysState = Join-Path $sysRoot "state"',`,
      `            '$sysLogs = Join-Path $sysRoot "logs"',`,
      `            '$sysCache = Join-Path $sysRoot "cache"',`,
      `            '$specPath = Join-Path $sysState "mount-spec.json"',`,
      `            '$rcPath = Join-Path $sysBin "rclone.exe"',`,
      `            'function Find-WinFspDllSys {',`,
      `            '    $c = @((Join-Path \${env:ProgramFiles(x86)} "WinFsp\\bin\\winfsp-x64.dll"), (Join-Path $env:ProgramFiles "WinFsp\\bin\\winfsp-x64.dll"), (Join-Path \${env:ProgramFiles(x86)} "WinFsp\\bin\\winfsp-x86.dll"))',`,
      `            '    foreach ($p in $c) { if ($p -and (Test-Path $p)) { return $p } }',`,
      `            '    return $null',`,
      `            '}',`,
      `            'while ($true) {',`,
      `            '    try {',`,
      `            '        if (!(Test-Path $specPath) -or !(Test-Path $rcPath)) { Start-Sleep -Milliseconds 900; continue }',`,
      `            '        $raw = Get-Content $specPath -Raw -ErrorAction SilentlyContinue',`,
      `            '        if (!$raw) { Start-Sleep -Milliseconds 900; continue }',`,
      `            '        $spec = $raw | ConvertFrom-Json',`,
      `            '        if (!$spec -or ($spec.enabled -ne $true)) { Start-Sleep -Milliseconds 900; continue }',`,
      `            '        $ltr = ([string]$spec.letter).Trim().ToUpper()',`,
      `            '        if ($ltr -notmatch "^[D-Z]$") { Start-Sleep -Milliseconds 900; continue }',`,
      `            '        $rcP = 0',`,
      `            '        try { $rcP = [int]$spec.rcPort } catch {}',`,
      `            '        if ($rcP -lt 5572 -or $rcP -gt 5597) { $rcP = 5572 + ([int][char]$ltr - 65) }',`,
      `            '        $vn = ([string]$spec.volName -replace "[^A-Za-z0-9 _.-]", "").Trim()',`,
      `            '        if (!$vn) { $vn = "StorageBank Cloud" }',`,
      `            '        if ($vn.Length -gt 32) { $vn = $vn.Substring(0, 32) }',`,
      `            '        $vMaxSz = "512M"',`,
      `            '        $vMaxAge = "5m"',`,
      `            '        $vMinFree = "2G"',`,
      `            '        try { if (([string]$spec.vfsMaxSize) -match "^(128|256|512|1024|2048)M$") { $vMaxSz = $Matches[0] } } catch {}',`,
      `            '        try { if (([string]$spec.vfsMaxAge) -match "^(2|5|15|30|60)m$") { $vMaxAge = $Matches[0] } } catch {}',`,
      `            '        try { if (([string]$spec.vfsMinFree) -match "^(1|2|3|5|10)G$") { $vMinFree = $Matches[0] } } catch {}',`,
      `            '        if (!(Find-WinFspDllSys)) { Start-Sleep -Seconds 2; continue }',`,
      `            '        $bridgeReady = $false',`,
      `            '        while ($true) {',`,
      `            '            try {',`,
      `            '                $specNowRaw = Get-Content $specPath -Raw -ErrorAction SilentlyContinue',`,
      `            '                if (!$specNowRaw) { break }',`,
      `            '                $specNow = $specNowRaw | ConvertFrom-Json',`,
      `            '                if (!$specNow -or ($specNow.enabled -ne $true)) { break }',`,
      `            '            } catch {}',`,
      `            '            try {',`,
      `            '                $resp = Invoke-WebRequest -Uri "http://127.0.0.1:8080/api/status?peek=1" -UseBasicParsing -TimeoutSec 2',`,
      `            '                if ($resp.StatusCode -eq 200) { $bridgeReady = $true; break }',`,
      `            '            } catch {}',`,
      `            '            Start-Sleep -Milliseconds 900',`,
      `            '        }',`,
      `            '        if (!$bridgeReady) { Start-Sleep -Milliseconds 900; continue }',`,
      `            '        $cDir = Join-Path $sysCache ("VfsCache-" + $ltr)',`,
      `            '        try {',`,
      `            '            $candDrv = ([string]$spec.cacheDrive).Trim().ToUpper()',`,
      `            '            if (($candDrv -match "^[D-Z]:$") -and ($candDrv.Substring(0, 1) -ne $ltr)) {',`,
      `            '                $di = [System.IO.DriveInfo]::new($candDrv)',`,
      `            '                if ($di.IsReady -and ($di.DriveType -eq "Fixed") -and ($di.AvailableFreeSpace -gt 2GB)) {',`,
      `            '                    $offRoot = Join-Path ($candDrv + "\\") "StorageBank-Cache"',`,
      `            '                    if (!(Test-Path $offRoot)) { $dObj = New-Item -ItemType Directory -Path $offRoot -Force; try { $dObj.Attributes = $dObj.Attributes -bor [System.IO.FileAttributes]::Hidden } catch {} }',`,
      `            '                    $cDir = Join-Path $offRoot ("VfsCache-" + $ltr)',`,
      `            '                }',`,
      `            '            }',`,
      `            '        } catch {}',`,
      `            '        if (!(Test-Path $cDir)) { New-Item -ItemType Directory -Path $cDir -Force | Out-Null }',`,
      `            '        $logF = Join-Path $sysLogs ("rclone-" + $ltr + ".log")',`,
      `            '        try { Start-Service -Name "WinFsp.Launcher" -ErrorAction SilentlyContinue } catch {}',`,
      `            '        $rcArgs = @(',`,
      `            '            "mount", ":webdav:", ($ltr + ":"),',`,
      `            '            "--config", "NUL",',`,
      `            '            "--webdav-url", "http://127.0.0.1:8080/vault",',`,
      `            '            "--webdav-vendor", "rclone",',`,
      `            '            "--volname", (''"'' + $vn + ''"''),',`,
      `            '            "--fuse-flag", "--ExactFileSystemName=NTFS",',`,
      `            '            "-o", "FileSecurity=D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)",',`,
      `            '            "-o", "uid=-1", "-o", "gid=-1",',`,
      `            '            "--file-perms", "0777", "--dir-perms", "0777", "--vfs-links",',`,
      `            '            "--vfs-cache-mode", "full", "--vfs-cache-max-size", $vMaxSz,',`,
      `            '            "--vfs-cache-min-free-space", $vMinFree, "--vfs-cache-max-age", $vMaxAge,',`,
      `            '            "--vfs-cache-poll-interval", "30s",',`,
      `            '            "--cache-dir", (''"'' + $cDir + ''"''),',`,
      `            '            "--vfs-read-chunk-size", "256K", "--vfs-read-chunk-size-limit", "16M",',`,
      `            '            "--vfs-read-ahead", "1M", "--vfs-fast-fingerprint", "--buffer-size", "32M",',`,
      `            '            "--vfs-write-back", "5s", "--dir-cache-time", "5m", "--attr-timeout", "30s",',`,
      `            '            "--low-level-retries", "3", "--retries", "3",',`,
      `            '            "--transfers", "12", "--checkers", "16",',`,
      `            '            "--contimeout", "15s", "--timeout", "30m", "--no-modtime",',`,
      `            '            "--rc", "--rc-addr", ("127.0.0.1:" + $rcP), "--rc-no-auth"',`,
      `            '        )',`,
      `            '        Start-Process -FilePath $rcPath -ArgumentList $rcArgs -RedirectStandardError $logF -Wait -WindowStyle Hidden',`,
      `            '    } catch {}',`,
      `            '    Start-Sleep -Milliseconds 800',`,
      `            '}'`,
      `        )`,
      `        $sysBody = $sysLines -join "\`r\`n"`,
      `        $sysB64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($sysBody))`,
      `        $safeLbl = "${safeName}"`,
      `        $gmSetupLines = @(`,
      `            '$ErrorActionPreference = "SilentlyContinue"',`,
      `            '$rRoot = Join-Path $env:ProgramData "StorageBank"',`,
      `            '$rBin = Join-Path $rRoot "bin"',`,
      `            '$rState = Join-Path $rRoot "state"',`,
      `            '$rLogs = Join-Path $rRoot "logs"',`,
      `            '$rCache = Join-Path $rRoot "cache"',`,
      `            'foreach ($d in @($rRoot, $rBin, $rState, $rLogs, $rCache)) { if (!(Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null } }',`,
      `            ('Stop-ScheduledTask -TaskName "' + $gmTaskName + '" -ErrorAction SilentlyContinue'),`,
      `            'Start-Sleep -Milliseconds 400',`,
      `            'Get-CimInstance Win32_Process -Filter "Name=''rclone.exe''" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like ''*ProgramData\\StorageBank*'' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',`,
      `            ('& icacls.exe $rRoot /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" | Out-Null'),`,
      `            ('& icacls.exe $rBin /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" | Out-Null'),`,
      `            'foreach ($rw in @($rState, $rLogs, $rCache)) { & icacls.exe $rw /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)M" | Out-Null }',`,
      `            ('Copy-Item -Path "' + $rcExe + '" -Destination (Join-Path $rBin "rclone.exe") -Force'),`,
      `            '$sysIcoDest = Join-Path $rRoot "storagebank_logo.ico"',`,
      `            ('if (Test-Path "' + $userIcoPath + '") { Copy-Item -Path "' + $userIcoPath + '" -Destination $sysIcoDest -Force }'),`,
      `            ('$sysTxt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("' + $sysB64 + '"))'),`,
      `            '[System.IO.File]::WriteAllText((Join-Path $rRoot "run-system-mount.ps1"), $sysTxt, [System.Text.Encoding]::ASCII)',`,
      `            ('$hklmLbl = "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\' + $LetterClean + '\\DefaultLabel"'),`,
      `            'New-Item -Path $hklmLbl -Force | Out-Null',`,
      `            ('Set-ItemProperty -Path $hklmLbl -Name "(default)" -Value "' + $safeLbl + '" -Force'),`,
      `            ('$hklmIco = "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\' + $LetterClean + '\\DefaultIcon"'),`,
      `            'if (Test-Path $sysIcoDest) {',`,
      `            '    New-Item -Path $hklmIco -Force | Out-Null',`,
      `            '    Set-ItemProperty -Path $hklmIco -Name "(default)" -Value $sysIcoDest -Force',`,
      `            '} else {',`,
      `            '    Remove-Item -Path $hklmIco -Recurse -Force -ErrorAction SilentlyContinue',`,
      `            '}',`,
      `            '$actArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File " + [char]34 + (Join-Path $rRoot "run-system-mount.ps1") + [char]34',`,
      `            '$act = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $actArgs',`,
      `            '$trg = New-ScheduledTaskTrigger -AtStartup',`,
      `            '$prc = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\\SYSTEM" -LogonType ServiceAccount -RunLevel Highest',`,
      `            '$stg = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)',`,
      `            ('Register-ScheduledTask -TaskName "' + $gmTaskName + '" -Action $act -Trigger $trg -Principal $prc -Settings $stg -Force | Out-Null'),`,
      `            ('Start-ScheduledTask -TaskName "' + $gmTaskName + '" -ErrorAction SilentlyContinue')`,
      `        )`,
      `        $gmSetupBody = $gmSetupLines -join "\`r\`n"`,
      `        if ($isElevated) {`,
      `            try { [ScriptBlock]::Create($gmSetupBody).Invoke() } catch {}`,
      `        } else {`,
      `            $gmB64 = [System.Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($gmSetupBody))`,
      `            try { Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $gmB64 -Verb RunAs -Wait -WindowStyle Hidden } catch {}`,
      `        }`,
      `    } elseif ($isElevated) {`,
      `        try { Start-ScheduledTask -TaskName $gmTaskName -ErrorAction SilentlyContinue } catch {}`,
      `    }`,
      `    if (Test-Path $sysScriptPath) {`,
      `        $sysMountActive = $true`,
      `        Write-Host "[OK] Global NTFS Driver Service ready (Explorer + Software Installers)" -ForegroundColor Green`,
      `    }`,
      `}`,
      ``,
      `# [6/6] Launch StorageBank Bridge daemon via valid VBScript + direct Node fallback`,
      `$bootErrLog = Join-Path $appDir "bridge-boot.log"`,
      `$vbsStart = Join-Path $appDir "Start-StorageBank-Bridge.vbs"`,
      `$vbsLines = @(`,
      `    'Set objShell = CreateObject("WScript.Shell")',`,
      `    ('strCmd = Chr(34) & "' + $nodeExe + '" & Chr(34) & " " & Chr(34) & "' + $installedBridge + '" & Chr(34)'),`,
      `    'objShell.Run strCmd, 0, False'`,
      `)`,
      `$vbsBody = $vbsLines -join "\`r\`n"`,
      `Set-Content -Path $vbsStart -Value $vbsBody -Encoding ASCII -Force`,
      `$startupDir = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs\\Startup"`,
      `if (Test-Path $startupDir) { Set-Content -Path (Join-Path $startupDir "StorageBank-CloudDrive.vbs") -Value $vbsBody -Encoding ASCII -Force }`,
      `if ($isElevated) {`,
      `    try {`,
      `        $taskName = "StorageBankBridgeLaunch"`,
      `        & schtasks.exe /Create /TN $taskName /TR ("wscript.exe \`"" + $vbsStart + "\`"") /SC ONCE /ST 00:00 /RL LIMITED /F 2>&1 | Out-Null`,
      `        if ($LASTEXITCODE -eq 0) {`,
      `            & schtasks.exe /Run /TN $taskName 2>&1 | Out-Null`,
      `            Start-Sleep -Milliseconds 600`,
      `            & schtasks.exe /Delete /TN $taskName /F 2>&1 | Out-Null`,
      `        } else {`,
      `            Start-Process -FilePath "wscript.exe" -ArgumentList "\`"$vbsStart\`""`,
      `        }`,
      `    } catch {`,
      `        Start-Process -FilePath "wscript.exe" -ArgumentList "\`"$vbsStart\`""`,
      `    }`,
      `} else {`,
      `    Start-Process -FilePath "wscript.exe" -ArgumentList "\`"$vbsStart\`""`,
      `}`,
      ``,
      `Write-Host "[6/6] Starting StorageBank Cloud Bridge v8.8 on 127.0.0.1:8080..." -ForegroundColor Cyan`,
      `$bridgeUp = $false`,
      `for ($t = 0; $t -lt 12; $t++) {`,
      `    try {`,
      `        $r = Invoke-WebRequest -Uri "http://127.0.0.1:8080/api/status?peek=1" -UseBasicParsing -TimeoutSec 2`,
      `        if ($r.StatusCode -eq 200) { $bridgeUp = $true; break }`,
      `    } catch {}`,
      `    Start-Sleep -Milliseconds 250`,
      `}`,
      `if (-not $bridgeUp) {`,
      `    $nodeSchOk = $false`,
      `    if ($isElevated) {`,
      `        try {`,
      `            $nodeTask = "StorageBankBridgeNode"`,
      `            $nodeTr = ('"' + $nodeExe + '" "' + $installedBridge + '"')`,
      `            & schtasks.exe /Create /TN $nodeTask /TR $nodeTr /SC ONCE /ST 00:00 /RL LIMITED /F 2>&1 | Out-Null`,
      `            if ($LASTEXITCODE -eq 0) {`,
      `                & schtasks.exe /Run /TN $nodeTask 2>&1 | Out-Null`,
      `                Start-Sleep -Milliseconds 600`,
      `                & schtasks.exe /Delete /TN $nodeTask /F 2>&1 | Out-Null`,
      `                $nodeSchOk = $true`,
      `            }`,
      `        } catch {}`,
      `    }`,
      `    if (-not $nodeSchOk) {`,
      `        try { Start-Process -FilePath $nodeExe -ArgumentList "\`"$installedBridge\`"" -RedirectStandardError $bootErrLog -WindowStyle Hidden } catch {`,
      `            Start-Process -FilePath $nodeExe -ArgumentList "\`"$installedBridge\`"" -WindowStyle Hidden`,
      `        }`,
      `    }`,
      `    for ($t = 0; $t -lt 28; $t++) {`,
      `        try {`,
      `            $r = Invoke-WebRequest -Uri "http://127.0.0.1:8080/api/status?peek=1" -UseBasicParsing -TimeoutSec 2`,
      `            if ($r.StatusCode -eq 200) { $bridgeUp = $true; break }`,
      `        } catch {}`,
      `        Start-Sleep -Milliseconds 250`,
      `    }`,
      `}`,
      ``,
      `$mountRes = $null`,
      `$mountErr = $null`,
      `if ($bridgeUp) {`,
      `    $mountBody = @{ driveLetter = $Letter; driveName = "${safeName}"; quotaBytes = ${quotaBytes}; usedBytes = ${usedBytes}; planName = "${planInfo.displayName}"; openExplorer = $false } | ConvertTo-Json`,
      `    try { $mountRes = Invoke-RestMethod -Uri "http://127.0.0.1:8080/api/mount" -Method Post -ContentType "application/json" -Body $mountBody -TimeoutSec 30 } catch { $mountErr = $_.Exception.Message }`,
      `} else {`,
      `    Write-Host "ERROR: Bridge failed to respond on port 8080." -ForegroundColor Red`,
      `    if (Test-Path $bootErrLog) { Get-Content $bootErrLog -Tail 15 }`,
      `}`,
      ``,
      `# Wait up to 10s for real kernel drive $Letter\\ (and handle Admin-to-desktop visibility cleanly)`,
      `$nativeReady = $false`,
      `for ($w = 0; $w -lt 40; $w++) {`,
      `    if ([System.IO.Directory]::Exists("$Letter\\")) { $nativeReady = $true; break }`,
      `    if (($w % 4) -eq 3) {`,
      `        try {`,
      `            $stCheck = Invoke-RestMethod -Uri "http://127.0.0.1:8080/api/status?peek=1" -TimeoutSec 2`,
      `            if ($stCheck -and ($stCheck.mountedReady -eq $true) -and ($stCheck.mountedLetters -contains $LetterClean)) {`,
      `                if ($stCheck.globalMountActive -or (-not $stCheck.isElevated)) {`,
      `                    $nativeReady = $true`,
      `                    break`,
      `                }`,
      `            }`,
      `        } catch {}`,
      `    }`,
      `    Start-Sleep -Milliseconds 250`,
      `}`,
      `$stFinal = $null`,
      `try { $stFinal = Invoke-RestMethod -Uri "http://127.0.0.1:8080/api/status?peek=1" -TimeoutSec 2 } catch {}`,
      `if ($stFinal -and ($stFinal.isElevated -eq $true) -and (-not $stFinal.globalMountActive)) {`,
      `    Write-Host "[WARN] Bridge is running in an Administrator session, so standard Explorer cannot see $Letter\\." -ForegroundColor Yellow`,
      `    $nativeReady = $false`,
      `}`,
      `Start-Process "explorer.exe" "shell:MyComputerFolder"`,
      `if ($nativeReady) {`,
      `    Start-Process "explorer.exe" "$Letter\\"`,
      `    $fsFmt = "NTFS"`,
      `    try { $fsFmt = ([System.IO.DriveInfo]::new($Letter)).DriveFormat } catch {}`,
      `    $isGlob = if ($stFinal -and $stFinal.globalMountActive) { $true } else { $false }`,
      `    Write-Host ("SUCCESS: $DriveName mounted cleanly ($fsFmt | Global=$isGlob) at $Letter\\ - ready for Explorer and Software Installers!") -ForegroundColor Green`,
      `} else {`,
      `    Write-Host "[DIAGNOSTICS] Drive $Letter\\ did not mount yet:" -ForegroundColor Yellow`,
      `    $wfDiag = Find-WinFspDll`,
      `    Write-Host ("  bridgeUp=$bridgeUp | nodeExe=$nodeExe | rcExe=$rcExe | winfspDll=$wfDiag | sysSetup=$sysMountActive") -ForegroundColor Yellow`,
      `    try {`,
      `        $stDiag = if ($stFinal) { $stFinal } else { Invoke-RestMethod -Uri "http://127.0.0.1:8080/api/status?peek=1" -TimeoutSec 3 }`,
      `        Write-Host ("  scriptElevated=$isElevated | bridgeElevated=$($stDiag.isElevated) | globalActive=$($stDiag.globalMountActive) | mountedReady=$($stDiag.mountedReady) | mountErr=$mountErr") -ForegroundColor Yellow`,
      `        Write-Host ("  winfspInstalled=$($stDiag.winfspInstalled) | rcloneInstalled=$($stDiag.rcloneInstalled) | engine=$($stDiag.mountEngine)") -ForegroundColor Yellow`,
      `    } catch {`,
      `        Write-Host ("  scriptElevated=$isElevated | bridgeStatusError=$($_.Exception.Message) | mountErr=$mountErr") -ForegroundColor Yellow`,
      `    }`,
      `    if ($mountRes -and $mountRes.warning) { Write-Host ("  Mount warning: $($mountRes.warning)") -ForegroundColor Yellow }`,
      `    $sysRcLog = Join-Path $sysLogsDir "rclone-$LetterClean.log"`,
      `    if (Test-Path $sysRcLog) { Write-Host "  --- system rclone-$LetterClean.log ---" -ForegroundColor Gray; Get-Content $sysRcLog -Tail 10 }`,
      `    $rcLogFile = Join-Path $appDir "rclone-$LetterClean.log"`,
      `    if (Test-Path $rcLogFile) { Write-Host "  --- rclone-$LetterClean.log ---" -ForegroundColor Gray; Get-Content $rcLogFile -Tail 10 }`,
      `    if (Test-Path $bootErrLog) { Write-Host "  --- bridge-boot.log ---" -ForegroundColor Gray; Get-Content $bootErrLog -Tail 10 }`,
      `}`
    ].join('\r\n');
  };

  const buildBat = (letter, name, sessionTokens = {}) => {
    const ps1 = buildPs1(letter, name, sessionTokens);
    return [
      `<# :`,
      `@echo off`,
      `set "SB_SCRIPT_DIR=%~dp0"`,
      `copy /y "%~f0" "%TEMP%\\sb-mount-${letter.replace(':', '')}.ps1" >nul`,
      `powershell -NoProfile -ExecutionPolicy Bypass -File "%TEMP%\\sb-mount-${letter.replace(':', '')}.ps1"`,
      `del "%TEMP%\\sb-mount-${letter.replace(':', '')}.ps1" >nul 2>&1`,
      `echo.`,
      `pause`,
      `exit /b`,
      `#>`,
      ps1
    ].join('\r\n');
  };

  const downloadBat = async (letter, name) => {
    const cfg = await buildBridgeConfig();
    const content = buildBat(letter, name, cfg);
    const blob = new Blob([content], { type: 'application/x-bat' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Mount-StorageBank-${letter.replace(':', '')}.bat`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadPs1 = async (letter, name) => {
    const cfg = await buildBridgeConfig();
    const content = buildPs1(letter, name, cfg);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Mount-StorageBank-${letter.replace(':', '')}.ps1`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleGenerateBat = async () => {
    const cleanName = driveName.trim() || 'StorageBank Cloud';
    registerDrive(cleanName, selectedLetter, { bridgeOnline });
    await downloadBat(selectedLetter, cleanName);
    setJustMounted({ name: cleanName, letter: selectedLetter, mode: 'script' });
  };

  const handleGeneratePs1 = async () => {
    const cleanName = driveName.trim() || 'StorageBank Cloud';
    registerDrive(cleanName, selectedLetter, { bridgeOnline });
    await downloadPs1(selectedLetter, cleanName);
    setJustMounted({ name: cleanName, letter: selectedLetter, mode: 'script' });
  };

  return (
    <div className="modal-overlay" style={{ zIndex: 3500 }} onClick={() => setIsDriveModalOpen(false)}>
      <div
        className="modal-content"
        onClick={e => e.stopPropagation()}
        style={{
          maxWidth: '560px',
          width: '94vw',
          borderRadius: '11px',
          maxHeight: '92vh',
          overflowY: 'auto',
          padding: 0,
          background: 'var(--bg-modal)',
          border: '1px solid var(--border-subtle)'
        }}
      >
        {/* Header */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '14px 18px',
          borderBottom: '1px solid var(--border-subtle)',
          background: 'var(--bg-surface)'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{
              width: '34px',
              height: '34px',
              borderRadius: '8px',
              background: 'var(--accent-primary)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#ffffff'
            }}>
              <Cloud size={18} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <h3 style={{ fontSize: '0.96rem', fontWeight: 600, margin: 0, color: 'var(--text-primary)' }}>
                  Desktop Cloud Drive
                </h3>
                <span style={{
                  fontSize: '0.64rem',
                  fontWeight: 700,
                  padding: '2px 7px',
                  borderRadius: '4px',
                  background: bridgeOnline ? 'rgba(16, 185, 129, 0.14)' : 'var(--bg-input)',
                  color: bridgeOnline ? 'var(--accent-emerald)' : 'var(--text-muted)',
                  border: '1px solid var(--border-subtle)'
                }}>
                  {bridgeOnline
                    ? (bridgeStatus?.mountEngine === 'winfsp' ? '● Native WinFsp NTFS' : '● Connected (WebDAV)')
                    : 'Ready'}
                </span>
              </div>
              <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', margin: '2px 0 0 0' }}>
                Dedicated PC Cloud Drive ({planInfo.pcQuotaLabel}) &bull; Separate from Web Vault ({planInfo.webQuotaLabel}) &bull; 1 Drive per PC
              </p>
            </div>
          </div>
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => setIsDriveModalOpen(false)}
            style={{ padding: '4px', height: '28px', width: '28px' }}
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ padding: '18px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Live Windows Explorer "Devices and drives" Preview Tile */}
          <div style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            borderRadius: '9px',
            padding: '14px 16px'
          }}>
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: '10px',
              fontSize: '0.7rem',
              fontWeight: 600,
              color: 'var(--text-muted)',
              textTransform: 'uppercase'
            }}>
              <span>This PC &gt; Devices and drives Preview</span>
              <span style={{ color: 'var(--accent-primary)' }}>PC Drive &bull; {planInfo.pcQuotaLabel}</span>
            </div>

            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: '14px',
              padding: '12px 14px',
              borderRadius: '8px',
              background: 'var(--bg-input)',
              border: '1px solid var(--border-strong)'
            }}>
              <div style={{
                width: '44px',
                height: '44px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, #6366f1 0%, #4338ca 100%)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#ffffff',
                flexShrink: 0,
                boxShadow: '0 4px 12px rgba(99, 102, 241, 0.25)'
              }}>
                <Cloud size={22} />
              </div>

              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: '0.88rem', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {(driveName || 'StorageBank Cloud').trim()} ({selectedLetter})
                </div>

                <div style={{
                  width: '100%',
                  height: '8px',
                  borderRadius: '3px',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  overflow: 'hidden',
                  margin: '6px 0'
                }}>
                  <div style={{
                    width: `${Math.max(2, Math.min(100, (usedBytes / quotaBytes) * 100))}%`,
                    height: '100%',
                    background: 'var(--accent-primary)'
                  }} />
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.73rem', color: 'var(--text-secondary)' }}>
                  <span><strong>{formatBytes(freeBytes)}</strong> free of <strong>{formatBytes(quotaBytes)}</strong></span>
                  <span>{activeFilesCount} files &bull; {activeFoldersCount} folders</span>
                </div>
              </div>
            </div>
          </div>

          {justMounted && (
            <div style={{
              background: 'rgba(16, 185, 129, 0.08)',
              border: '1px solid rgba(16, 185, 129, 0.3)',
              borderRadius: '8px',
              padding: '12px 14px',
              display: 'flex',
              flexDirection: 'column',
              gap: '4px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <CheckCircle2 size={15} color="var(--accent-emerald)" />
                <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--accent-emerald)' }}>
                  {justMounted.mode === 'live'
                    ? `${justMounted.name} (${justMounted.letter}) Mounted in This PC!`
                    : `Mounter Script Ready for ${justMounted.name} (${justMounted.letter})`}
                </span>
              </div>
              <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                {justMounted.mode === 'live'
                  ? `Added under "This PC > Devices and drives" with ${formatBytes(freeBytes)} free of ${formatBytes(quotaBytes)}. Double-click it in File Explorer to browse your cloud files.`
                  : `Run the downloaded installer to add ${justMounted.name} (${justMounted.letter}) under "This PC > Devices and drives".`}
              </div>
            </div>
          )}

          {/* Setup Form */}
          <div style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            borderRadius: '9px',
            padding: '16px',
            display: 'flex',
            flexDirection: 'column',
            gap: '14px'
          }}>
            <div>
              <label style={{ fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', display: 'block', marginBottom: '6px' }}>
                DRIVE NAME
              </label>
              <input
                type="text"
                className="input-text"
                placeholder="e.g. StorageBank Cloud"
                value={driveName}
                onChange={e => setDriveName(e.target.value)}
                style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem', borderRadius: '7px' }}
              />
            </div>

            <div>
              <label style={{ fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', display: 'block', marginBottom: '6px' }}>
                DRIVE LETTER
              </label>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {driveLetters.map(letter => {
                  const isUsed = usedLetters.includes(letter);
                  const isSelected = selectedLetter === letter;
                  return (
                    <button
                      key={letter}
                      type="button"
                      onClick={() => setSelectedLetter(letter)}
                      style={{
                        padding: '5px 10px',
                        borderRadius: '6px',
                        fontSize: '0.76rem',
                        fontWeight: 600,
                        border: isSelected ? '1px solid var(--accent-primary)' : '1px solid var(--border-subtle)',
                        background: isSelected ? 'var(--accent-primary)' : isUsed ? 'rgba(16, 185, 129, 0.1)' : 'var(--bg-input)',
                        color: isSelected ? '#ffffff' : isUsed ? 'var(--accent-emerald)' : 'var(--text-secondary)',
                        cursor: 'pointer'
                      }}
                    >
                      {letter} {isUsed ? '●' : ''}
                    </button>
                  );
                })}
              </div>
            </div>

            {bridgeOnline && (!bridgeStatus?.winfspInstalled || !bridgeStatus?.rcloneInstalled) && (
              <div style={{
                background: 'rgba(99, 102, 241, 0.08)',
                border: '1px solid rgba(99, 102, 241, 0.28)',
                borderRadius: '6px',
                padding: '9px 12px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '0.73rem',
                color: 'var(--text-secondary)'
              }}>
                <Terminal size={14} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                <span>
                  Click <strong>Download .BAT</strong> and run once to install the <strong>WinFsp + Rclone Native NTFS Driver</strong> (eliminates WebDAV lag &amp; Photos freezes).
                </span>
              </div>
            )}

            {(isSelectedLetterUsed || isSwitchingPcLetter) && (
              <div style={{
                background: 'rgba(245, 158, 11, 0.08)',
                border: '1px solid rgba(245, 158, 11, 0.25)',
                borderRadius: '6px',
                padding: '9px 12px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '0.74rem',
                color: 'var(--accent-amber)'
              }}>
                <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                <span>
                  {isSwitchingPcLetter
                    ? <>Only 1 cloud drive is allowed per PC. Mounting <strong>{selectedLetter}</strong> will replace <strong>{activeLocalDrive.driveLetter}</strong>.</>
                    : <>Drive <strong>{selectedLetter}</strong> is active on this PC. Mounting again refreshes its label and quota.</>}
                </span>
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleLiveMountNow}
                disabled={mountingLive}
                style={{
                  width: '100%',
                  padding: '10px 14px',
                  fontSize: '0.84rem',
                  fontWeight: 600,
                  borderRadius: '7px',
                  justifyContent: 'center',
                  gap: '7px'
                }}
              >
                {mountingLive ? <Loader2 size={15} className="spin" /> : <Zap size={15} />}
                <span>
                  {mountingLive
                    ? `Mounting ${selectedLetter} in This PC...`
                    : isSwitchingPcLetter
                      ? `Switch PC Drive to "${(driveName || 'StorageBank Cloud').trim()} (${selectedLetter})"`
                      : `Mount "${(driveName || 'StorageBank Cloud').trim()} (${selectedLetter})" in This PC`}
                </span>
              </button>

              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleGenerateBat}
                  style={{ flex: 1, padding: '7px 10px', fontSize: '0.76rem', borderRadius: '7px', gap: '5px', justifyContent: 'center' }}
                >
                  <Download size={13} />
                  <span>Download .BAT</span>
                </button>

                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleGeneratePs1}
                  style={{ flex: 1, padding: '7px 10px', fontSize: '0.76rem', borderRadius: '7px', gap: '5px', justifyContent: 'center' }}
                >
                  <Terminal size={13} />
                  <span>Download .PS1</span>
                </button>

                {bridgeOnline && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleManualSyncBridge}
                    disabled={syncingBridge}
                    title="Sync files & quota"
                    style={{ padding: '7px 10px', fontSize: '0.76rem', borderRadius: '7px', gap: '5px' }}
                  >
                    <RefreshCw size={13} className={syncingBridge ? 'spin' : ''} />
                    <span>Sync</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {(() => {
            const pcUsed = bridgeStatus?.cacheStats?.totalDiskCacheBytes || 0;
            const pcCapBytes = (cachePolicy?.maxPcCacheMb || 512) * 1024 * 1024;
            const pcPct = pcCapBytes > 0 ? Math.min(100, Math.round((pcUsed / pcCapBytes) * 100)) : 0;
            const pcCapLabel = cachePolicy.maxPcCacheMb >= 1024
              ? `${cachePolicy.maxPcCacheMb / 1024} GB`
              : `${cachePolicy.maxPcCacheMb} MB`;
            const cFree = bridgeStatus?.cacheStats?.cDriveFreeBytes || 0;
            const activeUploads = bridgeStatus?.cacheStats?.activeUploadsCount || 0;

            const webUsed = webCacheStats?.syncedBytes || 0;
            const webCapBytes = (cachePolicy?.maxWebCacheMb || 150) * 1024 * 1024;
            const webPct = webCapBytes > 0 ? Math.min(100, Math.round((webUsed / webCapBytes) * 100)) : 0;

            return (
              <div style={{
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                borderRadius: '9px',
                padding: '15px 16px',
                display: 'flex',
                flexDirection: 'column',
                gap: '13px'
              }}>
                {/* Header + Toggle Switch */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                    <div style={{
                      width: '30px',
                      height: '30px',
                      borderRadius: '7px',
                      background: 'rgba(16, 185, 129, 0.12)',
                      border: '1px solid rgba(16, 185, 129, 0.25)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--accent-emerald)',
                      flexShrink: 0
                    }}>
                      <ShieldCheck size={15} />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                        Auto-Cleaner &amp; C: Storage Cap
                      </div>
                      <div style={{ fontSize: '0.71rem', color: 'var(--text-muted)', marginTop: '1px' }}>
                        Smooth Full VFS + 12x parallel upload &bull; Auto-offloads temp cache off C:
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={updatingPolicy}
                    onClick={() => handleChangeCachePolicy({ autoCleanEnabled: !cachePolicy.autoCleanEnabled })}
                    aria-label="Toggle automated cache cleaner"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '7px',
                      padding: '4px 9px 4px 6px',
                      borderRadius: '999px',
                      background: 'var(--bg-input)',
                      border: '1px solid var(--border-subtle)',
                      cursor: 'pointer',
                      flexShrink: 0
                    }}
                  >
                    <span style={{
                      width: '28px',
                      height: '16px',
                      borderRadius: '999px',
                      background: cachePolicy.autoCleanEnabled ? 'var(--accent-emerald)' : 'var(--border-strong)',
                      position: 'relative',
                      transition: 'background 0.18s ease',
                      display: 'inline-block'
                    }}>
                      <span style={{
                        position: 'absolute',
                        top: '2px',
                        left: cachePolicy.autoCleanEnabled ? '14px' : '2px',
                        width: '12px',
                        height: '12px',
                        borderRadius: '50%',
                        background: '#ffffff',
                        transition: 'left 0.18s ease'
                      }} />
                    </span>
                    <span style={{
                      fontSize: '0.71rem',
                      fontWeight: 600,
                      color: cachePolicy.autoCleanEnabled ? 'var(--accent-emerald)' : 'var(--text-muted)'
                    }}>
                      {cachePolicy.autoCleanEnabled ? 'Auto ON' : 'Paused'}
                    </span>
                  </button>
                </div>

                {/* Live Cache Usage Meters */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '10px' }}>
                  <div style={{
                    background: 'var(--bg-input)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    padding: '10px 12px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px'
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.7rem' }}>
                      <span style={{ fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                        <HardDrive size={11} /> PC Temp Cache{bridgeOnline && bridgeStatus?.cacheStats?.cacheDrive ? ` (${bridgeStatus.cacheStats.cacheDrive})` : ''}
                      </span>
                      <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                        {bridgeOnline ? `${formatBytes(pcUsed)} / ${pcCapLabel}` : `Cap: ${pcCapLabel}`}
                      </span>
                    </div>
                    <div style={{
                      width: '100%',
                      height: '5px',
                      borderRadius: '3px',
                      background: 'var(--bg-surface)',
                      overflow: 'hidden'
                    }}>
                      <div style={{
                        width: `${bridgeOnline ? Math.max(pcUsed > 0 ? 4 : 0, pcPct) : 0}%`,
                        height: '100%',
                        borderRadius: '3px',
                        background: pcPct > 85 ? 'var(--accent-amber)' : 'var(--accent-primary)',
                        transition: 'width 0.25s ease'
                      }} />
                    </div>
                    <div style={{ fontSize: '0.69rem', color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between', gap: '6px' }}>
                      <span>
                        {bridgeOnline
                          ? (cFree > 0 ? `C: Free ${formatBytes(cFree)}` : 'Engine connected')
                          : 'PC offline — syncs on connect'}
                      </span>
                      {bridgeOnline && (
                        <span style={{ color: activeUploads > 0 ? 'var(--accent-amber)' : 'var(--accent-emerald)' }}>
                          {activeUploads > 0 ? `${activeUploads} uploading` : 'All synced'}
                        </span>
                      )}
                    </div>
                  </div>

                  <div style={{
                    background: 'var(--bg-input)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    padding: '10px 12px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px'
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.7rem' }}>
                      <span style={{ fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                        Web Cache
                      </span>
                      <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                        {formatBytes(webUsed)} / {cachePolicy.maxWebCacheMb} MB
                      </span>
                    </div>
                    <div style={{
                      width: '100%',
                      height: '5px',
                      borderRadius: '3px',
                      background: 'var(--bg-surface)',
                      overflow: 'hidden'
                    }}>
                      <div style={{
                        width: `${Math.max(webUsed > 0 ? 4 : 0, webPct)}%`,
                        height: '100%',
                        borderRadius: '3px',
                        background: webPct > 85 ? 'var(--accent-amber)' : 'var(--accent-emerald)',
                        transition: 'width 0.25s ease'
                      }} />
                    </div>
                    <div style={{ fontSize: '0.69rem', color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between', gap: '6px' }}>
                      <span>Browser IndexedDB</span>
                      <span>
                        {(webCacheStats?.unsyncedBytes || 0) > 0
                          ? `${formatBytes(webCacheStats.unsyncedBytes)} protected`
                          : 'Auto-trimmed'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Compact Segmented Policy Controls */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
                  <div>
                    <div style={{ fontSize: '0.67rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '5px' }}>
                      PC Cache Limit
                    </div>
                    <div style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(4, 1fr)',
                      gap: '3px',
                      padding: '3px',
                      borderRadius: '7px',
                      background: 'var(--bg-input)',
                      border: '1px solid var(--border-subtle)'
                    }}>
                      {[
                        { mb: 256, label: '256M' },
                        { mb: 512, label: '512M' },
                        { mb: 1024, label: '1 GB' },
                        { mb: 2048, label: '2 GB' }
                      ].map(opt => {
                        const active = cachePolicy.maxPcCacheMb === opt.mb;
                        return (
                          <button
                            key={opt.mb}
                            type="button"
                            disabled={updatingPolicy}
                            onClick={() => handleChangeCachePolicy({ maxPcCacheMb: opt.mb })}
                            style={{
                              padding: '4px 2px',
                              borderRadius: '5px',
                              fontSize: '0.7rem',
                              fontWeight: 600,
                              cursor: 'pointer',
                              border: 'none',
                              background: active ? 'var(--accent-primary)' : 'transparent',
                              color: active ? '#ffffff' : 'var(--text-secondary)',
                              transition: 'all 0.15s ease'
                            }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <div style={{ fontSize: '0.67rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '5px' }}>
                      Auto-Clear Idle
                    </div>
                    <div style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(3, 1fr)',
                      gap: '3px',
                      padding: '3px',
                      borderRadius: '7px',
                      background: 'var(--bg-input)',
                      border: '1px solid var(--border-subtle)'
                    }}>
                      {[
                        { min: 2, label: '2m' },
                        { min: 5, label: '5m' },
                        { min: 15, label: '15m' }
                      ].map(opt => {
                        const active = cachePolicy.vfsMaxAgeMin === opt.min;
                        return (
                          <button
                            key={opt.min}
                            type="button"
                            disabled={updatingPolicy}
                            onClick={() => handleChangeCachePolicy({ vfsMaxAgeMin: opt.min })}
                            style={{
                              padding: '4px 2px',
                              borderRadius: '5px',
                              fontSize: '0.7rem',
                              fontWeight: 600,
                              cursor: 'pointer',
                              border: 'none',
                              background: active ? 'var(--accent-primary)' : 'transparent',
                              color: active ? '#ffffff' : 'var(--text-secondary)',
                              transition: 'all 0.15s ease'
                            }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <div style={{ fontSize: '0.67rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '5px' }}>
                      Web Cache Limit
                    </div>
                    <div style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(3, 1fr)',
                      gap: '3px',
                      padding: '3px',
                      borderRadius: '7px',
                      background: 'var(--bg-input)',
                      border: '1px solid var(--border-subtle)'
                    }}>
                      {[
                        { mb: 50, label: '50M' },
                        { mb: 150, label: '150M' },
                        { mb: 300, label: '300M' }
                      ].map(opt => {
                        const active = cachePolicy.maxWebCacheMb === opt.mb;
                        return (
                          <button
                            key={opt.mb}
                            type="button"
                            disabled={updatingPolicy}
                            onClick={() => handleChangeCachePolicy({ maxWebCacheMb: opt.mb })}
                            style={{
                              padding: '4px 2px',
                              borderRadius: '5px',
                              fontSize: '0.7rem',
                              fontWeight: 600,
                              cursor: 'pointer',
                              border: 'none',
                              background: active ? 'var(--accent-primary)' : 'transparent',
                              color: active ? '#ffffff' : 'var(--text-secondary)',
                              transition: 'all 0.15s ease'
                            }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Footer Safety Guarantee + Clean Now Button */}
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                  paddingTop: '10px',
                  borderTop: '1px solid var(--border-subtle)'
                }}>
                  <div style={{ fontSize: '0.71rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <CheckCircle2 size={13} color="var(--accent-emerald)" style={{ flexShrink: 0 }} />
                    <span>Main cloud files &amp; active uploads are never deleted.</span>
                  </div>

                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={cleaningCache}
                    onClick={handleCleanSafeCachesNow}
                    style={{ padding: '6px 12px', fontSize: '0.75rem', fontWeight: 600, borderRadius: '7px', gap: '6px' }}
                  >
                    {cleaningCache ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                    <span>{cleaningCache ? 'Cleaning...' : 'Clean Now'}</span>
                  </button>
                </div>
              </div>
            );
          })()}

          {(mountedDrives.length > 0 || bridgeOnline) && (
            <div>
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                marginBottom: '8px'
              }}>
                <div style={{
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  color: 'var(--text-muted)',
                  textTransform: 'uppercase'
                }}>
                  Connected Drives Across Your Devices ({mountedDrives.length})
                </div>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={handleRemoveAllEverywhere}
                  disabled={cleaningDrives}
                  title="Remove all drives across web, devices, and Windows File Explorer"
                  style={{ padding: '3px 8px', fontSize: '0.7rem', color: 'var(--accent-rose)', gap: '4px' }}
                >
                  <Trash2 size={12} />
                  <span>{cleaningDrives ? 'Cleaning...' : 'Remove All & Clean Explorer'}</span>
                </button>
              </div>
              {mountedDrives.length === 0 ? (
                <div style={{
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  fontSize: '0.74rem',
                  color: 'var(--text-muted)'
                }}>
                  No active cloud drives mounted on this account. Use &ldquo;Remove All &amp; Clean Explorer&rdquo; if an inactive shortcut remains in File Explorer.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {mountedDrives.map(drive => {
                    const isThisPc = !drive.deviceId || drive.deviceId === localDeviceInfo?.deviceId || drive.deviceId === 'local';
                    const drvQuota = drive.quotaBytes || quotaBytes;
                    const drvUsed = drive.usedBytes ?? usedBytes;
                    const drvFree = Math.max(0, drvQuota - drvUsed);
                    const deviceLabel = drive.deviceName || (isThisPc ? (localDeviceInfo?.deviceName || 'This Windows PC') : 'Remote PC');
                    const isOnline = isThisPc ? bridgeOnline : Boolean(drive.bridgeOnline);

                    return (
                      <div
                        key={drive.id}
                        style={{
                          background: 'var(--bg-surface)',
                          border: '1px solid var(--border-subtle)',
                          borderRadius: '8px',
                          padding: '10px 12px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '10px'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                          <div style={{
                            width: '30px',
                            height: '30px',
                            borderRadius: '7px',
                            background: isThisPc ? 'var(--accent-primary)' : 'var(--bg-input)',
                            border: isThisPc ? 'none' : '1px solid var(--border-subtle)',
                            color: isThisPc ? '#ffffff' : 'var(--text-primary)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0
                          }}>
                            {isThisPc ? <Monitor size={14} /> : <Laptop size={14} />}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              flexWrap: 'wrap',
                              fontSize: '0.82rem',
                              fontWeight: 600,
                              color: 'var(--text-primary)'
                            }}>
                              <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {drive.name} <span style={{ color: 'var(--accent-primary)' }}>({drive.driveLetter})</span>
                              </span>
                              <span style={{
                                fontSize: '0.62rem',
                                fontWeight: 700,
                                padding: '1px 6px',
                                borderRadius: '4px',
                                background: isThisPc ? 'rgba(99, 102, 241, 0.14)' : 'var(--bg-input)',
                                color: isThisPc ? 'var(--accent-primary)' : 'var(--text-secondary)',
                                border: '1px solid var(--border-subtle)'
                              }}>
                                {isThisPc ? `This PC • ${deviceLabel}` : deviceLabel}
                              </span>
                              <span style={{
                                fontSize: '0.62rem',
                                fontWeight: 600,
                                color: isOnline ? 'var(--accent-emerald)' : 'var(--text-muted)'
                              }}>
                                {isOnline ? '● Online' : '○ Standby'}
                              </span>
                            </div>
                            <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                              {formatBytes(drvFree)} free of {formatBytes(drvQuota)} &bull; Mounted {drive.mountedAt || 'recently'}
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => downloadBat(drive.driveLetter, drive.name)}
                            style={{ padding: '4px 8px', fontSize: '0.72rem', borderRadius: '6px' }}
                            title="Download universal Windows installer for this drive"
                          >
                            .BAT
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() => handleUnmountDrive(drive)}
                            title="Unmount & remove from this PC and all devices"
                            style={{ padding: '4px 8px', fontSize: '0.72rem', color: 'var(--accent-rose)' }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
