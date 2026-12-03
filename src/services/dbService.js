// Instant Dual Persistence Storage Engine (IndexedDB + LocalStorage Metadata Backup)
// Ensures all files, blobs, MIME types, and folders load instantaneously (0ms) after closing and reopening the website.

const DB_NAME = 'AetherDriveDB';
const DB_VERSION = 6;

let dbInstance = null;

export function inferMimeType(fileName = '', existingType = '') {
  if (existingType && existingType !== 'application/octet-stream' && existingType !== 'binary/octet-stream') {
    return existingType;
  }
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const mimeMap = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    avif: 'image/avif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    flac: 'audio/flac',
    aac: 'audio/aac',
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    doc: 'application/msword',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    txt: 'text/plain',
    md: 'text/markdown',
    markdown: 'text/markdown',
    rtf: 'application/rtf',
    html: 'text/html',
    htm: 'text/html',
    css: 'text/css',
    json: 'application/json',
    js: 'text/javascript',
    jsx: 'text/javascript',
    ts: 'text/typescript',
    tsx: 'text/typescript',
    py: 'text/x-python',
    xml: 'application/xml',
    zip: 'application/zip'
  };
  return mimeMap[ext] || existingType || 'application/octet-stream';
}

function normalizeRecordBlobAndMime(record) {
  if (!record || typeof record !== 'object') return record;
  const correctMime = inferMimeType(record.name, record.type);
  let normalizedBlob = record.blob || null;

  if (normalizedBlob instanceof Blob) {
    if (!normalizedBlob.type || normalizedBlob.type === 'application/octet-stream' || normalizedBlob.type === 'binary/octet-stream') {
      normalizedBlob = new Blob([normalizedBlob], { type: correctMime });
    }
  } else if (normalizedBlob && normalizedBlob.byteLength !== undefined) {
    // ArrayBuffer stored in IDB
    normalizedBlob = new Blob([normalizedBlob], { type: correctMime });
  }

  return {
    ...record,
    type: correctMime,
    blob: normalizedBlob
  };
}

// ── IndexedDB Initialization ──────────────────────────────────────────────────
export function initDB() {
  return new Promise((resolve) => {
    if (dbInstance) return resolve(dbInstance);

    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onblocked = () => {
        if (dbInstance) {
          try { dbInstance.close(); } catch {}
          dbInstance = null;
        }
      };

      request.onupgradeneeded = (e) => {
        const db = e.target.result;

        if (!db.objectStoreNames.contains('files')) {
          const s = db.createObjectStore('files', { keyPath: 'id' });
          s.createIndex('userId', 'userId', { unique: false });
          s.createIndex('folderId', 'folderId', { unique: false });
        }

        if (!db.objectStoreNames.contains('folders')) {
          const s = db.createObjectStore('folders', { keyPath: 'id' });
          s.createIndex('userId', 'userId', { unique: false });
          s.createIndex('parentId', 'parentId', { unique: false });
        }

        if (!db.objectStoreNames.contains('activity_logs')) {
          const s = db.createObjectStore('activity_logs', { keyPath: 'id' });
          s.createIndex('userId', 'userId', { unique: false });
        }

        if (!db.objectStoreNames.contains('vault_settings')) {
          db.createObjectStore('vault_settings', { keyPath: 'id' });
        }

        if (!db.objectStoreNames.contains('converted_blobs')) {
          db.createObjectStore('converted_blobs', { keyPath: 'id' });
        }
      };

      request.onsuccess = (e) => {
        dbInstance = e.target.result;
        dbInstance.onclose = () => { dbInstance = null; };
        dbInstance.onversionchange = () => {
          try { dbInstance.close(); } catch {}
          dbInstance = null;
        };
        resolve(dbInstance);
      };

      request.onerror = () => {
        resolve(null);
      };
    } catch {
      resolve(null);
    }
  });
}

// ── Debounced In-Memory LocalStorage Metadata Backup Helpers ──────────────────
const LS_FILES_KEY = 'aether_ls_vault_files';
const LS_FOLDERS_KEY = 'aether_ls_vault_folders';
const LS_LOGS_KEY = 'aether_ls_activity_logs';
const LS_FILES_CACHE_LIMIT = 1000;
const LS_DEFAULT_CACHE_LIMIT = 300;

const lsCacheMap = new Map();
const lsFlushTimers = new Map();

