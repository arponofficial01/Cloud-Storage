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
  getAllFolders,
  saveFolder as dbSaveFolder,
  saveFoldersBulk,
  deleteFolder as dbDeleteFolder,
  logActivityDB,
  getActivityLogsDB,
  clearActivityLogsDB,
  inferMimeType
} from '../services/dbService';

import {
  syncFileToSupabase,
  syncFilesBulkToSupabase,
  syncFolderToSupabase,
  syncFoldersBulkToSupabase,
  syncActivityLogToSupabase,
  deleteFileFromSupabase,
  deleteFolderFromSupabase,
  deleteActivityLogsFromSupabase,
  fetchFilesFromSupabaseWithStatus,
  fetchFoldersFromSupabaseWithStatus,
  fetchActivityLogsFromSupabase,
  syncDriveStateToSupabase,
  fetchDriveStatesFromSupabase,
  mapSupabaseFileRow,
  mapSupabaseFolderRow,
  subscribeToSupabaseRealtime,
  uploadFileBlobToSupabase,
  downloadFileBlobFromSupabase
} from '../services/supabaseService';
import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from '../lib/supabaseClient';

import {
  isTelegramCloudEnabled,
  uploadFileToTelegram,
  downloadTelegramFileBlob,
  setLocalBridgeUploadReady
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

function collectFolderSubtree(rootFolderIds, allFolders = [], allFiles = []) {
  const folderIds = new Set(
    (Array.isArray(rootFolderIds) ? rootFolderIds : [rootFolderIds])
      .filter(Boolean)
      .map(String)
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
  const pendingCloudUploadsRef = React.useRef(0);
  const beforeUnloadHandlerRef = React.useRef(null);
  const bridgeProbeFailedCountRef = React.useRef(0);
  const lastFocusReloadAtRef = React.useRef(0);
  const lastPushedBridgeSigRef = React.useRef('');
  const lastPushedBridgeRefsRef = React.useRef({ files: null, folders: null, userId: null, plan: null });
  const cardBlobQueueRef = React.useRef([]);
  const activeCardBlobFetchesRef = React.useRef(0);
  const [bridgeReconnectNonce, setBridgeReconnectNonce] = useState(0);
  const [cloudSyncCount, setCloudSyncCount] = useState(0);
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const bridgeConnectedRef = React.useRef(false);
  const triggerBridgeSyncRef = React.useRef(null);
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

  // Instant drive registration & cross-device quota sync
  const registerDrive = (driveName, driveLetter, extraInfo = {}) => {
    const cleanLetter = (driveLetter || 'Z:').replace(':', '').trim().toUpperCase();
    const fullLetter = `${cleanLetter}:`;
    const effDeviceId = extraInfo.deviceId || localDeviceInfoRef.current.deviceId;
    const effDeviceName = extraInfo.deviceName || localDeviceInfoRef.current.deviceName;
    const canonicalId = user?.id
      ? `pc_drive_${user.id}_${effDeviceId}_${cleanLetter}`
      : `drive-${effDeviceId}-${cleanLetter}`;
    const activeFiles = (filesRef.current || []).filter(f => !f.inTrash);
    const totalUsed = activeFiles.reduce((a, b) => a + (b.size || 0), 0);
    const planObj = getPlanQuota(user?.plan);
    const nowIso = new Date().toISOString();

    const driveRecord = {
      id: canonicalId,
      userId: user?.id || null,
      deviceId: effDeviceId,
      deviceName: effDeviceName,
      platform: 'Windows',
      name: driveName,
      driveLetter: fullLetter,
      syncedFilesCount: activeFiles.length,
      syncedBytes: totalUsed,
      usedBytes: totalUsed,
      quotaBytes: planObj.quotaBytes,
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
            !(d.driveLetter === fullLetter && (d.deviceId || effDeviceId) === effDeviceId)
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

      const localFiles = allF.filter(f => f.userId === user.id);
      const localFolders = allFold.filter(f => f.userId === user.id);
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
        const myDevName = localDeviceInfoRef.current.deviceName;
        const remoteMap = new Map();
        const unmountedIds = new Set();

        for (const rd of remoteDriveStates) {
          if (!rd?.id) continue;
          if (rd.status === 'unmounted') {
            unmountedIds.add(rd.id);
            const belongsHere =
              !rd.deviceId ||
              rd.deviceId === myDevId ||
              (rd.deviceName && rd.deviceName === myDevName);
            if (belongsHere && rd.driveLetter) {
              pendingRemoteUnmountLettersRef.current.add(rd.driveLetter);
            }
          } else {
            remoteMap.set(rd.id, rd);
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

        const reconciledDrives = Array.from(remoteMap.values()).sort(
          (a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0)
        );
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
        triggerBridgeSyncRef.current?.();
        return;
      }

      if (payload.table === 'vault_folders' && payload.new) {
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
        triggerBridgeSyncRef.current?.();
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
            const myDevId = localDeviceInfoRef.current.deviceId;
            if (driveRec.status === 'unmounted') {
              setMountedDrives(prev => {
                const next = prev.filter(d => d.id !== driveRec.id);
                mountedDrivesRef.current = next;
                persistLocalDrivesCacheRef.current(next, user.id);
                return next;
              });
              if ((!driveRec.deviceId || driveRec.deviceId === myDevId) && driveRec.driveLetter) {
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
      window.removeEventListener('focus', throttledFocusReload);
      document.removeEventListener('visibilitychange', handleVaultFocus);
      unsubscribe();
    };
  }, [user?.id]);

  // Live Bi-Directional Sync with Windows WebDAV Zero-Disk Cloud Drive Bridge (http://127.0.0.1:8080)
  // Always PULLS Explorer mutations FIRST before pushing Web App state so paste/rename/delete NEVER collide!
  const lastExplorerPullAtRef = React.useRef(0);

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

    const pushAndPullBridge = async (skipPushIfEvents = true) => {
      if (isSyncing || cancelled || stopped || document.visibilityState === 'hidden') return;
      isSyncing = true;
      try {
        // 1. PULL FIRST: Drain Windows Explorer mutations (paste, create folder, rename, move, delete)
        const statusRes = await fetch('http://127.0.0.1:8080/api/status');
        if (!statusRes.ok || cancelled) {
          handleBridgeUnavailable();
          isSyncing = false;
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

        // Adopt active drives discovered directly on this PC bridge (when not marked unmounted)
        if (Array.isArray(statusData.mountedDrives) && statusData.mountedDrives.length > 0 && (!statusData.userId || statusData.userId === user.id)) {
          let changedLocal = false;
          const nextDrives = [...mountedDrivesRef.current];
          for (const bd of statusData.mountedDrives) {
            if (!bd || bd.status === 'unmounted' || !bd.driveLetter) continue;
            if (pendingRemoteUnmountLettersRef.current.has(bd.driveLetter)) continue;
            const letterClean = bd.driveLetter.replace(':', '').trim().toUpperCase();
            const devId = statusData.deviceId || bd.deviceId || localDeviceInfoRef.current.deviceId;
            const canonicalId = `pc_drive_${user.id}_${devId}_${letterClean}`;
            const normalized = {
              ...bd,
              id: canonicalId,
              userId: user.id,
              deviceId: devId,
              deviceName: statusData.deviceName || bd.deviceName || localDeviceInfoRef.current.deviceName,
              status: 'mounted',
              bridgeOnline: true
            };
            const existingIdx = nextDrives.findIndex(d => d.id === canonicalId || (d.driveLetter === bd.driveLetter && d.deviceId === devId));
            if (existingIdx < 0) {
              nextDrives.unshift(normalized);
              changedLocal = true;
              syncDriveStateToSupabase(user.id, normalized);
            } else if (
              nextDrives[existingIdx].statusSubtitle !== normalized.statusSubtitle ||
              nextDrives[existingIdx].quotaBytes !== normalized.quotaBytes ||
              !nextDrives[existingIdx].bridgeOnline
            ) {
              nextDrives[existingIdx] = { ...nextDrives[existingIdx], ...normalized };
              changedLocal = true;
            }
          }
          if (changedLocal) {
            mountedDrivesRef.current = nextDrives;
            setMountedDrives(nextDrives);
            persistLocalDrivesCacheRef.current(nextDrives, user.id);
          }
        }

        const events = Array.isArray(statusData.explorerEvents) ? statusData.explorerEvents : [];

        if (events.length > 0) {
          lastExplorerPullAtRef.current = Date.now();
          lastPushedBridgeSigRef.current = '';
          const nowIso = new Date().toISOString();

          const foldMap = new Map(foldersRef.current.map(fd => [fd.id, fd]));
          const fileMap = new Map(filesRef.current.map(f => [f.id, f]));
          const dirtyFolderRecords = new Map();
          const dirtyFileRecords = new Map();
          const hardDeletedFolderIds = new Set();
          const hardDeletedFileIds = new Set();

          for (const evt of events) {
            if (evt.type === 'UPSERT_FILE' && evt.file) {
              const existingLocal = fileMap.get(evt.file.id);
              const blob = existingLocal?.blob instanceof Blob && (!evt.file.size || existingLocal.blob.size === evt.file.size)
                ? existingLocal.blob
                : null;
              const cat = getCategoryFromMime(evt.file.type || '', evt.file.name || '');
              const newRec = {
                ...(existingLocal || {}),
                ...evt.file,
                userId: user.id,
                type: inferMimeType(evt.file.name, evt.file.type),
                category: cat,
                blob
              };
              delete newRec.base64Content;
              fileMap.set(newRec.id, newRec);
              dirtyFileRecords.set(newRec.id, newRec);
            } else if ((evt.type === 'CREATE_FOLDER' || evt.type === 'UPDATE_FOLDER') && evt.folder) {
              const existingFold = foldMap.get(evt.folder.id);
              const newFold = {
                ...(existingFold || {}),
                ...evt.folder,
                userId: user.id
              };
              foldMap.set(newFold.id, newFold);
              dirtyFolderRecords.set(newFold.id, newFold);
            } else if (evt.type === 'TRASH_FILE' && evt.id) {
              const target = fileMap.get(evt.id);
              if (target) {
                const trashed = { ...target, inTrash: true, updatedAt: nowIso };
                fileMap.set(trashed.id, trashed);
                dirtyFileRecords.set(trashed.id, trashed);
              }
            } else if (evt.type === 'TRASH_FOLDER' && evt.id) {
              const { folderIds, fileIds } = collectFolderSubtree(
                [evt.id],
                Array.from(foldMap.values()),
                Array.from(fileMap.values())
              );
              for (const fid of folderIds) {
                const fd = foldMap.get(fid);
                if (fd) {
                  const u = { ...fd, inTrash: true, updatedAt: nowIso };
                  foldMap.set(fid, u);
                  dirtyFolderRecords.set(fid, u);
                }
              }
              for (const fid of fileIds) {
                const f = fileMap.get(fid);
                if (f) {
                  const u = { ...f, inTrash: true, updatedAt: nowIso };
                  fileMap.set(fid, u);
                  dirtyFileRecords.set(fid, u);
                }
              }
            } else if (evt.type === 'DELETE_FILE' && evt.id) {
              recentlyDeletedIdsRef.current.add(evt.id);
              fileMap.delete(evt.id);
              dirtyFileRecords.delete(evt.id);
              hardDeletedFileIds.add(evt.id);
            } else if (evt.type === 'DELETE_FOLDER' && evt.id) {
              recentlyDeletedIdsRef.current.add(evt.id);
              foldMap.delete(evt.id);
              dirtyFolderRecords.delete(evt.id);
              hardDeletedFolderIds.add(evt.id);
            }
          }

          const nextFolders = Array.from(foldMap.values());
          const nextFiles = Array.from(fileMap.values());
          foldersRef.current = nextFolders;
          filesRef.current = nextFiles;
          setFolders(nextFolders);
          setFiles(nextFiles);

          const foldersToSave = Array.from(dirtyFolderRecords.values());
          const filesToSave = Array.from(dirtyFileRecords.values()).map(r =>
            (r.size || 0) > IDB_BLOB_LIMIT ? { ...r, blob: null } : r
          );

          await Promise.all([
            foldersToSave.length > 0 ? saveFoldersBulk(foldersToSave) : Promise.resolve(),
            filesToSave.length > 0 ? saveFilesBulk(filesToSave) : Promise.resolve(),
            ...Array.from(hardDeletedFileIds).map(id => dbDeleteFile(id)),
            ...Array.from(hardDeletedFolderIds).map(id => dbDeleteFolder(id))
          ]);

          // Batch cloud mirror without blocking Web UI responsiveness
          if (foldersToSave.length > 0) {
            syncFoldersBulkToSupabase(foldersToSave).then(ok => {
              if (!ok) return;
              const syncedFolders = foldersToSave.map(fd => ({ ...fd, syncedToCloud: true }));
              const syncedIds = new Set(syncedFolders.map(fd => fd.id));
              foldersRef.current = foldersRef.current.map(fd => syncedIds.has(fd.id) ? { ...fd, syncedToCloud: true } : fd);
              setFolders(prev => prev.map(fd => syncedIds.has(fd.id) ? { ...fd, syncedToCloud: true } : fd));
              saveFoldersBulk(syncedFolders);
            });
          }
          const syncableExplorerFiles = filesToSave.filter(
            f => (f.size || 0) === 0 || Boolean(f.telegramFileId || f.storagePath || f.inTrash)
          );
          if (syncableExplorerFiles.length > 0) {
            syncFilesBulkToSupabase(syncableExplorerFiles).then(ok => {
              if (!ok) return;
              const syncedFiles = syncableExplorerFiles.map(f => ({ ...f, syncedToCloud: true }));
              const syncedIds = new Set(syncedFiles.map(f => f.id));
              filesRef.current = filesRef.current.map(f => syncedIds.has(f.id) ? { ...f, syncedToCloud: true } : f);
              setFiles(prev => prev.map(f => syncedIds.has(f.id) ? { ...f, syncedToCloud: true } : f));
              saveFilesBulk(syncedFiles);
            });
          }
          for (const id of hardDeletedFileIds) deleteFileFromSupabase(id);
          for (const id of hardDeletedFolderIds) deleteFolderFromSupabase(id);

          if (skipPushIfEvents) {
            isSyncing = false;
            return;
          }
        }

        // 2. PUSH: O(1) reference check first so idle ticks cost ~0ms even with 5,000+ files
        if (Date.now() - lastExplorerPullAtRef.current < 3000) {
          isSyncing = false;
          return;
        }

        const unmountLetters = Array.from(pendingRemoteUnmountLettersRef.current);
        const refState = lastPushedBridgeRefsRef.current;
        if (
          unmountLetters.length === 0 &&
          lastPushedBridgeSigRef.current &&
          refState.files === filesRef.current &&
          refState.folders === foldersRef.current &&
          refState.userId === user.id &&
          refState.plan === user?.plan
        ) {
          isSyncing = false;
          return;
        }

        const planObj = getPlanQuota(user?.plan);
        const activeF = (filesRef.current || []).filter(f => !f.inTrash);
        const activeFold = (foldersRef.current || []).filter(fd => !fd.inTrash);
        const totalB = activeF.reduce((acc, f) => acc + (f.size || 0), 0);

        let syncSig = `${user.id}|${planObj.quotaBytes}|${totalB}|${planObj.displayName}|${activeFold.length}:${activeF.length}|u:${unmountLetters.join(',')}`;
        for (let i = 0; i < activeFold.length; i++) {
          const fd = activeFold[i];
          syncSig += `|d:${fd.id}:${fd.name}:${fd.parentId || ''}:${fd.updatedAt || ''}`;
        }
        for (let i = 0; i < activeF.length; i++) {
          const f = activeF[i];
          syncSig += `|f:${f.id}:${f.name}:${f.folderId || ''}:${f.updatedAt || ''}:${f.telegramFileId ? 1 : 0}`;
        }

        refState.files = filesRef.current;
        refState.folders = foldersRef.current;
        refState.userId = user.id;
        refState.plan = user?.plan;

        if (syncSig === lastPushedBridgeSigRef.current && unmountLetters.length === 0) {
          isSyncing = false;
          return;
        }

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
            files: activeF.map(f => ({
              id: f.id,
              name: f.name,
              size: f.size || 0,
              type: f.type || 'application/octet-stream',
              category: f.category || 'document',
              folderId: f.folderId || null,
              telegramFileId: f.telegramFileId || null,
              parts: f.parts || null,
              isChunked: Boolean(f.isChunked),
              createdAt: f.createdAt,
              updatedAt: f.updatedAt
            })),
            folders: activeFold.map(fd => ({
              id: fd.id,
              name: fd.name,
              parentId: fd.parentId || null,
              category: fd.category || 'all',
              createdAt: fd.createdAt,
              updatedAt: fd.updatedAt
            })),
            quotaBytes: planObj.quotaBytes,
            usedBytes: totalB,
            planName: planObj.displayName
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
    triggerBridgeSyncRef.current = () => pushAndPullBridge(false);
    document.addEventListener('visibilitychange', handleBridgeWake);
    interval = setInterval(pushAndPullBridge, 1500);
    pushAndPullBridge();
    return () => {
      cancelled = true;
      stopped = true;
      triggerBridgeSyncRef.current = null;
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

    let nextUploadIdx = 0;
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
    const MAX_CONCURRENT_FILE_UPLOADS = 3;
    const workerCount = Math.min(MAX_CONCURRENT_FILE_UPLOADS, recordsToSync.length);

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
      triggerBridgeSyncRef.current?.();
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

    const workerPromises = Array.from({ length: workerCount }, async () => {
      while (nextUploadIdx < recordsToSync.length) {
        const rIdx = nextUploadIdx++;
        const r = recordsToSync[rIdx];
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
                  if (bridgeConnectedRef.current && r.blob && (r.size || 0) > 0 && (r.size || 0) <= 16 * 1024 * 1024) {
                    fetch('http://127.0.0.1:8080/api/cache-file', {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/octet-stream',
                        'X-File-Id': encodeURIComponent(r.id),
                        'X-File-Name': encodeURIComponent(r.name)
                      },
                      body: r.blob
                    }).catch(() => { });
                  }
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
      fileName: newFiles[0]?.name || 'Preparing upload...',
      fileIndex: 1,
      totalFiles,
      loadedBytes: 0,
      totalBytes,
      percentage: 0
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
        fileName: currentFileName,
        fileIndex: Math.min(i + BATCH_SIZE, totalFiles),
        totalFiles,
        loadedBytes,
        totalBytes,
        percentage
      };
      setUploadProgress(progObj);
      if (onProgress) onProgress(progObj);

      // Non-blocking tick to let UI thread render smoothly at 60 FPS
      await new Promise(r => setTimeout(r, 0));
    }

    // Background cloud sync: 3-concurrent file pool streaming cleanly with batch-wide progress & pacing
    let lastProgUiAt = 0;
    const syncStartedAt = Date.now();
    const initCloudProg = {
      active: true,
      fileName: addedRecords[0]?.name || 'Syncing to Cloud Vault...',
      fileIndex: 0,
      totalFiles,
      loadedBytes: 0,
      totalBytes,
      percentage: 0,
      speedBytesPerSec: 0,
      statusNote: ''
    };
    setUploadProgress(initCloudProg);
    if (onProgress) onProgress(initCloudProg);

    const cloudSyncPromises = syncFileBatchToCloud(
      addedRecords,
      (r, rIdx, prog) => {
        if (!prog) return;
        const nowMs = Date.now();
        const isCooldown = (prog.rateLimitSeconds || 0) > 0;
        if (!isCooldown && prog.percentage < 100 && nowMs - lastProgUiAt < 150) return;
        lastProgUiAt = nowMs;
        const batchLoaded = typeof prog.liveLoadedBytes === 'number' ? prog.liveLoadedBytes : loadedBytes;
        const batchTotal = typeof prog.totalBatchBytes === 'number' ? prog.totalBatchBytes : totalBytes;
        const elapsedMs = nowMs - syncStartedAt;
        const speedBytesPerSec = elapsedMs >= 1000 && batchLoaded > 0
          ? Math.round((batchLoaded * 1000) / elapsedMs)
          : 0;
        const pct = batchTotal > 0
          ? Math.min(99, Math.round((batchLoaded / batchTotal) * 100))
          : Math.min(99, Math.round(((prog.completedFiles || 0) / Math.max(1, totalFiles)) * 100));
        const activeCountLabel = `${Math.min(totalFiles, (prog.completedFiles || 0) + 1)}/${totalFiles}`;
        const chunkSuffix = prog.totalChunks > 1 ? ` · part ${prog.chunk}/${prog.totalChunks}` : '';
        const cloudProg = {
          active: true,
          fileName: `${r.name} (${activeCountLabel}${chunkSuffix})`,
          fileIndex: Math.min(totalFiles, (prog.completedFiles || 0) + 1),
          totalFiles,
          loadedBytes: batchLoaded,
          totalBytes: batchTotal,
          percentage: pct,
          speedBytesPerSec,
          statusNote: isCooldown ? `Telegram cooldown (${prog.rateLimitSeconds}s)...` : ''
        };
        setUploadProgress(cloudProg);
        if (onProgress) onProgress(cloudProg);
      },
      (settled) => {
        const nowMs = Date.now();
        if (settled.completedFiles < settled.totalFiles && nowMs - lastProgUiAt < 150) return;
        lastProgUiAt = nowMs;
        const batchLoaded = typeof settled.liveLoadedBytes === 'number' ? settled.liveLoadedBytes : settled.syncedBytes;
        const elapsedMs = nowMs - syncStartedAt;
        const speedBytesPerSec = elapsedMs >= 1000 && batchLoaded > 0
          ? Math.round((batchLoaded * 1000) / elapsedMs)
          : 0;
        const pct = settled.totalBatchBytes > 0
          ? Math.min(99, Math.round((batchLoaded / settled.totalBatchBytes) * 100))
          : Math.min(99, Math.round((settled.completedFiles / Math.max(1, settled.totalFiles)) * 100));
        const cloudProg = {
          active: true,
          fileName: `${settled.fileName} (${settled.completedFiles}/${settled.totalFiles})`,
          fileIndex: settled.completedFiles,
          totalFiles: settled.totalFiles,
          loadedBytes: batchLoaded,
          totalBytes: settled.totalBatchBytes,
          percentage: pct,
          speedBytesPerSec,
          statusNote: (settled.rateLimitSeconds || 0) > 0 ? `Telegram cooldown (${settled.rateLimitSeconds}s)...` : ''
        };
        setUploadProgress(cloudProg);
        if (onProgress) onProgress(cloudProg);
      }
    );

    addToast(`Syncing ${addedRecords.length} file(s) to Cloud Vault...`, 'info');
    logActivity('UPLOAD', `Uploaded ${addedRecords.length} file(s)`, 'success');

    Promise.allSettled(cloudSyncPromises).then((settledResults) => {
      setUploadProgress(prev => ({ ...prev, active: false, percentage: 100 }));
      const summary = settledResults[settledResults.length - 1]?.value || {};
      const failedCount = summary.failedCount || 0;
      const syncedCount = summary.syncedCount ?? addedRecords.length;
      if (failedCount > 0) {
        addToast(
          `Synced ${syncedCount} file(s); ${failedCount} file(s) stayed local only (cloud upload failed or timed out).`,
          'error'
        );
      } else {
        addToast(`Synced ${addedRecords.length} file(s) to Cloud Vault!`, 'success');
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
      const targetFolders = foldersRef.current.filter(f => folderIds.has(String(f.id)));
      const targetFiles = filesRef.current.filter(f => fileIds.has(String(f.id)));
      foldersRef.current = foldersRef.current.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash: true, updatedAt: now } : f);
      filesRef.current = filesRef.current.map(f => fileIds.has(String(f.id)) ? { ...f, inTrash: true, updatedAt: now } : f);
      setFolders(prev => prev.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash: true, updatedAt: now } : f));
      setFiles(prev => prev.map(f => fileIds.has(String(f.id)) ? { ...f, inTrash: true, updatedAt: now } : f));
      await Promise.all([
        ...targetFolders.map(f => {
          const u = { ...f, inTrash: true, updatedAt: now };
          return Promise.all([dbSaveFolder(u), syncFolderToSupabase(u)]);
        }),
        ...targetFiles.map(f => {
          const u = { ...f, inTrash: true, updatedAt: now };
          return Promise.all([dbSaveFile(u), syncFileToSupabase(u)]);
        })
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
      const targetFolders = foldersRef.current.filter(f => folderIds.has(String(f.id)));
      const targetFiles = filesRef.current.filter(f => fileIds.has(String(f.id)));
      foldersRef.current = foldersRef.current.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash: false, updatedAt: now } : f);
      filesRef.current = filesRef.current.map(f => fileIds.has(String(f.id)) ? { ...f, inTrash: false, updatedAt: now } : f);
      setFolders(prev => prev.map(f => folderIds.has(String(f.id)) ? { ...f, inTrash: false, updatedAt: now } : f));
      setFiles(prev => prev.map(f => fileIds.has(String(f.id)) ? { ...f, inTrash: false, updatedAt: now } : f));
      await Promise.all([
        ...targetFolders.map(f => {
          const u = { ...f, inTrash: false, updatedAt: now };
          return Promise.all([dbSaveFolder(u), syncFolderToSupabase(u)]);
        }),
        ...targetFiles.map(f => {
          const u = { ...f, inTrash: false, updatedAt: now };
          return Promise.all([dbSaveFile(u), syncFileToSupabase(u)]);
        })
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
      folderIds.forEach(fid => recentlyDeletedIdsRef.current.add(fid));
      fileIds.forEach(fileId => recentlyDeletedIdsRef.current.add(fileId));
      foldersRef.current = foldersRef.current.filter(f => !folderIds.has(String(f.id)));
      filesRef.current = filesRef.current.filter(f => !fileIds.has(String(f.id)));
      setFolders(prev => prev.filter(f => !folderIds.has(String(f.id))));
      setFiles(prev => prev.filter(f => !fileIds.has(String(f.id))));
      await Promise.all([
        ...Array.from(folderIds).map(fid => Promise.all([dbDeleteFolder(fid), deleteFolderFromSupabase(fid)])),
        ...Array.from(fileIds).map(fileId => Promise.all([dbDeleteFile(fileId), deleteFileFromSupabase(fileId)]))
      ]);
    } else {
      recentlyDeletedIdsRef.current.add(id);
      filesRef.current = filesRef.current.filter(f => f.id !== id);
      setFiles(prev => prev.filter(f => f.id !== id));
      await dbDeleteFile(id);
      await deleteFileFromSupabase(id);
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

  const batchDeletePermanently = async (targetIds = null) => {
    const selected = Array.isArray(targetIds) && targetIds.length > 0 ? targetIds : [...selectedItems];
    if (selected.length === 0) return;
    const { folderIds, fileIds } = collectFolderSubtree(selected, foldersRef.current, filesRef.current);
    const directFileIds = new Set(selected.filter(id => filesRef.current.some(f => f.id === id)).map(String));
    const allFileIds = new Set([...fileIds, ...directFileIds]);

    folderIds.forEach(id => recentlyDeletedIdsRef.current.add(id));
    allFileIds.forEach(id => recentlyDeletedIdsRef.current.add(id));

    foldersRef.current = foldersRef.current.filter(f => !folderIds.has(String(f.id)));
    filesRef.current = filesRef.current.filter(f => !allFileIds.has(String(f.id)));
    setFolders(prev => prev.filter(f => !folderIds.has(String(f.id))));
    setFiles(prev => prev.filter(f => !allFileIds.has(String(f.id))));
    clearSelection();

    await Promise.all([
      ...Array.from(folderIds).map(id => Promise.all([dbDeleteFolder(id), deleteFolderFromSupabase(id)])),
      ...Array.from(allFileIds).map(id => Promise.all([dbDeleteFile(id), deleteFileFromSupabase(id)]))
    ]);

    addToast(`Permanently deleted ${selected.length} item(s)`, 'info');
  };

  // ZIP Selected Files Engine (Hydrates cloud-only files from Telegram/Supabase before archiving)
  const zipSelectedFiles = async (customZipName = null) => {
    const selected = selectedItems.length > 0 ? selectedItems : displayedFiles.map(f => f.id);
    const targetFiles = files.filter(f => selected.includes(f.id) && !f.inTrash);

    if (targetFiles.length === 0) {
      addToast('No valid files selected to zip.', 'warning');
      return;
    }

    addToast(`Preparing & compressing ${targetFiles.length} file(s) into ZIP archive...`, 'info');
    try {
      const JSZipModule = (await import('jszip')).default;
      const zip = new JSZipModule();

      let addedCount = 0;
      for (const f of targetFiles) {
        const hydratedBlob = f.blob instanceof Blob ? f.blob : await ensureFileBlob(f);
        if (hydratedBlob instanceof Blob) {
          zip.file(f.name, hydratedBlob);
          addedCount++;
        }
      }

      if (addedCount === 0) {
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

    const quotaBytes = currentPlanObj.quotaBytes;
    const usagePercent = Math.min(100, Math.max(0.01, (totalBytes / quotaBytes) * 100)).toFixed(2);

    return {
      totalFiles: activeFiles.length,
      totalBytes,
      categories,
      plan: currentPlanObj,
      tier: currentPlanObj.displayName,
      quotaBytes,
      quotaGB: currentPlanObj.quotaGB,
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
      zipSelectedFiles,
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
