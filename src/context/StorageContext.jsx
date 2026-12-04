import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import { useAuth } from './AuthContext';
import { getPlanQuota } from '../utils/planQuotas';
import { inspectFileSecurity, computeFileSha256, recordSecurityEvent } from '../utils/securityEngine';
import {
  initDB,
  getAllFiles,
  saveFile as dbSaveFile,
  saveFilesBulk,
  deleteFile as dbDeleteFile,
  deleteFilesBulk,
  getAllFolders,
  saveFolder as dbSaveFolder,
  saveFoldersBulk,
  deleteFoldersBulk,
  logActivityDB,
  getActivityLogsDB,
  clearActivityLogsDB,
  getSyncedIdbCacheStats,
  pruneSyncedIdbBlobs,
  inferMimeType
} from '../services/dbService';

import {
  syncFileToSupabase,
  syncFilesBulkToSupabase,
  syncFolderToSupabase,
  syncFoldersBulkToSupabase,
  syncActivityLogToSupabase,
  deleteFileFromSupabase,
  deleteFilesBulkFromSupabase,
  deleteFoldersBulkFromSupabase,
  emptyTrashInSupabase,
  deleteActivityLogsFromSupabase,
  fetchFilesFromSupabaseWithStatus,
  fetchFoldersFromSupabaseWithStatus,
  fetchActivityLogsFromSupabase,
  syncDriveStateToSupabase,
  fetchDriveStatesFromSupabase,
  syncCachePolicyToSupabase,
  fetchCachePolicyFromSupabase,
  mapSupabaseFileRow,
  mapSupabaseFolderRow,
  subscribeToSupabaseRealtime,
  uploadFileBlobToSupabase,
  downloadFileBlobFromSupabase,
  isPcDriveRecordId
} from '../services/supabaseService';
import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from '../lib/supabaseClient';

import {
  isTelegramCloudEnabled,
  uploadFileToTelegram,
  downloadTelegramFileBlob,
  setLocalBridgeUploadReady,
  getTelegramUploadCapacity,
  syncUploadCapacityOnce
} from '../services/telegramStorageService';
import {
  hasZipMagicBytes,
  parseZipArchiveBlob,
  extractZipArchiveEntries
} from '../utils/documentParser';
import {
  generateAndCacheThumb,
  clearThumbCacheForFile
} from '../utils/thumbnailCache';

const StorageContext = createContext(null);
const IDB_BLOB_LIMIT = 50 * 1024 * 1024;
const IDB_SYNCED_BLOB_LIMIT = 256 * 1024;
const HASH_SKIP_THRESHOLD = 64 * 1024 * 1024;
const DEFAULT_CACHE_POLICY = {
  autoCleanEnabled: true,
  maxPcCacheMb: 512,
  vfsMaxAgeMin: 5,
  maxWebCacheMb: 150,
  minFreeGb: 2
};

function normalizeCachePolicy(raw = {}) {
  return {
    autoCleanEnabled: raw?.autoCleanEnabled !== false,
    maxPcCacheMb: Math.min(2048, Math.max(128, Number(raw?.maxPcCacheMb) || 512)),
    vfsMaxAgeMin: Math.min(60, Math.max(2, Number(raw?.vfsMaxAgeMin) || 5)),
    maxWebCacheMb: Math.min(1024, Math.max(25, Number(raw?.maxWebCacheMb) || 150)),
    minFreeGb: Math.min(10, Math.max(1, Number(raw?.minFreeGb) || 2))
  };
}

function collectFolderSubtree(rootFolderIds, allFolders = [], allFiles = []) {
  const existingFolderIdSet = new Set((allFolders || []).map(fd => String(fd.id)));
  const folderIds = new Set(
    (Array.isArray(rootFolderIds) ? rootFolderIds : [rootFolderIds])
      .filter(Boolean)
      .map(String)
      .filter(id => existingFolderIdSet.has(id))
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const fd of allFolders) {
      if (fd?.parentId && folderIds.has(String(fd.parentId)) && !folderIds.has(String(fd.id))) {
        folderIds.add(String(fd.id));
        changed = true;
      }
    }
  }
  const fileIds = new Set();
  for (const f of allFiles) {
    if (f?.folderId && folderIds.has(String(f.folderId))) {
      fileIds.add(String(f.id));
    }
  }
  return { folderIds, fileIds };
}