function getLSLimit(key) {
  return key === LS_FILES_KEY ? LS_FILES_CACHE_LIMIT : LS_DEFAULT_CACHE_LIMIT;
}

function flushLSKey(key) {
  const timer = lsFlushTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    lsFlushTimers.delete(key);
  }
  const list = lsCacheMap.get(key);
  if (!Array.isArray(list)) return;
  try {
    localStorage.setItem(key, JSON.stringify(list.slice(0, getLSLimit(key))));
  } catch {}
}

function scheduleLSFlush(key) {
  if (lsFlushTimers.has(key)) return;
  const timer = setTimeout(() => {
    lsFlushTimers.delete(key);
    flushLSKey(key);
  }, 1200);
  lsFlushTimers.set(key, timer);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    for (const key of lsFlushTimers.keys()) {
      flushLSKey(key);
    }
  });
}

function getLS(key) {
  if (lsCacheMap.has(key)) return lsCacheMap.get(key);
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    const arr = Array.isArray(parsed) ? parsed : [];
    lsCacheMap.set(key, arr);
    return arr;
  } catch {
    lsCacheMap.set(key, []);
    return [];
  }
}

function putLS(key, record) {
  try {
    const items = getLS(key);
    const limit = getLSLimit(key);
    const { blob: _blob, invalidateBlob: _inv, ...cleanRecord } = record;
    const idx = items.findIndex(i => i.id === cleanRecord.id);
    if (idx >= 0) {
      items[idx] = cleanRecord;
    } else {
      items.unshift(cleanRecord);
    }
    if (items.length > limit) items.length = limit;
    lsCacheMap.set(key, items);
    scheduleLSFlush(key);
  } catch {}
}

function putLSBulk(key, records) {
  if (!Array.isArray(records) || records.length === 0) return;
  try {
    const items = [...getLS(key)];
    const limit = getLSLimit(key);
    const indexById = new Map();
    items.forEach((it, idx) => {
      if (it?.id) indexById.set(it.id, idx);
    });
    const prepended = [];
    for (const record of records) {
      if (!record?.id) continue;
      const { blob: _blob, invalidateBlob: _inv, ...cleanRecord } = record;
      const existingIdx = indexById.get(cleanRecord.id);
      if (existingIdx !== undefined) {
        items[existingIdx] = cleanRecord;
      } else {
        indexById.set(cleanRecord.id, -1);
        prepended.unshift(cleanRecord);
      }
    }
    const merged = [...prepended, ...items].slice(0, limit);
    lsCacheMap.set(key, merged);
    scheduleLSFlush(key);
  } catch {}
}

function deleteLS(key, id) {
  try {
    const items = getLS(key).filter(i => i.id !== id);
    lsCacheMap.set(key, items);
    flushLSKey(key);
  } catch {}
}

function deleteLSBulk(key, ids = []) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  try {
    const idSet = new Set(ids.map(String));
    const items = getLS(key).filter(i => !idSet.has(String(i.id)));
    lsCacheMap.set(key, items);
    flushLSKey(key);
  } catch {}
}

export async function getFileById(id) {
  try {
    const db = await initDB();
    if (db) {
      const tx = db.transaction('files', 'readonly');
      const req = tx.objectStore('files').get(id);
      const res = await new Promise(r => { req.onsuccess = () => r(req.result); req.onerror = () => r(null); });
      if (res) return normalizeRecordBlobAndMime(res);
    }
  } catch {}
  const lsFiles = getLS(LS_FILES_KEY);
  const found = lsFiles.find(f => f.id === id) || null;
  return found ? normalizeRecordBlobAndMime(found) : null;
}

export async function getAllFiles() {
  const lsFiles = getLS(LS_FILES_KEY);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('files')) {
      return lsFiles.map(normalizeRecordBlobAndMime);
    }

    return new Promise((resolve) => {
      const tx = db.transaction('files', 'readonly');
      const store = tx.objectStore('files');
      const req = store.getAll();
      req.onsuccess = () => {
        const idbFiles = req.result || [];
        const map = new Map();
        lsFiles.forEach(f => map.set(f.id, normalizeRecordBlobAndMime(f)));
        idbFiles.forEach(f => {
          const prev = map.get(f.id);
          const merged = normalizeRecordBlobAndMime({
            ...prev,
            ...f,
            blob: f.blob || prev?.blob || null
          });
          map.set(f.id, merged);
        });
        resolve(Array.from(map.values()));
      };
      req.onerror = () => resolve(lsFiles.map(normalizeRecordBlobAndMime));
    });
  } catch {
    return lsFiles.map(normalizeRecordBlobAndMime);
  }
}

