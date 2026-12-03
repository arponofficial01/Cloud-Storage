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
    addToast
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
  const [ssdCacheGb, setSsdCacheGb] = useState(10);
  const [ssdCacheDir, setSsdCacheDir] = useState('');
  const [applyingSsdConfig, setApplyingSsdConfig] = useState(false);
  const [clearingSsdCache, setClearingSsdCache] = useState(false);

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
      quotaBytes
    };
  }, [user?.id, user?.email, planInfo.displayName, quotaBytes]);

  const checkAndSyncBridge = useCallback(async () => {
    try {
      const res = await fetch(`${BRIDGE_API}/api/status?peek=1`);
      if (!res.ok) throw new Error('Offline');
      const statusData = await res.json().catch(() => null);
      setBridgeOnline(true);
      if (statusData) {
        setBridgeStatus(statusData);
        if (statusData.ssdTier) {
          setSsdCacheGb(statusData.ssdTier.cacheMaxGb || 10);
          setSsdCacheDir(statusData.ssdTier.customCacheDir || '');
        }
      }

      const config = await buildBridgeConfig();

      const syncRes = await fetch(`${BRIDGE_API}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: user?.id || null,
          config,
          quotaBytes,
          planName: planInfo.displayName
        })
      });
      const syncJson = await syncRes.json().catch(() => null);
      if (syncJson?.ok) {
        setBridgeStatus(prev => ({
          ...(prev || {}),
          fileCount: syncJson.syncedFiles ?? prev?.fileCount ?? 0,
          folderCount: syncJson.syncedFolders ?? prev?.folderCount ?? 0,
          usedBytes: syncJson.usedBytes ?? prev?.usedBytes ?? 0,
          quotaBytes: syncJson.quotaBytes ?? quotaBytes
        }));
      }
    } catch {
      setBridgeOnline(false);
    }
  }, [quotaBytes, planInfo.displayName, user?.id, buildBridgeConfig]);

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

  const handleApplySsdCache = async (nextGb = ssdCacheGb, nextDir = ssdCacheDir) => {
    setApplyingSsdConfig(true);
    try {
      const res = await fetch(`${BRIDGE_API}/api/ssd-cache`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cacheMaxGb: Number(nextGb),
          cacheDir: nextDir,
          remount: true
        })
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        addToast(json.error || 'Could not update SSD cache settings', 'error');
        return;
      }
      await checkAndSyncBridge();
      addToast(`SSD-Tier cache tuned to ${json.ssdTier?.cacheMaxGb || nextGb} GB`, 'success');
    } catch (err) {
      addToast(err?.message || 'Failed to reach local PC bridge', 'error');
    } finally {
      setApplyingSsdConfig(false);
    }
  };

  const handleClearSsdCache = async () => {
    setClearingSsdCache(true);
    try {
      const res = await fetch(`${BRIDGE_API}/api/ssd-cache`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clear' })
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        addToast(json.error || 'Could not clear local SSD cache', 'error');
        return;
      }
      await checkAndSyncBridge();
      addToast('Cleared local SSD cache (all cloud files remain safe)', 'success');
    } catch (err) {
      addToast(err?.message || 'Failed to clear SSD cache', 'error');
    } finally {
      setClearingSsdCache(false);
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
      driveLetter: letter
    });
    const cfgBytes = new TextEncoder().encode(embeddedConfig);
    let cfgBin = '';
    for (let i = 0; i < cfgBytes.length; i++) cfgBin += String.fromCharCode(cfgBytes[i]);
    const configB64 = btoa(cfgBin);

    return [
      `# StorageBank Universal Cloud Drive Installer (${letter})`,
      `$ErrorActionPreference = "SilentlyContinue"`,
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
      `# Locate or install Node.js LTS cleanly on fresh laptops`,
      `function Find-NodeExe {`,
      `    $cmd = Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source`,
      `    if ($cmd -and (Test-Path $cmd)) { return $cmd }`,
      `    $cands = @(`,
      `        "$env:ProgramFiles\\nodejs\\node.exe",`,
      `        "\${env:ProgramFiles(x86)}\\nodejs\\node.exe",`,
      `        "$env:LOCALAPPDATA\\Programs\\nodejs\\node.exe"`,
      `    )`,
      `    foreach ($c in $cands) { if (Test-Path $c) { return $c } }`,
      `    $wgPkg = Get-ChildItem "$env:LOCALAPPDATA\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS*" -Filter "node.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName`,
      `    if ($wgPkg -and (Test-Path $wgPkg)) { return $wgPkg }`,
      `    return $null`,
      `}`,
      `$nodeExe = Find-NodeExe`,
      `if (-not $nodeExe) {`,
      `    Write-Host "Installing Node.js LTS runtime for StorageBank Cloud Bridge..." -ForegroundColor Yellow`,
      `    $winget = Get-Command winget -ErrorAction SilentlyContinue`,
      `    if ($winget) {`,
      `        & winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements`,
      `        $nodeExe = Find-NodeExe`,
      `    }`,
      `    if (-not $nodeExe) {`,
      `        Write-Host "Please install Node.js LTS from https://nodejs.org and re-run this installer." -ForegroundColor Red`,
      `        return`,
      `    }`,
      `}`,
      ``,
      `# Install or update standalone virtual-cloud-bridge.cjs (v8.1 SSD-Tier) from StorageBank web app`,
      `$installedBridge = Join-Path $appDir "virtual-cloud-bridge.cjs"`,
      `$binDir = Join-Path $env:LOCALAPPDATA "StorageBank\\bin"`,
      `if (!(Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }`,
      `$scriptFolder = if ($env:SB_SCRIPT_DIR) { $env:SB_SCRIPT_DIR.TrimEnd('\\') } elseif ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }`,
      `$localBridge = Join-Path $scriptFolder "virtual-cloud-bridge.cjs"`,
      `if (Test-Path $localBridge) {`,
      `    Copy-Item -Path $localBridge -Destination $installedBridge -Force`,
      `} elseif ($AppOrigin) {`,
      `    Write-Host "Downloading StorageBank Cloud Bridge v8.1 (SSD-Tier Adaptive NTFS + Cloud Packing)..." -ForegroundColor Cyan`,
      `    try {`,
      `        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12`,
      `        Invoke-WebRequest -Uri "$AppOrigin/storagebank-bridge.cjs?v=8.1" -OutFile $installedBridge -UseBasicParsing -TimeoutSec 30`,
      `    } catch {`,
      `        Write-Host "Could not download bridge from $AppOrigin/storagebank-bridge.cjs : $($_.Exception.Message)" -ForegroundColor Red`,
      `    }`,
      `}`,
      ``,
      `# Ensure WinFsp native kernel NTFS driver is installed (1-time setup per PC)`,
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
      `    Write-Host "Installing WinFsp native Virtual NTFS driver (click Yes on UAC prompt if shown)..." -ForegroundColor Yellow`,
      `    $winget = Get-Command winget -ErrorAction SilentlyContinue`,
      `    if ($winget) {`,
      `        & winget install -e --id WinFsp.WinFsp --accept-package-agreements --accept-source-agreements`,
      `    }`,
      `    if (-not (Find-WinFspDll)) {`,
      `        try {`,
      `            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12`,
      `            $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/winfsp/winfsp/releases/latest" -UseBasicParsing -TimeoutSec 20`,
      `            $msi = $rel.assets | Where-Object { $_.name -like "*.msi" } | Select-Object -First 1`,
      `            if ($msi) {`,
      `                $msiPath = Join-Path $env:TEMP $msi.name`,
      `                Invoke-WebRequest -Uri $msi.browser_download_url -OutFile $msiPath -UseBasicParsing -TimeoutSec 60`,
      `                Start-Process msiexec.exe -ArgumentList "/i", "\`"$msiPath\`"", "/qn", "REBOOT=ReallySuppress" -Verb RunAs -Wait`,
      `                Remove-Item $msiPath -Force -ErrorAction SilentlyContinue`,
      `            }`,
      `        } catch {}`,
      `    }`,
      `}`,
      ``,
      `# Ensure Rclone VFS streaming engine is installed`,
      `function Find-RcloneExe {`,
      `    $cmd = Get-Command rclone -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source`,
      `    if ($cmd -and (Test-Path $cmd)) { return $cmd }`,
      `    $cands = @(`,
      `        "$env:LOCALAPPDATA\\StorageBank\\bin\\rclone.exe",`,
      `        "$env:LOCALAPPDATA\\Microsoft\\WinGet\\Links\\rclone.exe",`,
      `        "$env:ProgramFiles\\rclone\\rclone.exe",`,
      `        "$env:ProgramData\\chocolatey\\bin\\rclone.exe"`,
      `    )`,
      `    foreach ($c in $cands) { if (Test-Path $c) { return $c } }`,
      `    $wgPkg = Get-ChildItem "$env:LOCALAPPDATA\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS*" -Filter "node.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName`,
      `    if ($wgPkg -and (Test-Path $wgPkg)) { return $wgPkg }`,
      `    return $null`,
      `}`,
      `if (-not (Find-RcloneExe)) {`,
      `    Write-Host "Installing Rclone native VFS streaming engine..." -ForegroundColor Cyan`,
      `    $winget = Get-Command winget -ErrorAction SilentlyContinue`,
      `    if ($winget) {`,
      `        & winget install -e --id Rclone.Rclone --accept-package-agreements --accept-source-agreements`,
      `    }`,
      `    if (-not (Find-RcloneExe)) {`,
      `        try {`,
      `            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12`,
      `            $zipPath = Join-Path $env:TEMP "rclone-win.zip"`,
      `            $extDir = Join-Path $env:TEMP "rclone-extract"`,
      `            Invoke-WebRequest -Uri "https://downloads.rclone.org/rclone-current-windows-amd64.zip" -OutFile $zipPath -UseBasicParsing -TimeoutSec 60`,
      `            if (Test-Path $extDir) { Remove-Item $extDir -Recurse -Force }`,
      `            Expand-Archive -Path $zipPath -DestinationPath $extDir -Force`,
      `            $rcBin = Get-ChildItem -Path $extDir -Filter "rclone.exe" -Recurse | Select-Object -First 1`,
      `            if ($rcBin) { Copy-Item $rcBin.FullName -Destination (Join-Path $binDir "rclone.exe") -Force }`,
      `            Remove-Item $zipPath -Force -ErrorAction SilentlyContinue`,
      `            Remove-Item $extDir -Recurse -Force -ErrorAction SilentlyContinue`,
      `        } catch {}`,
      `    }`,
      `}`,
      ``,
      `# Restart or launch StorageBank Bridge daemon with fresh cloud config`,
      `$existingBridgeProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*virtual-cloud-bridge.cjs*' }`,
      `if ($existingBridgeProcs) {`,
      `    foreach ($bp in $existingBridgeProcs) { try { Stop-Process -Id $bp.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }`,
      `    Start-Sleep -Milliseconds 300`,
      `}`,
      ``,
      `$vbsStart = Join-Path $appDir "Start-StorageBank-Bridge.vbs"`,
      `$vbsBody = "Set objShell = CreateObject(\`"WScript.Shell\`")\`r\`nstrCmd = \`"\`"\`"$nodeExe\`"\`"\`" \`"\`"\`"$installedBridge\`"\`"\`"\`"\`r\`nobjShell.Run strCmd, 0, False"`,
      `Set-Content -Path $vbsStart -Value $vbsBody -Encoding ASCII -Force`,
      `$startupDir = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs\\Startup"`,
      `if (Test-Path $startupDir) { Set-Content -Path (Join-Path $startupDir "StorageBank-CloudDrive.vbs") -Value $vbsBody -Encoding ASCII -Force }`,
      `Start-Process -FilePath "wscript.exe" -ArgumentList "\`"$vbsStart\`""`,
      ``,
      `Write-Host "Starting StorageBank Cloud Bridge on 127.0.0.1:8080..." -ForegroundColor Cyan`,
      `$bridgeUp = $false`,
      `for ($t = 0; $t -lt 30; $t++) {`,
      `    try {`,
      `        $r = Invoke-WebRequest -Uri "http://127.0.0.1:8080/api/status?peek=1" -UseBasicParsing -TimeoutSec 2`,
      `        if ($r.StatusCode -eq 200) { $bridgeUp = $true; break }`,
      `    } catch {}`,
      `    Start-Sleep -Milliseconds 250`,
      `}`,
      ``,
      `if ($bridgeUp) {`,
      `    $mountBody = @{ driveLetter = $Letter; driveName = "${safeName}"; quotaBytes = ${quotaBytes}; usedBytes = ${usedBytes}; planName = "${planInfo.displayName}"; openExplorer = $false } | ConvertTo-Json`,
      `    try { Invoke-RestMethod -Uri "http://127.0.0.1:8080/api/mount" -Method Post -ContentType "application/json" -Body $mountBody | Out-Null } catch {}`,
      `} else {`,
      `    Write-Host "WARNING: Bridge took too long to respond on port 8080." -ForegroundColor Yellow`,
      `}`,
      ``,
      `# Wait for real kernel drive Z:\\ (or fallback UNC if WinFsp wasn't approved) and open Vault directly`,
      `$nativeReady = $false`,
      `for ($w = 0; $w -lt 24; $w++) {`,
      `    if ([System.IO.Directory]::Exists("$Letter\\")) { $nativeReady = $true; break }`,
      `    Start-Sleep -Milliseconds 250`,
      `}`,
      `Start-Process "explorer.exe" "shell:MyComputerFolder"`,
      `if ($nativeReady) {`,
      `    Start-Process "explorer.exe" "$Letter\\"`,
      `    Write-Host "SUCCESS: $DriveName mounted as real WinFsp NTFS disk ($Letter\\)!" -ForegroundColor Green`,
      `} else {`,
      `    $vaultReady = $false`,
      `    for ($w = 0; $w -lt 8; $w++) {`,
      `        if ([System.IO.Directory]::Exists($UncTarget)) { $vaultReady = $true; break }`,
      `        Start-Sleep -Milliseconds 300`,
      `    }`,
      `    if ($vaultReady) {`,
      `        Start-Process "explorer.exe" "\`"$UncTarget\`""`,
      `        Write-Host "Mounted via WebDAV fallback. Install WinFsp for native NTFS speed." -ForegroundColor Yellow`,
      `    } else {`,
      `        Write-Host "Drive registered in This PC. Click $DriveName inside This PC." -ForegroundColor Yellow`,
      `    }`,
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

          {bridgeOnline && bridgeStatus?.ssdTier && (
            <div style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '8px',
              padding: '12px',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                  <HardDrive size={14} color="var(--accent-primary)" />
                  <span style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                    SSD-Tier Cache Acceleration (v{bridgeStatus.ssdTier.version || '8.0'})
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <span style={{
                    fontSize: '0.66rem',
                    fontWeight: 600,
                    padding: '2px 7px',
                    borderRadius: '4px',
                    background: 'rgba(16, 185, 129, 0.12)',
                    color: 'var(--accent-emerald)'
                  }}>
                    WinFsp NTFS &bull; Adaptive {bridgeStatus.ssdTier.adaptiveChunking || '256K-16M'} &bull; Cloud Packing
                  </span>
                  {bridgeStatus.ssdTier.version !== '8.1' && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleGenerateBat}
                      style={{ padding: '2px 8px', fontSize: '0.66rem', borderRadius: '4px' }}
                    >
                      Update to v8.1 (.BAT)
                    </button>
                  )}
                </div>
              </div>

              {bridgeStatus.syncQueue && (
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  padding: '6px 9px',
                  borderRadius: '6px',
                  fontSize: '0.7rem',
                  fontWeight: 500,
                  background: bridgeStatus.syncQueue.pendingFiles > 0 ? 'rgba(245, 158, 11, 0.1)' : 'rgba(16, 185, 129, 0.08)',
                  color: bridgeStatus.syncQueue.pendingFiles > 0 ? '#f59e0b' : 'var(--accent-emerald)',
                  border: bridgeStatus.syncQueue.pendingFiles > 0 ? '1px solid rgba(245, 158, 11, 0.25)' : '1px solid rgba(16, 185, 129, 0.2)'
                }}>
                  <span>
                    {bridgeStatus.syncQueue.pendingFiles > 0
                      ? `Syncing ${bridgeStatus.syncQueue.pendingFiles} file(s) to cloud (${bridgeStatus.syncQueue.activeUploads || 0} active)${bridgeStatus.syncQueue.rateLimitWaitSec > 0 ? ` · Cooldown ${bridgeStatus.syncQueue.rateLimitWaitSec}s` : ''}`
                      : `All PC Drive files synced to cloud${bridgeStatus.syncQueue.packedUploadsTotal > 0 ? ` · ${bridgeStatus.syncQueue.packedUploadsTotal} packed` : ''}`}
                  </span>
                </div>
              )}

              <div style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: '12px',
                fontSize: '0.71rem',
                color: 'var(--text-secondary)'
              }}>
                <span>
                  L1 RAM: <strong>{formatBytes(bridgeStatus.ssdTier.ramCacheUsedBytes || 0)}</strong> / {formatBytes(bridgeStatus.ssdTier.ramCacheMaxBytes || 0)}
                </span>
                <span>
                  L2 Disk Cache: <strong>{formatBytes((bridgeStatus.ssdTier.vfsCacheUsedBytes || 0) + (bridgeStatus.ssdTier.readCacheUsedBytes || 0))}</strong> / {bridgeStatus.ssdTier.cacheMaxGb || 10} GB cap
                </span>
              </div>

              <div>
                <div style={{ fontSize: '0.69rem', color: 'var(--text-muted)', marginBottom: '5px' }}>
                  Rolling Local SSD Cache Cap (auto-evicts oldest cold blocks)
                </div>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {[2, 5, 10, 20, 50].map(gb => {
                    const active = Number(ssdCacheGb) === gb;
                    return (
                      <button
                        key={gb}
                        type="button"
                        onClick={() => setSsdCacheGb(gb)}
                        style={{
                          padding: '4px 10px',
                          borderRadius: '5px',
                          fontSize: '0.72rem',
                          fontWeight: 600,
                          border: active ? '1px solid var(--accent-primary)' : '1px solid var(--border-subtle)',
                          background: active ? 'rgba(99, 102, 241, 0.16)' : 'var(--bg-input)',
                          color: active ? 'var(--accent-primary)' : 'var(--text-secondary)',
                          cursor: 'pointer'
                        }}
                      >
                        {gb} GB
                      </button>
                    );
                  })}
                </div>
              </div>

              <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  value={ssdCacheDir}
                  onChange={(e) => setSsdCacheDir(e.target.value)}
                  placeholder="Optional NVMe/SSD cache folder (e.g. E:\StorageBank-Cache — avoid HDDs)"
                  style={{
                    flex: '1 1 200px',
                    minWidth: 0,
                    padding: '6px 9px',
                    borderRadius: '6px',
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--bg-input)',
                    color: 'var(--text-primary)',
                    fontSize: '0.72rem'
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => handleApplySsdCache(ssdCacheGb, ssdCacheDir)}
                  disabled={applyingSsdConfig || clearingSsdCache}
                  style={{ padding: '6px 11px', fontSize: '0.72rem', borderRadius: '6px' }}
                >
                  {applyingSsdConfig ? 'Applying...' : 'Apply & Tune'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleClearSsdCache}
                  disabled={applyingSsdConfig || clearingSsdCache}
                  style={{ padding: '6px 10px', fontSize: '0.72rem', borderRadius: '6px' }}
                >
                  {clearingSsdCache ? 'Clearing...' : 'Clear Cache'}
                </button>
              </div>
            </div>
          )}

          {bridgeOnline && !bridgeStatus?.ssdTier && (
            <div style={{
              background: 'rgba(99, 102, 241, 0.08)',
              border: '1px solid rgba(99, 102, 241, 0.28)',
              borderRadius: '8px',
              padding: '11px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              flexWrap: 'wrap'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: '1 1 240px' }}>
                <HardDrive size={15} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                <div>
                  <div style={{ fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                    Upgrade Available: SSD-Tier Engine v8.1
                  </div>
                  <div style={{ fontSize: '0.69rem', color: 'var(--text-secondary)' }}>
                    Unlocks Adaptive 256K–16M streaming, PC Cloud Packing, live Sync Queue, and configurable NVMe/SSD Cache.
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleGenerateBat}
                style={{ padding: '6px 11px', fontSize: '0.72rem', borderRadius: '6px', gap: '5px', flexShrink: 0 }}
              >
                <Download size={13} />
                <span>Download v8.1 Updater (.BAT)</span>
              </button>
            </div>
          )}

          {!bridgeOnline && (
            <div style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '8px',
              padding: '10px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              flexWrap: 'wrap'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                <HardDrive size={14} color="var(--accent-primary)" />
                <span style={{ fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                  SSD-Tier Engine (v8.1) Included
                </span>
              </div>
              <span style={{ fontSize: '0.68rem', color: 'var(--text-secondary)' }}>
                WinFsp Native NTFS &bull; Adaptive 256K–16M &bull; Cloud Packing &bull; Configurable 2–50 GB SSD Cache
              </span>
            </div>
          )}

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