export function StorageProvider({ children }) {
  const { user } = useAuth();

  const [files, setFiles] = useState([]);
  const [folders, setFolders] = useState([]);
  const [activityLogs, setActivityLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [initialSyncDone, setInitialSyncDone] = useState(false);

  // Refs for steady non-racy bridge syncing & cross-device permanent deletion tombstones
  const filesRef = React.useRef(files);
  const foldersRef = React.useRef(folders);
  const recentlyDeletedIdsRef = React.useRef(new Set());
  const inFlightBlobFetchesRef = React.useRef(new Map());
  const inFlightCardFetchesRef = React.useRef(new Map());
  const dragObjectUrlCacheRef = React.useRef(new Map());
  const pendingCloudUploadsRef = React.useRef(0);
  const beforeUnloadHandlerRef = React.useRef(null);
  const bridgeProbeFailedCountRef = React.useRef(0);
  const lastFocusReloadAtRef = React.useRef(0);
  const lastPushedBridgeSigRef = React.useRef('');
  const lastPushedBridgeRefsRef = React.useRef({ userId: null, plan: null });
  const cardBlobQueueRef = React.useRef([]);
  const activeCardBlobFetchesRef = React.useRef(0);
  const [bridgeReconnectNonce, setBridgeReconnectNonce] = useState(0);
  const [cloudSyncCount, setCloudSyncCount] = useState(0);
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const bridgeConnectedRef = React.useRef(false);
  filesRef.current = files;
  foldersRef.current = folders;
  bridgeConnectedRef.current = bridgeConnected;

  const reconnectBridge = useCallback(() => {
    bridgeProbeFailedCountRef.current = 0;
    setBridgeReconnectNonce(n => n + 1);
  }, []);

  // Active Navigation & View State — persisted in localStorage so refresh keeps the same view
  const [activeCategory, setActiveCategoryRaw] = useState(() => localStorage.getItem('vault_activeCategory') || 'all');
  const [currentFolderId, setCurrentFolderId] = useState(null);
  const [folderPath, setFolderPath] = useState([{ id: null, name: 'My Vault' }]);

  const setActiveCategory = (cat) => {
    localStorage.setItem('vault_activeCategory', cat);
    setActiveCategoryRaw(cat);
  };

  const [viewMode, setViewModeRaw] = useState(() => localStorage.getItem('vault_viewMode') || 'grid');
  const setViewMode = (mode) => {
    localStorage.setItem('vault_viewMode', mode);
    setViewModeRaw(mode);
  };

  const [localDeviceInfo, setLocalDeviceInfo] = useState(() => {
    try {
      let deviceId = localStorage.getItem('storagebank_device_id');
      if (!deviceId) {
        deviceId = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        localStorage.setItem('storagebank_device_id', deviceId);
      }
      const savedName = localStorage.getItem('storagebank_device_name');
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
      const defaultName = /Windows/i.test(ua)
        ? 'Windows PC'
        : /Android/i.test(ua)
          ? 'Android Device'
          : /iPhone|iPad/i.test(ua)
            ? 'iOS Device'
            : 'Web Browser';
      return { deviceId, deviceName: savedName || defaultName };
    } catch {
      return { deviceId: 'web-local', deviceName: 'This Device' };
    }
  });
  const localDeviceInfoRef = React.useRef(localDeviceInfo);
  localDeviceInfoRef.current = localDeviceInfo;
  const pendingRemoteUnmountLettersRef = React.useRef(new Set());

  const APPLIED_UNMOUNTS_KEY = 'storagebank_applied_unmounts_v1';
  const LOCAL_MOUNT_TS_KEY = 'storagebank_local_mount_ts_v1';

  const readTsMap = (key) => {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };

  const markUnmountApplied = (driveId, updatedAtIso) => {
    if (!driveId) return;
    try {
      const ts = new Date(updatedAtIso || Date.now()).getTime() || Date.now();
      const map = readTsMap(APPLIED_UNMOUNTS_KEY);
      if (ts > (map[driveId] || 0)) {
        map[driveId] = ts;
        localStorage.setItem(APPLIED_UNMOUNTS_KEY, JSON.stringify(map));
      }
    } catch { }
  };

  const recordLocalMountTs = (letter, tsMs = Date.now()) => {
    const clean = String(letter || '').replace(':', '').trim().toUpperCase();
    if (!clean) return;
    const full = `${clean}:`;
    pendingRemoteUnmountLettersRef.current.delete(full);
    pendingRemoteUnmountLettersRef.current.delete(clean);
    try {
      const map = readTsMap(LOCAL_MOUNT_TS_KEY);
      if (tsMs > (map[clean] || 0)) {
        map[clean] = tsMs;
        localStorage.setItem(LOCAL_MOUNT_TS_KEY, JSON.stringify(map));
      }
    } catch { }
  };

  const shouldTriggerLocalUnmount = (rd, activeMountedTsByLetter = {}, isRealtime = false) => {
    if (!rd || rd.status !== 'unmounted' || !rd.driveLetter) return false;
    const myDevId = localDeviceInfoRef.current.deviceId;
    const myDevName = localDeviceInfoRef.current.deviceName;
    const belongsHere = rd.deviceId
      ? rd.deviceId === myDevId
      : Boolean(rd.deviceName && rd.deviceName === myDevName);
    if (!belongsHere) return false;

    const unmountTs = new Date(rd.updatedAt || rd.timestamp || 0).getTime();
    if (!Number.isFinite(unmountTs) || unmountTs <= 0) return false;

    // Never re-apply an unmount row that was already handled on this PC
    const appliedMap = readTsMap(APPLIED_UNMOUNTS_KEY);
    if (rd.id && unmountTs <= (appliedMap[rd.id] || 0)) return false;

    const cleanLetter = String(rd.driveLetter).replace(':', '').trim().toUpperCase();
    // Never kill a drive mounted on this PC after the unmount timestamp
    const localMountMap = readTsMap(LOCAL_MOUNT_TS_KEY);
    if (unmountTs <= (localMountMap[cleanLetter] || 0)) return false;

    // Never kill a drive superseded by a newer mounted row for this device + letter
    if (unmountTs <= (activeMountedTsByLetter[cleanLetter] || 0)) return false;

    // On full vault reloads, ignore historical unmount rows older than 10 minutes
    if (!isRealtime && (Date.now() - unmountTs > 10 * 60 * 1000)) return false;

    return true;
  };

  const persistLocalDrivesCache = useCallback((list, targetUserId) => {
    try {
      const uid = targetUserId || user?.id;
      if (uid) localStorage.setItem(`storagebank_mounted_drives_${uid}`, JSON.stringify(list));
    } catch { }
  }, [user?.id]);
  const persistLocalDrivesCacheRef = React.useRef(persistLocalDrivesCache);
  persistLocalDrivesCacheRef.current = persistLocalDrivesCache;

  // Live Windows PC Desktop Drive Mount State (Cross-Device Synced via Supabase)
  const [mountedDrives, setMountedDrives] = useState(() => {
    try {
      const uid = user?.id;
      const scoped = uid ? localStorage.getItem(`storagebank_mounted_drives_${uid}`) : null;
      if (scoped) return JSON.parse(scoped);
    } catch { }
    return [];
  });
  const mountedDrivesRef = React.useRef(mountedDrives);
  mountedDrivesRef.current = mountedDrives;

  const [isDriveModalOpen, setIsDriveModalOpen] = useState(false);
  const [zipExtractPrompt, setZipExtractPrompt] = useState(null);
  const closeZipExtractPrompt = useCallback(() => setZipExtractPrompt(null), []);

  const [cachePolicy, setCachePolicy] = useState(() => {
    try {
      const uid = user?.id;
      const saved = (uid && localStorage.getItem(`storagebank_cache_policy_${uid}`)) || localStorage.getItem('storagebank_cache_policy_global');
      if (saved) return normalizeCachePolicy(JSON.parse(saved));
    } catch { }
    return DEFAULT_CACHE_POLICY;
  });
  const cachePolicyRef = React.useRef(cachePolicy);
  cachePolicyRef.current = cachePolicy;

  const [webCacheStats, setWebCacheStats] = useState({
    totalBlobBytes: 0,
    syncedBlobBytes: 0,
    unsyncedBlobBytes: 0,
    blobCount: 0,
    syncedBlobCount: 0,
    unsyncedBlobCount: 0,
    lastCleanedAt: null,
    lastFreedBytes: 0
  });

  const refreshWebCacheStats = useCallback(async () => {
    const stats = await getSyncedIdbCacheStats();
    setWebCacheStats(prev => ({ ...prev, ...stats }));
    return stats;
  }, []);

  const runAutomatedCacheCleanup = useCallback(async ({ aggressive = false, silent = false } = {}) => {
    const policy = cachePolicyRef.current || DEFAULT_CACHE_POLICY;
    const capBytes = aggressive ? 0 : policy.maxWebCacheMb * 1024 * 1024;
    const webRes = await pruneSyncedIdbBlobs(capBytes);
    let pcFreedBytes = 0;
    let pcStats = null;

    if (bridgeConnectedRef.current) {
      try {
        const cleanRes = await fetch('http://127.0.0.1:8080/api/clean-cache', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ aggressive: Boolean(aggressive), policy })
        });
        const cleanJson = await cleanRes.json().catch(() => null);
        if (cleanJson?.ok) {
          pcFreedBytes = Number(cleanJson.freedBytes || 0);
          pcStats = cleanJson.cacheStats || null;
        }
      } catch { }
    }

    const updatedStats = await getSyncedIdbCacheStats();
    setWebCacheStats({
      ...updatedStats,
      lastCleanedAt: new Date().toISOString(),
      lastFreedBytes: (webRes.freedBytes || 0) + pcFreedBytes
    });

    if (!silent) {
      const totalFreed = (webRes.freedBytes || 0) + pcFreedBytes;
      if (totalFreed > 1024) {
        const mb = (totalFreed / (1024 * 1024)).toFixed(1);
        addToast(`Auto-cleaned ${mb} MB of safe temporary cache (main files untouched).`, 'success');
      } else {
        addToast('Caches are already clean under cap (all main files & active uploads safe).', 'info');
      }
    }
    return { webRes, pcFreedBytes, pcStats };
  }, []);

  const updateCachePolicy = useCallback(async (partial = {}) => {
    const next = normalizeCachePolicy({ ...cachePolicyRef.current, ...partial });
    cachePolicyRef.current = next;
    setCachePolicy(next);
    try {
      const json = JSON.stringify(next);
      localStorage.setItem('storagebank_cache_policy_global', json);
      if (user?.id) localStorage.setItem(`storagebank_cache_policy_${user.id}`, json);
    } catch { }
    if (user?.id) {
      syncCachePolicyToSupabase(user.id, next).catch(() => { });
    }
    if (next.autoCleanEnabled) {
      await pruneSyncedIdbBlobs(next.maxWebCacheMb * 1024 * 1024);
      refreshWebCacheStats();
    }
    if (bridgeConnectedRef.current) {
      try {
        await fetch('http://127.0.0.1:8080/api/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: user?.id || null, cachePolicy: next })
        });
      } catch { }
    }
    return next;
  }, [user?.id, refreshWebCacheStats]);

  // Instant drive registration & strict 1-drive-per-device cross-device sync
  const registerDrive = (driveName, driveLetter, extraInfo = {}) => {
    const cleanLetter = (driveLetter || 'Z:').replace(':', '').trim().toUpperCase();
    const fullLetter = `${cleanLetter}:`;
    const effDeviceId = extraInfo.deviceId || localDeviceInfoRef.current.deviceId;
    const effDeviceName = extraInfo.deviceName || localDeviceInfoRef.current.deviceName;
    const canonicalId = user?.id
      ? `pc_drive_${user.id}_${effDeviceId}_${cleanLetter}`
      : `drive-${effDeviceId}-${cleanLetter}`;
    const pcUsedBytes = typeof extraInfo.usedBytes === 'number' ? extraInfo.usedBytes : 0;
    const pcSyncedCount = typeof extraInfo.syncedFilesCount === 'number' ? extraInfo.syncedFilesCount : 0;
    const planObj = getPlanQuota(user?.plan);
    const nowIso = new Date().toISOString();
    recordLocalMountTs(cleanLetter, Date.now());

    const replacedDrives = (mountedDrivesRef.current || []).filter(
      d => d && (d.deviceId || effDeviceId) === effDeviceId && (d.id !== canonicalId || d.driveLetter !== fullLetter)
    );
    if (user?.id && replacedDrives.length > 0) {
      for (const oldDrive of replacedDrives) {
        markUnmountApplied(oldDrive.id, nowIso);
        syncDriveStateToSupabase(user.id, {
          ...oldDrive,
          status: 'unmounted',
          bridgeOnline: false,
          updatedAt: nowIso
        });
      }
    }

    const driveRecord = {
      id: canonicalId,
      userId: user?.id || null,
      deviceId: effDeviceId,
      deviceName: effDeviceName,
      platform: 'Windows',
      name: driveName,
      driveLetter: fullLetter,
      syncedFilesCount: pcSyncedCount,
      syncedBytes: pcUsedBytes,
      usedBytes: pcUsedBytes,
      quotaBytes: planObj.pcQuotaBytes,
      planName: planObj.displayName,
      mountedAt: new Date().toLocaleString(),
      status: 'mounted',
      bridgeOnline: Boolean(extraInfo.bridgeOnline ?? true),
      lastHeartbeat: nowIso,
      updatedAt: nowIso,
      unlimited: false
    };
    setMountedDrives(prev => {
      const next = [
        driveRecord,
        ...prev.filter(
          d =>
            d.id !== canonicalId &&
            (d.deviceId || effDeviceId) !== effDeviceId
        )
      ];
      mountedDrivesRef.current = next;
      persistLocalDrivesCache(next, user?.id);
      return next;
    });
    if (user?.id) {
      syncDriveStateToSupabase(user.id, driveRecord);
    }
    logActivity('SYSTEM', `Mounted Windows Cloud Drive "${driveName}" (${fullLetter}) on ${effDeviceName}`, 'success');
    return driveRecord;
  };

  // ── Real-Time Bi-Directional Windows Drive Sync Engine ────────────────────────
  const activeDriveHandlesRef = React.useRef(new Map());

  const syncVaultToFolderHandle = async (dirHandle) => {
    try {
      const folderMap = new Map();
      folderMap.set(null, dirHandle);

      for (const fold of folders) {
        if (fold.inTrash) continue;
        try {
          const parentHandle = folderMap.get(fold.parentId || null) || dirHandle;
          const subDirHandle = await parentHandle.getDirectoryHandle(fold.name, { create: true });
          folderMap.set(fold.id, subDirHandle);
        } catch (err) {
          console.warn('Subfolder creation error:', err);
        }
      }

      let syncedCount = 0;
      for (const fileRecord of files) {
        if (fileRecord.inTrash) continue;
        try {
          const targetDir = folderMap.get(fileRecord.folderId || null) || dirHandle;
          const fileHandle = await targetDir.getFileHandle(fileRecord.name, { create: true });
          const writable = await fileHandle.createWritable();

          if (fileRecord.blob) {
            await writable.write(fileRecord.blob);
          } else if (fileRecord.content) {
            await writable.write(new Blob([fileRecord.content], { type: 'text/plain' }));
          } else if (fileRecord.url && fileRecord.url.startsWith('data:')) {
            const res = await fetch(fileRecord.url);
            const blob = await res.blob();
            await writable.write(blob);
          } else {
            await writable.write(new Blob([`Storage Bank Vault File: ${fileRecord.name}`], { type: 'text/plain' }));
          }
          await writable.close();
          syncedCount++;
        } catch (err) {
          console.warn(`File export error for ${fileRecord.name}:`, err);
        }
      }
      return syncedCount;
    } catch (err) {
      console.error('Vault to disk sync failed:', err);
      return 0;
    }
  };

  const syncFolderHandleToVault = async (dirHandle, parentFolderId = null) => {
    try {
      const newFiles = [];
      const scanDir = async (handle, currentParentId) => {
        for await (const entry of handle.values()) {
          if (entry.kind === 'file') {
            const file = await entry.getFile();
            const exists = files.some(f => f.name === file.name && (f.folderId || null) === currentParentId);
            if (!exists) {
              newFiles.push({ file, folderId: currentParentId });
            }
          } else if (entry.kind === 'directory') {
            let matchingFold = folders.find(f => f.name === entry.name && (f.parentId || null) === currentParentId);
            if (!matchingFold) {
              matchingFold = await createFolder(entry.name, currentParentId);
            }
            if (matchingFold) {
              await scanDir(entry, matchingFold.id);
            }
          }
        }
      };
      await scanDir(dirHandle, parentFolderId);

      if (newFiles.length > 0) {
        const fileList = newFiles.map(i => i.file);
        await uploadFiles(fileList);
      }
      return newFiles.length;
    } catch (err) {
      console.error('Disk to vault sync error:', err);
      return 0;
    }
  };

  const connectWindowsFolder = async (customDriveName = null, customDriveLetter = 'Z:') => {
    try {
      if (!('showDirectoryPicker' in window)) {
        addToast('Directory Access supported in Chrome, Edge & Brave on Windows!', 'warning');
        return null;
      }
      addToast('Select or create the local folder to connect as Virtual Drive...', 'info');
      const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });

      // 1. Sync any existing disk files into vault
      const importedCount = await syncFolderHandleToVault(dirHandle);

      // 2. Export all vault files & subfolders to disk so drive contains ALL vault items!
      const exportedCount = await syncVaultToFolderHandle(dirHandle);

      const driveName = customDriveName || dirHandle.name || `Storage Bank (${customDriveLetter})`;
      const driveRecord = {
        id: `drive-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        name: driveName,
        driveLetter: customDriveLetter || 'Z:',
        syncedFilesCount: files.length + importedCount,
        syncedBytes: files.reduce((acc, f) => acc + (f.size || 0), 0),
        mountedAt: new Date().toLocaleString(),
        status: 'Real-Time Connected Sync',
        unlimited: true,
        folderName: dirHandle.name
      };

      activeDriveHandlesRef.current.set(driveRecord.id, dirHandle);

      setMountedDrives(prev => {
        const next = [driveRecord, ...prev];
        localStorage.setItem('storagebank_mounted_drives', JSON.stringify(next));
        return next;
      });

      addToast(`Connected Drive ${customDriveLetter}! Exported ${exportedCount} vault file(s) to Windows folder.`, 'success');
      logActivity('SYSTEM', `Connected Windows Drive "${driveName}" (${customDriveLetter}) with bi-directional vault sync`, 'success');

      return { dirHandle, driveRecord, exportedCount };
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error(err);
        addToast('Failed to connect Windows folder.', 'error');
      }
      return null;
    }
  };

  const unmountDrive = async (driveOrId) => {
    const driveId = typeof driveOrId === 'string' ? driveOrId : driveOrId?.id;
    const target = (typeof driveOrId === 'object' && driveOrId)
      || mountedDrivesRef.current.find(d => d.id === driveId)
      || null;
    const nowIso = new Date().toISOString();

    setMountedDrives(prev => {
      const next = prev.filter(d => d.id !== driveId);
      mountedDrivesRef.current = next;
      persistLocalDrivesCache(next, user?.id);
      return next;
    });

    if (target && user?.id) {
      markUnmountApplied(target.id || driveId, nowIso);
      syncDriveStateToSupabase(user.id, {
        ...target,
        id: target.id || driveId,
        status: 'unmounted',
        bridgeOnline: false,
        updatedAt: nowIso
      });
    }

    const isLocalDrive = target && (
      !target.deviceId ||
      target.deviceId === localDeviceInfoRef.current.deviceId ||
      target.deviceId === 'local'
    );
    if (isLocalDrive && target?.driveLetter) {
      pendingRemoteUnmountLettersRef.current.add(target.driveLetter);
      try {
        const res = await fetch('http://127.0.0.1:8080/api/unmount', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ driveLetter: target.driveLetter })
        });
        if (res.ok) {
          pendingRemoteUnmountLettersRef.current.delete(target.driveLetter);
        }
      } catch { }
    }

    addToast(
      target
        ? `Unmounted "${target.name || 'StorageBank'} (${target.driveLetter})" across all devices.`
        : 'Removed drive from vault sync.',
      'info'
    );
  };

  const disconnectWindowsFolder = async () => {
    const previousDrives = [...mountedDrivesRef.current];
    const nowIso = new Date().toISOString();

    setMountedDrives([]);
    mountedDrivesRef.current = [];
    persistLocalDrivesCache([], user?.id);
    try {
      localStorage.removeItem('storagebank_mounted_drives');
      localStorage.removeItem('storagebank_windowsDrive');
    } catch { }

    if (user?.id) {
      for (const drv of previousDrives) {
        markUnmountApplied(drv?.id, nowIso);
        if (drv?.driveLetter && (!drv.deviceId || drv.deviceId === localDeviceInfoRef.current.deviceId)) {
          pendingRemoteUnmountLettersRef.current.add(drv.driveLetter);
        }
        syncDriveStateToSupabase(user.id, {
          ...drv,
          status: 'unmounted',
          bridgeOnline: false,
          updatedAt: nowIso
        });
      }
    }

    try {
      const res = await fetch('http://127.0.0.1:8080/api/unmount', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ driveLetter: 'ALL' })
      });
      if (res.ok) pendingRemoteUnmountLettersRef.current.clear();
    } catch { }

    addToast('Unmounted all Cloud Drives across devices & File Explorer.', 'info');
  };

  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState('name');
  const [sortOrder, setSortOrder] = useState('asc');
  const [selectedItems, setSelectedItems] = useState([]);

  // Modals & Overlays State
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [isNewFolderOpen, setIsNewFolderOpen] = useState(false);
  const [activePreview, setActivePreview] = useState(null);
  const [activeShare, setActiveShare] = useState(null);
  const [isAnalyticsOpen, setIsAnalyticsOpen] = useState(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [isActivityLogOpen, setIsActivityLogOpen] = useState(false);
  const [isSubscriptionOpen, setIsSubscriptionOpen] = useState(false);
  const [activeAudioTrack, setActiveAudioTrack] = useState(null);
  const [moveModalTarget, setMoveModalTarget] = useState(null);
  const [confirmDialog, setConfirmDialog] = useState(null);

  const requestConfirm = (options) => {
    setConfirmDialog({
      title: options.title || 'Confirm Action',
      message: options.message || 'Are you sure you want to continue?',
      confirmText: options.confirmText || 'Confirm',
      cancelText: options.cancelText || 'Cancel',
      danger: options.danger !== false,
      onConfirm: options.onConfirm
    });
  };

  const closeConfirmDialog = () => setConfirmDialog(null);

  // Site-Wide Background Music State
  const [currentMusicTrack, setCurrentMusicTrack] = useState(() => {
    const saved = localStorage.getItem('storagebank_music_track');
    return saved ? JSON.parse(saved) : null;
  });
  const [isMusicPlaying, setIsMusicPlayingRaw] = useState(() => {
    const saved = localStorage.getItem('storagebank_music_playing');
    return saved === 'true';
  });

  const setIsMusicPlaying = (valOrFn) => {
    setIsMusicPlayingRaw(prev => {
      const nextVal = typeof valOrFn === 'function' ? valOrFn(prev) : valOrFn;
      localStorage.setItem('storagebank_music_playing', nextVal ? 'true' : 'false');
      return nextVal;
    });
  };

  const [isMusicMuted, setIsMusicMuted] = useState(false);
  const [isMusicLooping, setIsMusicLooping] = useState(true);

  const toggleMusicPlay = (track = null) => {
    if (track) {
      if (currentMusicTrack?.id === track.id) {
        setIsMusicPlaying(prev => !prev);
      } else {
        setCurrentMusicTrack(track);
        localStorage.setItem('storagebank_music_track', JSON.stringify(track));
        setIsMusicPlaying(true);
      }
    } else {
      setIsMusicPlaying(prev => !prev);
    }
  };

  // Toast Notifications State
  const [toasts, setToasts] = useState([]);

  // Upload Progress Engine State
  const [uploadProgress, setUploadProgress] = useState({
    active: false,
    fileName: '',
    fileIndex: 0,
    totalFiles: 0,
    loadedBytes: 0,
    totalBytes: 0,
    percentage: 0
  });

  const addToast = (message, type = 'info') => {
    const id = `toast-${Date.now()}-${Math.random()}`;
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4000);
  };

  const removeToast = (id) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  // Load User Specific Storage from IndexedDB + Realtime Cloud Sync
  const reloadVault = async () => {
    if (!user) return;
    try {
      await initDB();
      // 1. Fast local load from IDB for instant UI
      const [allF, allFold, logs] = await Promise.all([
        getAllFiles(),
        getAllFolders(),
        getActivityLogsDB()
      ]);

      const localFiles = allF.filter(f => f.userId === user.id && !isPcDriveRecordId(f.id));
      const localFolders = allFold.filter(f => f.userId === user.id && !isPcDriveRecordId(f.id));
      const localLogs = logs.filter(l => l.userId === user.id);

      setFiles(localFiles);
      setFolders(localFolders);
      setActivityLogs(localLogs);
      setLoading(false);

      // 2. Background Cloud Sync from Supabase (Cross-Device Master Index, Mounted Drives & Zombie Delete Reconciliation)
      const [filesRes, foldersRes, remoteLogs, remoteDriveStates] = await Promise.all([
        fetchFilesFromSupabaseWithStatus(user.id),
        fetchFoldersFromSupabaseWithStatus(user.id),
        fetchActivityLogsFromSupabase(user.id),
        fetchDriveStatesFromSupabase(user.id)
      ]);

      // Reconcile cross-device PC drives across all devices signed into this account
      if (Array.isArray(remoteDriveStates)) {
        const myDevId = localDeviceInfoRef.current.deviceId;
        const remoteMap = new Map();
        const unmountedIds = new Set();
        const activeMountedTsByLetter = {};

        for (const rd of remoteDriveStates) {
          if (!rd?.id) continue;
          if (rd.status === 'unmounted') {
            unmountedIds.add(rd.id);
          } else {
            remoteMap.set(rd.id, rd);
            if ((!rd.deviceId || rd.deviceId === myDevId) && rd.driveLetter) {
              const cleanL = String(rd.driveLetter).replace(':', '').trim().toUpperCase();
              const ts = new Date(rd.updatedAt || rd.timestamp || 0).getTime() || 0;
              if (ts > (activeMountedTsByLetter[cleanL] || 0)) {
                activeMountedTsByLetter[cleanL] = ts;
              }
            }
          }
        }

        for (const rd of remoteDriveStates) {
          if (shouldTriggerLocalUnmount(rd, activeMountedTsByLetter, false)) {
            markUnmountApplied(rd.id, rd.updatedAt || rd.timestamp);
            pendingRemoteUnmountLettersRef.current.add(rd.driveLetter);
          }
        }

        // Preserve unsynced local drives unless remotely unmounted
        for (const ld of mountedDrivesRef.current) {
          if (!ld?.id || unmountedIds.has(ld.id)) continue;
          if (ld.userId && ld.userId !== user.id) continue;
          if (!remoteMap.has(ld.id)) {
            remoteMap.set(ld.id, ld);
          }
        }

        const byDevice = new Map();
        for (const d of Array.from(remoteMap.values()).sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))) {
          const devKey = d.deviceId || d.id;
          if (!byDevice.has(devKey)) byDevice.set(devKey, d);
        }
        const reconciledDrives = Array.from(byDevice.values());
        mountedDrivesRef.current = reconciledDrives;
        setMountedDrives(reconciledDrives);
        persistLocalDrivesCache(reconciledDrives, user.id);

        if (pendingRemoteUnmountLettersRef.current.size > 0) {
          for (const ltr of Array.from(pendingRemoteUnmountLettersRef.current)) {
            fetch('http://127.0.0.1:8080/api/unmount', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ driveLetter: ltr })
            })
              .then(r => { if (r.ok) pendingRemoteUnmountLettersRef.current.delete(ltr); })
              .catch(() => { });
          }
        }
      }

      const remoteFiles = filesRes.items || [];
      const remoteFolders = foldersRes.items || [];
      const remoteFileIds = new Set(remoteFiles.map(rf => rf.id));
      const remoteFolderIds = new Set(remoteFolders.map(rf => rf.id));

      // Merge local + remote files (purge local items that were already synced once and permanently deleted on another device)
      const fileMap = new Map();
      const zombieFileIds = [];
      localFiles.forEach(f => {
        if (recentlyDeletedIdsRef.current.has(f.id)) {
          zombieFileIds.push(f.id);
          return;
        }
        if (filesRes.ok && f.syncedToCloud && !remoteFileIds.has(f.id)) {
          zombieFileIds.push(f.id);
          return;
        }
        fileMap.set(f.id, f);
      });
      zombieFileIds.forEach(id => dbDeleteFile(id));

      const filesToPersist = [];
      remoteFiles.forEach(rf => {
        if (recentlyDeletedIdsRef.current.has(rf.id)) return;
        const existing = fileMap.get(rf.id);
        const remoteChanged = Boolean(
          existing &&
          ((rf.telegramFileId && existing.telegramFileId && rf.telegramFileId !== existing.telegramFileId) ||
            (rf.storagePath && existing.storagePath && rf.storagePath !== existing.storagePath) ||
            (rf.size !== undefined && existing.size !== undefined && rf.size !== existing.size) ||
            (rf.updatedAt &&
              existing.updatedAt &&
              new Date(rf.updatedAt).getTime() - new Date(existing.updatedAt).getTime() > 1500))
        );

        const merged = {
          ...existing,
          ...rf,
          telegramFileId: rf.telegramFileId || existing?.telegramFileId || null,
          parts: rf.parts || existing?.parts || null,
          isChunked: rf.isChunked || existing?.isChunked || false,
          packOffset: Number.isFinite(rf.packOffset) ? rf.packOffset : (Number.isFinite(existing?.packOffset) ? existing.packOffset : null),
          packLength: Number.isFinite(rf.packLength) ? rf.packLength : (Number.isFinite(existing?.packLength) ? existing.packLength : null),
          storageProvider: rf.storageProvider || existing?.storageProvider || null,
          isEncrypted: rf.isEncrypted ?? existing?.isEncrypted ?? false,
          originalName: rf.originalName || existing?.originalName || null,
          originalMime: rf.originalMime || existing?.originalMime || null,
          sha256: rf.sha256 || existing?.sha256 || null,
          blob: remoteChanged ? null : (existing?.blob instanceof Blob ? existing.blob : (rf.blob || null)),
          syncedToCloud: true
        };
        fileMap.set(rf.id, merged);
        const shouldStripSyncedBlob = (merged.size || 0) > IDB_SYNCED_BLOB_LIMIT && Boolean(merged.telegramFileId || merged.storagePath);
        filesToPersist.push((remoteChanged || shouldStripSyncedBlob) ? { ...merged, blob: null, invalidateBlob: true } : merged);
      });
      if (filesToPersist.length > 0) {
        saveFilesBulk(filesToPersist);
      }

      // Merge local + remote folders (purge permanently deleted remote folders)
      const folderMap = new Map();
      const zombieFolderIds = [];
      localFolders.forEach(f => {
        if (recentlyDeletedIdsRef.current.has(f.id)) {
          zombieFolderIds.push(f.id);
          return;
        }
        if (foldersRes.ok && f.syncedToCloud && !remoteFolderIds.has(f.id)) {
          zombieFolderIds.push(f.id);
          return;
        }
        folderMap.set(f.id, f);
      });
      zombieFolderIds.forEach(id => dbDeleteFolder(id));

      const foldersToPersist = [];
      remoteFolders.forEach(rf => {
        if (recentlyDeletedIdsRef.current.has(rf.id)) return;
        const existing = folderMap.get(rf.id);
        const merged = {
          ...existing,
          ...rf,
          category: rf.category || existing?.category || 'all',
          syncedToCloud: true
        };
        folderMap.set(rf.id, merged);
        foldersToPersist.push(merged);
      });
      if (foldersToPersist.length > 0) {
        saveFoldersBulk(foldersToPersist);
      }

      // Merge logs
      const logMap = new Map();
      localLogs.forEach(l => logMap.set(l.id, l));
      remoteLogs.forEach(rl => {
        logMap.set(rl.id, rl);
        logActivityDB(rl);
      });

      const mergedFilesList = Array.from(fileMap.values());
      const mergedFoldersList = Array.from(folderMap.values());

      setFiles(mergedFilesList);
      setFolders(mergedFoldersList);
      setActivityLogs(Array.from(logMap.values()));

      // Push ONLY genuinely new unsynced local folders up to Supabase in one batch
      const unsyncedFolders = mergedFoldersList.filter(
        lf => !remoteFolderIds.has(lf.id) && !lf.syncedToCloud && !recentlyDeletedIdsRef.current.has(lf.id)
      );
      if (unsyncedFolders.length > 0) {
        syncFoldersBulkToSupabase(unsyncedFolders).then(ok => {
          if (!ok) return;
          const syncedIds = new Set(unsyncedFolders.map(fd => fd.id));
          const updatedFolds = unsyncedFolders.map(fd => ({ ...fd, syncedToCloud: true }));
          saveFoldersBulk(updatedFolds);
          foldersRef.current = foldersRef.current.map(f => syncedIds.has(f.id) ? { ...f, syncedToCloud: true } : f);
          setFolders(prev => prev.map(f => syncedIds.has(f.id) ? { ...f, syncedToCloud: true } : f));
        });
      }

      // Heal local-only uploads cleanly with bounded concurrency (max 3 workers, batched UI & IDB commits)
      if (isTelegramCloudEnabled()) {
        const filesToUpload = mergedFilesList.filter(
          mf => !recentlyDeletedIdsRef.current.has(mf.id) && mf.blob instanceof Blob && !mf.telegramFileId
        );
        const metadataOnlyFiles = mergedFilesList.filter(
          mf => !recentlyDeletedIdsRef.current.has(mf.id) && !(mf.blob instanceof Blob && !mf.telegramFileId) && !remoteFileIds.has(mf.id) && !mf.syncedToCloud
        );
        if (metadataOnlyFiles.length > 0) {
          const cleanMeta = metadataOnlyFiles.map(m => (m.size || 0) > IDB_BLOB_LIMIT ? { ...m, blob: null } : m);
          syncFilesBulkToSupabase(cleanMeta).then(ok => {
            if (!ok) return;
            const ids = new Set(cleanMeta.map(m => m.id));
            const marked = cleanMeta.map(m => ({ ...m, syncedToCloud: true }));
            saveFilesBulk(marked);
            filesRef.current = filesRef.current.map(f => ids.has(f.id) ? { ...f, syncedToCloud: true } : f);
            setFiles(prev => prev.map(f => ids.has(f.id) ? { ...f, syncedToCloud: true } : f));
          });
        }
        if (filesToUpload.length > 0) {
          let nextHealIdx = 0;
          const healWorkers = Math.min(3, filesToUpload.length);
          const healedUpdates = new Map();
          Promise.all(
            Array.from({ length: healWorkers }, async () => {
              while (nextHealIdx < filesToUpload.length) {
                const mf = filesToUpload[nextHealIdx++];
                if (recentlyDeletedIdsRef.current.has(mf.id)) continue;
                try {
                  const tgRes = await uploadFileToTelegram(mf.name, mf.blob);
                  if (tgRes && tgRes.fileId) {
                    const updated = {
                      ...mf,
                      userId: user.id,
                      type: inferMimeType(mf.name, mf.type),
                      storageProvider: 'telegram',
                      telegramFileId: tgRes.fileId,
                      telegramMessageId: tgRes.messageId,
                      parts: tgRes.parts || null,
                      isChunked: tgRes.isChunked || false,
                      syncedToCloud: true,
                      ...((mf.size || 0) > IDB_BLOB_LIMIT ? { blob: null } : {})
                    };
                    healedUpdates.set(updated.id, updated);
                  }
                } catch { }
              }
            })
          ).then(async () => {
            if (healedUpdates.size === 0) return;
            const patchArr = Array.from(healedUpdates.values());
            await syncFilesBulkToSupabase(patchArr);
            await saveFilesBulk(patchArr);
            filesRef.current = filesRef.current.map(f => healedUpdates.get(f.id) || f);
            setFiles(prev => prev.map(f => healedUpdates.get(f.id) || f));
          });
        }
      }
    } catch (err) {
      console.error('[Vault] Failed to load:', err);
    } finally {
      setLoading(false);
      setInitialSyncDone(true);
    }
  };

  const reloadVaultRef = React.useRef(reloadVault);
  reloadVaultRef.current = reloadVault;

  useEffect(() => {
    try {
      sessionStorage.removeItem('storagebank_admin_session_unlocked');
    } catch { }
    setActiveCategory('all');
    setCurrentFolderId(null);
    setFolderPath([{ id: null, name: 'My Vault' }]);
    setSelectedItems([]);
    setActivePreview(null);

    if (!user?.id) {
      // User signed out — clear all state immediately
      setFiles([]);
      setFolders([]);
      setActivityLogs([]);
      mountedDrivesRef.current = [];
      setMountedDrives([]);
      setLoading(false);
      setInitialSyncDone(false);
      return;
    }

    setInitialSyncDone(false);

    try {
      const scopedDrivesRaw = localStorage.getItem(`storagebank_mounted_drives_${user.id}`);
      const scopedDrives = scopedDrivesRaw ? JSON.parse(scopedDrivesRaw) : [];
      const cleanScoped = Array.isArray(scopedDrives) ? scopedDrives : [];
      mountedDrivesRef.current = cleanScoped;
      setMountedDrives(cleanScoped);
    } catch {
      mountedDrivesRef.current = [];
      setMountedDrives([]);
    }

    reloadVaultRef.current();

    // Load synced cache cap policy and run automatic non-destructive web cache enforcement
    let policyLoaded = false;
    try {
      const localPol = localStorage.getItem(`storagebank_cache_policy_${user.id}`) || localStorage.getItem('storagebank_cache_policy_global');
      if (localPol) {
        const norm = normalizeCachePolicy(JSON.parse(localPol));
        cachePolicyRef.current = norm;
        setCachePolicy(norm);
        policyLoaded = true;
      }
    } catch { }
    fetchCachePolicyFromSupabase(user.id).then(async (remotePol) => {
      const effective = remotePol ? normalizeCachePolicy(remotePol) : (policyLoaded ? cachePolicyRef.current : DEFAULT_CACHE_POLICY);
      cachePolicyRef.current = effective;
      setCachePolicy(effective);
      try {
        const rawPol = JSON.stringify(effective);
        localStorage.setItem('storagebank_cache_policy_global', rawPol);
        localStorage.setItem(`storagebank_cache_policy_${user.id}`, rawPol);
      } catch { }
      if (effective.autoCleanEnabled) {
        await pruneSyncedIdbBlobs(effective.maxWebCacheMb * 1024 * 1024);
      }
      refreshWebCacheStats();
    }).catch(() => {
      refreshWebCacheStats();
    });

    const idbAutoCleanTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && cachePolicyRef.current?.autoCleanEnabled) {
        pruneSyncedIdbBlobs(cachePolicyRef.current.maxWebCacheMb * 1024 * 1024)
          .then(() => refreshWebCacheStats())
          .catch(() => { });
      }
    }, 120000);

    // Throttled focus sync so switching tabs refreshes silently without hammering DB
    let debounceTimer = null;
    const throttledFocusReload = () => {
      const nowMs = Date.now();
      if (nowMs - lastFocusReloadAtRef.current < 8000) return;
      lastFocusReloadAtRef.current = nowMs;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => reloadVaultRef.current(), 250);
    };

    // Instant O(1) Realtime Patching (no full vault reloads on single-item changes)
    const unsubscribe = subscribeToSupabaseRealtime(user.id, (payload) => {
      if (!payload) return;

      if (payload.eventType === 'DELETE' && payload.old?.id) {
        const deletedId = payload.old.id;
        if ((payload.table === 'vault_files' || payload.table === 'vault_folders') && isPcDriveRecordId(deletedId)) {
          return;
        }
        recentlyDeletedIdsRef.current.add(deletedId);
        if (payload.table === 'vault_files') {
          dbDeleteFile(deletedId);
          filesRef.current = filesRef.current.filter(f => f.id !== deletedId);
          setFiles(prev => prev.filter(f => f.id !== deletedId));
        } else if (payload.table === 'vault_folders') {
          dbDeleteFolder(deletedId);
          foldersRef.current = foldersRef.current.filter(f => f.id !== deletedId);
          setFolders(prev => prev.filter(f => f.id !== deletedId));
        } else if (payload.table === 'activity_logs') {
          setMountedDrives(prev => {
            const next = prev.filter(d => d.id !== deletedId);
            mountedDrivesRef.current = next;
            persistLocalDrivesCacheRef.current(next, user.id);
            return next;
          });
        }
        return;
      }

      if (payload.table === 'vault_files' && payload.new) {
        if (isPcDriveRecordId(payload.new.id)) return;
        const rf = mapSupabaseFileRow(payload.new);
        if (!rf || recentlyDeletedIdsRef.current.has(rf.id)) return;
        const existing = filesRef.current.find(f => f.id === rf.id);
        const existingTime = existing?.updatedAt ? new Date(existing.updatedAt).getTime() : 0;
        const rfTime = rf?.updatedAt ? new Date(rf.updatedAt).getTime() : 0;
        const localIsNewer = Boolean(existing && existingTime > rfTime + 500);
        const remoteChanged = Boolean(
          existing &&
          !localIsNewer &&
          ((rf.telegramFileId && existing.telegramFileId && rf.telegramFileId !== existing.telegramFileId) ||
            (rf.storagePath && existing.storagePath && rf.storagePath !== existing.storagePath) ||
            (rf.size !== undefined && existing.size !== undefined && rf.size !== existing.size) ||
            (rfTime - existingTime > 1500))
        );
        const merged = {
          ...existing,
          ...rf,
          ...(localIsNewer
            ? {
              name: existing.name,
              folderId: existing.folderId,
              inTrash: existing.inTrash,
              starred: existing.starred,
              updatedAt: existing.updatedAt
            }
            : {}),
          telegramFileId: rf.telegramFileId || existing?.telegramFileId || null,
          telegramMessageId: rf.telegramMessageId || existing?.telegramMessageId || null,
          parts: rf.parts || existing?.parts || null,
          isChunked: rf.isChunked || existing?.isChunked || false,
          packOffset: Number.isFinite(rf.packOffset) ? rf.packOffset : (Number.isFinite(existing?.packOffset) ? existing.packOffset : null),
          packLength: Number.isFinite(rf.packLength) ? rf.packLength : (Number.isFinite(existing?.packLength) ? existing.packLength : null),
          storageProvider: rf.storageProvider || existing?.storageProvider || null,
          storagePath: rf.storagePath || existing?.storagePath || null,
          isEncrypted: localIsNewer ? existing.isEncrypted : (rf.isEncrypted ?? existing?.isEncrypted ?? false),
          originalName: rf.originalName || existing?.originalName || null,
          originalMime: rf.originalMime || existing?.originalMime || null,
          sha256: rf.sha256 || existing?.sha256 || null,
          blob: remoteChanged ? null : (existing?.blob instanceof Blob ? existing.blob : null),
          syncedToCloud: true
        };
        filesRef.current = [merged, ...filesRef.current.filter(f => f.id !== merged.id)];
        setFiles(prev => [merged, ...prev.filter(f => f.id !== merged.id)]);
        dbSaveFile(remoteChanged ? { ...merged, invalidateBlob: true } : merged);
        return;
      }

      if (payload.table === 'vault_folders' && payload.new) {
        if (isPcDriveRecordId(payload.new.id)) return;
        const rf = mapSupabaseFolderRow(payload.new);
        if (!rf || recentlyDeletedIdsRef.current.has(rf.id)) return;
        const existing = foldersRef.current.find(f => f.id === rf.id);
        const merged = {
          ...existing,
          ...rf,
          category: rf.category || existing?.category || 'all',
          syncedToCloud: true
        };
        foldersRef.current = [merged, ...foldersRef.current.filter(f => f.id !== merged.id)];
        setFolders(prev => [merged, ...prev.filter(f => f.id !== merged.id)]);
        dbSaveFolder(merged);
        return;
      }

      if (payload.table === 'activity_logs' && payload.new) {
        const row = payload.new;
        if (row.action === 'PC_DRIVE_STATE') {
          try {
            const parsed = typeof row.details === 'string' ? JSON.parse(row.details) : (row.details || {});
            const driveRec = {
              ...parsed,
              id: row.id,
              status: row.status || parsed.status || 'mounted',
              updatedAt: parsed.updatedAt || row.timestamp
            };
            if (driveRec.status === 'unmounted') {
              setMountedDrives(prev => {
                const next = prev.filter(d => d.id !== driveRec.id);
                mountedDrivesRef.current = next;
                persistLocalDrivesCacheRef.current(next, user.id);
                return next;
              });
              if (shouldTriggerLocalUnmount(driveRec, {}, true)) {
                markUnmountApplied(driveRec.id, driveRec.updatedAt);
                pendingRemoteUnmountLettersRef.current.add(driveRec.driveLetter);
                fetch('http://127.0.0.1:8080/api/unmount', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ driveLetter: driveRec.driveLetter })
                })
                  .then(r => { if (r.ok) pendingRemoteUnmountLettersRef.current.delete(driveRec.driveLetter); })
                  .catch(() => { });
              }
            } else {
              setMountedDrives(prev => {
                const next = [driveRec, ...prev.filter(d => d.id !== driveRec.id)];
                mountedDrivesRef.current = next;
                persistLocalDrivesCacheRef.current(next, user.id);
                return next;
              });
            }
          } catch { }
          return;
        }
        if (row.action === 'CACHE_POLICY') {
          try {
            const rawPol = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
            if (rawPol) {
              const eff = normalizeCachePolicy(rawPol);
              cachePolicyRef.current = eff;
              setCachePolicy(eff);
              localStorage.setItem('storagebank_cache_policy_global', JSON.stringify(eff));
              localStorage.setItem(`storagebank_cache_policy_${user.id}`, JSON.stringify(eff));
            }
          } catch { }
          return;
        }
        if (payload.eventType === 'INSERT') {
          const mappedLog = {
            id: row.id,
            userId: row.user_id,
            action: row.action,
            details: row.details,
            timestamp: row.timestamp,
            status: row.status
          };
          logActivityDB(mappedLog);
          setActivityLogs(prev => prev.some(l => l.id === mappedLog.id) ? prev : [mappedLog, ...prev]);
        }
      }
    });

    const handleVaultFocus = () => {
      if (document.visibilityState === 'visible') {
        throttledFocusReload();
      }
    };
    window.addEventListener('focus', throttledFocusReload);
    document.addEventListener('visibilitychange', handleVaultFocus);

    return () => {
      clearTimeout(debounceTimer);
      clearInterval(idbAutoCleanTimer);
      window.removeEventListener('focus', throttledFocusReload);
      document.removeEventListener('visibilitychange', handleVaultFocus);
      unsubscribe();
    };
  }, [user?.id, refreshWebCacheStats]);

  // Control-plane sync with local Windows Cloud Drive Bridge (http://127.0.0.1:8080)
  // Web Vault files & PC Cloud Drive files remain completely isolated (50/50 quota split + 1 drive per PC).
  useEffect(() => {
    if (!user) return;
    const isWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '');
    if (!isWindows && bridgeReconnectNonce === 0) return;

    let cancelled = false;
    let isSyncing = false;
    let stopped = false;
    let interval = null;

    const handleBridgeUnavailable = () => {
      bridgeProbeFailedCountRef.current += 1;
      bridgeConnectedRef.current = false;
      setBridgeConnected(false);
      setLocalBridgeUploadReady(false);
      if (bridgeProbeFailedCountRef.current >= 2 && !stopped) {
        stopped = true;
        if (interval) {
          clearInterval(interval);
          interval = null;
        }
      }
    };

    const pushAndPullBridge = async () => {
      if (isSyncing || cancelled || stopped || document.visibilityState === 'hidden') return;
      isSyncing = true;
      try {
        const statusRes = await fetch('http://127.0.0.1:8080/api/status?peek=1');
        if (!statusRes.ok || cancelled) {
          handleBridgeUnavailable();
          return;
        }
        bridgeProbeFailedCountRef.current = 0;
        bridgeConnectedRef.current = true;
        setBridgeConnected(true);
        const statusData = await statusRes.json();
        setLocalBridgeUploadReady(Boolean(statusData.directTelegramUpload));

        // Sync real Windows hostname & persistent deviceId from local bridge
        if (statusData.deviceId && (
          localDeviceInfoRef.current.deviceId !== statusData.deviceId ||
          (statusData.deviceName && localDeviceInfoRef.current.deviceName !== statusData.deviceName)
        )) {
          const updatedDev = {
            deviceId: statusData.deviceId,
            deviceName: statusData.deviceName || localDeviceInfoRef.current.deviceName
          };
          localDeviceInfoRef.current = updatedDev;
          setLocalDeviceInfo(updatedDev);
          try {
            localStorage.setItem('storagebank_device_id', updatedDev.deviceId);
            localStorage.setItem('storagebank_device_name', updatedDev.deviceName);
          } catch { }
        }

        // Adopt only the single active drive discovered on this PC (enforce 1 drive per device)
        if (Array.isArray(statusData.mountedDrives) && statusData.mountedDrives.length > 0 && (!statusData.userId || statusData.userId === user.id)) {
          const activeBd = statusData.mountedDrives.find(d => d && d.status !== 'unmounted' && d.driveLetter);
          if (activeBd && !pendingRemoteUnmountLettersRef.current.has(activeBd.driveLetter)) {
            const letterClean = activeBd.driveLetter.replace(':', '').trim().toUpperCase();
            recordLocalMountTs(letterClean, Date.now());
            const devId = statusData.deviceId || activeBd.deviceId || localDeviceInfoRef.current.deviceId;
            const canonicalId = `pc_drive_${user.id}_${devId}_${letterClean}`;
            const normalized = {
              ...activeBd,
              id: canonicalId,
              userId: user.id,
              deviceId: devId,
              deviceName: statusData.deviceName || activeBd.deviceName || localDeviceInfoRef.current.deviceName,
              status: 'mounted',
              updatedAt: new Date().toISOString(),
              bridgeOnline: true
            };
            const prevDrives = mountedDrivesRef.current || [];
            const prevSame = prevDrives.find(d => d.id === canonicalId);
            const hasExtraSameDevice = prevDrives.some(d => d.id !== canonicalId && (d.deviceId || devId) === devId);
            if (
              !prevSame ||
              hasExtraSameDevice ||
              prevSame.statusSubtitle !== normalized.statusSubtitle ||
              prevSame.quotaBytes !== normalized.quotaBytes ||
              prevSame.usedBytes !== normalized.usedBytes ||
              !prevSame.bridgeOnline
            ) {
              const nextDrives = [
                normalized,
                ...prevDrives.filter(d => d.id !== canonicalId && (d.deviceId || devId) !== devId)
              ];
              mountedDrivesRef.current = nextDrives;
              setMountedDrives(nextDrives);
              persistLocalDrivesCacheRef.current(nextDrives, user.id);
              if (!prevSame || hasExtraSameDevice) {
                syncDriveStateToSupabase(user.id, normalized);
              }
            }
          }
        }

        const unmountLetters = Array.from(pendingRemoteUnmountLettersRef.current);
        const cp = cachePolicyRef.current || DEFAULT_CACHE_POLICY;
        const planObj = getPlanQuota(user?.plan);
        const syncSig = `${user.id}|${planObj.pcQuotaBytes}|${planObj.displayName}|u:${unmountLetters.join(',')}|cp:${cp.autoCleanEnabled}:${cp.maxPcCacheMb}:${cp.vfsMaxAgeMin}:${cp.minFreeGb}`;
        const refState = lastPushedBridgeRefsRef.current;
        if (
          unmountLetters.length === 0 &&
          lastPushedBridgeSigRef.current === syncSig &&
          refState.userId === user.id &&
          refState.plan === user?.plan
        ) {
          return;
        }

        refState.userId = user.id;
        refState.plan = user?.plan;

        let sessionTokens = {};
        try {
          const { data: sessData } = await supabase.auth.getSession();
          if (sessData?.session) {
            sessionTokens = {
              accessToken: sessData.session.access_token || null,
              refreshToken: sessData.session.refresh_token || null
            };
          }
        } catch { }

        const syncRes = await fetch('http://127.0.0.1:8080/api/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: user.id,
            unmountLetters,
            config: {
              apiOrigin: typeof window !== 'undefined' ? window.location.origin : '',
              supabaseUrl: SUPABASE_URL,
              supabaseAnonKey: SUPABASE_ANON_KEY,
              userId: user.id,
              userEmail: user.email || null,
              ...sessionTokens
            },
            quotaBytes: planObj.pcQuotaBytes,
            planName: planObj.displayName,
            cachePolicy: cp
          })
        });
        if (syncRes.ok) {
          lastPushedBridgeSigRef.current = syncSig;
          if (unmountLetters.length > 0) {
            pendingRemoteUnmountLettersRef.current.clear();
          }
        }
      } catch {
        // Local bridge daemon not active — back off cleanly so console/network stays quiet
        handleBridgeUnavailable();
      } finally {
        isSyncing = false;
      }
    };

    const handleBridgeWake = () => {
      if (document.visibilityState === 'visible') {
        pushAndPullBridge();
      }
    };
    document.addEventListener('visibilitychange', handleBridgeWake);
    interval = setInterval(pushAndPullBridge, 4000);
    pushAndPullBridge();
    return () => {
      cancelled = true;
      stopped = true;
      document.removeEventListener('visibilitychange', handleBridgeWake);
      if (interval) clearInterval(interval);
    };
  }, [user, bridgeReconnectNonce]);

  // Log User Activity to IndexedDB & Supabase
  const logActivity = async (action, details, status = 'success') => {
    if (!user) return;
    const entry = {
      id: `log-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      userId: user.id,
      action,
      details,
      timestamp: new Date().toISOString(),
      status
    };
    await logActivityDB(entry);
    await syncActivityLogToSupabase(entry);
    setActivityLogs(prev => [entry, ...prev]);
  };

  const clearActivityLogs = async () => {
    setActivityLogs([]);
    try {
      localStorage.removeItem('storagebank_activity_logs');
    } catch {
      // ignore
    }
    await clearActivityLogsDB(user?.id);
    await deleteActivityLogsFromSupabase(user?.id);
    addToast('Activity logs cleared.', 'info');
  };

  // Track active cloud uploads with beforeunload protection so users don't accidentally abort mid-upload
  const trackCloudUpload = (promise, label = 'file') => {
    pendingCloudUploadsRef.current += 1;
    setCloudSyncCount(pendingCloudUploadsRef.current);
    if (!beforeUnloadHandlerRef.current && typeof window !== 'undefined') {
      const handler = (e) => {
        if (pendingCloudUploadsRef.current > 0) {
          e.preventDefault();
          e.returnValue = '';
        }
      };
      beforeUnloadHandlerRef.current = handler;
      window.addEventListener('beforeunload', handler);
    }

    return Promise.resolve(promise)
      .catch((err) => {
        console.warn(`[Cloud Upload] Failed for "${label}":`, err);
        addToast(`Cloud sync failed for "${label}" — saved locally.`, 'warning');
      })
      .finally(() => {
        pendingCloudUploadsRef.current = Math.max(0, pendingCloudUploadsRef.current - 1);
        setCloudSyncCount(pendingCloudUploadsRef.current);
        if (pendingCloudUploadsRef.current === 0 && beforeUnloadHandlerRef.current && typeof window !== 'undefined') {
          window.removeEventListener('beforeunload', beforeUnloadHandlerRef.current);
          beforeUnloadHandlerRef.current = null;
        }
      });
  };

  // Shared nested folder creator/resolver for folder uploads and hierarchical ZIP extraction
  const ensureRelativeFolderPath = async (
    relDirSegments,
    baseFolderId = null,
    createdFolderMap = new Map(),
    existingFoldersSnapshot = [...(foldersRef.current || [])]
  ) => {
    let parentId = baseFolderId || null;
    const nowIso = new Date().toISOString();
    for (const rawSeg of relDirSegments) {
      const seg = (rawSeg || '').trim();
      if (!seg) continue;
      const mapKey = `${parentId || 'root'}::${seg.toLowerCase()}`;
      if (createdFolderMap.has(mapKey)) {
        parentId = createdFolderMap.get(mapKey);
        continue;
      }
      const existing = existingFoldersSnapshot.find(fd => {
        if (fd.inTrash) return false;
        const p = fd.parentId && fd.parentId !== 'null' ? String(fd.parentId) : null;
        return p === (parentId ? String(parentId) : null) && fd.name.toLowerCase() === seg.toLowerCase();
      });
      if (existing) {
        createdFolderMap.set(mapKey, existing.id);
        parentId = existing.id;
        continue;
      }
      const newFold = {
        id: `fold-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        userId: user.id,
        parentId,
        category: 'all',
        name: seg,
        color: '#6366f1',
        starred: false,
        inTrash: false,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      existingFoldersSnapshot.unshift(newFold);
      createdFolderMap.set(mapKey, newFold.id);
      foldersRef.current = [newFold, ...foldersRef.current];
      setFolders(prev => [newFold, ...prev]);
      await dbSaveFolder(newFold);
      syncFolderToSupabase(newFold).then(ok => {
        if (ok) {
          const marked = { ...newFold, syncedToCloud: true };
          foldersRef.current = foldersRef.current.map(f => f.id === newFold.id ? marked : f);
          dbSaveFolder(marked);
          setFolders(prev => prev.map(f => f.id === newFold.id ? marked : f));
        }
      });
      parentId = newFold.id;
    }
    return parentId;
  };

  // Shared batch cloud persistence + local bridge warm-cache helper (used by uploadFiles & unzipFile)
  const syncFileBatchToCloud = (recordsToSync, onChunkProgress = null, onFileSettled = null) => {
    const initialSyncBatch = recordsToSync
      .filter(r => r && ((r.size || 0) === 0 || Boolean(r.telegramFileId || r.storagePath)))
      .map(r => (r.size || 0) > IDB_BLOB_LIMIT ? { ...r, blob: null } : r);
    const bulkSyncPromise = initialSyncBatch.length > 0
      ? syncFilesBulkToSupabase(initialSyncBatch).then(ok => {
        if (!ok) return;
        const syncedIds = new Set(initialSyncBatch.map(r => r.id));
        filesRef.current = filesRef.current.map(f => syncedIds.has(f.id) ? { ...f, syncedToCloud: true } : f);
        setFiles(prev => prev.map(f => syncedIds.has(f.id) ? { ...f, syncedToCloud: true } : f));
      })
      : Promise.resolve();

    let nextJobIdx = 0;
    let completedFiles = 0;
    let syncedCount = 0;
    let failedCount = 0;
    let syncedBytes = 0;
    let activeRateLimitSec = 0;
    const inFlightBytesMap = new Map();
    const totalBatchBytes = recordsToSync.reduce((acc, r) => acc + (r.size || 0), 0);
    const getLiveLoadedBytes = () => {
      let inFlight = 0;
      for (const v of inFlightBytesMap.values()) inFlight += v;
      return Math.min(totalBatchBytes, syncedBytes + inFlight);
    };

    // Build upload jobs: greedily pack eligible <=2.1 MB files into <=4.2 MB Cloud Packs
    // to multiply upload throughput across small/medium file batches without hitting per-message limits.
    const MAX_PACK_BYTES = Math.floor(4.2 * 1024 * 1024);
    const MAX_PACKABLE_FILE_BYTES = Math.floor(2.1 * 1024 * 1024);
    const useCloudPacking = isTelegramCloudEnabled();
    const uploadJobs = [];
    let currentBucket = [];
    let currentBucketBytes = 0;

    const flushPackBucket = () => {
      if (currentBucket.length === 0) return;
      if (currentBucket.length >= 2) {
        uploadJobs.push({ kind: 'pack', items: currentBucket, totalBytes: currentBucketBytes });
      } else {
        uploadJobs.push({ kind: 'single', record: currentBucket[0].record, rIdx: currentBucket[0].rIdx });
      }
      currentBucket = [];
      currentBucketBytes = 0;
    };

    recordsToSync.forEach((r, rIdx) => {
      const sz = r?.blob instanceof Blob ? r.blob.size : 0;
      const canPack =
        useCloudPacking &&
        r?.blob instanceof Blob &&
        !r.telegramFileId &&
        !r.storagePath &&
        sz > 0 &&
        sz <= MAX_PACKABLE_FILE_BYTES &&
        !recentlyDeletedIdsRef.current.has(r.id);

      if (canPack) {
        if (currentBucket.length > 0 && currentBucketBytes + sz > MAX_PACK_BYTES) {
          flushPackBucket();
        }
        currentBucket.push({ record: r, size: sz, rIdx });
        currentBucketBytes += sz;
      } else {
        uploadJobs.push({ kind: 'single', record: r, rIdx });
      }
    });
    flushPackBucket();

    const MAX_CONCURRENT_FILE_UPLOADS = 4;
    const workerCount = Math.min(MAX_CONCURRENT_FILE_UPLOADS, uploadJobs.length);

    // Coalesce rapid upload finishes into bulk state + IndexedDB + Supabase commits (avoids N full-tree re-renders)
    const pendingPatchMap = new Map();
    let patchFlushTimer = null;
    const flushPendingPatches = async () => {
      if (patchFlushTimer) {
        clearTimeout(patchFlushTimer);
        patchFlushTimer = null;
      }
      if (pendingPatchMap.size === 0) return;
      const entries = Array.from(pendingPatchMap.entries());
      pendingPatchMap.clear();

      const patchLookup = new Map();
      const idbRecords = [];
      for (const [fid, { uiPatch, idbRecord }] of entries) {
        patchLookup.set(fid, uiPatch);
        idbRecords.push(idbRecord);
      }

      const ok = await syncFilesBulkToSupabase(idbRecords);
      if (ok) {
        for (const [fid, uiPatch] of patchLookup.entries()) {
          patchLookup.set(fid, { ...uiPatch, syncedToCloud: true });
        }
        for (const rec of idbRecords) {
          rec.syncedToCloud = true;
        }
      }

      filesRef.current = filesRef.current.map(f => patchLookup.has(f.id) ? { ...f, ...patchLookup.get(f.id) } : f);
      await saveFilesBulk(idbRecords);
      setFiles(prev => prev.map(f => patchLookup.has(f.id) ? { ...f, ...patchLookup.get(f.id) } : f));
    };

    const queueFinalPatch = (r, cloudPatch) => {
      if (recentlyDeletedIdsRef.current.has(r.id)) return;
      const isOversizeForIdb = (r.size || 0) > IDB_BLOB_LIMIT;
      const isSyncedTrimmedForIdb = (r.size || 0) > IDB_SYNCED_BLOB_LIMIT;
      const latest = filesRef.current.find(f => f.id === r.id) || r;
      const idbRecord = {
        ...latest,
        ...cloudPatch,
        ...(isSyncedTrimmedForIdb ? { blob: null, invalidateBlob: true } : {})
      };
      if (isOversizeForIdb) r.blob = null;
      const uiPatch = {
        ...cloudPatch,
        ...(isOversizeForIdb ? { blob: null } : {})
      };
      pendingPatchMap.set(r.id, { uiPatch, idbRecord });
      if (pendingPatchMap.size >= 16) {
        flushPendingPatches();
      } else if (!patchFlushTimer) {
        patchFlushTimer = setTimeout(flushPendingPatches, 280);
      }
    };

    const runSingleUpload = async (r, rIdx) => {
      await trackCloudUpload(
        (async () => {
          let uploadedOk = (r.size || 0) === 0 || Boolean(r.telegramFileId || r.storagePath);
          try {
            if (recentlyDeletedIdsRef.current.has(r.id)) {
              uploadedOk = true;
              return;
            }
            await bulkSyncPromise;
            if (r.blob && isTelegramCloudEnabled()) {
              const tgResult = await uploadFileToTelegram(r.name, r.blob, (prog) => {
                inFlightBytesMap.set(r.id, Math.min(r.size || 0, prog?.loadedBytes || 0));
                activeRateLimitSec = prog?.rateLimitSeconds || 0;
                if (onChunkProgress) {
                  onChunkProgress(r, rIdx, {
                    ...prog,
                    liveLoadedBytes: getLiveLoadedBytes(),
                    totalBatchBytes,
                    completedFiles,
                    failedCount,
                    totalFiles: recordsToSync.length,
                    rateLimitSeconds: activeRateLimitSec
                  });
                }
              });
              if (tgResult && tgResult.fileId) {
                uploadedOk = true;
                queueFinalPatch(r, {
                  storageProvider: 'telegram',
                  telegramFileId: tgResult.fileId,
                  telegramMessageId: tgResult.messageId,
                  parts: tgResult.parts || null,
                  isChunked: tgResult.isChunked || false
                });
              }
            } else if (r.blob) {
              const storagePath = await uploadFileBlobToSupabase(user.id, r.id, r.name, r.blob);
              if (storagePath) {
                uploadedOk = true;
                queueFinalPatch(r, { storagePath });
              }
            }
          } finally {
            inFlightBytesMap.delete(r.id);
            if (uploadedOk) syncedCount += 1;
            else failedCount += 1;
            completedFiles += 1;
            syncedBytes += (r.size || 0);
            if (onFileSettled) {
              onFileSettled({
                completedFiles,
                totalFiles: recordsToSync.length,
                syncedCount,
                failedCount,
                syncedBytes,
                liveLoadedBytes: getLiveLoadedBytes(),
                totalBatchBytes,
                fileName: r.name,
                rateLimitSeconds: activeRateLimitSec
              });
            }
          }
        })(),
        r.name
      );
    };

    const workerPromises = Array.from({ length: workerCount }, async () => {
      while (nextJobIdx < uploadJobs.length) {
        const job = uploadJobs[nextJobIdx++];
        if (job.kind === 'single') {
          await runSingleUpload(job.record, job.rIdx);
          continue;
        }

        const activeItems = job.items.filter(it => !recentlyDeletedIdsRef.current.has(it.record.id) && it.record.blob instanceof Blob);
        if (activeItems.length === 0) {
          for (const it of job.items) {
            syncedCount += 1;
            completedFiles += 1;
            syncedBytes += (it.record.size || 0);
          }
          continue;
        }
        if (activeItems.length === 1) {
          await runSingleUpload(activeItems[0].record, activeItems[0].rIdx);
          continue;
        }

        let packOffsetCursor = 0;
        const slices = [];
        const manifest = [];
        for (const it of activeItems) {
          const len = it.record.blob.size;
          slices.push(it.record.blob);
          manifest.push({ record: it.record, rIdx: it.rIdx, offset: packOffsetCursor, length: len });
          packOffsetCursor += len;
        }
        const packBlob = new Blob(slices, { type: 'application/octet-stream' });
        const packName = `vault_pack_${manifest.length}_files_${Date.now().toString(36)}.sbank`;
        const packKey = `pack_${manifest[0].record.id}`;

        await trackCloudUpload(
          (async () => {
            let packUploadedOk = false;
            try {
              await bulkSyncPromise;
              const tgResult = await uploadFileToTelegram(packName, packBlob, (prog) => {
                inFlightBytesMap.set(packKey, Math.min(packOffsetCursor, prog?.loadedBytes || 0));
                activeRateLimitSec = prog?.rateLimitSeconds || 0;
                if (onChunkProgress) {
                  onChunkProgress(manifest[0].record, manifest[0].rIdx, {
                    ...prog,
                    packCount: manifest.length,
                    packDisplayName: `${manifest[0].record.name} (+${manifest.length - 1} packed)`,
                    liveLoadedBytes: getLiveLoadedBytes(),
                    totalBatchBytes,
                    completedFiles,
                    failedCount,
                    totalFiles: recordsToSync.length,
                    rateLimitSeconds: activeRateLimitSec
                  });
                }
              });
              if (tgResult && tgResult.fileId) {
                packUploadedOk = true;
                for (const item of manifest) {
                  queueFinalPatch(item.record, {
                    storageProvider: 'telegram',
                    telegramFileId: tgResult.fileId,
                    telegramMessageId: tgResult.messageId,
                    packOffset: item.offset,
                    packLength: item.length,
                    parts: null,
                    isChunked: false
                  });
                }
              }
            } finally {
              inFlightBytesMap.delete(packKey);
              for (const item of manifest) {
                if (packUploadedOk) syncedCount += 1;
                else failedCount += 1;
                completedFiles += 1;
                syncedBytes += (item.record.size || 0);
              }
              if (onFileSettled) {
                onFileSettled({
                  completedFiles,
                  totalFiles: recordsToSync.length,
                  syncedCount,
                  failedCount,
                  syncedBytes,
                  liveLoadedBytes: getLiveLoadedBytes(),
                  totalBatchBytes,
                  fileName: manifest[manifest.length - 1].record.name,
                  packCount: manifest.length,
                  rateLimitSeconds: activeRateLimitSec
                });
              }
            }
          })(),
          packName
        );
      }
    });
    return workerPromises.concat([
      Promise.allSettled(workerPromises).then(async () => {
        await flushPendingPatches();
        return { syncedCount, failedCount };
      })
    ]);
  };

  // File Upload Handler — Zero-RAM Blob Streaming + Batch Non-Blocking Upload Engine
  const uploadFiles = async (fileList, targetFolderId = currentFolderId, onProgress) => {
    if (!user || !fileList || fileList.length === 0) return;

    const newFiles = Array.from(fileList);
    const totalFiles = newFiles.length;
    let totalBytes = 0;

    for (let i = 0; i < totalFiles; i++) {
      const f = newFiles[i];
      totalBytes += f.size || f.blob?.size || 0;
    }

    const addedRecords = [];
    let loadedBytes = 0;

    setUploadProgress({
      active: true,
      phase: 'staging',
      fileName: newFiles[0]?.name || 'Preparing upload...',
      chunkLabel: '',
      fileIndex: 1,
      completedFiles: 0,
      failedCount: 0,
      totalFiles,
      loadedBytes: 0,
      totalBytes,
      percentage: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      rateLimitSeconds: 0,
      statusNote: ''
    });

    const BATCH_SIZE = 25; // Process in non-blocking batches of 25 for fast bulk streaming
    const createdFolderMap = new Map();
    const existingFoldersSnapshot = [...(foldersRef.current || [])];

    for (let i = 0; i < totalFiles; i += BATCH_SIZE) {
      const chunk = newFiles.slice(i, i + BATCH_SIZE);
      const batchRecords = [];

      for (let j = 0; j < chunk.length; j++) {
        const f = chunk[j];
        const idx = i + j;

        // Zero-RAM extraction: pass File/Blob directly without memory buffering!
        let extractedBlob = null;
        if (f instanceof Blob) {
          extractedBlob = f;
        } else if (f && f.blob instanceof Blob) {
          extractedBlob = f.blob;
        } else if (f && f.content) {
          extractedBlob = new Blob([f.content], { type: f.type || 'text/plain' });
        }

        // Preserve directory hierarchy when uploading folders (webkitRelativePath)
        let resolvedFolderId = targetFolderId;
        if (f?.webkitRelativePath && f.webkitRelativePath.includes('/')) {
          const pathParts = f.webkitRelativePath.split('/').filter(Boolean);
          if (pathParts.length > 1) {
            resolvedFolderId = await ensureRelativeFolderPath(
              pathParts.slice(0, -1),
              targetFolderId,
              createdFolderMap,
              existingFoldersSnapshot
            );
          }
        }

        const rawFileName = f.name || 'Untitled_File';
        const secCheck = inspectFileSecurity(rawFileName, f.size || extractedBlob?.size || 0);
        const fileName = secCheck.sanitizedName;
        if (secCheck.isDoubleExtensionSpoof) {
          recordSecurityEvent('Blocked Spoofed Extension', `Neutralized double-extension pattern on "${rawFileName}"`, 'warning');
        }
        const fileType = f.type || extractedBlob?.type || 'application/octet-stream';
        const fileSize = f.size || extractedBlob?.size || 0;
        const sha256 = extractedBlob && fileSize <= HASH_SKIP_THRESHOLD ? await computeFileSha256(extractedBlob) : null;
        const category = f.category || getCategoryFromMime(fileType, fileName);
        const now = new Date().toISOString();
        const uniqueId = f.id || `file-${Date.now()}-${idx}-${Math.random().toString(36).substr(2, 6)}`;

        const fileRecord = {
          id: uniqueId,
          userId: user.id,
          folderId: resolvedFolderId,
          name: fileName,
          type: fileType,
          category,
          size: fileSize,
          sha256,
          securityStatus: secCheck.riskLevel,
          blob: extractedBlob,
          starred: !!f.starred,
          inTrash: !!f.inTrash,
          createdAt: f.createdAt || now,
          updatedAt: now,
          tags: f.tags || [category]
        };

        batchRecords.push(fileRecord);
        addedRecords.push(fileRecord);
        loadedBytes += fileSize;
      }

      // Optimistic UI state update in bulk
      filesRef.current = [...batchRecords, ...filesRef.current];
      setFiles(prev => [...batchRecords, ...prev]);

      // Save chunk metadata + small blobs in ONE batched IndexedDB transaction (files >50 MB stream without bloating browser storage)
      await saveFilesBulk(
        batchRecords.map(r => (r.size > IDB_BLOB_LIMIT ? { ...r, blob: null } : r))
      );

      // Fire-and-forget persistent thumbnail warming for newly uploaded images
      for (const rec of batchRecords) {
        if (rec.category === 'image' && rec.blob instanceof Blob) {
          generateAndCacheThumb(rec, rec.blob).catch(() => { });
        }
      }

      // Update progress bar state
      const currentFileName = chunk[chunk.length - 1]?.name || 'Uploading...';
      const percentage = totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 100;
      const progObj = {
        active: true,
        phase: 'staging',
        fileName: currentFileName,
        chunkLabel: '',
        fileIndex: Math.min(i + BATCH_SIZE, totalFiles),
        completedFiles: 0,
        failedCount: 0,
        totalFiles,
        loadedBytes,
        totalBytes,
        percentage,
        speedBytesPerSec: 0,
        etaSeconds: null,
        rateLimitSeconds: 0,
        statusNote: ''
      };
      setUploadProgress(progObj);
      if (onProgress) onProgress(progObj);

      // Non-blocking tick to let UI thread render smoothly at 60 FPS
      await new Promise(r => setTimeout(r, 0));
    }

    // Background cloud sync: 4-concurrent Web Vault workers with EWMA speed & ETA telemetry
    let lastProgUiAt = 0;
    const syncStartedAt = Date.now();
    let lastSpeedSampleAt = syncStartedAt;
    let lastSpeedSampleBytes = 0;
    let smoothedSpeedBps = 0;

    syncUploadCapacityOnce();

    const computeTelemetry = (nowMs, batchLoaded, batchTotal, completed, rlSec) => {
      const { maxPerMinute } = getTelegramUploadCapacity();
      if (rlSec > 0) {
        lastSpeedSampleAt = nowMs;
        lastSpeedSampleBytes = batchLoaded;
        const remainingFiles = Math.max(0, totalFiles - completed);
        const capPerMin = Math.max(18, maxPerMinute || 18);
        const estEta = remainingFiles > capPerMin
          ? Math.ceil((remainingFiles / capPerMin) * 60)
          : rlSec + Math.ceil(Math.max(0, batchTotal - batchLoaded) / Math.max(250000, smoothedSpeedBps || 1500000));
        return { speedBytesPerSec: smoothedSpeedBps, etaSeconds: estEta };
      }
      if (nowMs - lastSpeedSampleAt >= 800 && batchLoaded > lastSpeedSampleBytes) {
        const instBps = ((batchLoaded - lastSpeedSampleBytes) * 1000) / (nowMs - lastSpeedSampleAt);
        smoothedSpeedBps = smoothedSpeedBps > 0
          ? Math.round(smoothedSpeedBps * 0.6 + instBps * 0.4)
          : Math.round(instBps);
        lastSpeedSampleAt = nowMs;
        lastSpeedSampleBytes = batchLoaded;
      }
      const etaSeconds = smoothedSpeedBps > 0 && batchTotal > batchLoaded
        ? Math.max(1, Math.ceil((batchTotal - batchLoaded) / smoothedSpeedBps))
        : null;
      return { speedBytesPerSec: smoothedSpeedBps, etaSeconds };
    };

    const initCloudProg = {
      active: true,
      phase: 'uploading',
      fileName: addedRecords[0]?.name || 'Syncing to Web Vault...',
      chunkLabel: '',
      fileIndex: 1,
      completedFiles: 0,
      failedCount: 0,
      totalFiles,
      loadedBytes: 0,
      totalBytes,
      percentage: 0,
      speedBytesPerSec: 0,
      etaSeconds: null,
      rateLimitSeconds: 0,
      statusNote: ''
    };
    setUploadProgress(initCloudProg);
    if (onProgress) onProgress(initCloudProg);

    const cloudSyncPromises = syncFileBatchToCloud(
      addedRecords,
      (r, rIdx, prog) => {
        if (!prog) return;
        const nowMs = Date.now();
        const rlSec = prog.rateLimitSeconds || 0;
        const isCooldown = rlSec > 0;
        if (!isCooldown && prog.percentage < 100 && nowMs - lastProgUiAt < 150) return;
        lastProgUiAt = nowMs;
        const batchLoaded = typeof prog.liveLoadedBytes === 'number' ? prog.liveLoadedBytes : loadedBytes;
        const batchTotal = typeof prog.totalBatchBytes === 'number' ? prog.totalBatchBytes : totalBytes;
        const completed = prog.completedFiles || 0;
        const { speedBytesPerSec, etaSeconds } = computeTelemetry(nowMs, batchLoaded, batchTotal, completed, rlSec);
        const pct = batchTotal > 0
          ? Math.min(99, Math.round((batchLoaded / batchTotal) * 100))
          : Math.min(99, Math.round((completed / Math.max(1, totalFiles)) * 100));
        const { maxPerMinute, channelCount } = getTelegramUploadCapacity();
        const quotaLabel = channelCount > 1
          ? `${maxPerMinute}/min across ${channelCount} channels`
          : `${maxPerMinute}/min quota`;
        const cloudProg = {
          active: true,
          phase: isCooldown ? 'pacing' : 'uploading',
          fileName: prog.packDisplayName || r.name,
          chunkLabel: prog.totalChunks > 1 ? `Part ${prog.chunk}/${prog.totalChunks}` : '',
          fileIndex: Math.min(totalFiles, completed + 1),
          completedFiles: completed,
          failedCount: prog.failedCount || 0,
          totalFiles,
          loadedBytes: batchLoaded,
          totalBytes: batchTotal,
          percentage: pct,
          speedBytesPerSec,
          etaSeconds,
          rateLimitSeconds: rlSec,
          statusNote: isCooldown
            ? `${quotaLabel} — resuming in ${rlSec}s`
            : (prog.packCount > 1 ? `Cloud Pack: bundling ${prog.packCount} files per stream` : '')
        };
        setUploadProgress(cloudProg);
        if (onProgress) onProgress(cloudProg);
      },
      (settled) => {
        const nowMs = Date.now();
        if (settled.completedFiles < settled.totalFiles && nowMs - lastProgUiAt < 150) return;
        lastProgUiAt = nowMs;
        const batchLoaded = typeof settled.liveLoadedBytes === 'number' ? settled.liveLoadedBytes : settled.syncedBytes;
        const rlSec = settled.rateLimitSeconds || 0;
        const isCooldown = rlSec > 0;
        const { speedBytesPerSec, etaSeconds } = computeTelemetry(
          nowMs,
          batchLoaded,
          settled.totalBatchBytes,
          settled.completedFiles,
          rlSec
        );
        const pct = settled.totalBatchBytes > 0
          ? Math.min(99, Math.round((batchLoaded / settled.totalBatchBytes) * 100))
          : Math.min(99, Math.round((settled.completedFiles / Math.max(1, settled.totalFiles)) * 100));
        const { maxPerMinute, channelCount } = getTelegramUploadCapacity();
        const quotaLabel = channelCount > 1
          ? `${maxPerMinute}/min across ${channelCount} channels`
          : `${maxPerMinute}/min quota`;
        const cloudProg = {
          active: true,
          phase: isCooldown ? 'pacing' : 'uploading',
          fileName: settled.fileName,
          chunkLabel: '',
          fileIndex: settled.completedFiles,
          completedFiles: settled.completedFiles,
          failedCount: settled.failedCount || 0,
          totalFiles: settled.totalFiles,
          loadedBytes: batchLoaded,
          totalBytes: settled.totalBatchBytes,
          percentage: pct,
          speedBytesPerSec,
          etaSeconds,
          rateLimitSeconds: rlSec,
          statusNote: isCooldown
            ? `${quotaLabel} — resuming in ${rlSec}s`
            : (settled.packCount > 1 ? `Cloud Pack synced (${settled.packCount} files)` : '')
        };
        setUploadProgress(cloudProg);
        if (onProgress) onProgress(cloudProg);
      }
    );

    addToast(`Syncing ${addedRecords.length} file(s) to Cloud Vault...`, 'info');
    logActivity('UPLOAD', `Uploaded ${addedRecords.length} file(s)`, 'success');

    Promise.allSettled(cloudSyncPromises).then((settledResults) => {
      const summary = settledResults[settledResults.length - 1]?.value || {};
      const failedCount = summary.failedCount || 0;
      const syncedCount = summary.syncedCount ?? addedRecords.length;
      setUploadProgress(prev => ({
        ...prev,
        active: false,
        phase: 'done',
        percentage: 100,
        completedFiles: syncedCount,
        failedCount,
        rateLimitSeconds: 0,
        statusNote: '',
        etaSeconds: 0,
        summary: { syncedCount, failedCount, totalFiles: addedRecords.length }
      }));
      if (failedCount > 0) {
        addToast(
          `Synced ${syncedCount} file(s); ${failedCount} file(s) stayed local only (cloud upload failed or timed out).`,
          'error'
        );
      } else {
        addToast(`Synced ${addedRecords.length} file(s) to Cloud Vault!`, 'success');
      }
      if (cachePolicyRef.current?.autoCleanEnabled) {
        setTimeout(() => {
          pruneSyncedIdbBlobs(cachePolicyRef.current.maxWebCacheMb * 1024 * 1024)
            .then(() => refreshWebCacheStats())
            .catch(() => { });
        }, 1200);
      }
    });
  };


  const getCategoryFromMime = (mime, name) => {
    const ext = name.split('.').pop()?.toLowerCase() || '';
    if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico', 'tiff', 'avif', 'heic'].includes(ext)) return 'image';
    if (mime.startsWith('video/') || ['mp4', 'webm', 'mkv', 'mov', 'avi', 'm4v', 'flv', 'wmv'].includes(ext)) return 'video';
    if (mime.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'aac', 'flac', 'm4a', 'wma', 'opus'].includes(ext)) return 'audio';
    if (['pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'csv', 'tsv', 'xlsx', 'xls', 'ods', 'pptx', 'ppt', 'odp', 'md', 'markdown', 'log'].includes(ext)) return 'document';
    if (['js', 'jsx', 'ts', 'tsx', 'html', 'htm', 'css', 'scss', 'json', 'py', 'java', 'cpp', 'c', 'h', 'cs', 'go', 'rs', 'php', 'sql', 'sh', 'ps1', 'bat', 'cmd', 'yaml', 'yml', 'xml', 'toml', 'ini', 'env'].includes(ext)) return 'code';
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'].includes(ext)) return 'archive';
    return 'other';
  };

  const ensureFileBlob = useCallback(async (file) => {
    if (!file) return null;
    const correctMime = inferMimeType(file.name, file.type);
    if (file.blob instanceof Blob) {
      if (!file.blob.type || file.blob.type === 'application/octet-stream') {
        return new Blob([file.blob], { type: correctMime });
      }
      return file.blob;
    }

    if (file.id && inFlightBlobFetchesRef.current.has(file.id)) {
      return await inFlightBlobFetchesRef.current.get(file.id);
    }

    const fetchPromise = (async () => {
      const commitHydratedBlob = async (rawData) => {
        const typedBlob = new Blob([rawData], { type: correctMime });
        const updated = { ...file, type: correctMime, blob: typedBlob };
        if (typedBlob.size <= IDB_BLOB_LIMIT) {
          await dbSaveFile(updated);
        }
        setFiles(prev => prev.map(f => f.id === file.id ? updated : f));
        setActivePreview(prev => (prev && prev.id === file.id ? { ...prev, ...updated } : prev));
        return typedBlob;
      };

      // 0. Check local PC Drive RAM cache first for 0ms instant open of files cached on this Windows machine
      if (bridgeConnectedRef.current && file.id) {
        try {
          const qs = file.telegramFileId
            ? `id=${encodeURIComponent(file.id)}&tgFileId=${encodeURIComponent(file.telegramFileId)}`
            : `id=${encodeURIComponent(file.id)}`;
          const cacheRes = await fetch(`http://127.0.0.1:8080/api/cached-file?${qs}`);
          if (cacheRes.ok) {
            const arrBuf = await cacheRes.arrayBuffer();
            if (arrBuf.byteLength > 0) return await commitHydratedBlob(arrBuf);
          }
        } catch { }
      }

      if (file.storageProvider === 'telegram' || file.telegramFileId || file.parts) {
        try {
          const tgBlob = await downloadTelegramFileBlob(file);
          if (tgBlob) return await commitHydratedBlob(tgBlob);
        } catch (tgErr) {
          console.warn('Failed to fetch blob from Telegram cloud:', tgErr);
        }
      }
      if (file.storagePath) {
        try {
          const downloadedBlob = await downloadFileBlobFromSupabase(file.storagePath);
          if (downloadedBlob) return await commitHydratedBlob(downloadedBlob);
        } catch (err) {
          console.warn('Failed to fetch blob from cloud storage:', err);
        }
      }
      return null;
    })();

    if (file.id) {
      inFlightBlobFetchesRef.current.set(file.id, fetchPromise);
    }
    try {
      return await fetchPromise;
    } finally {
      if (file.id) {
        inFlightBlobFetchesRef.current.delete(file.id);
      }
    }
  }, []);

  const fetchCardBlobLightweight = useCallback(async (file) => {
    if (!file) return null;
    const correctMime = inferMimeType(file.name, file.type);
    if (file.blob instanceof Blob) {
      if (!file.blob.type || file.blob.type === 'application/octet-stream') {
        return new Blob([file.blob], { type: correctMime });
      }
      return file.blob;
    }

    if (file.id && inFlightCardFetchesRef.current.has(file.id)) {
      return await inFlightCardFetchesRef.current.get(file.id);
    }

    const fetchPromise = (async () => {
      if (bridgeConnectedRef.current && file.id) {
        try {
          const qs = file.telegramFileId
            ? `id=${encodeURIComponent(file.id)}&tgFileId=${encodeURIComponent(file.telegramFileId)}`
            : `id=${encodeURIComponent(file.id)}`;
          const cacheRes = await fetch(`http://127.0.0.1:8080/api/cached-file?${qs}`);
          if (cacheRes.ok) {
            const arrBuf = await cacheRes.arrayBuffer();
            if (arrBuf.byteLength > 0) return new Blob([arrBuf], { type: correctMime });
          }
        } catch { }
      }

      if (file.storageProvider === 'telegram' || file.telegramFileId || file.parts) {
        try {
          const tgBlob = await downloadTelegramFileBlob(file);
          if (tgBlob) return new Blob([tgBlob], { type: correctMime });
        } catch { }
      }
      if (file.storagePath) {
        try {
          const downloadedBlob = await downloadFileBlobFromSupabase(file.storagePath);
          if (downloadedBlob) return new Blob([downloadedBlob], { type: correctMime });
        } catch { }
      }
      return null;
    })();

    if (file.id) {
      inFlightCardFetchesRef.current.set(file.id, fetchPromise);
    }
    try {
      return await fetchPromise;
    } finally {
      if (file.id) {
        inFlightCardFetchesRef.current.delete(file.id);
      }
    }
  }, []);

  // LIFO visible-first concurrency-capped (max 6) lightweight card hydration — never mutates files state or IDB
  const ensureCardBlob = useCallback((file, isCancelled = null) => {
    if (!file) return Promise.resolve(null);
    if (file.blob instanceof Blob) return fetchCardBlobLightweight(file);

    return new Promise((resolve) => {
      const pump = () => {
        while (activeCardBlobFetchesRef.current < 6 && cardBlobQueueRef.current.length > 0) {
          const item = cardBlobQueueRef.current.pop();
          if (typeof item.isCancelled === 'function' && item.isCancelled()) {
            item.resolve(null);
            continue;
          }
          activeCardBlobFetchesRef.current += 1;
          fetchCardBlobLightweight(item.file)
            .then(item.resolve)
            .catch(() => item.resolve(null))
            .finally(() => {
              activeCardBlobFetchesRef.current = Math.max(0, activeCardBlobFetchesRef.current - 1);
              pump();
            });
        }
      };

      cardBlobQueueRef.current.push({ file, isCancelled, resolve });
      pump();
    });
  }, [fetchCardBlobLightweight]);

  /**
   * Unified download trigger for any file (in-memory, Supabase, or chunked Telegram)
   */
  const downloadFile = async (file) => {
    if (!file) return;
    try {
      let blob = file.blob;
      if (!(blob instanceof Blob)) {
        addToast(`Preparing "${file.name}" from Cloud Vault...`, 'info');
        blob = await ensureFileBlob(file);
      }
      if (!blob) {
        addToast(`Could not retrieve "${file.name}" from Cloud Vault.`, 'error');
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      addToast(`Downloaded "${file.name}"`, 'success');
      logActivity('DOWNLOAD', `Downloaded "${file.name}"`, 'success');
    } catch (err) {
      console.error('Download error:', err);
      addToast(`Download failed: ${err.message}`, 'error');
    }
  };

  // Folder Operations — precise category & placement support
  const createFolder = async (name, color = '#6366f1', options = {}) => {
    if (!user || !name.trim()) return;
    const now = new Date().toISOString();
    const validCategories = ['all', 'document', 'image', 'video', 'audio', 'code', 'archive'];
    const defaultCat = validCategories.includes(activeCategory) ? activeCategory : 'all';
    const targetCategory = options.category || defaultCat;
    const targetParentId = options.parentId !== undefined ? options.parentId : null;

    const folderRecord = {
      id: `fold-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      userId: user.id,
      parentId: targetParentId,
      category: targetCategory,
      name: name.trim(),
      color,
      starred: false,
      inTrash: false,
      createdAt: now,
      updatedAt: now
    };
    foldersRef.current = [folderRecord, ...foldersRef.current];
    setFolders(prev => [folderRecord, ...prev]);
    await dbSaveFolder(folderRecord);
    syncFolderToSupabase(folderRecord).then(ok => {
      if (!ok || recentlyDeletedIdsRef.current.has(folderRecord.id)) return;
      const latest = foldersRef.current.find(f => f.id === folderRecord.id) || folderRecord;
      const marked = { ...latest, syncedToCloud: true };
      foldersRef.current = foldersRef.current.map(f => f.id === folderRecord.id ? { ...f, syncedToCloud: true } : f);
      dbSaveFolder(marked);
      setFolders(prev => prev.map(f => f.id === folderRecord.id ? { ...f, syncedToCloud: true } : f));
    });
    addToast(`Created folder "${name.trim()}"`, 'success');
    logActivity('CREATE_FOLDER', `Created folder "${name.trim()}"`, 'success');
    return folderRecord;
  };

  const saveFile = async (fileObj) => {
    const recordWithUser = {
      ...fileObj,
      userId: fileObj.userId && fileObj.userId !== 'local' ? fileObj.userId : (user?.id || 'local')
    };
    const existingIdx = filesRef.current.findIndex(f => f.id === recordWithUser.id);
    if (existingIdx >= 0) {
      const nextRef = [...filesRef.current];
      nextRef[existingIdx] = recordWithUser;
      filesRef.current = nextRef;
    } else {
      filesRef.current = [recordWithUser, ...filesRef.current];
    }
    setFiles(prev => {
      const idx = prev.findIndex(f => f.id === recordWithUser.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = recordWithUser; return next; }
      return [recordWithUser, ...prev];
    });
    if (activePreview && activePreview.id === recordWithUser.id) {
      setActivePreview(recordWithUser);
    }
    await dbSaveFile(recordWithUser);
    syncFileToSupabase(recordWithUser).then(ok => {
      if (!ok || recentlyDeletedIdsRef.current.has(recordWithUser.id)) return;
      const latest = filesRef.current.find(f => f.id === recordWithUser.id) || recordWithUser;
      const marked = { ...latest, syncedToCloud: true };
      filesRef.current = filesRef.current.map(f => f.id === recordWithUser.id ? { ...f, syncedToCloud: true } : f);
      dbSaveFile(marked);
      setFiles(prev => prev.map(f => f.id === recordWithUser.id ? { ...f, syncedToCloud: true } : f));
    });

    // Background stream to Telegram Cloud and sync telegramFileId to Supabase so every device receives the file
    if (recordWithUser.blob instanceof Blob && isTelegramCloudEnabled()) {
      trackCloudUpload(
        uploadFileToTelegram(recordWithUser.name, recordWithUser.blob).then(async (tgResult) => {
          if (!tgResult?.fileId || recentlyDeletedIdsRef.current.has(recordWithUser.id)) return;
          const cloudPatch = {
            storageProvider: 'telegram',
            telegramFileId: tgResult.fileId,
            telegramMessageId: tgResult.messageId,
            parts: tgResult.parts || null,
            isChunked: tgResult.isChunked || false
          };
          const latest = filesRef.current.find(f => f.id === recordWithUser.id) || recordWithUser;
          const synced = { ...latest, ...cloudPatch };
          const ok = await syncFileToSupabase(synced);
          if (ok) synced.syncedToCloud = true;
          filesRef.current = filesRef.current.map(f =>
            f.id === recordWithUser.id ? { ...f, ...cloudPatch, ...(ok ? { syncedToCloud: true } : {}) } : f
          );
          await dbSaveFile(synced);
          setFiles(prev => prev.map(f =>
            f.id === recordWithUser.id ? { ...f, ...cloudPatch, ...(ok ? { syncedToCloud: true } : {}) } : f
          ));
        }),
        recordWithUser.name
      );
    }
  };

  // Replace original — keeps same file ID, streams new blob to Cloud Vault and syncs across all devices
  const replaceFile = async (originalId, newBlob, extraMeta = {}) => {
    const existing = filesRef.current.find(f => f.id === originalId);
    if (!existing) return undefined;

    const now = new Date().toISOString();
    clearThumbCacheForFile(existing).catch(() => { });
    const updated = { ...existing, ...extraMeta, blob: newBlob, size: newBlob?.size ?? existing.size, updatedAt: now };
    filesRef.current = filesRef.current.map(f => f.id === originalId ? updated : f);
    setFiles(prev => prev.map(f => f.id === originalId ? updated : f));

    if (activePreview && activePreview.id === originalId) {
      setActivePreview(updated);
    }
    await dbSaveFile(updated);
    await syncFileToSupabase(updated);

    if (newBlob instanceof Blob && isTelegramCloudEnabled()) {
      trackCloudUpload(
        uploadFileToTelegram(updated.name, newBlob).then(async (tgResult) => {
          if (!tgResult?.fileId || recentlyDeletedIdsRef.current.has(originalId)) return;
          const cloudPatch = {
            storageProvider: 'telegram',
            telegramFileId: tgResult.fileId,
            telegramMessageId: tgResult.messageId,
            parts: tgResult.parts || null,
            isChunked: tgResult.isChunked || false
          };
          const latest = filesRef.current.find(f => f.id === originalId) || updated;
          const cloudSynced = { ...latest, ...cloudPatch };
          const ok = await syncFileToSupabase(cloudSynced);
          if (ok) cloudSynced.syncedToCloud = true;
          filesRef.current = filesRef.current.map(f =>
            f.id === originalId ? { ...f, ...cloudPatch, ...(ok ? { syncedToCloud: true } : {}) } : f
          );
          await dbSaveFile(cloudSynced);
          setFiles(prev => prev.map(f =>
            f.id === originalId ? { ...f, ...cloudPatch, ...(ok ? { syncedToCloud: true } : {}) } : f
          ));
        }),
        updated.name
      );
    }
    return updated;
  };


  const toggleStar = async (id, isFolder) => {
    const now = new Date().toISOString();
    if (isFolder) {
      const existing = foldersRef.current.find(f => f.id === id);
      if (!existing) return;
      const updated = { ...existing, starred: !existing.starred, updatedAt: now };
      foldersRef.current = foldersRef.current.map(f => f.id === id ? updated : f);
      setFolders(prev => prev.map(f => f.id === id ? updated : f));
      await dbSaveFolder(updated);
      syncFolderToSupabase(updated);
    } else {
      const existing = filesRef.current.find(f => f.id === id);
      if (!existing) return;
      const updated = { ...existing, starred: !existing.starred, updatedAt: now };
      filesRef.current = filesRef.current.map(f => f.id === id ? updated : f);
      setFiles(prev => prev.map(f => f.id === id ? updated : f));
      await dbSaveFile(updated);
      syncFileToSupabase(updated);
    }
  };

  const moveToTrash = async (id, isFolder) => {
    const now = new Date().toISOString();
    if (isFolder) {
      const { folderIds, fileIds } = collectFolderSubtree([id], foldersRef.current, filesRef.current);
      const updatedFolders = foldersRef.current
        .filter(f => folderIds.has(String(f.id)))
        .map(f => ({ ...f, inTrash: true, updatedAt: now }));
      const updatedFiles = filesRef.current
        .filter(f => fileIds.has(String(f.id)))
        .map(f => ({ ...f, inTrash: true, updatedAt: now }));
      foldersRef.current = foldersRef.current.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash: true, updatedAt: now } : f);
      filesRef.current = filesRef.current.map(f => fileIds.has(String(f.id)) ? { ...f, inTrash: true, updatedAt: now } : f);
      setFolders(prev => prev.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash: true, updatedAt: now } : f));
      setFiles(prev => prev.map(f => fileIds.has(String(f.id)) ? { ...f, inTrash: true, updatedAt: now } : f));
      const safeFiles = updatedFiles.map(f => (f.size || 0) > IDB_BLOB_LIMIT ? { ...f, blob: null } : f);
      await Promise.all([
        updatedFolders.length > 0 ? saveFoldersBulk(updatedFolders) : Promise.resolve(),
        safeFiles.length > 0 ? saveFilesBulk(safeFiles) : Promise.resolve(),
        updatedFolders.length > 0 ? syncFoldersBulkToSupabase(updatedFolders) : Promise.resolve(),
        safeFiles.length > 0 ? syncFilesBulkToSupabase(safeFiles) : Promise.resolve()
      ]);
    } else {
      const existing = filesRef.current.find(f => f.id === id);
      const updated = existing ? { ...existing, inTrash: true, updatedAt: now } : null;
      filesRef.current = filesRef.current.map(f => f.id === id ? { ...f, inTrash: true, updatedAt: now } : f);
      setFiles(prev => prev.map(f => f.id === id ? { ...f, inTrash: true, updatedAt: now } : f));
      if (updated) {
        await dbSaveFile(updated);
        await syncFileToSupabase(updated);
      }
    }
    addToast('Moved item to Trash', 'info');
  };

  const restoreFromTrash = async (id, isFolder) => {
    const now = new Date().toISOString();
    if (isFolder) {
      const { folderIds, fileIds } = collectFolderSubtree([id], foldersRef.current, filesRef.current);
      const updatedFolders = foldersRef.current
        .filter(f => folderIds.has(String(f.id)))
        .map(f => ({ ...f, inTrash: false, updatedAt: now }));
      const updatedFiles = filesRef.current
        .filter(f => fileIds.has(String(f.id)))
        .map(f => ({ ...f, inTrash: false, updatedAt: now }));
      foldersRef.current = foldersRef.current.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash: false, updatedAt: now } : f);
      filesRef.current = filesRef.current.map(f => fileIds.has(String(f.id)) ? { ...f, inTrash: false, updatedAt: now } : f);
      setFolders(prev => prev.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash: false, updatedAt: now } : f));
      setFiles(prev => prev.map(f => fileIds.has(String(f.id)) ? { ...f, inTrash: false, updatedAt: now } : f));
      const safeFiles = updatedFiles.map(f => (f.size || 0) > IDB_BLOB_LIMIT ? { ...f, blob: null } : f);
      await Promise.all([
        updatedFolders.length > 0 ? saveFoldersBulk(updatedFolders) : Promise.resolve(),
        safeFiles.length > 0 ? saveFilesBulk(safeFiles) : Promise.resolve(),
        updatedFolders.length > 0 ? syncFoldersBulkToSupabase(updatedFolders) : Promise.resolve(),
        safeFiles.length > 0 ? syncFilesBulkToSupabase(safeFiles) : Promise.resolve()
      ]);
    } else {
      const existing = filesRef.current.find(f => f.id === id);
      const updated = existing ? { ...existing, inTrash: false, updatedAt: now } : null;
      filesRef.current = filesRef.current.map(f => f.id === id ? { ...f, inTrash: false, updatedAt: now } : f);
      setFiles(prev => prev.map(f => f.id === id ? { ...f, inTrash: false, updatedAt: now } : f));
      if (updated) {
        await dbSaveFile(updated);
        await syncFileToSupabase(updated);
      }
    }
    addToast('Restored item from Trash', 'success');
  };

  const deletePermanently = async (id, isFolder) => {
    if (isFolder) {
      const { folderIds, fileIds } = collectFolderSubtree([id], foldersRef.current, filesRef.current);
      const folderIdList = Array.from(folderIds);
      const fileIdList = Array.from(fileIds);
      folderIdList.forEach(fid => recentlyDeletedIdsRef.current.add(fid));
      fileIdList.forEach(fileId => recentlyDeletedIdsRef.current.add(fileId));
      foldersRef.current = foldersRef.current.filter(f => !folderIds.has(String(f.id)));
      filesRef.current = filesRef.current.filter(f => !fileIds.has(String(f.id)));
      setFolders(prev => prev.filter(f => !folderIds.has(String(f.id))));
      setFiles(prev => prev.filter(f => !fileIds.has(String(f.id))));
      const [, , cloudFoldersOk, cloudFilesOk] = await Promise.all([
        deleteFoldersBulk(folderIdList),
        deleteFilesBulk(fileIdList),
        folderIdList.length > 0 ? deleteFoldersBulkFromSupabase(folderIdList) : Promise.resolve(true),
        fileIdList.length > 0 ? deleteFilesBulkFromSupabase(fileIdList) : Promise.resolve(true)
      ]);
      if (!cloudFoldersOk || !cloudFilesOk) {
        addToast('Cloud delete failed — please retry.', 'error');
        return;
      }
    } else {
      recentlyDeletedIdsRef.current.add(id);
      filesRef.current = filesRef.current.filter(f => f.id !== id);
      setFiles(prev => prev.filter(f => f.id !== id));
      const [, cloudOk] = await Promise.all([
        dbDeleteFile(id),
        deleteFileFromSupabase(id)
      ]);
      if (!cloudOk) {
        addToast('Cloud delete failed — please retry.', 'error');
        return;
      }
    }
    addToast('Item permanently deleted', 'info');
  };

  const renameItem = async (id, isFolder, newName) => {
    if (!newName.trim()) return;
    const now = new Date().toISOString();
    const trimmed = newName.trim();
    if (isFolder) {
      const existing = foldersRef.current.find(f => f.id === id);
      if (!existing) return;
      const updated = { ...existing, name: trimmed, updatedAt: now };
      foldersRef.current = foldersRef.current.map(f => f.id === id ? updated : f);
      setFolders(prev => prev.map(f => f.id === id ? updated : f));
      await dbSaveFolder(updated);
      await syncFolderToSupabase(updated);
    } else {
      const existing = filesRef.current.find(f => f.id === id);
      if (!existing) return;
      const updated = { ...existing, name: trimmed, updatedAt: now };
      filesRef.current = filesRef.current.map(f => f.id === id ? updated : f);
      setFiles(prev => prev.map(f => f.id === id ? updated : f));
      await dbSaveFile(updated);
      await syncFileToSupabase(updated);
    }
    addToast('Item renamed', 'success');
  };

  const navigateToFolder = (folderId, folderName = 'Folder', targetCategory = null) => {
    if (targetCategory) {
      setActiveCategory(targetCategory);
    } else if (['converter', 'profile'].includes(activeCategory)) {
      setActiveCategory('all');
    }
    setSearchQuery('');
    setCurrentFolderId(folderId);

    if (!folderId) {
      setFolderPath([{ id: null, name: 'My Vault' }]);
      return;
    }

    // Reconstruct exact root-to-folder hierarchy path
    const path = [];
    let currId = folderId;
    const visited = new Set();

    while (currId && !visited.has(String(currId))) {
      visited.add(String(currId));
      const targetFold = folders.find(f => String(f.id) === String(currId));
      if (targetFold) {
        path.unshift({ id: targetFold.id, name: targetFold.name });
        currId = targetFold.parentId;
      } else {
        path.unshift({ id: folderId, name: folderName });
        break;
      }
    }

    setFolderPath([{ id: null, name: 'My Vault' }, ...path]);
  };

  const toggleSelectItem = (id) => {
    setSelectedItems(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
  };

  const selectItemsRange = useCallback((ids = []) => {
    if (!Array.isArray(ids) || ids.length === 0) return;
    setSelectedItems(prev => Array.from(new Set([...prev, ...ids])));
  }, []);

  const clearSelection = () => setSelectedItems([]);

  // SUB-SECOND BULK BATCH OPERATIONS (with full folder-tree cascade + single IDB/Supabase flush)
  const batchSetTrashState = async (targetIds = null, inTrash = true) => {
    const selected = Array.isArray(targetIds) && targetIds.length > 0 ? targetIds : [...selectedItems];
    if (selected.length === 0) return;
    const now = new Date().toISOString();
    const { folderIds, fileIds } = collectFolderSubtree(selected, foldersRef.current, filesRef.current);
    const directFileIds = new Set(selected.filter(id => filesRef.current.some(f => f.id === id)).map(String));
    const allFileIds = new Set([...fileIds, ...directFileIds]);

    const updatedFolders = foldersRef.current
      .filter(f => folderIds.has(String(f.id)))
      .map(f => ({ ...f, inTrash, updatedAt: now }));
    const updatedFiles = filesRef.current
      .filter(f => allFileIds.has(String(f.id)))
      .map(f => ({ ...f, inTrash, updatedAt: now }));

    foldersRef.current = foldersRef.current.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash, updatedAt: now } : f);
    filesRef.current = filesRef.current.map(f => allFileIds.has(String(f.id)) ? { ...f, inTrash, updatedAt: now } : f);
    setFolders(prev => prev.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash, updatedAt: now } : f));
    setFiles(prev => prev.map(f => allFileIds.has(String(f.id)) ? { ...f, inTrash, updatedAt: now } : f));
    clearSelection();

    const safeFiles = updatedFiles.map(f => (f.size || 0) > IDB_BLOB_LIMIT ? { ...f, blob: null } : f);
    await Promise.all([
      updatedFolders.length > 0 ? saveFoldersBulk(updatedFolders) : Promise.resolve(),
      safeFiles.length > 0 ? saveFilesBulk(safeFiles) : Promise.resolve(),
      updatedFolders.length > 0 ? syncFoldersBulkToSupabase(updatedFolders) : Promise.resolve(),
      safeFiles.length > 0 ? syncFilesBulkToSupabase(safeFiles) : Promise.resolve()
    ]);

    addToast(
      inTrash ? `Moved ${selected.length} item(s) to Trash` : `Restored ${selected.length} item(s) from Trash`,
      inTrash ? 'info' : 'success'
    );
  };

  const batchMoveToTrash = (targetIds = null) => batchSetTrashState(targetIds, true);
  const batchRestoreFromTrash = (targetIds = null) => batchSetTrashState(targetIds, false);

  const emptyTrash = async () => {
    const trashedFolders = (foldersRef.current || []).filter(f => f.inTrash);
    const trashedFiles = (filesRef.current || []).filter(f => f.inTrash);
    if (trashedFolders.length === 0 && trashedFiles.length === 0) return;

    const { folderIds, fileIds } = collectFolderSubtree(
      trashedFolders.map(f => f.id),
      foldersRef.current,
      filesRef.current
    );
    const allFileIds = new Set([...fileIds, ...trashedFiles.map(f => String(f.id))]);
    const folderIdList = Array.from(folderIds);
    const fileIdList = Array.from(allFileIds);

    const nonTrashedSubFolders = (foldersRef.current || [])
      .filter(fd => folderIds.has(String(fd.id)) && !fd.inTrash)
      .map(fd => fd.id);
    const nonTrashedSubFiles = (filesRef.current || [])
      .filter(f => allFileIds.has(String(f.id)) && !f.inTrash)
      .map(f => f.id);

    folderIdList.forEach(id => recentlyDeletedIdsRef.current.add(id));
    fileIdList.forEach(id => recentlyDeletedIdsRef.current.add(id));

    foldersRef.current = foldersRef.current.filter(f => !folderIds.has(String(f.id)));
    filesRef.current = filesRef.current.filter(f => !allFileIds.has(String(f.id)));
    setFolders(prev => prev.filter(f => !folderIds.has(String(f.id))));
    setFiles(prev => prev.filter(f => !allFileIds.has(String(f.id))));
    clearSelection();

    if (currentFolderId && folderIds.has(String(currentFolderId))) {
      setCurrentFolderId(null);
      setFolderPath([{ id: null, name: 'My Vault' }]);
    }

    const [, , cloudTrashOk, extraFoldersOk, extraFilesOk] = await Promise.all([
      deleteFoldersBulk(folderIdList),
      deleteFilesBulk(fileIdList),
      user?.id ? emptyTrashInSupabase(user.id) : Promise.resolve(true),
      nonTrashedSubFolders.length > 0 ? deleteFoldersBulkFromSupabase(nonTrashedSubFolders) : Promise.resolve(true),
      nonTrashedSubFiles.length > 0 ? deleteFilesBulkFromSupabase(nonTrashedSubFiles) : Promise.resolve(true)
    ]);

    if (!cloudTrashOk || !extraFoldersOk || !extraFilesOk) {
      addToast('Could not permanently empty all Trash items in cloud — please retry.', 'error');
      reloadVault();
      return;
    }

    addToast(`Permanently deleted ${folderIdList.length + fileIdList.length} item(s) from Trash`, 'success');
  };

  const batchDeletePermanently = async (targetIds = null) => {
    const selected = Array.isArray(targetIds) && targetIds.length > 0 ? targetIds : [...selectedItems];
    if (selected.length === 0) return;

    const allTrashedFolders = (foldersRef.current || []).filter(f => f.inTrash);
    const allTrashedFiles = (filesRef.current || []).filter(f => f.inTrash);

    const { folderIds, fileIds } = collectFolderSubtree(selected, foldersRef.current, filesRef.current);
    const directFileIds = new Set(selected.filter(id => filesRef.current.some(f => f.id === id)).map(String));
    const allFileIds = new Set([...fileIds, ...directFileIds]);

    const coversAllTrash =
      (allTrashedFolders.length > 0 || allTrashedFiles.length > 0) &&
      allTrashedFolders.every(f => folderIds.has(String(f.id))) &&
      allTrashedFiles.every(f => allFileIds.has(String(f.id))) &&
      Array.from(folderIds).every(id => foldersRef.current.find(f => String(f.id) === id)?.inTrash) &&
      Array.from(allFileIds).every(id => filesRef.current.find(f => String(f.id) === id)?.inTrash);

    if (coversAllTrash) {
      await emptyTrash();
      return;
    }

    folderIds.forEach(id => recentlyDeletedIdsRef.current.add(id));
    allFileIds.forEach(id => recentlyDeletedIdsRef.current.add(id));

    foldersRef.current = foldersRef.current.filter(f => !folderIds.has(String(f.id)));
    filesRef.current = filesRef.current.filter(f => !allFileIds.has(String(f.id)));
    setFolders(prev => prev.filter(f => !folderIds.has(String(f.id))));
    setFiles(prev => prev.filter(f => !allFileIds.has(String(f.id))));
    clearSelection();

    const folderIdList = Array.from(folderIds);
    const fileIdList = Array.from(allFileIds);

    const [, , cloudFoldersOk, cloudFilesOk] = await Promise.all([
      deleteFoldersBulk(folderIdList),
      deleteFilesBulk(fileIdList),
      folderIdList.length > 0 ? deleteFoldersBulkFromSupabase(folderIdList) : Promise.resolve(true),
      fileIdList.length > 0 ? deleteFilesBulkFromSupabase(fileIdList) : Promise.resolve(true)
    ]);

    if (!cloudFoldersOk || !cloudFilesOk) {
      addToast('Could not permanently delete all items in cloud — please retry.', 'error');
      return;
    }

    addToast(`Permanently deleted ${selected.length} item(s)`, 'info');
  };

  // ZIP Selected Files Engine & Full Recursive Folder Transfer/Export Helpers
  const sanitizeFsSegment = (name, fallback = 'item') => {
    const cleaned = String(name || '')
      .replace(/[<>:"/\\|?*]/g, '_')
      .split('')
      .map(ch => (ch.charCodeAt(0) < 32 ? '_' : ch))
      .join('')
      .replace(/[. ]+$/g, '')
      .trim();
    if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
    return cleaned.slice(0, 180);
  };

  const getUniqueChildName = (usedSet, rawName, isFolder = false) => {
    const baseSafe = sanitizeFsSegment(rawName, isFolder ? 'Folder' : 'file');
    let candidate = baseSafe;
    if (!usedSet.has(candidate.toLowerCase())) {
      usedSet.add(candidate.toLowerCase());
      return candidate;
    }
    const dotIdx = !isFolder ? baseSafe.lastIndexOf('.') : -1;
    const stem = dotIdx > 0 ? baseSafe.slice(0, dotIdx) : baseSafe;
    const ext = dotIdx > 0 ? baseSafe.slice(dotIdx) : '';
    let counter = 2;
    while (usedSet.has(`${stem} (${counter})${ext}`.toLowerCase())) {
      counter++;
    }
    candidate = `${stem} (${counter})${ext}`;
    usedSet.add(candidate.toLowerCase());
    return candidate;
  };

  const collectTreeForItemIds = (itemIds, { includeTrashed = false } = {}) => {
    const idSet = new Set((Array.isArray(itemIds) ? itemIds : []).filter(Boolean).map(String));
    const allFolders = (foldersRef.current || []).filter(fd => fd && (includeTrashed || !fd.inTrash));
    const allFiles = (filesRef.current || []).filter(f => f && (includeTrashed || !f.inTrash));

    const matchedFolders = allFolders.filter(fd => idSet.has(String(fd.id)));
    const selectedFolderIds = new Set(matchedFolders.map(fd => String(fd.id)));

    const isDescendantOfSelected = (folderId) => {
      let cur = folderId ? String(folderId) : null;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (selectedFolderIds.has(cur)) return true;
        const parentFold = allFolders.find(x => String(x.id) === cur);
        cur = parentFold?.parentId ? String(parentFold.parentId) : null;
      }
      return false;
    };

    const rootFolders = matchedFolders.filter(fd => !fd.parentId || !isDescendantOfSelected(fd.parentId));
    const rootFiles = allFiles.filter(f => idSet.has(String(f.id)) && (!f.folderId || !isDescendantOfSelected(f.folderId)));

    const entries = [];
    const folderPaths = [];
    const usedRootNames = new Set();
    let totalBytes = 0;

    const walkFolder = (folderObj, prefixParts, visited) => {
      const fid = String(folderObj.id);
      if (visited.has(fid)) return;
      visited.add(fid);

      const relDir = prefixParts.join('/');
      if (relDir) folderPaths.push(relDir);

      const usedChildNames = new Set();
      const childFolders = allFolders.filter(fd => String(fd.parentId || '') === fid);
      const childFiles = allFiles.filter(f => String(f.folderId || '') === fid);

      for (const cf of childFiles) {
        const uniqName = getUniqueChildName(usedChildNames, cf.name, false);
        entries.push({ file: cf, relativePath: prefixParts.length > 0 ? `${prefixParts.join('/')}/${uniqName}` : uniqName });
        totalBytes += Number(cf.size || 0);
      }

      for (const sub of childFolders) {
        const uniqDir = getUniqueChildName(usedChildNames, sub.name, true);
        walkFolder(sub, [...prefixParts, uniqDir], visited);
      }
    };

    const visited = new Set();
    for (const rf of rootFolders) {
      const uniqRootDir = getUniqueChildName(usedRootNames, rf.name, true);
      walkFolder(rf, [uniqRootDir], visited);
    }

    for (const fileObj of rootFiles) {
      const uniqName = getUniqueChildName(usedRootNames, fileObj.name, false);
      entries.push({ file: fileObj, relativePath: uniqName });
      totalBytes += Number(fileObj.size || 0);
    }

    const rootLabel = rootFolders.length === 1 && rootFiles.length === 0
      ? sanitizeFsSegment(rootFolders[0].name, 'Folder')
      : rootFiles.length === 1 && rootFolders.length === 0
        ? sanitizeFsSegment(rootFiles[0].name.replace(/\.[^.]+$/, ''), 'File')
        : 'StorageBank_Files';

    return { entries, folderPaths, rootLabel, totalBytes, rootFolders, rootFiles };
  };

  const downloadItemsAsZip = async (itemIds, customZipName = null) => {
    const { entries, folderPaths, rootLabel, totalBytes } = collectTreeForItemIds(itemIds);
    if (entries.length === 0 && folderPaths.length === 0) {
      addToast('No files or folders found to download.', 'warning');
      return;
    }

    const zipName = sanitizeFsSegment(customZipName || `${rootLabel}.zip`, 'StorageBank_Folder.zip');
    addToast(`Preparing "${zipName}" (${entries.length} file${entries.length === 1 ? '' : 's'})...`, 'info');

    const startedAt = Date.now();
    let completedCount = 0;
    let loadedBytes = 0;
    let failedCount = 0;

    setUploadProgress({
      active: true,
      phase: 'downloading',
      label: `Downloading ${rootLabel}`,
      completedLabel: `Downloaded ${zipName}`,
      fileName: entries[0]?.file?.name || zipName,
      chunkLabel: '',
      fileIndex: 0,
      completedFiles: 0,
      failedCount: 0,
      totalFiles: entries.length,
      loadedBytes: 0,
      totalBytes,
      percentage: 4,
      speedBytesPerSec: 0,
      etaSeconds: null,
      rateLimitSeconds: 0,
      statusNote: `Fetching ${entries.length} file(s) across ${folderPaths.length} folder(s)...`
    });

    try {
      const JSZipModule = (await import('jszip')).default;
      const zip = new JSZipModule();
      for (const relDir of folderPaths) {
        zip.folder(relDir);
      }

      const STORE_EXT_RE = /\.(jpg|jpeg|png|webp|gif|mp4|mkv|webm|mov|avi|mp3|aac|flac|ogg|zip|rar|7z|gz|bz2|xz|pdf|apk|exe|msi|iso|docx|xlsx|pptx|vdi|vhdx)$/i;
      let nextIdx = 0;
      let addedCount = 0;
      const workerCount = Math.min(4, Math.max(1, entries.length));

      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIdx < entries.length) {
          const i = nextIdx++;
          const { file, relativePath } = entries[i];
          try {
            const hydratedBlob = file.blob instanceof Blob ? file.blob : await ensureFileBlob(file);
            if (hydratedBlob instanceof Blob) {
              const useStore = STORE_EXT_RE.test(file.name || '');
              zip.file(relativePath, hydratedBlob, {
                compression: useStore ? 'STORE' : 'DEFLATE',
                compressionOptions: useStore ? undefined : { level: 3 }
              });
              addedCount++;
            } else {
              failedCount++;
            }
          } catch {
            failedCount++;
          } finally {
            completedCount++;
            loadedBytes += Number(file.size || 0);
            const elapsedSec = Math.max(0.25, (Date.now() - startedAt) / 1000);
            const speed = Math.round(loadedBytes / elapsedSec);
            const remBytes = Math.max(0, totalBytes - loadedBytes);
            const etaSec = speed > 0 ? Math.ceil(remBytes / speed) : null;
            const pct = totalBytes > 0
              ? Math.min(92, Math.round((loadedBytes / totalBytes) * 90))
              : Math.min(92, Math.round((completedCount / Math.max(1, entries.length)) * 90));
            setUploadProgress(prev => ({
              ...prev,
              active: true,
              phase: 'downloading',
              fileName: file.name,
              fileIndex: completedCount,
              completedFiles: completedCount,
              failedCount,
              loadedBytes,
              percentage: Math.max(4, pct),
              speedBytesPerSec: speed,
              etaSeconds: etaSec
            }));
          }
        }
      });

      await Promise.all(workers);

      if (addedCount === 0 && folderPaths.length === 0) {
        setUploadProgress(prev => ({ ...prev, active: false, phase: 'done', statusNote: 'No files could be downloaded.' }));
        addToast('Could not retrieve file contents from Cloud Vault.', 'error');
        return;
      }

      setUploadProgress(prev => ({
        ...prev,
        active: true,
        phase: 'downloading',
        percentage: 95,
        statusNote: 'Packaging .ZIP archive...'
      }));

      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = zipName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);

      setUploadProgress(prev => ({
        ...prev,
        active: false,
        phase: 'downloading',
        completedLabel: `Downloaded ${zipName}`,
        percentage: 100,
        failedCount,
        statusNote: `${addedCount} file(s) packaged into "${zipName}".`
      }));

      addToast(`Downloaded "${zipName}" (${addedCount} file${addedCount === 1 ? '' : 's'})`, failedCount > 0 ? 'warning' : 'success');
      logActivity('DOWNLOAD', `Downloaded folder archive "${zipName}" (${addedCount} files)`, 'success');
    } catch (err) {
      console.error('Folder zip download error:', err);
      setUploadProgress(prev => ({ ...prev, active: false }));
      addToast(`Folder download failed: ${err?.message || 'Unknown error'}`, 'error');
    }
  };

  const downloadFolderAsZip = async (folder) => {
    if (!folder?.id) return;
    await downloadItemsAsZip([folder.id], `${sanitizeFsSegment(folder.name, 'Folder')}.zip`);
  };

  const exportItemsToWindowsFolder = async (itemIds, { moveAfter = false } = {}) => {
    if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') {
      if (!moveAfter) {
        addToast('Direct folder write requires Chrome or Edge — downloading as .ZIP instead.', 'info');
        return await downloadItemsAsZip(itemIds);
      }
      addToast('Direct Move to Windows Folder requires Chrome or Edge. Use Download (.ZIP) instead.', 'warning');
      return;
    }

    let rootDirHandle;
    try {
      // Must be the very first await inside click/key handler to preserve user gesture!
      rootDirHandle = await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'downloads' });
    } catch (pickErr) {
      if (pickErr?.name === 'AbortError' || pickErr?.name === 'NotAllowedError') return;
      addToast(`Could not open Windows folder picker: ${pickErr?.message || pickErr}`, 'error');
      return;
    }

    const { entries, folderPaths, rootLabel, totalBytes, rootFolders, rootFiles } = collectTreeForItemIds(itemIds);
    if (entries.length === 0 && folderPaths.length === 0) {
      addToast('Nothing selected to save to Windows.', 'warning');
      return;
    }

    const dirHandleCache = new Map([['', rootDirHandle]]);
    const ensureRelDirHandle = async (relDir) => {
      if (!relDir) return rootDirHandle;
      if (dirHandleCache.has(relDir)) return dirHandleCache.get(relDir);
      const parts = relDir.split('/').filter(Boolean);
      let curr = rootDirHandle;
      let built = '';
      for (const seg of parts) {
        built = built ? `${built}/${seg}` : seg;
        if (dirHandleCache.has(built)) {
          curr = dirHandleCache.get(built);
        } else {
          curr = await curr.getDirectoryHandle(seg, { create: true });
          dirHandleCache.set(built, curr);
        }
      }
      return curr;
    };

    const startedAt = Date.now();
    let completedCount = 0;
    let writtenCount = 0;
    let failedCount = 0;
    let loadedBytes = 0;

    setUploadProgress({
      active: true,
      phase: 'exporting',
      label: moveAfter ? `Moving ${rootLabel} to PC` : `Saving ${rootLabel} to PC`,
      completedLabel: moveAfter ? `Moved ${rootLabel} to Windows` : `Saved ${rootLabel} to Windows`,
      fileName: entries[0]?.file?.name || rootLabel,
      chunkLabel: '',
      fileIndex: 0,
      completedFiles: 0,
      failedCount: 0,
      totalFiles: entries.length,
      loadedBytes: 0,
      totalBytes,
      percentage: 4,
      speedBytesPerSec: 0,
      etaSeconds: null,
      rateLimitSeconds: 0,
      statusNote: `Writing directly to "${rootDirHandle.name}"...`
    });

    try {
      for (const relDir of folderPaths) {
        await ensureRelDirHandle(relDir);
      }

      let nextIdx = 0;
      const workerCount = Math.min(4, Math.max(1, entries.length));
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIdx < entries.length) {
          const i = nextIdx++;
          const { file, relativePath } = entries[i];
          try {
            const slashIdx = relativePath.lastIndexOf('/');
            const parentRel = slashIdx > 0 ? relativePath.slice(0, slashIdx) : '';
            const baseName = slashIdx > 0 ? relativePath.slice(slashIdx + 1) : relativePath;
            const parentHandle = await ensureRelDirHandle(parentRel);

            const hydratedBlob = file.blob instanceof Blob ? file.blob : await ensureFileBlob(file);
            if (!(hydratedBlob instanceof Blob)) {
              failedCount++;
            } else {
              const fileHandle = await parentHandle.getFileHandle(baseName, { create: true });
              const writable = await fileHandle.createWritable();
              if (typeof hydratedBlob.stream === 'function') {
                await hydratedBlob.stream().pipeTo(writable);
              } else {
                await writable.write(hydratedBlob);
                await writable.close();
              }
              writtenCount++;
            }
          } catch {
            failedCount++;
          } finally {
            completedCount++;
            loadedBytes += Number(file.size || 0);
            const elapsedSec = Math.max(0.25, (Date.now() - startedAt) / 1000);
            const speed = Math.round(loadedBytes / elapsedSec);
            const etaSec = speed > 0 ? Math.ceil(Math.max(0, totalBytes - loadedBytes) / speed) : null;
            const pct = totalBytes > 0
              ? Math.min(98, Math.round((loadedBytes / totalBytes) * 98))
              : Math.min(98, Math.round((completedCount / Math.max(1, entries.length)) * 98));
            setUploadProgress(prev => ({
              ...prev,
              active: true,
              phase: 'exporting',
              fileName: file.name,
              fileIndex: completedCount,
              completedFiles: completedCount,
              failedCount,
              loadedBytes,
              percentage: Math.max(4, pct),
              speedBytesPerSec: speed,
              etaSeconds: etaSec
            }));
          }
        }
      });

      await Promise.all(workers);

      if (moveAfter && failedCount === 0 && writtenCount === entries.length) {
        const idsToTrash = [...rootFolders.map(f => f.id), ...rootFiles.map(f => f.id)];
        if (idsToTrash.length > 0) {
          await batchMoveToTrash(idsToTrash);
        }
      }

      setUploadProgress(prev => ({
        ...prev,
        active: false,
        phase: 'exporting',
        completedLabel: moveAfter ? `Moved ${rootLabel} to Windows` : `Saved ${rootLabel} to Windows`,
        percentage: 100,
        failedCount,
        statusNote: `${writtenCount} file(s) ${moveAfter && failedCount === 0 ? 'moved' : 'saved'} to "${rootDirHandle.name}".`
      }));

      if (failedCount > 0) {
        addToast(`Saved ${writtenCount} file(s), ${failedCount} failed (kept originals in vault).`, 'warning');
      } else {
        addToast(
          moveAfter
            ? `Moved "${rootLabel}" (${writtenCount} file${writtenCount === 1 ? '' : 's'}) to Windows folder "${rootDirHandle.name}"!`
            : `Saved "${rootLabel}" (${writtenCount} file${writtenCount === 1 ? '' : 's'}) to Windows folder "${rootDirHandle.name}"!`,
          'success'
        );
        logActivity('DOWNLOAD', `${moveAfter ? 'Moved' : 'Saved'} "${rootLabel}" (${writtenCount} files) to Windows folder`, 'success');
      }
    } catch (err) {
      console.error('Save to Windows error:', err);
      setUploadProgress(prev => ({ ...prev, active: false }));
      addToast(`Windows export failed: ${err?.message || 'Unknown error'}`, 'error');
    }
  };

  const copyItemsToWindowsClipboard = async (itemIds, { cut = false } = {}) => {
    const { entries, folderPaths, rootLabel, totalBytes } = collectTreeForItemIds(itemIds);
    if (entries.length === 0 && folderPaths.length === 0) {
      addToast('Select a file or folder first.', 'warning');
      return;
    }

    const allBridgeFetchable = entries.every(({ file }) => (
      (file.size || 0) === 0 ||
      Boolean(file.telegramFileId) ||
      (Array.isArray(file.parts) && file.parts.length > 0) ||
      Boolean(file.storagePath)
    ));

    // Check synchronously before any await so fallback to showDirectoryPicker() preserves user gesture
    if (!bridgeConnectedRef.current || !allBridgeFetchable) {
      return await exportItemsToWindowsFolder(itemIds, { moveAfter: cut });
    }

    setUploadProgress({
      active: true,
      phase: 'exporting',
      label: cut ? `Cutting ${rootLabel} to Clipboard` : `Copying ${rootLabel} to Clipboard`,
      completedLabel: `Copied ${rootLabel} to Windows`,
      fileName: rootLabel,
      chunkLabel: '',
      fileIndex: 0,
      completedFiles: 0,
      failedCount: 0,
      totalFiles: entries.length,
      loadedBytes: 0,
      totalBytes,
      percentage: 25,
      speedBytesPerSec: 0,
      etaSeconds: null,
      rateLimitSeconds: 0,
      statusNote: `Staging ${entries.length} file(s) for Windows Ctrl+V...`
    });

    try {
      const payload = {
        cut: Boolean(cut),
        folders: folderPaths,
        files: entries.map(({ file, relativePath }) => ({
          id: file.id,
          name: file.name,
          relativePath,
          size: file.size || 0,
          telegramFileId: file.telegramFileId || null,
          parts: Array.isArray(file.parts) ? file.parts : null,
          isChunked: Boolean(file.isChunked),
          packOffset: Number.isFinite(file.packOffset) ? file.packOffset : null,
          packLength: Number.isFinite(file.packLength) ? file.packLength : null,
          storagePath: file.storagePath || null
        }))
      };

      const res = await fetch('http://127.0.0.1:8080/api/copy-to-windows-clipboard', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `Bridge HTTP ${res.status}`);
      }

      setUploadProgress(prev => ({
        ...prev,
        active: false,
        phase: 'exporting',
        completedLabel: 'Copied to Windows Clipboard',
        percentage: 100,
        statusNote: `Ready to paste in Windows Explorer (Ctrl+V).`
      }));

      addToast(`Copied "${rootLabel}" to Windows Clipboard — press Ctrl+V in any Windows folder!`, 'success');
      logActivity('DOWNLOAD', `Copied "${rootLabel}" (${data.fileCount || entries.length} files) to Windows Clipboard`, 'success');
    } catch (err) {
      setUploadProgress(prev => ({ ...prev, active: false }));
      addToast(`Clipboard copy failed (${err?.message || 'bridge error'}). Choose a Windows folder directly instead.`, 'warning');
    }
  };

  const getFileDragDownloadInfo = useCallback((file) => {
    if (!file || file.inTrash) return null;
    const mime = (file.type && !file.type.includes(':') ? file.type : '') || 'application/octet-stream';
    const safeName = sanitizeFsSegment(file.name || 'file', 'file').replace(/:/g, '_');

    if (file.blob instanceof Blob) {
      const cacheKey = `${file.id}:${file.size || file.blob.size || 0}:${safeName}`;
      let objUrl = dragObjectUrlCacheRef.current.get(cacheKey);
      if (!objUrl) {
        if (dragObjectUrlCacheRef.current.size >= 40) {
          const oldestKey = dragObjectUrlCacheRef.current.keys().next().value;
          const oldestUrl = dragObjectUrlCacheRef.current.get(oldestKey);
          dragObjectUrlCacheRef.current.delete(oldestKey);
          try { if (oldestUrl) URL.revokeObjectURL(oldestUrl); } catch { }
        }
        objUrl = URL.createObjectURL(file.blob);
        dragObjectUrlCacheRef.current.set(cacheKey, objUrl);
      }
      return { mime, name: safeName, url: objUrl };
    }

    if (bridgeConnectedRef.current) {
      const qs = new URLSearchParams();
      if (file.id) qs.set('id', String(file.id));
      qs.set('name', safeName);
      if (file.telegramFileId) qs.set('tg', String(file.telegramFileId));
      if (Number.isFinite(file.packOffset)) qs.set('off', String(file.packOffset));
      if (Number.isFinite(file.packLength)) qs.set('len', String(file.packLength));
      if (file.storagePath) qs.set('sp', String(file.storagePath));
      if (Array.isArray(file.parts) && file.parts.length > 0 && file.parts.length <= 16) {
        qs.set('parts', JSON.stringify(file.parts.map(p => ({ partIndex: p.partIndex, fileId: p.fileId, size: p.size }))));
      }
      return { mime, name: safeName, url: `http://127.0.0.1:8080/api/direct-download?${qs.toString()}` };
    }

    if (file.telegramFileId && !file.isChunked && !Number.isFinite(file.packOffset) && typeof window !== 'undefined') {
      return {
        mime,
        name: safeName,
        url: `${window.location.origin}/api/telegram-file?fileId=${encodeURIComponent(file.telegramFileId)}&name=${encodeURIComponent(safeName)}&download=1`
      };
    }

    return null;
  }, []);

  // ZIP Selected Files Engine (Hydrates full selected folders & files into a Vault .ZIP archive)
  const zipSelectedFiles = async (customZipName = null) => {
    const selected = selectedItems.length > 0 ? selectedItems : displayedFiles.map(f => f.id);
    const { entries, folderPaths } = collectTreeForItemIds(selected);

    if (entries.length === 0 && folderPaths.length === 0) {
      addToast('No valid files or folders selected to zip.', 'warning');
      return;
    }

    addToast(`Preparing & compressing ${entries.length} file(s) into ZIP archive...`, 'info');
    try {
      const JSZipModule = (await import('jszip')).default;
      const zip = new JSZipModule();
      for (const relDir of folderPaths) {
        zip.folder(relDir);
      }

      let addedCount = 0;
      for (const { file: f, relativePath } of entries) {
        const hydratedBlob = f.blob instanceof Blob ? f.blob : await ensureFileBlob(f);
        if (hydratedBlob instanceof Blob) {
          zip.file(relativePath, hydratedBlob);
          addedCount++;
        }
      }

      if (addedCount === 0 && folderPaths.length === 0) {
        addToast('Could not retrieve file contents from Cloud Vault for ZIP.', 'error');
        return;
      }

      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const zipFileName = customZipName || `Vault_Archive_${Date.now()}.zip`;

      const newZipRecord = {
        id: `file-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        userId: user.id,
        folderId: currentFolderId,
        name: zipFileName,
        type: 'application/zip',
        category: 'archive',
        size: zipBlob.size,
        blob: zipBlob,
        starred: false,
        inTrash: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        tags: ['archive', 'zip']
      };

      await saveFile(newZipRecord);
      clearSelection();
      addToast(`Created ZIP Archive "${zipFileName}" (${addedCount} file${addedCount === 1 ? '' : 's'})`, 'success');
    } catch (err) {
      console.error(err);
      addToast('Failed to create ZIP archive.', 'error');
    }
  };

  const executeZipExtraction = async ({
    fileRecord,
    archiveBlob,
    password = '',
    extractLocation = 'subfolder',
    conflictMode = 'replace'
  }) => {
    try {
      const extractedResult = await extractZipArchiveEntries(archiveBlob, password);
      const createdFolderMap = new Map();
      const existingFoldersSnapshot = [...(foldersRef.current || [])];
      const baseParentId = fileRecord.folderId ?? currentFolderId ?? null;
      const subfolderName = (fileRecord.name || 'Archive').replace(/\.(zip|jar|epub)$/i, '') || 'Extracted Archive';

      let extractRootId = baseParentId;
      if (extractLocation === 'subfolder') {
        extractRootId = await ensureRelativeFolderPath(
          [subfolderName],
          baseParentId,
          createdFolderMap,
          existingFoldersSnapshot
        );
      }

      const nowIso = new Date().toISOString();
      const existingByKey = new Map();
      for (const f of filesRef.current) {
        if (!f || f.inTrash) continue;
        const fk = `${f.folderId && f.folderId !== 'null' ? String(f.folderId) : '__ROOT__'}::${String(f.name || '').toLowerCase()}`;
        if (!existingByKey.has(fk)) existingByKey.set(fk, f);
      }

      const recordsById = new Map();
      let replacedCount = 0;
      let skippedCount = 0;
      let idx = 0;

      for (const entry of extractedResult.entries) {
        const cleanEntryPath = String(entry.rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanEntryPath || cleanEntryPath.startsWith('__MACOSX/')) continue;
        const parts = cleanEntryPath.split('/').filter(Boolean);
        const leafName = parts.pop();
        if (!leafName) continue;

        const targetFolderForEntry = parts.length > 0
          ? await ensureRelativeFolderPath(parts, extractRootId, createdFolderMap, existingFoldersSnapshot)
          : extractRootId;

        const resolvedMime = inferMimeType(leafName, entry.blob?.type);
        const typedBlob = new Blob([entry.blob], { type: resolvedMime });
        const category = getCategoryFromMime(resolvedMime, leafName);
        const dedupeKey = `${targetFolderForEntry ? String(targetFolderForEntry) : '__ROOT__'}::${leafName.toLowerCase()}`;
        const existingMatch = existingByKey.get(dedupeKey);

        if (existingMatch) {
          if (conflictMode === 'skip') {
            skippedCount++;
            continue;
          }
          const updatedRecord = {
            ...existingMatch,
            folderId: targetFolderForEntry,
            name: leafName,
            type: resolvedMime,
            category,
            size: typedBlob.size,
            blob: typedBlob,
            storageProvider: null,
            telegramFileId: null,
            telegramMessageId: null,
            parts: null,
            isChunked: false,
            storagePath: null,
            inTrash: false,
            updatedAt: nowIso,
            tags: ['unzipped']
          };
          existingByKey.set(dedupeKey, updatedRecord);
          recordsById.set(updatedRecord.id, updatedRecord);
          replacedCount++;
          continue;
        }

        const newRecord = {
          id: `file-${Date.now()}-${idx++}-${Math.random().toString(36).slice(2, 8)}`,
          userId: user.id,
          folderId: targetFolderForEntry,
          name: leafName,
          type: resolvedMime,
          category,
          size: typedBlob.size,
          blob: typedBlob,
          starred: false,
          inTrash: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          tags: ['unzipped']
        };
        existingByKey.set(dedupeKey, newRecord);
        recordsById.set(newRecord.id, newRecord);
      }

      const finalExtracted = Array.from(recordsById.values());
      if (finalExtracted.length > 0) {
        const upsertedMap = new Map(filesRef.current.map(f => [f.id, f]));
        for (const rec of finalExtracted) upsertedMap.set(rec.id, rec);
        const nextFiles = Array.from(upsertedMap.values());
        filesRef.current = nextFiles;
        setFiles(nextFiles);

        await saveFilesBulk(
          finalExtracted.map(r => (r.size || 0) > IDB_BLOB_LIMIT ? { ...r, blob: null } : r)
        );
        syncFileBatchToCloud(finalExtracted);
      }

      setZipExtractPrompt(null);
      const summaryParts = [];
      if (replacedCount > 0) summaryParts.push(`${replacedCount} updated`);
      if (skippedCount > 0) summaryParts.push(`${skippedCount} skipped`);
      const extraInfo = summaryParts.length > 0 ? ` (${summaryParts.join(', ')})` : '';
      const destLabel = extractLocation === 'subfolder' ? ` into "/${subfolderName}"` : '';
      addToast(`Extracted ${finalExtracted.length} file(s)${destLabel}${extraInfo}`, 'success');
    } catch (err) {
      if (err?.code === 'ZIP_WRONG_PASSWORD' || err?.code === 'ZIP_PASSWORD_REQUIRED') {
        setZipExtractPrompt(prev => prev ? { ...prev, errorMessage: err.message } : null);
        return;
      }
      console.error(err);
      setZipExtractPrompt(null);
      addToast(err?.message || 'Failed to unzip archive file.', 'error');
    }
  };

  // UNZIP Archive File Engine (Supports password-protected ZIPs + zero-duplicate atomic extraction)
  const unzipFile = async (zipFileRecord) => {
    if (!zipFileRecord) {
      addToast('Invalid ZIP file.', 'error');
      return;
    }

    try {
      addToast(`Inspecting "${zipFileRecord.name}"...`, 'info');
      const archiveBlob = zipFileRecord.blob instanceof Blob
        ? zipFileRecord.blob
        : await ensureFileBlob(zipFileRecord);
      if (!(archiveBlob instanceof Blob)) {
        addToast('Could not fetch ZIP archive from Cloud Vault.', 'error');
        return;
      }
      if (!(await hasZipMagicBytes(archiveBlob))) {
        addToast('This file is not a valid ZIP archive.', 'warning');
        return;
      }

      const zipSummary = await parseZipArchiveBlob(archiveBlob);
      if (zipSummary.invalidZip) {
        addToast('This file is not a valid ZIP archive.', 'warning');
        return;
      }

      const baseParentId = zipFileRecord.folderId ?? currentFolderId ?? null;
      const subfolderName = (zipFileRecord.name || 'Archive').replace(/\.(zip|jar|epub)$/i, '') || 'Extracted Archive';
      const existingSubfolder = foldersRef.current.find(fd => {
        if (!fd || fd.inTrash) return false;
        const p = fd.parentId && fd.parentId !== 'null' ? String(fd.parentId) : null;
        return p === (baseParentId ? String(baseParentId) : null) && fd.name.toLowerCase() === subfolderName.toLowerCase();
      });

      let conflictCount = 0;
      if (existingSubfolder) {
        const subPrefix = filesRef.current.filter(
          f => !f.inTrash && String(f.folderId || '') === String(existingSubfolder.id)
        );
        const topLevelNames = new Set(
          zipSummary.entries
            .filter(e => !e.dir)
            .map(e => String(e.path || '').replace(/\\/g, '/').replace(/^\/+/, '').split('/')[0]?.toLowerCase())
            .filter(Boolean)
        );
        conflictCount = subPrefix.filter(f => topLevelNames.has(f.name.toLowerCase())).length;
      }

      if (zipSummary.isEncrypted || conflictCount > 0 || existingSubfolder) {
        setZipExtractPrompt({
          fileRecord: zipFileRecord,
          archiveBlob,
          zipSummary,
          subfolderName,
          conflictCount: conflictCount || (existingSubfolder ? 1 : 0),
          defaultLocation: 'subfolder',
          defaultConflictMode: 'replace',
          errorMessage: ''
        });
        return;
      }

      await executeZipExtraction({
        fileRecord: zipFileRecord,
        archiveBlob,
        password: '',
        extractLocation: 'subfolder',
        conflictMode: 'replace'
      });
    } catch (err) {
      console.error(err);
      addToast('Failed to unzip archive file.', 'error');
    }
  };

  const confirmZipExtract = async ({ password, extractLocation, conflictMode }) => {
    if (!zipExtractPrompt) return;
    await executeZipExtraction({
      fileRecord: zipExtractPrompt.fileRecord,
      archiveBlob: zipExtractPrompt.archiveBlob,
      password: password || '',
      extractLocation: extractLocation || 'subfolder',
      conflictMode: conflictMode || 'replace'
    });
  };

  // Move Selected Items to Target Folder
  const moveItemsToFolder = async (itemIds, targetFolderId) => {
    const rawIds = Array.isArray(itemIds) ? itemIds : [itemIds];
    const target = targetFolderId ?? null;
    const targetKey = target !== null ? String(target) : null;
    let blockedSelf = false;

    const filteredIds = rawIds.filter((id) => {
      if (targetKey !== null && String(id) === targetKey) {
        blockedSelf = true;
        return false;
      }

      const folderItem = foldersRef.current.find(fd => String(fd.id) === String(id));
      if (folderItem) {
        if (targetKey !== null && collectFolderSubtree([id], foldersRef.current, []).folderIds.has(targetKey)) {
          blockedSelf = true;
          return false;
        }
        const curParent = folderItem.parentId ?? null;
        const curParentKey = curParent !== null && curParent !== '' && curParent !== 'null' ? String(curParent) : null;
        if (curParentKey === targetKey) return false;
        return true;
      }

      const fileItem = filesRef.current.find(f => String(f.id) === String(id));
      if (fileItem) {
        const curFolder = fileItem.folderId ?? null;
        const curFolderKey = curFolder !== null && curFolder !== '' && curFolder !== 'null' ? String(curFolder) : null;
        if (curFolderKey === targetKey) return false;
        return true;
      }

      return false;
    });

    if (filteredIds.length === 0) {
      addToast(blockedSelf ? "Can't move a folder into itself" : 'Already in this folder', 'info');
      return;
    }

    const now = new Date().toISOString();
    const idSet = new Set(filteredIds);

    const updatedFiles = [];
    filesRef.current = filesRef.current.map(f => {
      if (!idSet.has(f.id)) return f;
      const u = { ...f, folderId: target, updatedAt: now };
      updatedFiles.push(u);
      return u;
    });

    const updatedFolders = [];
    foldersRef.current = foldersRef.current.map(f => {
      if (!idSet.has(f.id)) return f;
      const u = { ...f, parentId: target, updatedAt: now };
      updatedFolders.push(u);
      return u;
    });

    setFiles(prev => prev.map(f => idSet.has(f.id) ? { ...f, folderId: target, updatedAt: now } : f));
    setFolders(prev => prev.map(f => idSet.has(f.id) ? { ...f, parentId: target, updatedAt: now } : f));

    const safeMoveFiles = updatedFiles.map(f => (f.size || 0) > IDB_BLOB_LIMIT ? { ...f, blob: null } : f);
    await Promise.all([
      safeMoveFiles.length > 0 ? saveFilesBulk(safeMoveFiles) : Promise.resolve(),
      updatedFolders.length > 0 ? saveFoldersBulk(updatedFolders) : Promise.resolve(),
      safeMoveFiles.length > 0 ? syncFilesBulkToSupabase(safeMoveFiles) : Promise.resolve(),
      updatedFolders.length > 0 ? syncFoldersBulkToSupabase(updatedFolders) : Promise.resolve()
    ]);

    const targetName = targetKey
      ? (foldersRef.current.find(f => String(f.id) === targetKey)?.name || 'folder')
      : 'My Vault';
    clearSelection();
    addToast(`Moved ${filteredIds.length} item(s) to "${targetName}"`, 'success');
  };

  const displayedFolders = useMemo(() => {
    const normCurrent = (currentFolderId !== null && currentFolderId !== undefined && currentFolderId !== '') ? String(currentFolderId) : null;
    const isScopedCategory = ['image', 'document', 'video', 'audio', 'code', 'archive'].includes(activeCategory);
    const trimmedQuery = searchQuery.trim().toLowerCase();

    // O(Files) pre-pass avoids O(Folders * Files) .some() scans when rendering category views
    let foldersHoldingCategory = null;
    if (isScopedCategory) {
      foldersHoldingCategory = new Set();
      for (const f of files) {
        if (!f || f.inTrash || !f.folderId) continue;
        if (f.category === activeCategory) {
          foldersHoldingCategory.add(String(f.folderId));
        }
      }
    }

    return folders.filter(folder => {
      const normParent = (folder.parentId !== null && folder.parentId !== undefined && folder.parentId !== '' && folder.parentId !== 'null') ? String(folder.parentId) : null;

      if (activeCategory === 'trash') {
        if (normCurrent) {
          return normParent === normCurrent;
        }
        return Boolean(folder.inTrash);
      }

      if (folder.inTrash) return false;
      if (activeCategory === 'starred') return Boolean(folder.starred);
      if (activeCategory === 'edited') return false;

      if (trimmedQuery) {
        if (!folder.name.toLowerCase().includes(trimmedQuery)) return false;
        if (isScopedCategory) {
          return folder.category === activeCategory || foldersHoldingCategory.has(String(folder.id));
        }
        return true;
      }

      if (isScopedCategory) {
        if (normParent !== normCurrent) return false;
        if (folder.category && folder.category !== 'all') {
          return folder.category === activeCategory;
        }
        return foldersHoldingCategory.has(String(folder.id));
      }

      return normParent === normCurrent;
    });
  }, [folders, files, activeCategory, currentFolderId, searchQuery]);

  const displayedFiles = useMemo(() => {
    const normCurrent = (currentFolderId !== null && currentFolderId !== undefined && currentFolderId !== '') ? String(currentFolderId) : null;
    const validFolderIds = new Set(folders.filter(f => !f.inTrash).map(f => String(f.id)));
    const isScopedCategory = ['image', 'document', 'video', 'audio', 'code', 'archive'].includes(activeCategory);
    const trimmedQuery = searchQuery.trim().toLowerCase();

    const result = files.filter(file => {
      const rawFolder = (file.folderId !== null && file.folderId !== undefined && file.folderId !== '' && file.folderId !== 'null') ? String(file.folderId) : null;

      if (activeCategory === 'trash') {
        if (normCurrent) {
          return rawFolder === normCurrent;
        }
        return Boolean(file.inTrash);
      }

      if (file.inTrash) return false;
      if (activeCategory === 'starred') return Boolean(file.starred);

      if (activeCategory === 'edited') {
        return file.tags?.includes('edited') || file.name.includes('_edited') || file.category === 'edited';
      }

      const normFolder = rawFolder && validFolderIds.has(rawFolder) ? rawFolder : null;

      if (isScopedCategory) {
        if (file.category !== activeCategory) return false;
        if (trimmedQuery) {
          return file.name.toLowerCase().includes(trimmedQuery) ||
            file.tags?.some(t => t.toLowerCase().includes(trimmedQuery));
        }
        return normFolder === normCurrent;
      }

      if (trimmedQuery) {
        return file.name.toLowerCase().includes(trimmedQuery) ||
          file.tags?.some(t => t.toLowerCase().includes(trimmedQuery));
      }

      return normFolder === normCurrent;
    });

    if (sortBy === 'date') {
      const timeCache = new Map();
      const getTs = (rec) => {
        let ts = timeCache.get(rec.id);
        if (ts === undefined) {
          ts = rec.createdAt ? Date.parse(rec.createdAt) : 0;
          timeCache.set(rec.id, ts);
        }
        return ts;
      };
      result.sort((a, b) => sortOrder === 'asc' ? getTs(a) - getTs(b) : getTs(b) - getTs(a));
    } else if (sortBy === 'size') {
      result.sort((a, b) => sortOrder === 'asc' ? (a.size || 0) - (b.size || 0) : (b.size || 0) - (a.size || 0));
    } else {
      result.sort((a, b) => {
        const compA = String(a[sortBy] || '').toLowerCase();
        const compB = String(b[sortBy] || '').toLowerCase();
        if (compA < compB) return sortOrder === 'asc' ? -1 : 1;
        if (compA > compB) return sortOrder === 'asc' ? 1 : -1;
        return 0;
      });
    }

    return result;
  }, [files, folders, activeCategory, currentFolderId, searchQuery, sortBy, sortOrder]);

  const selectAllDisplayedItems = () => {
    const allPageIds = [
      ...displayedFolders.map(f => f.id),
      ...displayedFiles.map(f => f.id)
    ];

    if (allPageIds.length === 0) {
      setSelectedItems([]);
      return;
    }

    const isAllSelected = allPageIds.length <= selectedItems.length && allPageIds.every(id => selectedItems.includes(id));

    if (isAllSelected) {
      setSelectedItems([]);
    } else {
      setSelectedItems(allPageIds);
    }
  };

  // Storage Quota Engine with dynamic tier tracking
  const currentPlanObj = useMemo(() => getPlanQuota(user?.plan), [user?.plan]);

  const storageStats = useMemo(() => {
    const activeFiles = files.filter(f => !f.inTrash);
    let totalBytes = 0;
    const categories = {
      image: { count: 0, bytes: 0, label: 'Photos & Images', color: '#06b6d4' },
      document: { count: 0, bytes: 0, label: 'Documents & PDFs', color: '#3b82f6' },
      video: { count: 0, bytes: 0, label: 'Videos & Media', color: '#8b5cf6' },
      audio: { count: 0, bytes: 0, label: 'Audio Tracks', color: '#ec4899' },
      code: { count: 0, bytes: 0, label: 'Code & Scripts', color: '#10b981' },
      archive: { count: 0, bytes: 0, label: 'Zip Archives', color: '#f59e0b' },
      other: { count: 0, bytes: 0, label: 'Other Files', color: '#64748b' }
    };

    activeFiles.forEach(f => {
      const sz = f.size || 0;
      totalBytes += sz;
      const catKey = categories[f.category] ? f.category : 'other';
      categories[catKey].count += 1;
      categories[catKey].bytes += sz;
    });

    const quotaBytes = currentPlanObj.webQuotaBytes;
    const usagePercent = Math.min(100, Math.max(0.01, (totalBytes / quotaBytes) * 100)).toFixed(2);

    return {
      totalFiles: activeFiles.length,
      totalBytes,
      categories,
      plan: currentPlanObj,
      tier: currentPlanObj.displayName,
      quotaBytes,
      webQuotaBytes: currentPlanObj.webQuotaBytes,
      pcQuotaBytes: currentPlanObj.pcQuotaBytes,
      totalPlanQuotaBytes: currentPlanObj.quotaBytes,
      quotaGB: currentPlanObj.webQuotaGB,
      usagePercent,
      diskUsage: totalBytes,
      diskQuota: quotaBytes,
      cloudSyncStatus: 'Synchronized • Real-Time Cloud Stream Active'
    };
  }, [files, currentPlanObj]);

  return (
    <StorageContext.Provider value={{
      files,
      folders,
      activityLogs,
      loading,
      initialSyncDone,
      activeCategory,
      setActiveCategory,
      currentFolderId,
      folderPath,
      viewMode,
      setViewMode,
      searchQuery,
      setSearchQuery,
      sortBy,
      setSortBy,
      sortOrder,
      setSortOrder,
      selectedItems,
      toggleSelectItem,
      selectItemsRange,
      selectAllDisplayedItems,
      clearSelection,
      batchMoveToTrash,
      batchRestoreFromTrash,
      batchDeletePermanently,
      emptyTrash,
      zipSelectedFiles,
      downloadFolderAsZip,
      downloadItemsAsZip,
      exportItemsToWindowsFolder,
      copyItemsToWindowsClipboard,
      getFileDragDownloadInfo,
      unzipFile,
      moveItemsToFolder,
      navigateToFolder,
      moveModalTarget,
      setMoveModalTarget,
      displayedFolders,
      displayedFiles,
      storageStats,
      isUploadOpen,
      setIsUploadOpen,
      isNewFolderOpen,
      setIsNewFolderOpen,
      activePreview,
      setActivePreview,
      activeShare,
      setActiveShare,
      isAnalyticsOpen,
      setIsAnalyticsOpen,
      isAuthModalOpen,
      setIsAuthModalOpen,
      isCommandPaletteOpen,
      setIsCommandPaletteOpen,
      isActivityLogOpen,
      setIsActivityLogOpen,
      isSubscriptionOpen,
      setIsSubscriptionOpen,
      isTelegramCloudEnabled,
      downloadFile,
      currentMusicTrack,
      setCurrentMusicTrack,
      isMusicPlaying,
      setIsMusicPlaying,
      isMusicMuted,
      setIsMusicMuted,
      isMusicLooping,
      setIsMusicLooping,
      toggleMusicPlay,
      activeAudioTrack,
      setActiveAudioTrack,
      toasts,
      uploadProgress,
      clearTransferDock: () => setUploadProgress(prev => ({ ...prev, active: false })),
      addToast,
      removeToast,
      uploadFiles,
      createFolder,
      saveFile,
      replaceFile,
      toggleStar,
      moveToTrash,
      restoreFromTrash,
      deletePermanently,
      renameItem,
      mountedDrives,
      localDeviceInfo,
      unmountDrive,
      registerDrive,
      isDriveModalOpen,
      setIsDriveModalOpen,
      connectWindowsFolder,
      disconnectWindowsFolder,
      reconnectBridge,
      logActivity,
      clearActivityLogs,
      reloadVault,
      ensureFileBlob,
      ensureCardBlob,
      cloudSyncCount,
      bridgeConnected,
      cachePolicy,
      webCacheStats,
      updateCachePolicy,
      runAutomatedCacheCleanup,
      refreshWebCacheStats,
      confirmDialog,
      requestConfirm,
      closeConfirmDialog,
      zipExtractPrompt,
      closeZipExtractPrompt,
      confirmZipExtract
    }}>
      {children}
    </StorageContext.Provider>
  );
}

// oxlint-disable-next-line react/only-export-components
export function useStorage() {
  const context = useContext(StorageContext);
  if (!context) throw new Error('useStorage must be used within StorageProvider');
  return context;
}