export async function saveFile(record) {
  const shouldDropOnSave =
    record?.invalidateBlob === true ||
    (record?.blob === null && Boolean(record?.telegramFileId));
  const cleanInput = { ...record };
  delete cleanInput.invalidateBlob;
  const normalized = normalizeRecordBlobAndMime(cleanInput);
  putLS(LS_FILES_KEY, normalized);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('files')) return null;

    return new Promise((resolve) => {
      let isResolved = false;
      const done = (val) => {
        if (!isResolved) {
          isResolved = true;
          clearTimeout(timer);
          resolve(val);
        }
      };

      const timer = setTimeout(() => done(null), 15000);

      const tx = db.transaction('files', 'readwrite');
      tx.onabort = () => done(null);
      tx.onerror = () => done(null);

      const store = tx.objectStore('files');
      const getReq = store.get(normalized.id);

      getReq.onsuccess = () => {
        const existing = getReq.result;
        const shouldDropBlob =
          shouldDropOnSave ||
          (normalized.blob === null &&
            existing?.telegramFileId &&
            normalized.telegramFileId &&
            existing.telegramFileId !== normalized.telegramFileId);
        const recordToSave = {
          ...existing,
          ...normalized,
          blob: shouldDropBlob ? null : (normalized.blob || existing?.blob || null)
        };
        delete recordToSave.invalidateBlob;
        const putReq = store.put(recordToSave);
        putReq.onsuccess = () => done(putReq.result);
        putReq.onerror = () => done(null);
      };

      getReq.onerror = () => {
        const putReq = store.put(normalized);
        putReq.onsuccess = () => done(putReq.result);
        putReq.onerror = () => done(null);
      };
    });
  } catch {
    return null;
  }
}

export async function saveFilesBulk(records = []) {
  if (!Array.isArray(records) || records.length === 0) return;
  const prepared = records.map(record => {
    const shouldDropOnSave =
      record?.invalidateBlob === true ||
      (record?.blob === null && Boolean(record?.telegramFileId));
    const cleanInput = { ...record };
    delete cleanInput.invalidateBlob;
    return {
      shouldDropOnSave,
      normalized: normalizeRecordBlobAndMime(cleanInput)
    };
  });

  putLSBulk(LS_FILES_KEY, prepared.map(p => p.normalized));

  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('files')) return;

    return new Promise((resolve) => {
      let isResolved = false;
      const done = () => {
        if (!isResolved) {
          isResolved = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(done, 20000);

      const tx = db.transaction('files', 'readwrite');
      tx.oncomplete = done;
      tx.onabort = done;
      tx.onerror = done;

      const store = tx.objectStore('files');
      for (const { shouldDropOnSave, normalized } of prepared) {
        if (!normalized?.id) continue;
        const getReq = store.get(normalized.id);
        getReq.onsuccess = () => {
          const existing = getReq.result;
          const shouldDropBlob =
            shouldDropOnSave ||
            (normalized.blob === null &&
              existing?.telegramFileId &&
              normalized.telegramFileId &&
              existing.telegramFileId !== normalized.telegramFileId);
          const recordToSave = {
            ...existing,
            ...normalized,
            blob: shouldDropBlob ? null : (normalized.blob || existing?.blob || null)
          };
          delete recordToSave.invalidateBlob;
          store.put(recordToSave);
        };
        getReq.onerror = () => {
          store.put(normalized);
        };
      }
    });
  } catch {}
}

export async function deleteFile(id) {
  deleteLS(LS_FILES_KEY, id);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('files')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

export async function deleteFilesBulk(ids = []) {
  const valid = (Array.isArray(ids) ? ids : []).filter(Boolean);
  if (valid.length === 0) return;
  deleteLSBulk(LS_FILES_KEY, valid);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('files')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('files', 'readwrite');
      const store = tx.objectStore('files');
      for (const id of valid) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {}
}

// ── Folders Operations ────────────────────────────────────────────────────────
export async function getAllFolders() {
  const lsFolders = getLS(LS_FOLDERS_KEY);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('folders')) return lsFolders;

    return new Promise((resolve) => {
      const tx = db.transaction('folders', 'readonly');
      const store = tx.objectStore('folders');
      const req = store.getAll();
      req.onsuccess = () => {
        const idbFolders = req.result || [];
        const map = new Map();
        lsFolders.forEach(f => map.set(f.id, f));
        idbFolders.forEach(f => map.set(f.id, { ...map.get(f.id), ...f }));
        resolve(Array.from(map.values()));
      };
      req.onerror = () => resolve(lsFolders);
    });
  } catch {
    return lsFolders;
  }
}

export async function saveFolder(record) {
  putLS(LS_FOLDERS_KEY, record);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('folders')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('folders', 'readwrite');
      const store = tx.objectStore('folders');
      const req = store.put(record);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveFoldersBulk(records = []) {
  if (!Array.isArray(records) || records.length === 0) return;
  putLSBulk(LS_FOLDERS_KEY, records);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('folders')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('folders', 'readwrite');
      const store = tx.objectStore('folders');
      for (const rec of records) {
        if (rec?.id) store.put(rec);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {}
}

export async function deleteFolder(id) {
  deleteLS(LS_FOLDERS_KEY, id);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('folders')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('folders', 'readwrite');
      tx.objectStore('folders').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

export async function deleteFoldersBulk(ids = []) {
  const valid = (Array.isArray(ids) ? ids : []).filter(Boolean);
  if (valid.length === 0) return;
  deleteLSBulk(LS_FOLDERS_KEY, valid);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('folders')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('folders', 'readwrite');
      const store = tx.objectStore('folders');
      for (const id of valid) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {}
}

// ── Activity Logs ─────────────────────────────────────────────────────────────
export async function getActivityLogsDB() {
  const lsLogs = getLS(LS_LOGS_KEY);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('activity_logs')) return lsLogs;

    return new Promise((resolve) => {
      const tx = db.transaction('activity_logs', 'readonly');
      const store = tx.objectStore('activity_logs');
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || lsLogs);
      req.onerror = () => resolve(lsLogs);
    });
  } catch {
    return lsLogs;
  }
}

export async function logActivityDB(entry) {
  putLS(LS_LOGS_KEY, entry);
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('activity_logs')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('activity_logs', 'readwrite');
      const store = tx.objectStore('activity_logs');
      const req = store.put(entry);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function clearActivityLogsDB(userId = null) {
  try {
    if (userId) {
      const remaining = getLS(LS_LOGS_KEY).filter(l => l.userId !== userId);
      localStorage.setItem(LS_LOGS_KEY, JSON.stringify(remaining));
    } else {
      localStorage.removeItem(LS_LOGS_KEY);
    }
  } catch {}

  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('activity_logs')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('activity_logs', 'readwrite');
      const store = tx.objectStore('activity_logs');
      if (!userId) {
        store.clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        return;
      }
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = req.result || [];
        rows.forEach(r => {
          if (r && r.userId === userId) {
            store.delete(r.id);
          }
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

// ── Converted Blobs Store (Persisted in IndexedDB for instant session reload) ─
export async function saveConvertedBlob(id, file) {
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('converted_blobs')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('converted_blobs', 'readwrite');
      const store = tx.objectStore('converted_blobs');
      const req = store.put({ id, file, savedAt: Date.now() });
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
    });
  } catch {
    return null;
  }
}

export async function getConvertedBlob(id) {
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('converted_blobs')) return null;
    return new Promise((resolve) => {
      const tx = db.transaction('converted_blobs', 'readonly');
      const store = tx.objectStore('converted_blobs');
      const req = store.get(id);
      req.onsuccess = () => resolve(req.result?.file || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function getAllConvertedBlobs() {
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('converted_blobs')) return [];
    return new Promise((resolve) => {
      const tx = db.transaction('converted_blobs', 'readonly');
      const store = tx.objectStore('converted_blobs');
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function deleteConvertedBlob(id) {
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('converted_blobs')) return;
    return new Promise((resolve) => {
      const tx = db.transaction('converted_blobs', 'readwrite');
      tx.objectStore('converted_blobs').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    return null;
  }
}

export async function getSyncedIdbCacheStats() {
  const empty = {
    totalBlobBytes: 0,
    syncedBlobBytes: 0,
    unsyncedBlobBytes: 0,
    blobCount: 0,
    syncedBlobCount: 0,
    unsyncedBlobCount: 0
  };
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('files')) return empty;
    return await new Promise((resolve) => {
      const tx = db.transaction('files', 'readonly');
      const req = tx.objectStore('files').getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? req.result : [];
        let totalBlobBytes = 0;
        let syncedBlobBytes = 0;
        let unsyncedBlobBytes = 0;
        let blobCount = 0;
        let syncedBlobCount = 0;
        let unsyncedBlobCount = 0;
        for (const rec of list) {
          if (!rec || !rec.blob) continue;
          const bLen = rec.blob.size ?? rec.blob.byteLength ?? 0;
          if (bLen <= 0) continue;
          const isCloudBacked = Boolean(
            rec.telegramFileId ||
            (Array.isArray(rec.parts) && rec.parts.length > 0) ||
            rec.storagePath
          ) && rec.syncedToCloud !== false;
          blobCount++;
          totalBlobBytes += bLen;
          if (isCloudBacked) {
            syncedBlobCount++;
            syncedBlobBytes += bLen;
          } else {
            unsyncedBlobCount++;
            unsyncedBlobBytes += bLen;
          }
        }
        resolve({
          totalBlobBytes,
          syncedBlobBytes,
          unsyncedBlobBytes,
          blobCount,
          syncedBlobCount,
          unsyncedBlobCount
        });
      };
      req.onerror = () => resolve(empty);
    });
  } catch {
    return empty;
  }
}

// Safely evicts ONLY local IndexedDB blob copies of files ALREADY safely stored in Cloud Vault.
// NEVER deletes file metadata records and NEVER clears unsynced local uploads.
export async function pruneSyncedIdbBlobs(maxSyncedBytes = 150 * 1024 * 1024, { keepThumbBytes = 128 * 1024 } = {}) {
  const result = {
    beforeBytes: 0,
    afterBytes: 0,
    freedBytes: 0,
    clearedCount: 0,
    unsyncedProtectedCount: 0
  };
  try {
    const db = await initDB();
    if (!db || !db.objectStoreNames.contains('files')) return result;

    const allRecs = await new Promise((resolve) => {
      const tx = db.transaction('files', 'readonly');
      const req = tx.objectStore('files').getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });

    const syncedWithBlob = [];
    for (const rec of allRecs) {
      if (!rec || !rec.blob) continue;
      const bLen = rec.blob.size ?? rec.blob.byteLength ?? 0;
      if (bLen <= 0) continue;
      const isCloudBacked = Boolean(
        rec.telegramFileId ||
        (Array.isArray(rec.parts) && rec.parts.length > 0) ||
        rec.storagePath
      ) && rec.syncedToCloud !== false;
      if (isCloudBacked) {
        result.beforeBytes += bLen;
        syncedWithBlob.push({ rec, bLen });
      } else {
        result.unsyncedProtectedCount++;
      }
    }

    const cap = Math.max(0, Number(maxSyncedBytes) || 0);
    if (result.beforeBytes <= cap) {
      result.afterBytes = result.beforeBytes;
      return result;
    }

    // Evict large/older synced blobs first while keeping small thumbnails longest when cap > 0
    syncedWithBlob.sort((a, b) => {
      if (cap > 0) {
        const aSmall = a.bLen <= keepThumbBytes ? 1 : 0;
        const bSmall = b.bLen <= keepThumbBytes ? 1 : 0;
        if (aSmall !== bSmall) return aSmall - bSmall;
      }
      const aTs = Date.parse(a.rec.updatedAt || a.rec.createdAt || 0) || 0;
      const bTs = Date.parse(b.rec.updatedAt || b.rec.createdAt || 0) || 0;
      return aTs - bTs;
    });

    let remainingBytes = result.beforeBytes;
    const toClear = [];
    for (const item of syncedWithBlob) {
      if (remainingBytes <= cap) break;
      toClear.push(item.rec);
      remainingBytes = Math.max(0, remainingBytes - item.bLen);
      result.freedBytes += item.bLen;
      result.clearedCount++;
    }
    result.afterBytes = remainingBytes;

    if (toClear.length === 0) return result;

    await new Promise((resolve) => {
      const tx = db.transaction('files', 'readwrite');
      const store = tx.objectStore('files');
      for (const rec of toClear) {
        store.put({ ...rec, blob: null });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });

    // Strip blobs from LS backup too without deleting file metadata
    putLSBulk(
      LS_FILES_KEY,
      toClear.map(rec => ({ ...rec, blob: null }))
    );

    return result;
  } catch {
    return result;
  }
}
