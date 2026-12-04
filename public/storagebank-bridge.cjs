// StorageBank Native Windows Cloud Drive Engine (v8.8 - Smooth Full VFS + Non-C: Cache Offload + 6-Channel 19MB Direct)
// - Works on ANY Windows PC & ANY user account (local .env OR Vercel /api proxies + Supabase direct sync)
// - Mounts as a true global kernel NTFS drive (Z:) visible to Explorer, UAC installers (BlueStacks/MSI), and SYSTEM services
// - Automatic zero-data-loss local cache cleaner + strict MB cap linked live with Web Vault for all users

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { exec, execFile, execSync, spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const IS_BRIDGE_ELEVATED = (() => {
  try {
    execSync('net session', { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
})();

const PROGRAMDATA_SB_DIR = path.join(process.env.ProgramData || 'C:\\ProgramData', 'StorageBank');
const SYSTEM_MOUNT_SCRIPT = path.join(PROGRAMDATA_SB_DIR, 'run-system-mount.ps1');
const SYSTEM_SPEC_FILE = path.join(PROGRAMDATA_SB_DIR, 'state', 'mount-spec.json');
const SYSTEM_LOGS_DIR = path.join(PROGRAMDATA_SB_DIR, 'logs');
const SYSTEM_CACHE_ROOT = path.join(PROGRAMDATA_SB_DIR, 'cache');

const KEEP_ALIVE_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 48, keepAliveMsecs: 15000 });
const KEEP_ALIVE_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 48, keepAliveMsecs: 15000 });

// Load local .env automatically when running inside a dev workspace
(function loadLocalEnv() {
  try {
    const candidates = [path.join(__dirname, '.env'), path.join(process.cwd(), '.env')];
    for (const envPath of candidates) {
      if (!fs.existsSync(envPath)) continue;
      const raw = fs.readFileSync(envPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (key && !process.env[key]) {
          process.env[key] = val;
        }
      }
    }
  } catch { }
})();

const PORT = 8080;
let BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || process.env.VITE_TELEGRAM_BOT_TOKEN || '';
let CHAT_ID = process.env.TELEGRAM_CHAT_ID || process.env.VITE_TELEGRAM_CHAT_ID || '';
let CHAT_IDS = (() => {
  const raw = [
    process.env.TELEGRAM_CHAT_IDS || '',
    process.env.VITE_TELEGRAM_CHAT_IDS || '',
    CHAT_ID || ''
  ].join(',');
  const out = [];
  for (const t of raw.split(/[\s,;]+/)) {
    const c = t.trim();
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
})();
if (!CHAT_ID && CHAT_IDS.length > 0) CHAT_ID = CHAT_IDS[0];
let directCfgLastFetchedAt = 0;
let directCfgInFlight = null;
const directChannelCooldownUntil = new Map();
let directShardCursor = 0;

const STORAGEBANK_DATA_DIR = path.join(process.env.APPDATA || os.tmpdir(), 'StorageBank');
const VAULT_CACHE_FILE = path.join(STORAGEBANK_DATA_DIR, 'vault-cache.json');
const BRIDGE_CONFIG_FILE = path.join(STORAGEBANK_DATA_DIR, 'bridge-config.json');
const DEVICE_ID_FILE = path.join(STORAGEBANK_DATA_DIR, 'device-id.txt');
const DEFAULT_SUPABASE_URL = process.env.VITE_SUPABASE_URL || 'https://nshouyvazixvyvxdbvwc.supabase.co';
const DEFAULT_SUPABASE_KEY = process.env.VITE_SUPABASE_ANON_KEY || 'sb_publishable_i6WOKuVsV76wfEa6okBagg_xzEMzBrD';

function getOrCreateDeviceId() {
  const hostSlug = (os.hostname() || 'winpc').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24);
  try {
    if (!fs.existsSync(STORAGEBANK_DATA_DIR)) fs.mkdirSync(STORAGEBANK_DATA_DIR, { recursive: true });
    if (fs.existsSync(DEVICE_ID_FILE)) {
      const existing = fs.readFileSync(DEVICE_ID_FILE, 'utf8').trim();
      if (existing) return existing;
    }
    const created = `pc-${hostSlug}-${Date.now().toString(36).slice(-4)}`;
    fs.writeFileSync(DEVICE_ID_FILE, created, 'utf8');
    return created;
  } catch {
    return `pc-${hostSlug}`;
  }
}

const DEVICE_ID = getOrCreateDeviceId();
const DEVICE_NAME = os.hostname() || 'Windows PC';
const PC_DRIVE_ID_PREFIX = `pcdrv_${DEVICE_ID}_`;

function isThisPcDriveId(id) {
  return typeof id === 'string' && id.startsWith(PC_DRIVE_ID_PREFIX);
}

let bridgeConfig = {
  apiOrigin: '',
  supabaseUrl: DEFAULT_SUPABASE_URL,
  supabaseAnonKey: DEFAULT_SUPABASE_KEY,
  userId: null,
  userEmail: null,
  accessToken: null,
  refreshToken: null,
  cachePolicy: {
    autoCleanEnabled: true,
    maxPcCacheMb: 512,
    vfsMaxAgeMin: 5,
    maxWebCacheMb: 150,
    minFreeGb: 2
  }
};

function normalizeBridgeCachePolicy(raw = {}) {
  return {
    autoCleanEnabled: raw?.autoCleanEnabled !== false,
    maxPcCacheMb: Math.min(2048, Math.max(128, Number(raw?.maxPcCacheMb) || 512)),
    vfsMaxAgeMin: Math.min(60, Math.max(2, Number(raw?.vfsMaxAgeMin) || 5)),
    maxWebCacheMb: Math.min(1024, Math.max(25, Number(raw?.maxWebCacheMb) || 150)),
    minFreeGb: Math.min(10, Math.max(1, Number(raw?.minFreeGb) || 2))
  };
}

function getEffectiveReadCacheCapBytes() {
  const cp = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
  return Math.min(256 * 1024 * 1024, Math.max(32 * 1024 * 1024, Math.floor(cp.maxPcCacheMb * 0.25) * 1024 * 1024));
}

function loadBridgeConfig() {
  try {
    if (!fs.existsSync(BRIDGE_CONFIG_FILE)) return;
    const raw = fs.readFileSync(BRIDGE_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      bridgeConfig = {
        ...bridgeConfig,
        ...parsed,
        supabaseUrl: parsed.supabaseUrl || DEFAULT_SUPABASE_URL,
        supabaseAnonKey: parsed.supabaseAnonKey || DEFAULT_SUPABASE_KEY,
        cachePolicy: normalizeBridgeCachePolicy(parsed.cachePolicy || bridgeConfig.cachePolicy)
      };
    }
  } catch { }
}

function saveBridgeConfig(patch = {}) {
  try {
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined && v !== null && v !== '') {
        const nextVal = k === 'cachePolicy' && typeof v === 'object' ? normalizeBridgeCachePolicy(v) : v;
        if (JSON.stringify(bridgeConfig[k]) !== JSON.stringify(nextVal)) {
          bridgeConfig[k] = nextVal;
          changed = true;
        }
      }
    }
    if (!changed && fs.existsSync(BRIDGE_CONFIG_FILE)) return;
    if (!fs.existsSync(STORAGEBANK_DATA_DIR)) fs.mkdirSync(STORAGEBANK_DATA_DIR, { recursive: true });
    const tmp = `${BRIDGE_CONFIG_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...bridgeConfig, deviceId: DEVICE_ID, deviceName: DEVICE_NAME }, null, 2), 'utf8');
    fs.renameSync(tmp, BRIDGE_CONFIG_FILE);
  } catch { }
}

loadBridgeConfig();

const MIN_DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024 * 1024; // 5 TB PC Drive half of Free Tier (10 TB total)

function normalizeBridgePlanName(planName = '') {
  if (!planName) return 'Free Tier (10 TB)';
  const lower = String(planName).toLowerCase();
  if (lower.includes('512 gb') || lower === 'free tier (1 tb)' || (lower.includes('free') && lower.includes('1 tb'))) {
    return 'Free Tier (10 TB)';
  }
  if (lower === 'pro tier (2 tb)') return 'Pro Tier (20 TB)';
  if (lower === 'ultra tier (10 tb)') return 'Ultra Tier (50 TB)';
  return String(planName);
}

let vaultState = {
  userId: bridgeConfig.userId || null,
  driveName: 'StorageBank Cloud',
  driveLetter: 'Z:',
  planName: 'Free Tier (10 TB)',
  quotaBytes: MIN_DEFAULT_QUOTA_BYTES,
  usedBytes: 0,
  folders: [],
  files: [],
  mountedDrives: []
};

// RAM LRU cache + transient write-back spool for NVMe-speed Explorer transfers (auto-cleaned after cloud sync)
const memoryBlobCache = new Map();
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const RAM_STAGE_LIMIT = 48 * 1024 * 1024;
const MAX_FILE_SPOOL_BYTES = 1536 * 1024 * 1024; // 1.5 GB fast local write-back cap
const MAX_TOTAL_SPOOL_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB total active spool cap
const SPOOL_DIR = path.join(os.tmpdir(), 'StorageBank-Spool');
const activeSpoolFiles = new Map(); // fileId -> { spoolPath, size, ready }
let activeSpoolBytes = 0;

function cleanOrphanedSpools() {
  try {
    if (!fs.existsSync(SPOOL_DIR)) return;
    for (const entry of fs.readdirSync(SPOOL_DIR)) {
      if (entry.endsWith('.spool')) {
        try { fs.unlinkSync(path.join(SPOOL_DIR, entry)); } catch { }
      }
    }
  } catch { }
}
cleanOrphanedSpools();

const CLIPBOARD_STAGE_DIR = path.join(os.tmpdir(), 'StorageBank-Clipboard');
function cleanOldClipboardStages() {
  try {
    if (!fs.existsSync(CLIPBOARD_STAGE_DIR)) return;
    const cutoff = Date.now() - 20 * 60 * 1000;
    for (const entry of fs.readdirSync(CLIPBOARD_STAGE_DIR)) {
      const full = path.join(CLIPBOARD_STAGE_DIR, entry);
      try {
        const st = fs.statSync(full);
        if ((st.mtimeMs || st.ctimeMs || 0) < cutoff) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch { }
    }
  } catch { }
}
cleanOldClipboardStages();

function sanitizeWindowsSegment(seg, fallback = 'item') {
  const cleaned = String(seg || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned.slice(0, 180);
}

function resolveSafeStagePath(stageRoot, relativePath) {
  const rawParts = String(relativePath || '').split(/[\\/]+/).filter(Boolean);
  if (rawParts.length === 0) return null;
  const safeParts = rawParts.map((p, idx) => sanitizeWindowsSegment(p, idx === rawParts.length - 1 ? 'file' : 'folder'));
  const target = path.resolve(stageRoot, ...safeParts);
  const rootWithSep = stageRoot.endsWith(path.sep) ? stageRoot : stageRoot + path.sep;
  if (!target.startsWith(rootWithSep)) return null;
  return target;
}

async function resolveBufferForExternalFile(item, isAborted = null) {
  if (!item) return null;
  const idLower = item.id ? String(item.id).toLowerCase() : '';
  const tgLower = item.telegramFileId ? `tg:${String(item.telegramFileId).toLowerCase()}` : null;
  const isPackItem = !item.isChunked && Boolean(item.telegramFileId) && Number.isFinite(Number(item.packOffset)) && Number.isFinite(Number(item.packLength)) && Number(item.packLength) >= 0;

  const spoolEntry = item.id ? activeSpoolFiles.get(item.id) : null;
  if (spoolEntry && spoolEntry.ready && spoolEntry.spoolPath && fs.existsSync(spoolEntry.spoolPath)) {
    return await fs.promises.readFile(spoolEntry.spoolPath);
  }

  const ramCached =
    (idLower && memoryBlobCache.get(idLower)) ||
    (!isPackItem && tgLower ? memoryBlobCache.get(tgLower) : null);
  if (ramCached) return ramCached;

  const readEntry =
    (idLower && getReadCacheEntry(idLower)) ||
    (!isPackItem && tgLower ? getReadCacheEntry(tgLower) : null);
  if (readEntry) {
    return await fs.promises.readFile(readEntry.filePath);
  }

  if (Number(item.size) === 0 && !item.telegramFileId && !item.storagePath && !(Array.isArray(item.parts) && item.parts.length > 0)) {
    return Buffer.alloc(0);
  }

  if (isPackItem) {
    const off = Number(item.packOffset);
    const len = Number(item.packLength);
    if (len === 0) return Buffer.alloc(0);
    const packBuf = await fetchBufferFromTelegramCloud(item.telegramFileId, isAborted);
    return Buffer.from(packBuf.subarray(off, off + len));
  }

  if (Array.isArray(item.parts) && item.parts.length > 0) {
    const sorted = [...item.parts].sort((a, b) => (a.partIndex || 0) - (b.partIndex || 0));
    const bufs = [];
    for (const p of sorted) {
      if (isAborted && isAborted()) throw new Error('Request aborted');
      bufs.push(await fetchBufferFromTelegramCloud(p.fileId, isAborted));
    }
    return Buffer.concat(bufs);
  }

  if (item.telegramFileId) {
    return await fetchBufferFromTelegramCloud(item.telegramFileId, isAborted);
  }

  if (item.storagePath) {
    return await fetchSupabaseStorageBuffer(item.storagePath);
  }

  return null;
}

function releaseSpoolFile(fileId) {
  const entry = activeSpoolFiles.get(fileId);
  if (!entry) return;
  activeSpoolFiles.delete(fileId);
  activeSpoolBytes = Math.max(0, activeSpoolBytes - (entry.size || 0));
  if (entry.spoolPath) {
    fs.unlink(entry.spoolPath, () => { });
  }
}

// Bounded persistent SSD read-through LRU cache (512 MB cap in %LOCALAPPDATA%\StorageBank\ReadCache)
const LOCAL_APPDATA_DIR = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const READ_CACHE_DIR = path.join(LOCAL_APPDATA_DIR, 'StorageBank', 'ReadCache');
const MAX_READ_CACHE_BYTES = 128 * 1024 * 1024;
const diskReadCacheMap = new Map(); // normalizedKey -> { filePath, size, atime }
const inFlightReadCacheWrites = new Set();
let diskReadCacheBytes = 0;

function hydratePersistentReadCache() {
  try {
    if (!fs.existsSync(READ_CACHE_DIR)) return;
    const entries = [];
    for (const entry of fs.readdirSync(READ_CACHE_DIR)) {
      const fullPath = path.join(READ_CACHE_DIR, entry);
      if (entry.endsWith('.tmp')) {
        try { fs.unlinkSync(fullPath); } catch { }
        continue;
      }
      if (!entry.endsWith('.bin')) continue;
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size <= 0) {
          fs.unlinkSync(fullPath);
          continue;
        }
        entries.push({ key: `hash:${entry.slice(0, -4)}`, filePath: fullPath, size: st.size, atime: st.mtimeMs || st.ctimeMs || Date.now() });
      } catch { }
    }
    entries.sort((a, b) => a.atime - b.atime);
    for (const item of entries) {
      diskReadCacheMap.set(item.key, { filePath: item.filePath, size: item.size, atime: item.atime });
      diskReadCacheBytes += item.size;
    }
    while (diskReadCacheBytes > MAX_READ_CACHE_BYTES && diskReadCacheMap.size > 0) {
      const oldestKey = diskReadCacheMap.keys().next().value;
      deleteReadCacheKey(oldestKey);
    }
  } catch { }
}
hydratePersistentReadCache();

function clearAllReadCache() {
  diskReadCacheMap.clear();
  diskReadCacheBytes = 0;
  try {
    if (!fs.existsSync(READ_CACHE_DIR)) return;
    for (const entry of fs.readdirSync(READ_CACHE_DIR)) {
      if (entry.endsWith('.bin') || entry.endsWith('.tmp')) {
        try { fs.unlinkSync(path.join(READ_CACHE_DIR, entry)); } catch { }
      }
    }
  } catch { }
}

function deleteReadCacheKey(key) {
  if (!key) return;
  const k = String(key).toLowerCase();
  const entry = diskReadCacheMap.get(k);
  if (!entry) return;
  diskReadCacheMap.delete(k);
  diskReadCacheBytes = Math.max(0, diskReadCacheBytes - (entry.size || 0));
  if (entry.filePath) {
    fs.unlink(entry.filePath, () => { });
  }
}

function getReadCacheEntry(key) {
  if (!key) return null;
  const k = String(key).toLowerCase();
  const safeHash = crypto.createHash('sha1').update(k).digest('hex');
  const hashKey = `hash:${safeHash}`;
  let mapKey = diskReadCacheMap.has(k) ? k : (diskReadCacheMap.has(hashKey) ? hashKey : null);
  let entry = mapKey ? diskReadCacheMap.get(mapKey) : null;

  if (!entry) {
    const directPath = path.join(READ_CACHE_DIR, `${safeHash}.bin`);
    try {
      const st = fs.statSync(directPath);
      if (st.isFile() && st.size > 0) {
        entry = { filePath: directPath, size: st.size, atime: Date.now() };
        mapKey = hashKey;
        diskReadCacheMap.set(mapKey, entry);
        diskReadCacheBytes += st.size;
      }
    } catch { }
  }
  if (!entry || !entry.filePath) return null;
  try {
    if (!fs.existsSync(entry.filePath)) {
      if (mapKey) diskReadCacheMap.delete(mapKey);
      diskReadCacheBytes = Math.max(0, diskReadCacheBytes - (entry.size || 0));
      return null;
    }
    if (mapKey) {
      diskReadCacheMap.delete(mapKey);
      entry.atime = Date.now();
      diskReadCacheMap.set(mapKey, entry);
    }
    return entry;
  } catch {
    return null;
  }
}

async function writeReadCacheAsync(key, buf) {
  if (!key || !Buffer.isBuffer(buf) || buf.length === 0 || buf.length > 48 * 1024 * 1024) return;
  const k = String(key).toLowerCase();
  if (inFlightReadCacheWrites.has(k)) return;
  inFlightReadCacheWrites.add(k);
  try {
    await fs.promises.mkdir(READ_CACHE_DIR, { recursive: true });
    const safeName = crypto.createHash('sha1').update(k).digest('hex');
    const hashKey = `hash:${safeName}`;
    deleteReadCacheKey(k);
    deleteReadCacheKey(hashKey);
    while (diskReadCacheBytes + buf.length > getEffectiveReadCacheCapBytes() && diskReadCacheMap.size > 0) {
      const oldestKey = diskReadCacheMap.keys().next().value;
      deleteReadCacheKey(oldestKey);
    }
    const finalPath = path.join(READ_CACHE_DIR, `${safeName}.bin`);
    const tmpPath = path.join(READ_CACHE_DIR, `${safeName}.${Date.now()}.tmp`);
    await fs.promises.writeFile(tmpPath, buf);
    await fs.promises.rename(tmpPath, finalPath);
    diskReadCacheMap.set(hashKey, { filePath: finalPath, size: buf.length, atime: Date.now() });
    diskReadCacheBytes += buf.length;
  } catch {
  } finally {
    inFlightReadCacheWrites.delete(k);
  }
}

let currentCacheBytes = 0;
const pendingExplorerEvents = [];
let lastExplorerMutationAt = 0;
let lastBrowserSyncAt = 0;
let persistStateTimer = null;

function wipeAllPersistentVfsCaches() {
  try {
    const dirs = [os.tmpdir(), path.join(LOCAL_APPDATA_DIR, 'StorageBank'), SYSTEM_CACHE_ROOT];
    for (const root of dirs) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root)) {
        if (/^(?:StorageBank-)?VfsCache-/i.test(entry)) {
          fs.rm(path.join(root, entry), { recursive: true, force: true }, () => { });
        }
      }
    }
  } catch { }
}

let lastAutoCleanAt = null;
let lastAutoCleanFreedBytes = 0;
let autoCleanScheduleTimer = null;
let cleanRunning = false;

function getDirSizeAndCountSync(dirPath, maxEntries = 4000) {
  let bytes = 0;
  let filesCount = 0;
  const stack = [dirPath];
  while (stack.length > 0 && filesCount < maxEntries) {
    const cur = stack.pop();
    let list;
    try { list = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of list) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          bytes += fs.statSync(full).size || 0;
          filesCount++;
        } catch { }
      }
    }
  }
  return { bytes, filesCount };
}

let activeCacheDrive = 'C:';

function pickBestCacheDriveSync(excludeLetterClean = 'Z') {
  const skip = String(excludeLetterClean || '').replace(':', '').trim().toUpperCase();
  let bestDrive = 'C:';
  let bestFree = -1;
  if (typeof fs.statfsSync === 'function') {
    for (let code = 68; code <= 90; code++) {
      const ch = String.fromCharCode(code);
      if (ch === skip) continue;
      const root = `${ch}:\\`;
      try {
        if (!fs.existsSync(root)) continue;
        const sfs = fs.statfsSync(root);
        const bsize = Number(sfs.bsize || 4096);
        const totalBytes = Number(sfs.blocks || 0) * bsize;
        const freeBytes = Number(sfs.bavail || 0) * bsize;
        // Skip tiny partitions (< 4 GB free) and virtual cloud mounts (> 20 TB)
        if (freeBytes < 4 * 1024 * 1024 * 1024) continue;
        if (totalBytes > 20 * 1024 * 1024 * 1024 * 1024) continue;
        // Verify writable
        const testDir = path.join(root, 'StorageBank-Cache');
        if (!fs.existsSync(testDir)) fs.mkdirSync(testDir, { recursive: true });
        if (freeBytes > bestFree) {
          bestFree = freeBytes;
          bestDrive = `${ch}:`;
        }
      } catch { }
    }
  }
  activeCacheDrive = bestDrive;
  return bestDrive;
}

async function queryLiveCacheStats() {
  const cp = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
  let vfsCacheBytes = 0;
  let vfsFileCount = 0;
  let vfsUploadsQueued = 0;

  for (const m of activeWinFspMounts.values()) {
    let gotRc = false;
    if (m.rcPort) {
      try {
        const rcRes = await fetch(`http://127.0.0.1:${m.rcPort}/vfs/stats`, {
          method: 'POST',
          signal: AbortSignal.timeout(600)
        });
        if (rcRes.ok) {
          const st = await rcRes.json().catch(() => null);
          if (st?.diskCache) {
            vfsCacheBytes += Number(st.diskCache.bytesUsed || 0);
            vfsFileCount += Number(st.diskCache.files || 0);
            vfsUploadsQueued += Number(st.diskCache.uploadsInProgress || 0) + Number(st.diskCache.uploadsQueued || 0);
            gotRc = true;
          }
        }
      } catch { }
    }
    if (!gotRc && m.vfsCacheDir && fs.existsSync(m.vfsCacheDir)) {
      const s = getDirSizeAndCountSync(m.vfsCacheDir);
      vfsCacheBytes += s.bytes;
      vfsFileCount += s.filesCount;
    }
  }

  const spoolStats = fs.existsSync(SPOOL_DIR) ? getDirSizeAndCountSync(SPOOL_DIR, 2000) : { bytes: 0, filesCount: 0 };
  const clipStats = fs.existsSync(CLIPBOARD_STAGE_DIR) ? getDirSizeAndCountSync(CLIPBOARD_STAGE_DIR, 2000) : { bytes: 0, filesCount: 0 };
  let cDriveFreeBytes = null;
  try {
    if (typeof fs.statfsSync === 'function') {
      const sfs = fs.statfsSync(LOCAL_APPDATA_DIR);
      cDriveFreeBytes = Number(sfs.bavail || 0) * Number(sfs.bsize || 4096);
    }
  } catch { }

  const readCacheBytes = Math.max(0, diskReadCacheBytes);
  const totalDiskCacheBytes = vfsCacheBytes + readCacheBytes + spoolStats.bytes + clipStats.bytes;
  return {
    totalDiskCacheBytes,
    vfsCacheBytes,
    vfsFileCount,
    readCacheBytes,
    spoolBytes: spoolStats.bytes,
    clipboardBytes: clipStats.bytes,
    activeUploadsCount: activeTelegramUploads + telegramUploadQueue.length + activeSpoolFiles.size + pendingBackgroundUploadIds.size + vfsUploadsQueued + activeWebDavWrites,
    cacheDrive: activeCacheDrive,
    cDriveFreeBytes,
    maxPcCacheBytes: cp.maxPcCacheMb * 1024 * 1024,
    lastCleanedAt: lastAutoCleanAt,
    lastFreedBytes: lastAutoCleanFreedBytes
  };
}

// Safely cleans ONLY disposable caches & dead orphans. NEVER deletes cloud vault files or active uploads.
async function runSafeCacheCleaner({ aggressive = false } = {}) {
  if (cleanRunning) return { freedBytes: 0, cacheStats: await queryLiveCacheStats() };
  cleanRunning = true;
  let freedBytes = 0;
  try {
    const cp = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
    let readCap = getEffectiveReadCacheCapBytes();

    let cFree = null;
    try {
      if (typeof fs.statfsSync === 'function') {
        const sfs = fs.statfsSync(LOCAL_APPDATA_DIR);
        cFree = Number(sfs.bavail || 0) * Number(sfs.bsize || 4096);
      }
    } catch { }
    if (cFree !== null && cFree < cp.minFreeGb * 1024 * 1024 * 1024) {
      readCap = Math.min(readCap, 32 * 1024 * 1024);
    }

    // 1. ReadCache cleanup (purely read-through copies of files already stored in Telegram Cloud)
    if (aggressive) {
      freedBytes += diskReadCacheBytes;
      clearAllReadCache();
      // Trim RAM cache down to 32 MB on manual clean
      while (currentCacheBytes > 32 * 1024 * 1024 && memoryBlobCache.size > 0) {
        const oldK = memoryBlobCache.keys().next().value;
        const oldB = memoryBlobCache.get(oldK);
        memoryBlobCache.delete(oldK);
        if (oldB) currentCacheBytes = Math.max(0, currentCacheBytes - oldB.length);
      }
    } else {
      while (diskReadCacheBytes > readCap && diskReadCacheMap.size > 0) {
        const oldestKey = diskReadCacheMap.keys().next().value;
        const entry = diskReadCacheMap.get(oldestKey);
        freedBytes += entry?.size || 0;
        deleteReadCacheKey(oldestKey);
      }
    }

    // 2. Unreferenced orphan .spool cleanup (> 2h old AND never in activeSpoolFiles)
    if (fs.existsSync(SPOOL_DIR)) {
      const activePaths = new Set(Array.from(activeSpoolFiles.values()).map(e => path.resolve(e.spoolPath || '')));
      const spoolCut = Date.now() - 2 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(SPOOL_DIR)) {
        const full = path.join(SPOOL_DIR, name);
        if (activePaths.has(path.resolve(full))) continue;
        try {
          const st = fs.statSync(full);
          if ((st.mtimeMs || st.ctimeMs || 0) < spoolCut) {
            fs.unlinkSync(full);
            freedBytes += st.size || 0;
          }
        } catch { }
      }
    }

    // 3. Clipboard staging cleanup (keeps active/recent < 20m or trims if over 256MB)
    if (fs.existsSync(CLIPBOARD_STAGE_DIR)) {
      const clipMaxAge = aggressive ? 15 * 1000 : 20 * 60 * 1000;
      const nowMs = Date.now();
      const kept = [];
      for (const entry of fs.readdirSync(CLIPBOARD_STAGE_DIR)) {
        const full = path.join(CLIPBOARD_STAGE_DIR, entry);
        try {
          const st = fs.statSync(full);
          const sz = getDirSizeAndCountSync(full, 2000).bytes;
          if (nowMs - (st.mtimeMs || st.ctimeMs || 0) > clipMaxAge) {
            fs.rmSync(full, { recursive: true, force: true });
            freedBytes += sz;
          } else {
            kept.push({ full, mtime: st.mtimeMs || st.ctimeMs || 0, sz });
          }
        } catch { }
      }
      let clipTotal = kept.reduce((acc, k) => acc + k.sz, 0);
      const maxClipBytes = Math.max(128, Math.floor(cp.maxPcCacheMb * 0.5)) * 1024 * 1024;
      kept.sort((a, b) => a.mtime - b.mtime);
      while (clipTotal > maxClipBytes && kept.length > 1) {
        const victim = kept.shift();
        try {
          fs.rmSync(victim.full, { recursive: true, force: true });
          clipTotal -= victim.sz;
          freedBytes += victim.sz;
        } catch { break; }
      }
    }

    // 4. Stale temp op-*.ps1 PowerShell helper files (> 5 minutes)
    if (fs.existsSync(STORAGEBANK_DATA_DIR)) {
      const psCut = Date.now() - 5 * 60 * 1000;
      for (const name of fs.readdirSync(STORAGEBANK_DATA_DIR)) {
        if (!/^op-.*\.ps1$/i.test(name)) continue;
        const full = path.join(STORAGEBANK_DATA_DIR, name);
        try {
          const st = fs.statSync(full);
          if ((st.mtimeMs || st.ctimeMs || 0) < psCut) {
            fs.unlinkSync(full);
            freedBytes += st.size || 0;
          }
        } catch { }
      }
    }

    // 5. Inactive unmounted VfsCache-<otherLetter> directories
    const activeLtrs = new Set(Array.from(activeWinFspMounts.keys()).map(l => `vfscache-${l.toLowerCase()}`));
    for (const root of [path.join(LOCAL_APPDATA_DIR, 'StorageBank'), SYSTEM_CACHE_ROOT, os.tmpdir()]) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root)) {
        const lower = entry.toLowerCase();
        if (!/^(?:storagebank-)?vfscache-[a-z]$/i.test(entry)) continue;
        const suffix = lower.replace(/^storagebank-/, '');
        if (activeLtrs.has(suffix)) continue;
        const full = path.join(root, entry);
        try {
          const sz = getDirSizeAndCountSync(full, 4000).bytes;
          fs.rmSync(full, { recursive: true, force: true });
          freedBytes += sz;
        } catch { }
      }
    }

    // 6. Ask active rclone RC mounts to release clean metadata cache & run Go GC (never touches queued uploads)
    if (aggressive) {
      for (const m of activeWinFspMounts.values()) {
        if (!m.rcPort) continue;
        postRcloneRc(m.rcPort, '/fscache/clear', 800);
        postRcloneRc(m.rcPort, '/vfs/forget', 800);
        postRcloneRc(m.rcPort, '/core/gc', 800);
      }
    }

    lastAutoCleanAt = new Date().toISOString();
    lastAutoCleanFreedBytes = freedBytes;
    const cacheStats = await queryLiveCacheStats();
    return { freedBytes, cacheStats };
  } finally {
    cleanRunning = false;
  }
}

function scheduleAutoCacheClean(delayMs = 5000) {
  const cp = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
  if (!cp.autoCleanEnabled || autoCleanScheduleTimer) return;
  autoCleanScheduleTimer = setTimeout(() => {
    autoCleanScheduleTimer = null;
    runSafeCacheCleaner({ aggressive: false }).catch(() => { });
  }, delayMs);
}

function switchUserVaultIfNeeded(incomingUserId) {
  if (!incomingUserId || incomingUserId === 'local') return;
  if (vaultState.userId && vaultState.userId !== incomingUserId) {
    memoryBlobCache.clear();
    currentCacheBytes = 0;
    clearAllReadCache();
    wipeAllPersistentVfsCaches();
    vaultState.files = [];
    vaultState.folders = [];
    vaultState.usedBytes = 0;
    vaultState.mountedDrives = [];
    pendingExplorerEvents.length = 0;
    lastSyncPayloadSig = '';
    initialCloudHydrateDone = false;
    vaultIndexDirty = true;
  }
  vaultState.userId = incomingUserId;
}

function loadPersistedState() {
  try {
    if (!fs.existsSync(VAULT_CACHE_FILE)) return;
    const raw = fs.readFileSync(VAULT_CACHE_FILE, 'utf8');
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const s = parsed.vaultState || {};
      if (s.userId && bridgeConfig.userId && s.userId !== bridgeConfig.userId) {
        return;
      }
      if (s.userId && !vaultState.userId) vaultState.userId = s.userId;
      if (s.driveName) vaultState.driveName = s.driveName;
      if (s.driveLetter) vaultState.driveLetter = s.driveLetter;
      if (s.planName) vaultState.planName = normalizeBridgePlanName(s.planName);
      vaultState.quotaBytes = getPlanQuotaBytes(vaultState.planName);
      if (Array.isArray(s.folders)) {
        vaultState.folders = s.folders.filter(fd => fd && isThisPcDriveId(fd.id));
      }
      if (Array.isArray(s.files)) {
        vaultState.files = s.files.filter(f =>
          f &&
          isThisPcDriveId(f.id) &&
          (Number(f.size || 0) === 0 ||
            Boolean(f.telegramFileId) ||
            (Array.isArray(f.parts) && f.parts.length > 0) ||
            Boolean(f.storagePath))
        );
      }
      vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
      if (Array.isArray(s.mountedDrives)) {
        vaultState.mountedDrives = s.mountedDrives
          .filter(d => d && d.status !== 'unmounted' && d.driveLetter)
          .slice(0, 1);
      }
      pendingExplorerEvents.length = 0;
    }
  } catch (err) {
    console.warn('[Cloud Drive] Could not load vault-cache.json:', err.message);
  }
}

function writePersistedStateSync() {
  try {
    if (!fs.existsSync(STORAGEBANK_DATA_DIR)) {
      fs.mkdirSync(STORAGEBANK_DATA_DIR, { recursive: true });
    }
    const snapshot = JSON.stringify({
      savedAt: new Date().toISOString(),
      vaultState,
      pendingExplorerEvents: []
    });
    const tmpFile = `${VAULT_CACHE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, snapshot, 'utf8');
    fs.renameSync(tmpFile, VAULT_CACHE_FILE);
  } catch (err) {
    console.warn('[Cloud Drive] Persist warning:', err.message);
  }
}

let persistInFlight = false;
let persistQueuedAgain = false;

async function writePersistedStateAsync() {
  if (persistInFlight) {
    persistQueuedAgain = true;
    return;
  }
  persistInFlight = true;
  try {
    await fs.promises.mkdir(STORAGEBANK_DATA_DIR, { recursive: true });
    const snapshot = JSON.stringify({
      savedAt: new Date().toISOString(),
      vaultState,
      pendingExplorerEvents: []
    });
    const tmpFile = `${VAULT_CACHE_FILE}.tmp`;
    await fs.promises.writeFile(tmpFile, snapshot, 'utf8');
    await fs.promises.rename(tmpFile, VAULT_CACHE_FILE);
  } catch (err) {
    console.warn('[Cloud Drive] Async persist warning:', err.message);
  } finally {
    persistInFlight = false;
    if (persistQueuedAgain) {
      persistQueuedAgain = false;
      schedulePersistState();
    }
  }
}

function schedulePersistState() {
  if (persistStateTimer) clearTimeout(persistStateTimer);
  persistStateTimer = setTimeout(() => {
    persistStateTimer = null;
    writePersistedStateAsync();
  }, 6000);
}

loadPersistedState();

let vaultIndexDirty = true;
let foldersByParent = new Map();
let filesByFolder = new Map();
let folderLookupByParentAndName = new Map();
let fileLookupByFolderAndName = new Map();
let lastSyncPayloadSig = '';

function markVaultIndexDirty() {
  vaultIndexDirty = true;
}

function hasReadableSourceForBridge(f) {
  if (!f) return false;
  if (Number(f.size || 0) === 0) return true;
  if (f.telegramFileId || (Array.isArray(f.parts) && f.parts.length > 0) || f.storagePath) return true;
  const fid = f.id ? String(f.id) : '';
  if (fid && (activeSpoolFiles.has(fid) || pendingBackgroundUploadIds.has(fid))) return true;
  const fidLower = fid.toLowerCase();
  if (fidLower && (memoryBlobCache.has(fidLower) || diskReadCacheMap.has(fidLower))) return true;
  return false;
}

function scoreFileCandidateForIndex(f) {
  if (!f) return -1;
  const fid = f.id ? String(f.id) : '';
  const fidLower = fid.toLowerCase();
  let score = 0;
  if (fid && (activeSpoolFiles.has(fid) || pendingBackgroundUploadIds.has(fid))) score += 1000;
  if (f.telegramFileId || (Array.isArray(f.parts) && f.parts.length > 0) || f.storagePath) score += 500;
  if (fidLower && (memoryBlobCache.has(fidLower) || diskReadCacheMap.has(fidLower))) score += 200;
  const ts = Date.parse(f.updatedAt || f.createdAt || 0) || 0;
  return score * 1e13 + ts;
}

function ensureVaultIndex() {
  if (!vaultIndexDirty) return;
  foldersByParent = new Map();
  filesByFolder = new Map();
  folderLookupByParentAndName = new Map();
  fileLookupByFolderAndName = new Map();

  for (const fd of vaultState.folders) {
    if (!fd || fd.inTrash) continue;
    const pKey = fd.parentId && fd.parentId !== 'null' ? String(fd.parentId) : '__ROOT__';
    const nameKey = `${pKey}\u0000${String(fd.name || '').toLowerCase()}`;
    const existingFold = folderLookupByParentAndName.get(nameKey);
    if (!existingFold) {
      folderLookupByParentAndName.set(nameKey, fd);
    } else {
      const curTs = Date.parse(existingFold.updatedAt || existingFold.createdAt || 0) || 0;
      const newTs = Date.parse(fd.updatedAt || fd.createdAt || 0) || 0;
      if (newTs > curTs) {
        folderLookupByParentAndName.set(nameKey, fd);
      }
    }
  }
  for (const fd of folderLookupByParentAndName.values()) {
    const pKey = fd.parentId && fd.parentId !== 'null' ? String(fd.parentId) : '__ROOT__';
    let list = foldersByParent.get(pKey);
    if (!list) {
      list = [];
      foldersByParent.set(pKey, list);
    }
    list.push(fd);
  }

  for (const f of vaultState.files) {
    if (!f || f.inTrash) continue;
    if (Number(f.size || 0) > 0 && !hasReadableSourceForBridge(f)) continue;
    const fKey = f.folderId && f.folderId !== 'null' ? String(f.folderId) : '__ROOT__';
    const nameKey = `${fKey}\u0000${String(f.name || '').toLowerCase()}`;
    const prev = fileLookupByFolderAndName.get(nameKey);
    if (!prev || scoreFileCandidateForIndex(f) > scoreFileCandidateForIndex(prev)) {
      fileLookupByFolderAndName.set(nameKey, f);
    }
  }
  for (const f of fileLookupByFolderAndName.values()) {
    const fKey = f.folderId && f.folderId !== 'null' ? String(f.folderId) : '__ROOT__';
    let list = filesByFolder.get(fKey);
    if (!list) {
      list = [];
      filesByFolder.set(fKey, list);
    }
    list.push(f);
  }

  vaultIndexDirty = false;
}

function cacheBufferInRam(key, buf) {
  if (!Buffer.isBuffer(buf) || buf.length > 128 * 1024 * 1024) return;
  const k = String(key || '').toLowerCase();
  const prev = memoryBlobCache.get(k);
  if (prev) {
    currentCacheBytes = Math.max(0, currentCacheBytes - prev.length);
    memoryBlobCache.delete(k);
  }
  while (currentCacheBytes + buf.length > MAX_CACHE_BYTES && memoryBlobCache.size > 0) {
    const oldestKey = memoryBlobCache.keys().next().value;
    const oldestBuf = memoryBlobCache.get(oldestKey);
    memoryBlobCache.delete(oldestKey);
    if (oldestBuf) {
      currentCacheBytes = Math.max(0, currentCacheBytes - oldestBuf.length);
    }
  }
  memoryBlobCache.set(k, buf);
  currentCacheBytes += buf.length;
}

function formatBytesClean(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const val = bytes / Math.pow(k, i);
  return (val >= 100 ? val.toFixed(0) : val.toFixed(1).replace(/\.0$/, '')) + ' ' + sizes[i];
}

function inferMimeFromName(fileName = '') {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const map = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    csv: 'text/csv',
    txt: 'text/plain',
    md: 'text/markdown',
    html: 'text/html',
    json: 'application/json',
    js: 'text/javascript',
    zip: 'application/zip'
  };
  return map[ext] || 'application/octet-stream';
}

function isSystemJunkFile(name = '') {
  const lower = String(name || '').toLowerCase();
  return (
    lower === 'desktop.ini' ||
    lower === 'thumbs.db' ||
    lower === 'folder.jpg' ||
    lower === 'folder.gif' ||
    lower === 'autorun.inf' ||
    lower.startsWith('._') ||
    lower.startsWith('~$')
  );
}

/**
 * Generate a crisp 64x64 32-bit RGBA Windows .ICO binary with anti-aliased StorageBank Cloud Vault emblem
 */
function generateStorageBankIcoBuffer() {
  const width = 64;
  const height = 64;
  const pixelDataSize = width * height * 4;
  const maskSize = (width * height) / 8;
  const dibHeaderSize = 40;
  const imageSize = dibHeaderSize + pixelDataSize + maskSize;

  const buf = Buffer.alloc(6 + 16 + imageSize, 0);

  buf.writeUInt16LE(0, 0);
  buf.writeUInt16LE(1, 2);
  buf.writeUInt16LE(1, 4);

  buf.writeUInt8(width, 6);
  buf.writeUInt8(height, 7);
  buf.writeUInt8(0, 8);
  buf.writeUInt8(0, 9);
  buf.writeUInt16LE(1, 10);
  buf.writeUInt16LE(32, 12);
  buf.writeUInt32LE(imageSize, 14);
  buf.writeUInt32LE(22, 18);

  const dibOffset = 22;
  buf.writeUInt32LE(dibHeaderSize, dibOffset);
  buf.writeInt32LE(width, dibOffset + 4);
  buf.writeInt32LE(height * 2, dibOffset + 8);
  buf.writeUInt16LE(1, dibOffset + 12);
  buf.writeUInt16LE(32, dibOffset + 14);
  buf.writeUInt32LE(0, dibOffset + 16);
  buf.writeUInt32LE(pixelDataSize + maskSize, dibOffset + 20);

  const pxOffset = dibOffset + dibHeaderSize;

  for (let y = 0; y < height; y++) {
    const py = height - 1 - y;
    for (let x = 0; x < width; x++) {
      const idx = pxOffset + (y * width + x) * 4;
      const dx = Math.max(0, Math.abs(x - 31.5) - 15.5);
      const dy = Math.max(0, Math.abs(py - 31.5) - 15.5);
      const dist = Math.sqrt(dx * dx + dy * dy);

      if (dist > 13.0) {
        buf.writeUInt32LE(0x00000000, idx);
        continue;
      }

      const edgeAlpha = dist > 11.8 ? Math.max(0, Math.min(1, 13.0 - dist)) : 1.0;
      const cLeft = Math.hypot(x - 23.5, py - 36.5) <= 8.8;
      const cTop = Math.hypot(x - 32.0, py - 28.5) <= 10.8;
      const cRight = Math.hypot(x - 41.5, py - 36.5) <= 7.8;
      const cBase = x >= 23 && x <= 42 && py >= 31 && py <= 44.3;
      const isCloud = cLeft || cTop || cRight || cBase;

      if (isCloud) {
        buf[idx] = 255;
        buf[idx + 1] = 255;
        buf[idx + 2] = 255;
        buf[idx + 3] = Math.round(255 * edgeAlpha);
      } else {
        const grad = (x + py) / 128;
        buf[idx] = Math.round(245 - grad * 38);
        buf[idx + 1] = Math.round(108 - grad * 48);
        buf[idx + 2] = Math.round(102 - grad * 32);
        buf[idx + 3] = Math.round(255 * edgeAlpha);
      }
    }
  }

  return buf;
}

const STORAGEBANK_ICO_BUFFER = generateStorageBankIcoBuffer();

function ensurePersistentLogoIco() {
  const appData = process.env.APPDATA || os.tmpdir();
  const dir = path.join(appData, 'StorageBank');
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const icoPath = path.join(dir, 'storagebank_logo.ico');
    fs.writeFileSync(icoPath, STORAGEBANK_ICO_BUFFER);
    return icoPath;
  } catch {
    const fallback = path.join(os.tmpdir(), 'storagebank_logo.ico');
    try { fs.writeFileSync(fallback, STORAGEBANK_ICO_BUFFER); } catch { }
    return fallback;
  }
}

const PERSISTENT_ICO_PATH = ensurePersistentLogoIco();
if (process.argv.includes('--ensure-ico')) {
  process.exit(0);
}

function getClsidForLetter(letter) {
  const clean = (letter || 'Z').replace(':', '').trim().toUpperCase();
  const hexCode = clean.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
  return `{B9E83A14-46C1-4D56-8A33-87E7BC8528${hexCode}}`;
}

function getPlanQuotaBytes(planName = '') {
  const lower = String(planName || '').toLowerCase();
  if (lower.includes('ultra') || lower.includes('50 tb') || lower.includes('enterprise')) {
    return 25 * 1024 * 1024 * 1024 * 1024; // 25 TB PC Drive half of Ultra (50 TB total)
  }
  if (lower.includes('pro') || lower.includes('20 tb') || lower.includes('2 tb') || lower.includes('lifetime')) {
    return 10 * 1024 * 1024 * 1024 * 1024; // 10 TB PC Drive half of Pro (20 TB total)
  }
  return MIN_DEFAULT_QUOTA_BYTES; // 5 TB PC Drive half of Free Tier (10 TB total)
}

function getEffectiveAppOrigin() {
  const raw = String(bridgeConfig.apiOrigin || '').trim().replace(/\/+$/, '');
  return raw;
}

function hasRemoteHttpsProxyOrigin() {
  const origin = getEffectiveAppOrigin();
  return /^https:\/\//i.test(origin) && !/^https:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(origin);
}

function httpRequestBuffer(urlStr, options = {}, bodyBuf = null, redirectsLeft = 4) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      return reject(e);
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const headers = { ...(options.headers || {}) };
    if (bodyBuf && headers['Content-Length'] === undefined) {
      headers['Content-Length'] = bodyBuf.length;
    }

    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || 'GET',
        headers,
        agent: parsed.protocol === 'https:' ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT,
        timeout: options.timeout || 45000
      },
      (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          return httpRequestBuffer(nextUrl, options, bodyBuf, redirectsLeft - 1).then(resolve, reject);
        }
        const chunks = [];
        res.on('data', d => chunks.push(d));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 500,
            headers: res.headers || {},
            buffer: Buffer.concat(chunks)
          });
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Request timeout'));
    });
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function runConcurrentPool(totalCount, concurrency, workerFn) {
  let nextIdx = 0;
  const count = Math.min(Math.max(1, concurrency), totalCount);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIdx < totalCount) {
        const i = nextIdx++;
        await workerFn(i);
      }
    })
  );
}

function hasDirectTelegramCreds() {
  return Boolean(BOT_TOKEN && (CHAT_IDS.length > 0 || CHAT_ID));
}

async function refreshDirectTelegramConfigFromCloud(force = false) {
  if (!force && hasDirectTelegramCreds() && (Date.now() - directCfgLastFetchedAt) < 10 * 60 * 1000) {
    return true;
  }
  const origin = getEffectiveAppOrigin();
  const token = bridgeConfig.accessToken;
  if (!origin || !/^https:\/\//i.test(origin) || !token) return hasDirectTelegramCreds();
  if (directCfgInFlight) return directCfgInFlight;
  directCfgInFlight = (async () => {
    try {
      // Send accessToken in POST JSON body (avoids 8KB-16KB CDN HTTP header limits when user_metadata JWT is large)
      const res = await fetch(`${origin}/api/telegram-upload?mode=direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: token }),
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) return hasDirectTelegramCreds();
      const json = await res.json().catch(() => null);
      if (json?.ok && json.botToken && Array.isArray(json.chatIds) && json.chatIds.length > 0) {
        BOT_TOKEN = String(json.botToken).trim();
        CHAT_IDS = json.chatIds.map(c => String(c).trim()).filter(Boolean);
        CHAT_ID = CHAT_IDS[0] || '';
        directCfgLastFetchedAt = Date.now();
        return true;
      }
    } catch { }
    finally {
      directCfgInFlight = null;
    }
    return hasDirectTelegramCreds();
  })();
  return directCfgInFlight;
}

function getUploadChunkSizeBytes() {
  // Prefer direct 19 MB chunks to Telegram (4.5x larger than Vercel's 4.2 MB limit, zero double-hop)
  if (hasDirectTelegramCreds()) return 19 * 1024 * 1024;
  return Math.floor(4.2 * 1024 * 1024);
}

function canUploadToCloud() {
  return hasDirectTelegramCreds() || Boolean(getEffectiveAppOrigin());
}

function pickDirectChatId() {
  const pool = CHAT_IDS.length > 0 ? CHAT_IDS : (CHAT_ID ? [CHAT_ID] : []);
  if (pool.length === 0) return '';
  const now = Date.now();
  const startIdx = directShardCursor % pool.length;
  directShardCursor = (directShardCursor + 1) % 1000000;
  for (let offset = 0; offset < pool.length; offset++) {
    const cid = pool[(startIdx + offset) % pool.length];
    if ((directChannelCooldownUntil.get(cid) || 0) <= now) return cid;
  }
  return pool[startIdx];
}

async function uploadSingleChunkToTelegramOnce(filename, buffer, caption = '') {
  const safeName = filename || 'vault_file.bin';
  const targetChatId = pickDirectChatId();
  const form = new FormData();
  form.append('chat_id', targetChatId);
  form.append('caption', caption || `StorageBank Cloud Drive: ${safeName}`);
  form.append('document', new Blob([buffer], { type: 'application/octet-stream' }), safeName);

  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120000)
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Invalid Telegram upload response HTTP ${res.status}`);
  }

  if (!json?.ok || res.status === 429) {
    const err = new Error(json?.description || `HTTP ${res.status} Upload error`);
    err.statusCode = res.status;
    err.retryAfter = json?.parameters?.retry_after || 0;
    err.chatId = targetChatId;
    if (res.status === 429 || err.retryAfter > 0) {
      const waitMs = Math.min(120, Math.max(2, Number(err.retryAfter) || 5)) * 1000;
      directChannelCooldownUntil.set(targetChatId, Date.now() + waitMs);
    }
    throw err;
  }

  const msg = json.result;
  const doc = msg.document || msg.video || msg.audio || (msg.photo && msg.photo[msg.photo.length - 1]);
  return {
    fileId: doc ? doc.file_id : null,
    messageId: msg.message_id
  };
}

async function uploadSingleChunkViaAppProxy(filename, buffer, caption = '') {
  const origin = getEffectiveAppOrigin();
  if (!origin) throw new Error('No cloud app origin configured for remote proxy upload');

  const maxNetRetries = 3;
  const maxRlRetries = 10;
  let netAttempt = 0;
  let rlAttempt = 0;

  while (netAttempt < maxNetRetries && rlAttempt <= maxRlRetries) {
    await waitForBridgeTelegramUploadSlot();
    try {
      const res = await fetch(`${origin}/api/telegram-upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(filename || 'vault_file.bin'),
          'X-Caption': encodeURIComponent(caption || '')
        },
        body: buffer,
        signal: AbortSignal.timeout(45000)
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.ok && json?.fileId) {
        return { fileId: json.fileId, messageId: json.messageId };
      }
      if (res.status === 429) {
        const waitSec = json.retryAfter || 5;
        recordBridgeTelegramRateLimit(waitSec);
        rlAttempt++;
        continue;
      }
      if (res.status >= 500 && netAttempt + 1 < maxNetRetries) {
        netAttempt++;
        await new Promise(r => setTimeout(r, netAttempt * 1200));
        continue;
      }
      throw new Error(json?.error || `Cloud proxy upload HTTP ${res.status}`);
    } catch (err) {
      netAttempt++;
      if (netAttempt >= maxNetRetries) throw err;
      await new Promise(r => setTimeout(r, netAttempt * 1200));
    }
  }
  throw new Error('Cloud proxy upload failed after retries');
}

let tgBridgeRateLimitUntil = 0;
let tgBridgeAdaptiveSpacingMs = 200;
let tgBridgeLastDispatchAt = 0;
let tgBridgeGateChain = Promise.resolve();

function recordBridgeTelegramRateLimit(retryAfterSec) {
  const sec = Math.min(120, Math.max(2, Number(retryAfterSec) || 5));
  tgBridgeRateLimitUntil = Math.max(tgBridgeRateLimitUntil, Date.now() + (sec + 1) * 1000);
  tgBridgeAdaptiveSpacingMs = Math.max(tgBridgeAdaptiveSpacingMs, 3100);
}

function waitForBridgeTelegramUploadSlot() {
  const run = async () => {
    while (Date.now() < tgBridgeRateLimitUntil) {
      const remaining = tgBridgeRateLimitUntil - Date.now();
      await new Promise(r => setTimeout(r, Math.min(1000, Math.max(50, remaining))));
    }
    if (tgBridgeLastDispatchAt > 0 && Date.now() - tgBridgeLastDispatchAt > 90000) {
      tgBridgeAdaptiveSpacingMs = 200;
    }
    const elapsed = Date.now() - tgBridgeLastDispatchAt;
    if (tgBridgeLastDispatchAt > 0 && elapsed < tgBridgeAdaptiveSpacingMs) {
      await new Promise(r => setTimeout(r, tgBridgeAdaptiveSpacingMs - elapsed));
    }
    tgBridgeLastDispatchAt = Date.now();
  };
  const next = tgBridgeGateChain.then(run, run);
  tgBridgeGateChain = next.catch(() => { });
  return next;
}

async function uploadSingleChunkToTelegram(filename, buffer, caption = '') {
  if (!hasDirectTelegramCreds()) {
    await refreshDirectTelegramConfigFromCloud(false);
  }
  if (!hasDirectTelegramCreds()) {
    return await uploadSingleChunkViaAppProxy(filename, buffer, caption);
  }
  const maxRetries = 8;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // Only gate globally when using a single channel; multi-channel uses per-channel cooldown failover
      if (CHAT_IDS.length <= 1) {
        await waitForBridgeTelegramUploadSlot();
      }
      return await uploadSingleChunkToTelegramOnce(filename, buffer, caption);
    } catch (err) {
      const isRateLimit = err?.statusCode === 429 || err?.retryAfter > 0 || /too many requests/i.test(err?.message || '');
      if (attempt < maxRetries && isRateLimit) {
        const hasHealthyAlternate = CHAT_IDS.length > 1 && CHAT_IDS.some(cid => (directChannelCooldownUntil.get(cid) || 0) <= Date.now());
        if (hasHealthyAlternate) {
          continue;
        }
        const waitSec = err?.retryAfter || (attempt + 1) * 2;
        recordBridgeTelegramRateLimit(waitSec);
        continue;
      }
      if (attempt < maxRetries && /EPROTO|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR|fetch failed|socket|timeout|abort/i.test(`${err?.message || ''} ${err?.cause?.code || ''} ${err?.code || ''}`)) {
        await new Promise(r => setTimeout(r, (attempt + 1) * 1200 + Math.random() * 400));
        continue;
      }
      if (hasRemoteHttpsProxyOrigin() && buffer.length <= Math.floor(4.3 * 1024 * 1024)) {
        try {
          return await uploadSingleChunkViaAppProxy(filename, buffer, caption);
        } catch { }
      }
      throw err;
    }
  }
}

// High-throughput background Telegram upload queue (4 concurrent streams tuned for Vercel edge + Telegram ceiling)
const telegramUploadQueue = [];
const pendingBackgroundUploadIds = new Set();
let fileUploadGenCounter = 0;
const latestUploadGenByFileId = new Map();
let activeTelegramUploads = 0;
const MAX_CONCURRENT_TG_UPLOADS = 8;

function pumpTelegramUploadQueue() {
  while (activeTelegramUploads < MAX_CONCURRENT_TG_UPLOADS && telegramUploadQueue.length > 0) {
    const taskFn = telegramUploadQueue.shift();
    activeTelegramUploads++;
    Promise.resolve()
      .then(taskFn)
      .catch(() => { })
      .finally(() => {
        activeTelegramUploads = Math.max(0, activeTelegramUploads - 1);
        if (activeTelegramUploads === 0 && telegramUploadQueue.length === 0) {
          scheduleAutoCacheClean(6000);
        }
        pumpTelegramUploadQueue();
      });
  }
}

function enqueueTelegramUpload(taskFn) {
  telegramUploadQueue.push(taskFn);
  pumpTelegramUploadQueue();
}

async function uploadBufferToTelegramCloud(filename, buffer) {
  const CHUNK_SIZE = getUploadChunkSizeBytes();
  if (buffer.length <= CHUNK_SIZE) {
    const res = await uploadSingleChunkToTelegram(filename, buffer);
    return { ...res, isChunked: false, parts: null };
  }

  const totalChunks = Math.ceil(buffer.length / CHUNK_SIZE);
  const parts = new Array(totalChunks);
  await runConcurrentPool(totalChunks, 4, async (i) => {
    const slice = buffer.subarray(i * CHUNK_SIZE, Math.min(buffer.length, (i + 1) * CHUNK_SIZE));
    const partName = `${filename}.part_${String(i + 1).padStart(3, '0')}_of_${String(totalChunks).padStart(3, '0')}`;
    const res = await uploadSingleChunkToTelegram(partName, slice, `StorageBank Multi-Part (${i + 1}/${totalChunks}): ${filename}`);
    parts[i] = { partIndex: i, fileId: res.fileId, messageId: res.messageId, size: slice.length };
  });
  return {
    fileId: parts[0]?.fileId || null,
    messageId: parts[0]?.messageId || null,
    isChunked: true,
    parts
  };
}

async function uploadSpoolFileToTelegramCloud(filename, spoolPath, totalSize) {
  const CHUNK_SIZE = getUploadChunkSizeBytes();
  const totalChunks = Math.max(1, Math.ceil(totalSize / CHUNK_SIZE));
  const fh = await fs.promises.open(spoolPath, 'r');
  try {
    if (totalChunks === 1) {
      const buf = Buffer.allocUnsafe(totalSize);
      const { bytesRead } = await fh.read(buf, 0, totalSize, 0);
      const slice = bytesRead === totalSize ? buf : buf.subarray(0, bytesRead);
      const res = await uploadSingleChunkToTelegram(filename, slice);
      return { ...res, isChunked: false, parts: null };
    }
    const parts = new Array(totalChunks);
    await runConcurrentPool(totalChunks, 4, async (i) => {
      const start = i * CHUNK_SIZE;
      const len = Math.min(CHUNK_SIZE, totalSize - start);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
      const partName = `${filename}.part_${String(i + 1).padStart(3, '0')}_of_${String(totalChunks).padStart(3, '0')}`;
      const res = await uploadSingleChunkToTelegram(partName, slice, `StorageBank Multi-Part (${i + 1}/${totalChunks}): ${filename}`);
      parts[i] = { partIndex: i, fileId: res.fileId, messageId: res.messageId, size: slice.length };
    });
    return {
      fileId: parts[0]?.fileId || null,
      messageId: parts[0]?.messageId || null,
      isChunked: true,
      parts
    };
  } finally {
    await fh.close().catch(() => { });
  }
}

async function withBridgeRetry(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = err?.statusCode || 0;
      const msg = String(err?.message || '');
      const retryable =
        status === 429 ||
        status >= 500 ||
        /timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|socket|HTTP 5\d\d|HTTP 429/i.test(msg);
      if (!retryable || i === attempts - 1) throw err;
      await new Promise(r => setTimeout(r, (i + 1) * 350));
    }
  }
  throw lastErr;
}

const bridgeTgPathCache = new Map(); // fileId -> { filePath, expiresAt }
const inFlightPartFetches = new Map(); // tgKey -> Promise<Buffer>

// Bounded Priority-FIFO download semaphore (6 concurrent streams, 60s wait window)
const tgDownloadQueue = [];
let activeTgDownloads = 0;
const MAX_CONCURRENT_TG_DOWNLOADS = 6;

function pumpTgDownloadQueue() {
  const now = Date.now();
  while (activeTgDownloads < MAX_CONCURRENT_TG_DOWNLOADS && tgDownloadQueue.length > 0) {
    let pickIdx = tgDownloadQueue.findIndex(it => it.priority === 'fast');
    if (pickIdx < 0) pickIdx = 0;
    const [item] = tgDownloadQueue.splice(pickIdx, 1);
    if (item.isAborted && item.isAborted()) {
      item.reject(new Error('Request aborted'));
      continue;
    }
    if (now - item.queuedAt > 60000) {
      const busyErr = new Error('Download queue busy — retry shortly');
      busyErr.statusCode = 503;
      item.reject(busyErr);
      continue;
    }
    activeTgDownloads++;
    Promise.resolve()
      .then(item.taskFn)
      .then(item.resolve, item.reject)
      .finally(() => {
        activeTgDownloads = Math.max(0, activeTgDownloads - 1);
        pumpTgDownloadQueue();
      });
  }
}

function enqueueTelegramDownload(taskFn, isAborted = null, priority = 'normal') {
  if (isAborted && isAborted()) return Promise.reject(new Error('Request aborted'));
  return new Promise((resolve, reject) => {
    tgDownloadQueue.push({ taskFn, isAborted, priority, queuedAt: Date.now(), resolve, reject });
    pumpTgDownloadQueue();
  });
}

function waitForDrainOrAbort(res, isAborted) {
  if (res.destroyed || res.writableEnded || (isAborted && isAborted())) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      res.removeListener('drain', onDrain);
      res.removeListener('close', onAbort);
      res.removeListener('error', onAbort);
      res.removeListener('finish', onAbort);
      resolve(ok);
    };
    const onDrain = () => finish(!(isAborted && isAborted()));
    const onAbort = () => finish(false);
    res.once('drain', onDrain);
    res.once('close', onAbort);
    res.once('error', onAbort);
    res.once('finish', onAbort);
  });
}

async function resolveBridgeTelegramFileUrl(fileId, signal = undefined) {
  let filePath = null;
  const cachedMeta = bridgeTgPathCache.get(fileId);
  if (cachedMeta && cachedMeta.expiresAt > Date.now()) {
    filePath = cachedMeta.filePath;
  } else {
    const metaRes = await fetch(
      `https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`,
      { signal: signal || AbortSignal.timeout(15000) }
    );
    const data = await metaRes.json();
    if (!data.ok || !data.result?.file_path) {
      throw new Error('Could not resolve cloud file path');
    }
    filePath = data.result.file_path;
    bridgeTgPathCache.set(fileId, { filePath, expiresAt: Date.now() + 30 * 60 * 1000 });
    if (bridgeTgPathCache.size > 2500) {
      bridgeTgPathCache.delete(bridgeTgPathCache.keys().next().value);
    }
  }
  return `https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`;
}

async function fetchBufferFromTelegramCloud(fileId, isAborted = null) {
  const tgKey = `tg:${String(fileId || '').toLowerCase()}`;
  const cached = memoryBlobCache.get(tgKey);
  if (cached) return cached;

  if (inFlightPartFetches.has(tgKey)) {
    return await inFlightPartFetches.get(tgKey);
  }

  const fetchTask = enqueueTelegramDownload(() => withBridgeRetry(async () => {
    if (isAborted && isAborted()) throw new Error('Request aborted');
    if (BOT_TOKEN) {
      const ac = new AbortController();
      let timeoutTimer = null;
      const resetStallTimer = (ms = 45000) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        timeoutTimer = setTimeout(() => ac.abort(), ms);
      };
      resetStallTimer(45000);
      const abortPoll = isAborted ? setInterval(() => {
        if (isAborted()) ac.abort();
      }, 200) : null;
      try {
        const tgUrl = await resolveBridgeTelegramFileUrl(fileId, ac.signal);
        const fileRes = await fetch(tgUrl, { signal: ac.signal });
        if (!fileRes.ok) {
          if (fileRes.status === 404) bridgeTgPathCache.delete(fileId);
          const err = new Error(`Telegram file download HTTP ${fileRes.status}`);
          err.statusCode = fileRes.status;
          throw err;
        }
        const expectedLen = parseInt(fileRes.headers.get('content-length') || '0', 10);
        const parts = [];
        let gotBytes = 0;
        if (fileRes.body) {
          for await (const chunk of fileRes.body) {
            resetStallTimer(45000);
            const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            parts.push(c);
            gotBytes += c.length;
          }
        }
        if (expectedLen > 0 && gotBytes < expectedLen) {
          throw new Error(`Telegram file stream truncated (${gotBytes}/${expectedLen} bytes)`);
        }
        const buf = Buffer.concat(parts);
        cacheBufferInRam(tgKey, buf);
        return buf;
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (abortPoll) clearInterval(abortPoll);
      }
    }

    const origin = getEffectiveAppOrigin();
    if (!origin) {
      throw new Error('Cloud drive proxy URL not configured on this PC yet. Re-open StorageBank web app or re-run mount script.');
    }

    const firstRes = await fetch(
      `${origin}/api/telegram-file?fileId=${encodeURIComponent(fileId)}&allowChunked=1`,
      { signal: AbortSignal.timeout(45000) }
    );
    if (!firstRes.ok && firstRes.status !== 206) {
      const err = new Error(`Cloud proxy file HTTP ${firstRes.status}`);
      err.statusCode = firstRes.status;
      throw err;
    }
    const firstBuf = Buffer.from(await firstRes.arrayBuffer());
    const totalLen = parseInt(firstRes.headers.get('x-total-length') || '0', 10);
    if (firstRes.status === 206 && totalLen > firstBuf.length) {
      const SLICE = Math.floor(4.0 * 1024 * 1024);
      const ranges = [];
      for (let off = firstBuf.length; off < totalLen; off += SLICE) {
        ranges.push({ start: off, end: Math.min(totalLen - 1, off + SLICE - 1) });
      }
      const bufs = new Array(ranges.length);
      await runConcurrentPool(ranges.length, 4, async (idx) => {
        const r = ranges[idx];
        const sl = await fetch(
          `${origin}/api/telegram-file?fileId=${encodeURIComponent(fileId)}&start=${r.start}&end=${r.end}`,
          { signal: AbortSignal.timeout(45000) }
        );
        if (!sl.ok && sl.status !== 206) {
          const err = new Error(`Range slice HTTP ${sl.status}`);
          err.statusCode = sl.status;
          throw err;
        }
        bufs[idx] = Buffer.from(await sl.arrayBuffer());
      });
      const full = Buffer.concat([firstBuf, ...bufs]);
      cacheBufferInRam(tgKey, full);
      return full;
    }

    cacheBufferInRam(tgKey, firstBuf);
    return firstBuf;
  }, 3), isAborted);

  inFlightPartFetches.set(tgKey, fetchTask);
  try {
    return await fetchTask;
  } finally {
    inFlightPartFetches.delete(tgKey);
  }
}

function prefetchAheadParts(sortedParts, startIdx, count = 3) {
  if (!Array.isArray(sortedParts) || startIdx >= sortedParts.length) return;
  const endIdx = Math.min(sortedParts.length, startIdx + count);
  for (let idx = startIdx; idx < endIdx; idx++) {
    const p = sortedParts[idx];
    if (!p?.fileId) continue;
    const tgKey = `tg:${String(p.fileId).toLowerCase()}`;
    if (!memoryBlobCache.has(tgKey) && !inFlightPartFetches.has(tgKey)) {
      fetchBufferFromTelegramCloud(p.fileId).catch(() => { });
    }
  }
}

async function fetchSupabaseStorageBuffer(storagePath) {
  if (!storagePath || !bridgeConfig.supabaseUrl || !bridgeConfig.accessToken) return null;
  try {
    return await withBridgeRetry(async () => {
      const baseUrl = String(bridgeConfig.supabaseUrl).replace(/\/+$/, '');
      const objPath = String(storagePath).split('/').map(s => encodeURIComponent(s)).join('/');
      const res = await httpRequestBuffer(`${baseUrl}/storage/v1/object/vault-files/${objPath}`, {
        headers: {
          Authorization: `Bearer ${bridgeConfig.accessToken}`,
          apikey: bridgeConfig.supabaseAnonKey || DEFAULT_SUPABASE_KEY
        },
        timeout: 60000
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return res.buffer;
      }
      if (res.statusCode >= 500 || res.statusCode === 429) {
        const err = new Error(`Supabase storage HTTP ${res.statusCode}`);
        err.statusCode = res.statusCode;
        throw err;
      }
      return null;
    }, 2);
  } catch { }
  return null;
}

let refreshingSessionPromise = null;
async function refreshSupabaseSession() {
  if (refreshingSessionPromise) return await refreshingSessionPromise;
  if (!bridgeConfig.refreshToken || !bridgeConfig.supabaseUrl) return false;
  refreshingSessionPromise = (async () => {
    try {
      const baseUrl = String(bridgeConfig.supabaseUrl).replace(/\/+$/, '');
      const res = await httpRequestBuffer(
        `${baseUrl}/auth/v1/token?grant_type=refresh_token`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: bridgeConfig.supabaseAnonKey || DEFAULT_SUPABASE_KEY
          }
        },
        Buffer.from(JSON.stringify({ refresh_token: bridgeConfig.refreshToken }), 'utf8')
      );
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const json = JSON.parse(res.buffer.toString('utf8'));
        if (json.access_token) {
          saveBridgeConfig({
            accessToken: json.access_token,
            refreshToken: json.refresh_token || bridgeConfig.refreshToken,
            userId: json.user?.id || bridgeConfig.userId,
            userEmail: json.user?.email || bridgeConfig.userEmail
          });
          return true;
        }
      }
    } catch { }
    return false;
  })().finally(() => { refreshingSessionPromise = null; });
  return await refreshingSessionPromise;
}

async function supabaseRest(method, restPath, bodyObj = null, extraHeaders = {}) {
  if (!bridgeConfig.supabaseUrl || !bridgeConfig.accessToken || !bridgeConfig.userId) return { ok: false, status: 0, data: null };
  const baseUrl = String(bridgeConfig.supabaseUrl).replace(/\/+$/, '');
  const sendOnce = async () => {
    const bodyBuf = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    return await httpRequestBuffer(
      `${baseUrl}/rest/v1/${restPath}`,
      {
        method,
        headers: {
          apikey: bridgeConfig.supabaseAnonKey || DEFAULT_SUPABASE_KEY,
          Authorization: `Bearer ${bridgeConfig.accessToken}`,
          'Content-Type': 'application/json',
          ...extraHeaders
        },
        timeout: 15000
      },
      bodyBuf
    );
  };
  let res = await sendOnce();
  if (res.statusCode === 401) {
    const refreshed = await refreshSupabaseSession();
    if (refreshed) res = await sendOnce();
  }
  let data = null;
  try {
    const txt = res.buffer.toString('utf8');
    if (txt) data = JSON.parse(txt);
  } catch { }
  return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data };
}

async function supabaseRestPaginated(restPathBase, pageSize = 1000, maxRows = 50000) {
  if (!bridgeConfig.supabaseUrl || !bridgeConfig.accessToken || !bridgeConfig.userId) {
    return { ok: false, data: [] };
  }
  const all = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const res = await supabaseRest('GET', restPathBase, null, {
      Range: `${offset}-${offset + pageSize - 1}`
    });
    if (!res.ok || !Array.isArray(res.data)) {
      return { ok: false, data: [] };
    }
    all.push(...res.data);
    if (res.data.length < pageSize) break;
  }
  return { ok: true, data: all };
}

function encodeStoragePathForSupabase(fileRecord) {
  if (!fileRecord) return null;
  if (fileRecord.telegramFileId) {
    const hasPackMeta =
      Number.isFinite(fileRecord.packOffset) &&
      Number.isFinite(fileRecord.packLength) &&
      fileRecord.packLength >= 0;
    const hasRich = Boolean(
      hasPackMeta ||
      (fileRecord.isChunked && Array.isArray(fileRecord.parts)) ||
      fileRecord.isEncrypted ||
      fileRecord.originalName ||
      fileRecord.originalMime ||
      fileRecord.sha256
    );
    return hasRich
      ? JSON.stringify({
        tg: fileRecord.telegramFileId,
        msg: fileRecord.telegramMessageId || null,
        ...(hasPackMeta ? { off: fileRecord.packOffset, len: fileRecord.packLength } : {}),
        ...(fileRecord.isChunked && Array.isArray(fileRecord.parts) ? { parts: fileRecord.parts } : {}),
        ...(fileRecord.isEncrypted ? { enc: true, origName: fileRecord.originalName || null, origMime: fileRecord.originalMime || null } : {}),
        ...(fileRecord.sha256 ? { sha256: fileRecord.sha256 } : {})
      })
      : `tg:${fileRecord.telegramFileId}`;
  }
  return fileRecord.storagePath || null;
}

function inferCategoryFromNameBridge(name = '', mime = '') {
  const ext = (String(name).split('.').pop() || '').toLowerCase();
  if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif', 'heic'].includes(ext)) return 'image';
  if (mime.startsWith('video/') || ['mp4', 'webm', 'mkv', 'mov', 'avi', 'm4v', 'flv', 'wmv'].includes(ext)) return 'video';
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'aac', 'flac', 'm4a', 'wma', 'opus'].includes(ext)) return 'audio';
  if (['pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'csv', 'tsv', 'xlsx', 'xls', 'ods', 'pptx', 'ppt', 'odp', 'md', 'markdown', 'log'].includes(ext)) return 'document';
  if (['js', 'jsx', 'ts', 'tsx', 'html', 'htm', 'css', 'scss', 'json', 'py', 'java', 'cpp', 'c', 'h', 'cs', 'go', 'rs', 'php', 'sql', 'sh', 'ps1', 'bat', 'cmd', 'yaml', 'yml', 'xml', 'toml', 'ini', 'env'].includes(ext)) return 'code';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'].includes(ext)) return 'archive';
  return 'other';
}

// Anti-clobber mutation ledger + 180ms debounced Supabase batch mirrors
const recentExplorerMutations = new Map(); // id -> { kind: 'file'|'folder'|'trash', expiresAt }
const EXPLORER_MUTATION_GRACE_MS = 25000;

function trackExplorerMutation(id, kind = 'file') {
  if (!id) return;
  const now = Date.now();
  recentExplorerMutations.set(String(id), { kind, expiresAt: now + EXPLORER_MUTATION_GRACE_MS });
  if (recentExplorerMutations.size > 4000) {
    for (const [k, v] of recentExplorerMutations.entries()) {
      if (v.expiresAt <= now) recentExplorerMutations.delete(k);
    }
  }
}

function mergeIncomingWithExplorerGrace(inFiles, inFolders) {
  const now = Date.now();
  const expired = [];
  for (const [k, v] of recentExplorerMutations.entries()) {
    if (v.expiresAt <= now) expired.push(k);
  }
  for (const k of expired) recentExplorerMutations.delete(k);

  if (recentExplorerMutations.size === 0) {
    return { files: inFiles, folders: inFolders };
  }

  const trashedIds = new Set();
  const protectedFileIds = new Set();
  const protectedFolderIds = new Set();
  for (const [id, entry] of recentExplorerMutations.entries()) {
    if (entry.kind === 'trash') trashedIds.add(id);
    else if (entry.kind === 'file') protectedFileIds.add(id);
    else if (entry.kind === 'folder') protectedFolderIds.add(id);
  }

  const incomingFileMap = new Map();
  for (const f of inFiles) {
    if (f && f.id && !trashedIds.has(String(f.id))) {
      incomingFileMap.set(String(f.id), f);
    }
  }
  for (const cur of vaultState.files) {
    if (!cur?.id || !protectedFileIds.has(String(cur.id))) continue;
    const inc = incomingFileMap.get(String(cur.id));
    const curUpdated = cur.updatedAt ? Date.parse(cur.updatedAt) : 0;
    const incUpdated = inc?.updatedAt ? Date.parse(inc.updatedAt) : 0;
    if (!inc || curUpdated >= incUpdated || (cur.telegramFileId && !inc.telegramFileId)) {
      incomingFileMap.set(String(cur.id), cur);
    }
  }

  const incomingFolderMap = new Map();
  for (const fd of inFolders) {
    if (fd && fd.id && !trashedIds.has(String(fd.id))) {
      incomingFolderMap.set(String(fd.id), fd);
    }
  }
  for (const cur of vaultState.folders) {
    if (!cur?.id || !protectedFolderIds.has(String(cur.id))) continue;
    const inc = incomingFolderMap.get(String(cur.id));
    const curUpdated = cur.updatedAt ? Date.parse(cur.updatedAt) : 0;
    const incUpdated = inc?.updatedAt ? Date.parse(inc.updatedAt) : 0;
    if (!inc || curUpdated >= incUpdated) {
      incomingFolderMap.set(String(cur.id), cur);
    }
  }

  return {
    files: Array.from(incomingFileMap.values()),
    folders: Array.from(incomingFolderMap.values())
  };
}

const pendingMirrorFiles = new Map();
const pendingMirrorFolders = new Map();
let mirrorFlushTimer = null;

async function supabaseRestBatchWithRetry(restPath, batch) {
  let lastErrMsg = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await supabaseRest('POST', restPath, batch, {
        Prefer: 'resolution=merge-duplicates,return=minimal'
      });
      if (res.ok) return true;
      lastErrMsg = `HTTP ${res.status}`;
    } catch (e) {
      lastErrMsg = e?.message || 'network error';
    }
    if (attempt < 2) await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
  }
  console.warn(`[Cloud Drive] Supabase mirror batch failed (${restPath}): ${lastErrMsg}`);
  return false;
}

function flushPendingSupabaseMirrors() {
  if (mirrorFlushTimer) {
    clearTimeout(mirrorFlushTimer);
    mirrorFlushTimer = null;
  }
  if (!bridgeConfig.userId || !bridgeConfig.accessToken) {
    pendingMirrorFiles.clear();
    pendingMirrorFolders.clear();
    return Promise.resolve();
  }
  const promises = [];
  if (pendingMirrorFolders.size > 0) {
    const folderRows = Array.from(pendingMirrorFolders.values());
    pendingMirrorFolders.clear();
    for (let i = 0; i < folderRows.length; i += 80) {
      promises.push(supabaseRestBatchWithRetry('vault_folders?on_conflict=id', folderRows.slice(i, i + 80)));
    }
  }
  if (pendingMirrorFiles.size > 0) {
    const fileRows = Array.from(pendingMirrorFiles.values());
    pendingMirrorFiles.clear();
    for (let i = 0; i < fileRows.length; i += 80) {
      promises.push(supabaseRestBatchWithRetry('vault_files?on_conflict=id', fileRows.slice(i, i + 80)));
    }
  }
  return Promise.all(promises);
}

function scheduleMirrorFlush() {
  if (pendingMirrorFiles.size + pendingMirrorFolders.size >= 60) {
    flushPendingSupabaseMirrors();
    return;
  }
  if (!mirrorFlushTimer) {
    mirrorFlushTimer = setTimeout(flushPendingSupabaseMirrors, 180);
  }
}

function mirrorFileUpsertToSupabase(fileRecord) {
  if (!bridgeConfig.userId || !bridgeConfig.accessToken || !fileRecord?.id) return;
  pendingMirrorFiles.set(String(fileRecord.id), {
    id: fileRecord.id,
    user_id: bridgeConfig.userId,
    folder_id: fileRecord.folderId || null,
    name: fileRecord.name,
    type: fileRecord.type || inferMimeFromName(fileRecord.name),
    category: fileRecord.category || inferCategoryFromNameBridge(fileRecord.name, fileRecord.type || ''),
    size: fileRecord.size || 0,
    storage_path: encodeStoragePathForSupabase(fileRecord),
    starred: Boolean(fileRecord.starred),
    in_trash: Boolean(fileRecord.inTrash),
    created_at: fileRecord.createdAt || new Date().toISOString(),
    updated_at: fileRecord.updatedAt || new Date().toISOString(),
    tags: Array.isArray(fileRecord.tags) ? fileRecord.tags : []
  });
  scheduleMirrorFlush();
}

function mirrorFolderUpsertToSupabase(folderRecord) {
  if (!bridgeConfig.userId || !bridgeConfig.accessToken || !folderRecord?.id) return;
  pendingMirrorFolders.set(String(folderRecord.id), {
    id: folderRecord.id,
    user_id: bridgeConfig.userId,
    parent_id: folderRecord.parentId || null,
    name: folderRecord.name,
    color: `${folderRecord.color || '#6366f1'}|${folderRecord.category || 'all'}`,
    starred: Boolean(folderRecord.starred),
    in_trash: Boolean(folderRecord.inTrash),
    created_at: folderRecord.createdAt || new Date().toISOString(),
    updated_at: folderRecord.updatedAt || new Date().toISOString()
  });
  scheduleMirrorFlush();
}

/**
 * Walk a relative WebDAV path (e.g. "Projects/2026/spec.pdf") in O(1) per path segment via indexed Maps
 */
function resolveVaultPath(relativePath) {
  const clean = String(relativePath || '').replace(/^\/+|\/+$/g, '');
  if (!clean) {
    return { type: 'root', parentId: null, folder: null, file: null, parentFolder: null, leafName: '' };
  }

  ensureVaultIndex();
  const segments = clean.split('/').filter(Boolean);
  let currParentId = null;
  let parentFolder = null;

  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i].toLowerCase();
    const pKey = currParentId || '__ROOT__';
    const match = folderLookupByParentAndName.get(`${pKey}\u0000${seg}`);
    if (!match) {
      return { type: 'missing_parent', parentId: null, folder: null, file: null, parentFolder: null, leafName: segments[segments.length - 1] };
    }
    parentFolder = match;
    currParentId = String(match.id);
  }

  const leafName = segments[segments.length - 1];
  const leafLower = leafName.toLowerCase();
  const leafPrefix = currParentId || '__ROOT__';

  const matchingFolder = folderLookupByParentAndName.get(`${leafPrefix}\u0000${leafLower}`);
  if (matchingFolder) {
    return { type: 'folder', parentId: currParentId, folder: matchingFolder, file: null, parentFolder, leafName };
  }

  const matchingFile = fileLookupByFolderAndName.get(`${leafPrefix}\u0000${leafLower}`);
  if (matchingFile) {
    return { type: 'file', parentId: currParentId, folder: null, file: matchingFile, parentFolder, leafName };
  }

  return { type: 'not_found', parentId: currParentId, folder: null, file: null, parentFolder, leafName };
}

function buildHrefForPath(relPath, isCollection = false) {
  const clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return '/vault/';
  const encoded = clean.split('/').map(s => encodeURIComponent(s)).join('/');
  return isCollection ? `/vault/${encoded}/` : `/vault/${encoded}`;
}

function writeExplorerHelperScripts() {
  try {
    if (!fs.existsSync(STORAGEBANK_DATA_DIR)) {
      fs.mkdirSync(STORAGEBANK_DATA_DIR, { recursive: true });
    }
    const bridgeScriptPath = __filename;
    const nodeExe = process.execPath || 'node';

    const startBridgeVbs = path.join(STORAGEBANK_DATA_DIR, 'Start-StorageBank-Bridge.vbs');
    const vbsBridgeContent = [
      'Set objShell = CreateObject("WScript.Shell")',
      `strCmd = Chr(34) & "${nodeExe}" & Chr(34) & " " & Chr(34) & "${bridgeScriptPath}" & Chr(34)`,
      'objShell.Run strCmd, 0, False'
    ].join('\r\n');
    fs.writeFileSync(startBridgeVbs, vbsBridgeContent, 'ascii');

    try {
      const startupDir = path.join(
        process.env.APPDATA || STORAGEBANK_DATA_DIR,
        'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'
      );
      if (fs.existsSync(startupDir)) {
        fs.writeFileSync(path.join(startupDir, 'StorageBank-CloudDrive.vbs'), vbsBridgeContent, 'ascii');
      }
    } catch { }

    const openVaultPs1 = path.join(STORAGEBANK_DATA_DIR, 'Open-Vault.ps1');
    const openVaultVbs = path.join(STORAGEBANK_DATA_DIR, 'Open-Vault.vbs');
    const psOpenerContent = [
      '$ErrorActionPreference = "SilentlyContinue"',
      `$UncTarget = "\\\\127.0.0.1@${PORT}\\DavWWWRoot\\vault"`,
      `$BridgeVbs = "${startBridgeVbs.replace(/\\/g, '\\\\').replace(/"/g, '')}"`,
      'function Test-PortOpen {',
      '  try {',
      '    $c = New-Object System.Net.Sockets.TcpClient',
      '    $ar = $c.BeginConnect("127.0.0.1", ' + PORT + ', $null, $null)',
      '    $ok = $ar.AsyncWaitHandle.WaitOne(250, $false)',
      '    if ($ok -and $c.Connected) { $c.Close(); return $true }',
      '    $c.Close(); return $false',
      '  } catch { return $false }',
      '}',
      'if (-not (Test-PortOpen)) {',
      `  if (Test-Path "${startBridgeVbs}") { Start-Process -FilePath "wscript.exe" -ArgumentList '"${startBridgeVbs}"' }`,
      '  for ($i = 0; $i -lt 25; $i++) { if (Test-PortOpen) { break }; Start-Sleep -Milliseconds 200 }',
      '}',
      '$wc = Get-Service -Name WebClient -ErrorAction SilentlyContinue',
      'if ($wc -and $wc.Status -ne "Running") {',
      '  try { Start-Service -Name WebClient -ErrorAction Stop } catch {',
      '    try { Start-Process powershell.exe -ArgumentList "-NoProfile","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-Command","Set-Service WebClient -StartupType Automatic; Start-Service WebClient" -Verb RunAs -Wait } catch {}',
      '  }',
      '}',
      '$ready = $false',
      'for ($j = 0; $j -lt 10; $j++) {',
      '  if ([System.IO.Directory]::Exists($UncTarget)) { $ready = $true; break }',
      '  Start-Sleep -Milliseconds 300',
      '}',
      'if ($ready) {',
      '  Start-Process -FilePath "explorer.exe" -ArgumentList "`"$UncTarget`""',
      '} else {',
      '  Add-Type -AssemblyName PresentationFramework',
      '  [System.Windows.MessageBox]::Show("StorageBank Cloud Bridge is starting or Windows WebClient service needs permission. Please wait 2 seconds or re-run the StorageBank Mount installer.", "StorageBank Cloud Drive", "OK", "Information") | Out-Null',
      '}'
    ].join('\r\n');
    fs.writeFileSync(openVaultPs1, psOpenerContent, 'utf8');

    const vbsOpenerContent = [
      'Set objShell = CreateObject("WScript.Shell")',
      `strCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""${openVaultPs1}"""`,
      'objShell.Run strCmd, 0, False'
    ].join('\r\n');
    fs.writeFileSync(openVaultVbs, vbsOpenerContent, 'ascii');

    return { startBridgeVbs, openVaultVbs };
  } catch {
    return { startBridgeVbs: '', openVaultVbs: '' };
  }
}

const PS_REFRESH_EXPLORER = [
  'try {',
  '  $sbSig = \'[DllImport("shell32.dll")] public static extern int SHGetSpecialFolderLocation(IntPtr hwndOwner, int nFolder, out IntPtr ppidl); [DllImport("shell32.dll")] public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2); [DllImport("ole32.dll")] public static extern void CoTaskMemFree(IntPtr pv);\';',
  '  $sbShell = Add-Type -MemberDefinition $sbSig -Name SbShellNotify -Namespace Win32 -PassThru -ErrorAction SilentlyContinue;',
  '  $pidl = [IntPtr]::Zero;',
  '  if ($sbShell) { [void]$sbShell::SHGetSpecialFolderLocation([IntPtr]::Zero, 0x11, [ref]$pidl); if ($pidl -ne [IntPtr]::Zero) { $sbShell::SHChangeNotify(0x00001000, 0x0000, $pidl, [IntPtr]::Zero); $sbShell::CoTaskMemFree($pidl) } }',
  '} catch {}'
].join('\r\n');

const SB_NOTIFY_EXE = path.join(STORAGEBANK_DATA_DIR, 'sb-notify.exe');
const SB_NOTIFY_VER_FILE = path.join(STORAGEBANK_DATA_DIR, 'sb-notify.ver');
const SB_NOTIFY_VERSION = '4';
let sbNotifyReady = fs.existsSync(SB_NOTIFY_EXE) && (() => {
  try { return fs.readFileSync(SB_NOTIFY_VER_FILE, 'utf8').trim() === SB_NOTIFY_VERSION; } catch { return false; }
})();
let notifyCompileStarted = false;

function isPlaceholderExplorerName(name = '') {
  return /^New (?:folder|Text Document(?:\.txt)?|Bitmap image(?:\.bmp)?|Compressed \(zipped\) folder(?:\.zip)?|Microsoft .* Document(?:\.[a-z0-9]+)?)(?:\s*\(\d+\))?$/i.test(String(name || '').trim());
}

function ensureShellNotifyHelper() {
  if (sbNotifyReady) return;
  if (notifyCompileStarted || process.platform !== 'win32') return;
  notifyCompileStarted = true;
  try {
    if (!fs.existsSync(STORAGEBANK_DATA_DIR)) {
      fs.mkdirSync(STORAGEBANK_DATA_DIR, { recursive: true });
    }
    const csPath = path.join(STORAGEBANK_DATA_DIR, 'sb-notify.cs');
    const csSource = [
      'using System;',
      'using System.Collections.Generic;',
      'using System.Reflection;',
      'using System.Runtime.InteropServices;',
      'public class SbNotify {',
      '  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]',
      '  public static extern void SHChangeNotify(uint wEventId, uint uFlags, string dwItem1, IntPtr dwItem2);',
      '  [DllImport("shell32.dll")]',
      '  public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);',
      '  [DllImport("shell32.dll")]',
      '  public static extern int SHGetSpecialFolderLocation(IntPtr hwndOwner, int nFolder, out IntPtr ppidl);',
      '  [DllImport("ole32.dll")]',
      '  public static extern void CoTaskMemFree(IntPtr pv);',
      '  private static bool IsStorageBankWindow(string url, string folderPath, List<string> drivePrefixes) {',
      '    string combined = ((url ?? "") + "|" + (folderPath ?? "")).ToLowerInvariant();',
      '    if (combined.Contains("127.0.0.1@8080") || combined.Contains("davwwwroot/vault") || combined.Contains("davwwwroot\\\\vault") || combined.Contains("b9e83a14-46c1-4d56-8a33-87e7bc8528")) return true;',
      '    foreach (string dp in drivePrefixes) {',
      '      if (combined.Contains(dp)) return true;',
      '    }',
      '    return false;',
      '  }',
      '  [STAThread]',
      '  public static void Main(string[] args) {',
      '    if (args == null || args.Length == 0) { args = new string[] { "--drives" }; }',
      '    List<string> drivePrefixes = new List<string>();',
      '    foreach (string p in args) {',
      '      if (string.IsNullOrWhiteSpace(p)) continue;',
      '      if (p.StartsWith("--drive:", StringComparison.OrdinalIgnoreCase)) {',
      '        string drv = p.Substring(8).Trim().ToLowerInvariant();',
      '        if (!string.IsNullOrEmpty(drv)) { drivePrefixes.Add(drv + "\\\\"); drivePrefixes.Add(drv + "/"); }',
      '        continue;',
      '      }',
      '      if (p == "--drives") {',
      '        IntPtr pidl = IntPtr.Zero;',
      '        if (SHGetSpecialFolderLocation(IntPtr.Zero, 0x11, out pidl) == 0 && pidl != IntPtr.Zero) {',
      '          SHChangeNotify(0x00001000u, 0x0000u, pidl, IntPtr.Zero);',
      '          CoTaskMemFree(pidl);',
      '        }',
      '        continue;',
      '      }',
      '      SHChangeNotify(0x00001000u, 0x1005u, p, IntPtr.Zero);',
      '    }',
      '    try {',
      '      Type shellType = Type.GetTypeFromProgID("Shell.Application");',
      '      if (shellType == null) return;',
      '      object shell = Activator.CreateInstance(shellType);',
      '      object windows = shellType.InvokeMember("Windows", BindingFlags.InvokeMethod, null, shell, null);',
      '      if (windows == null) return;',
      '      int count = (int)windows.GetType().InvokeMember("Count", BindingFlags.GetProperty, null, windows, null);',
      '      for (int i = 0; i < count; i++) {',
      '        try {',
      '          object w = windows.GetType().InvokeMember("Item", BindingFlags.InvokeMethod, null, windows, new object[] { i });',
      '          if (w == null) continue;',
      '          bool isBusy = false;',
      '          try { isBusy = Convert.ToBoolean(w.GetType().InvokeMember("Busy", BindingFlags.GetProperty, null, w, null)); } catch {}',
      '          if (isBusy) continue;',
      '          string url = Convert.ToString(w.GetType().InvokeMember("LocationURL", BindingFlags.GetProperty, null, w, null) ?? "");',
      '          string fp = "";',
      '          try {',
      '            object doc = w.GetType().InvokeMember("Document", BindingFlags.GetProperty, null, w, null);',
      '            if (doc != null) {',
      '              object folder = doc.GetType().InvokeMember("Folder", BindingFlags.GetProperty, null, doc, null);',
      '              if (folder != null) {',
      '                object selfObj = folder.GetType().InvokeMember("Self", BindingFlags.GetProperty, null, folder, null);',
      '                if (selfObj != null) {',
      '                  fp = Convert.ToString(selfObj.GetType().InvokeMember("Path", BindingFlags.GetProperty, null, selfObj, null) ?? "");',
      '                }',
      '              }',
      '            }',
      '          } catch {}',
      '          if (IsStorageBankWindow(url, fp, drivePrefixes)) {',
      '            w.GetType().InvokeMember("Refresh", BindingFlags.InvokeMethod, null, w, null);',
      '          }',
      '        } catch {}',
      '      }',
      '    } catch {}',
      '  }',
      '}'
    ].join('\r\n');
    fs.writeFileSync(csPath, csSource, 'utf8');

    const cscCandidates = [
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'
    ];
    const cscExe = cscCandidates.find(p => fs.existsSync(p));
    if (cscExe) {
      execFile(
        cscExe,
        ['/nologo', '/optimize', '/target:winexe', `/out:${SB_NOTIFY_EXE}`, csPath],
        { windowsHide: true, timeout: 15000 },
        (err) => {
          sbNotifyReady = !err && fs.existsSync(SB_NOTIFY_EXE);
          if (sbNotifyReady) {
            try { fs.writeFileSync(SB_NOTIFY_VER_FILE, SB_NOTIFY_VERSION, 'utf8'); } catch { }
          }
        }
      );
    }
  } catch { }
}

function getRelativeWinPathForFolderId(folderId) {
  if (!folderId || folderId === '__ROOT__') return '';
  const folderById = new Map();
  for (const fd of vaultState.folders) {
    if (fd?.id) folderById.set(String(fd.id), fd);
  }
  const parts = [];
  let currId = String(folderId);
  let guard = 0;
  while (currId && guard++ < 32) {
    const fd = folderById.get(currId);
    if (!fd) break;
    parts.unshift(fd.name);
    currId = fd.parentId ? String(fd.parentId) : '';
  }
  return parts.join('\\');
}

const dirtyNotifyFolderIds = new Set();
let notifyDebounceTimer = null;
let notifyMaxWaitTimer = null;
let notifyInFlight = false;
let lastNotifyRanAt = 0;
let activeWebDavWrites = 0;

function runSbNotifyArgs(args) {
  if (!sbNotifyReady || process.platform !== 'win32' || args.length === 0) return;
  if (notifyInFlight) {
    if (!notifyDebounceTimer) {
      notifyDebounceTimer = setTimeout(flushExplorerDirRefresh, 400);
    }
    return;
  }
  notifyInFlight = true;
  lastNotifyRanAt = Date.now();
  execFile(SB_NOTIFY_EXE, args, { windowsHide: true, timeout: 4000 }, () => {
    notifyInFlight = false;
    if (dirtyNotifyFolderIds.size > 0 && !notifyDebounceTimer) {
      notifyDebounceTimer = setTimeout(flushExplorerDirRefresh, 500);
    }
  });
}

function flushExplorerDirRefresh() {
  if (notifyDebounceTimer) {
    clearTimeout(notifyDebounceTimer);
    notifyDebounceTimer = null;
  }
  if (notifyMaxWaitTimer) {
    clearTimeout(notifyMaxWaitTimer);
    notifyMaxWaitTimer = null;
  }
  if (dirtyNotifyFolderIds.size === 0 || !sbNotifyReady || process.platform !== 'win32') {
    dirtyNotifyFolderIds.clear();
    return;
  }
  // Never interrupt an active Windows copy/extract write; wait briefly for write burst to settle
  if (activeWebDavWrites > 0 && Date.now() - lastNotifyRanAt < 3500) {
    notifyDebounceTimer = setTimeout(flushExplorerDirRefresh, 450);
    return;
  }
  if (notifyInFlight) {
    notifyDebounceTimer = setTimeout(flushExplorerDirRefresh, 350);
    return;
  }

  const folderIds = Array.from(dirtyNotifyFolderIds).slice(0, 12);
  dirtyNotifyFolderIds.clear();

  const uncBase = `\\\\127.0.0.1@${PORT}\\DavWWWRoot\\vault`;
  const activeDrives = (vaultState.mountedDrives || [])
    .filter(d => d && d.status !== 'unmounted' && d.driveLetter)
    .map(d => `${String(d.driveLetter).replace(':', '').trim().toUpperCase()}:`);

  const targetPaths = new Set();
  for (const ltr of activeDrives) {
    targetPaths.add(`--drive:${ltr}`);
  }
  for (const fid of folderIds) {
    const relWin = fid === '__ROOT__' ? '' : getRelativeWinPathForFolderId(fid);
    targetPaths.add(relWin ? `${uncBase}\\${relWin}` : uncBase);
    for (const ltr of activeDrives) {
      targetPaths.add(relWin ? `${ltr}\\${relWin}` : `${ltr}\\`);
    }
  }

  const args = Array.from(targetPaths).slice(0, 26);
  runSbNotifyArgs(args);
}

function scheduleExplorerDirRefresh(folderIdOrIds) {
  // Native WinFsp NTFS notifies Windows Explorer at kernel level; skip COM F5 spam to prevent flicker/freezes
  if (activeWinFspMounts.size > 0) return;
  ensureShellNotifyHelper();
  const list = Array.isArray(folderIdOrIds) ? folderIdOrIds : [folderIdOrIds];
  for (const fid of list) {
    dirtyNotifyFolderIds.add(fid ? String(fid) : '__ROOT__');
  }
  if (!dirtyNotifyFolderIds.has('__ROOT__')) {
    dirtyNotifyFolderIds.add('__ROOT__');
  }
  if (notifyDebounceTimer) clearTimeout(notifyDebounceTimer);
  const waitMs = activeWebDavWrites > 0 ? 750 : 500;
  notifyDebounceTimer = setTimeout(flushExplorerDirRefresh, waitMs);
  if (!notifyMaxWaitTimer) {
    notifyMaxWaitTimer = setTimeout(flushExplorerDirRefresh, 3200);
  }
}

function buildPruneGhostCmds(allowedLetters = []) {
  const allowedList = allowedLetters.map(l => `'${String(l).replace(':', '').trim().toUpperCase()}'`).join(',');
  return [
    `$allowed = @(${allowedList})`,
    `function Test-SbClsidMatch($clsidName) {`,
    `  $cp = "HKCU:\\Software\\Classes\\CLSID\\$clsidName"`,
    `  if (!(Test-Path $cp)) { return $false }`,
    `  $p = Get-ItemProperty -Path $cp -ErrorAction SilentlyContinue`,
    `  $tip = "$($p.'(default)') $($p.LocalizedString) $($p.InfoTip)"`,
    `  $ip = Get-ItemProperty -Path "$cp\\Instance\\InitPropertyBag" -ErrorAction SilentlyContinue`,
    `  $tgt = "$($ip.TargetFolderPath)"`,
    `  return ($tip -match 'StorageBank' -or $tgt -match '127\\.0\\.0\\.1@8080|DavWWWRoot\\\\vault')`,
    `}`,
    `foreach ($nsRoot in @("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace", "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace")) {`,
    `  Get-ChildItem $nsRoot -ErrorAction SilentlyContinue | ForEach-Object {`,
    `    $cid = $_.PSChildName`,
    `    if ($cid -match '^\\{B9E83A14-46C1-4D56-8A33-87E7BC8528([0-9A-Fa-f]{2})\\}$') {`,
    `      $chrStr = ([string][char][Convert]::ToInt32($Matches[1], 16)).ToUpper()`,
    `      if ($allowed -notcontains $chrStr) {`,
    `        Remove-Item $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue`,
    `        Remove-Item "HKCU:\\Software\\Classes\\CLSID\\$cid" -Recurse -Force -ErrorAction SilentlyContinue`,
    `        Remove-Item "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\$chrStr" -Recurse -Force -ErrorAction SilentlyContinue`,
    `        cmd /c "net use $($chrStr): /delete /y >nul 2>&1"`,
    `      }`,
    `    } elseif ((Test-SbClsidMatch $cid) -or ("$($_.GetValue(''))" -match 'StorageBank')) {`,
    `      $defStr = "$((Get-ItemProperty "HKCU:\\Software\\Classes\\CLSID\\$cid" -ErrorAction SilentlyContinue).'(default)') $($_.GetValue(''))"`,
    `      $ltrMatch = if ($defStr -match '\\(([A-Za-z]):\\)') { $Matches[1].ToUpper() } else { '' }`,
    `      if (-not $ltrMatch -or $allowed -notcontains $ltrMatch) {`,
    `        Remove-Item $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue`,
    `        Remove-Item "HKCU:\\Software\\Classes\\CLSID\\$cid" -Recurse -Force -ErrorAction SilentlyContinue`,
    `      }`,
    `    }`,
    `  }`,
    `}`,
    `for ($code = 65; $code -le 90; $code++) {`,
    `  $chrStr = [string][char]$code`,
    `  if ($allowed -notcontains $chrStr) {`,
    `    $hexL = $code.ToString('X2')`,
    `    Remove-Item "HKCU:\\Software\\Classes\\CLSID\\{B9E83A14-46C1-4D56-8A33-87E7BC8528$hexL}" -Recurse -Force -ErrorAction SilentlyContinue`,
    `  }`,
    `}`,
    `foreach ($nuLine in (cmd /c "net use" 2>$null)) {`,
    `  if ($nuLine -match '([A-Z]):\\s+.*(127\\.0\\.0\\.1@8080|DavWWWRoot)') {`,
    `    $nuLtr = $Matches[1].ToUpper()`,
    `    if ($allowed -notcontains $nuLtr) { cmd /c "net use $($nuLtr): /delete /y >nul 2>&1" }`,
    `  }`,
    `}`
  ].join('\r\n');
}

function pruneStaleExplorerDrives(allowedLetters, callback) {
  const script = [buildPruneGhostCmds(allowedLetters), PS_REFRESH_EXPLORER].join('\r\n');
  runBridgePsScript(script, callback);
}

function runBridgePsScript(scriptBody, callback) {
  try {
    if (!fs.existsSync(STORAGEBANK_DATA_DIR)) fs.mkdirSync(STORAGEBANK_DATA_DIR, { recursive: true });
    const tmpPs = path.join(STORAGEBANK_DATA_DIR, `op-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.ps1`);
    fs.writeFileSync(tmpPs, scriptBody, 'utf8');
    exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${tmpPs}"`, (err) => {
      try { fs.unlinkSync(tmpPs); } catch { }
      if (callback) callback(err);
    });
  } catch (err) {
    if (callback) callback(err);
  }
}

const activeWinFspMounts = new Map(); // letterClean -> { proc, rcPort, vfsCacheDir, label }

function findWinFspDll() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'WinFsp', 'bin', 'winfsp-x64.dll'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WinFsp', 'bin', 'winfsp-x64.dll'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'WinFsp', 'bin', 'winfsp-x86.dll')
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch { }
  }
  return null;
}

function findRcloneExe() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const systemBin = path.join(PROGRAMDATA_SB_DIR, 'bin', 'rclone.exe');
  try {
    if (systemBin && fs.existsSync(systemBin)) return systemBin;
  } catch { }
  const portableBin = path.join(localAppData, 'StorageBank', 'bin', 'rclone.exe');
  try {
    if (portableBin && fs.existsSync(portableBin)) return portableBin;
  } catch { }
  try {
    const wgPkgDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(wgPkgDir)) {
      for (const pkg of fs.readdirSync(wgPkgDir)) {
        if (!pkg.toLowerCase().startsWith('rclone.rclone')) continue;
        const pkgPath = path.join(wgPkgDir, pkg);
        const direct = path.join(pkgPath, 'rclone.exe');
        if (fs.existsSync(direct)) return direct;
        for (const sub of fs.readdirSync(pkgPath)) {
          const nested = path.join(pkgPath, sub, 'rclone.exe');
          if (fs.existsSync(nested)) return nested;
        }
      }
    }
  } catch { }
  const candidates = [
    path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'rclone.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'rclone', 'rclone.exe'),
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin', 'rclone.exe')
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch { }
  }
  const pathEnv = String(process.env.PATH || '').split(path.delimiter);
  for (const dir of pathEnv) {
    if (!dir) continue;
    const candidate = path.join(dir, 'rclone.exe');
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { }
  }
  return null;
}

function getRcPortForLetter(letterClean) {
  const ch = String(letterClean || 'Z').replace(':', '').trim().toUpperCase().charCodeAt(0) || 90;
  return 5572 + Math.max(0, Math.min(25, ch - 65));
}

function getRelativeForwardPathForFolderId(folderId) {
  if (!folderId || folderId === '__ROOT__') return '';
  const parts = [];
  let curId = String(folderId);
  let guard = 0;
  while (curId && guard++ < 40) {
    const fd = vaultState.folders.find(x => String(x.id) === curId);
    if (!fd) break;
    parts.unshift(fd.name);
    curId = fd.parentId ? String(fd.parentId) : null;
  }
  return parts.join('/');
}

function notifyWinFspVfsForget(folderIdOrIds = []) {
  if (activeWinFspMounts.size === 0) return;
  const list = Array.isArray(folderIdOrIds) ? folderIdOrIds : [folderIdOrIds];
  const dirs = new Set(['']);
  for (const fid of list) {
    if (fid && fid !== '__ROOT__') {
      const rel = getRelativeForwardPathForFolderId(fid);
      if (rel) dirs.add(rel);
    }
  }
  const refreshTargets = Array.from(dirs).slice(0, 4);
  for (const m of activeWinFspMounts.values()) {
    fetch(`http://127.0.0.1:${m.rcPort}/vfs/forget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(2000)
    }).catch(() => { });
    for (const d of refreshTargets) {
      fetch(`http://127.0.0.1:${m.rcPort}/vfs/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dir: d, _async: true }),
        signal: AbortSignal.timeout(2000)
      }).catch(() => { });
    }
  }
}

function isGlobalSystemMountInstalled() {
  try {
    return fs.existsSync(SYSTEM_MOUNT_SCRIPT) && fs.existsSync(path.dirname(SYSTEM_SPEC_FILE));
  } catch {
    return false;
  }
}

function readSystemMountSpec() {
  try {
    if (!fs.existsSync(SYSTEM_SPEC_FILE)) return null;
    return JSON.parse(fs.readFileSync(SYSTEM_SPEC_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeSystemMountSpec(specObj) {
  try {
    const dir = path.dirname(SYSTEM_SPEC_FILE);
    if (!fs.existsSync(dir)) return false;
    const tmp = `${SYSTEM_SPEC_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(specObj, null, 2), 'utf8');
    fs.renameSync(tmp, SYSTEM_SPEC_FILE);
    return true;
  } catch {
    return false;
  }
}

async function postRcloneRc(rcPort, rcPath = '/rc/noop', timeoutMs = 1500) {
  if (!rcPort) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${rcPort}${rcPath}`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs)
    });
    return res.ok;
  } catch {
    return false;
  }
}

function stopWinFspMount(letterClean, callback, { wipeCache = false } = {}) {
  const clean = String(letterClean || 'Z').replace(':', '').trim().toUpperCase();
  const fullLetter = `${clean}:`;
  const existing = activeWinFspMounts.get(clean);
  const rcPort = (existing && existing.rcPort) || getRcPortForLetter(clean);
  if (existing) {
    activeWinFspMounts.delete(clean);
    if (existing.proc && !existing.proc.killed) {
      try { existing.proc.kill('SIGTERM'); } catch { }
    }
    if (wipeCache && existing.vfsCacheDir) {
      fs.rm(existing.vfsCacheDir, { recursive: true, force: true }, () => { });
    }
  }
  if (wipeCache) {
    fs.rm(path.join(os.tmpdir(), `StorageBank-VfsCache-${clean}`), { recursive: true, force: true }, () => { });
    fs.rm(path.join(LOCAL_APPDATA_DIR, 'StorageBank', `VfsCache-${clean}`), { recursive: true, force: true }, () => { });
    fs.rm(path.join(SYSTEM_CACHE_ROOT, `VfsCache-${clean}`), { recursive: true, force: true }, () => { });
  }

  postRcloneRc(rcPort, '/core/quit', 1200).then((rcStopped) => {
    const finishKill = () => {
      exec(
        `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='rclone.exe'\\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*mount :webdav: ${fullLetter}*' -or ($_.CommandLine -like '*${fullLetter}*' -and ($_.CommandLine -like '*VfsCache-${clean}*' -or $_.CommandLine -like '*StorageBank-VfsCache-${clean}*')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
        () => { if (callback) callback(); }
      );
    };
    if (rcStopped) {
      setTimeout(finishKill, 350);
    } else {
      finishKill();
    }
  });
}

let startupMountTimer = null;
let mountOpChain = Promise.resolve();

function executeWindowsMount(options, callback) {
  if (startupMountTimer) {
    clearTimeout(startupMountTimer);
    startupMountTimer = null;
  }
  mountOpChain = mountOpChain
    .then(() => new Promise((resolve) => {
      executeWindowsMountImpl(options, (err, rec) => {
        try {
          if (callback) callback(err, rec);
        } finally {
          resolve();
        }
      });
    }))
    .catch(() => { });
}

function executeWindowsMountImpl({ driveLetter, driveName, planName, openExplorer = true, config = null }, callback) {
  if (config && typeof config === 'object') {
    saveBridgeConfig(config);
    if (config.userId) switchUserVaultIfNeeded(config.userId);
  }

  const cleanLetter = (driveLetter || 'Z:').replace(':', '').trim().toUpperCase();
  const fullLetter = `${cleanLetter}:`;
  const safeName = (driveName || 'StorageBank Cloud').replace(/["'`]/g, '').trim();

  if (planName) vaultState.planName = normalizeBridgePlanName(planName);
  vaultState.quotaBytes = getPlanQuotaBytes(vaultState.planName);
  vaultState.usedBytes = (vaultState.files || []).filter(f => !f.inTrash).reduce((acc, f) => acc + (f.size || 0), 0);
  vaultState.driveName = safeName;
  vaultState.driveLetter = fullLetter;

  // Enforce strict 1 drive per PC: unmount & unpublish any other active drive letters on this device
  const replacedDrives = (vaultState.mountedDrives || []).filter(
    d => d && d.driveLetter && d.driveLetter.replace(':', '').trim().toUpperCase() !== cleanLetter && d.status !== 'unmounted'
  );
  const otherLettersToStop = new Set(
    replacedDrives.map(d => d.driveLetter.replace(':', '').trim().toUpperCase())
  );
  for (const activeLtr of activeWinFspMounts.keys()) {
    if (activeLtr !== cleanLetter) otherLettersToStop.add(activeLtr);
  }
  for (const oldDrive of replacedDrives) {
    publishDriveStateToSupabase({
      ...oldDrive,
      status: 'unmounted',
      bridgeOnline: false,
      updatedAt: new Date().toISOString()
    });
  }
  for (const otherClean of otherLettersToStop) {
    const otherClsid = getClsidForLetter(otherClean);
    const otherFull = `${otherClean}:`;
    stopWinFspMount(otherClean);
    runBridgePsScript([
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `cmd /c "net use ${otherFull} /delete /y >nul 2>&1"`,
      `cmd /c "subst ${otherFull} /d >nul 2>&1"`,
      `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace\\${otherClsid}" -Recurse -Force -ErrorAction SilentlyContinue`,
      `Remove-Item -Path "HKCU:\\Software\\Classes\\CLSID\\${otherClsid}" -Recurse -Force -ErrorAction SilentlyContinue`
    ].join('\r\n'));
  }

  const icoPath = ensurePersistentLogoIco();
  const clsid = getClsidForLetter(cleanLetter);
  const freeBytes = Math.max(0, vaultState.quotaBytes - vaultState.usedBytes);
  const statusSubtitle = `${formatBytesClean(freeBytes)} free of ${formatBytesClean(vaultState.quotaBytes)}`;
  const displayTitle = `${safeName} (${fullLetter})`;

  const winfspDll = findWinFspDll();
  const rcloneExe = findRcloneExe();
  const globalSystemInstalled = isGlobalSystemMountInstalled();

  if (winfspDll && (rcloneExe || globalSystemInstalled)) {
    const rcPort = getRcPortForLetter(cleanLetter);
    const vfsCacheDir = path.join(LOCAL_APPDATA_DIR, 'StorageBank', `VfsCache-${cleanLetter}`);
    const systemVfsCacheDir = path.join(SYSTEM_CACHE_ROOT, `VfsCache-${cleanLetter}`);
    const volLabel = safeName.slice(0, 32);

    const finishMountRecord = (engineName, mountedOk, warnErr, isSysGlobal) => {
      const driveId = bridgeConfig.userId
        ? `pc_drive_${bridgeConfig.userId}_${DEVICE_ID}_${cleanLetter}`
        : `drive-${DEVICE_ID}-${cleanLetter}`;
      const nowIso = new Date().toISOString();
      const driveRecord = {
        id: driveId,
        userId: bridgeConfig.userId || vaultState.userId || null,
        deviceId: DEVICE_ID,
        deviceName: DEVICE_NAME,
        platform: 'Windows',
        engine: engineName,
        clsid,
        name: safeName,
        driveLetter: fullLetter,
        explorerLabel: displayTitle,
        statusSubtitle,
        quotaBytes: vaultState.quotaBytes,
        usedBytes: vaultState.usedBytes,
        planName: vaultState.planName,
        syncedFilesCount: vaultState.files.length,
        mountedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        status: 'mounted',
        bridgeOnline: true,
        isSystemGlobal: Boolean(isSysGlobal),
        lastHeartbeat: nowIso,
        updatedAt: nowIso
      };
      vaultState.mountedDrives = [driveRecord];
      schedulePersistState();
      publishDriveStateToSupabase(driveRecord);
      runSbNotifyArgs([`--drive:${fullLetter}`, `${fullLetter}\\`]);
      if (openExplorer && mountedOk) {
        exec(`explorer.exe "${fullLetter}\\"`, () => { });
      }
      if (callback) callback(warnErr || null, driveRecord);
    };

    const prepPs = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `cmd /c "net use ${fullLetter} /delete /y >nul 2>&1"`,
      `cmd /c "subst ${fullLetter} /d >nul 2>&1"`,
      `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace\\${clsid}" -Recurse -Force -ErrorAction SilentlyContinue`,
      `Remove-Item -Path "HKCU:\\Software\\Classes\\CLSID\\${clsid}" -Recurse -Force -ErrorAction SilentlyContinue`,
      buildPruneGhostCmds([]),
      `$iconKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\${cleanLetter}\\DefaultIcon"`,
      `New-Item -Path $iconKey -Force | Out-Null`,
      `Set-ItemProperty -Path $iconKey -Name "(default)" -Value "${icoPath}" -Force`,
      `$labelKey = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\${cleanLetter}\\DefaultLabel"`,
      `New-Item -Path $labelKey -Force | Out-Null`,
      `Set-ItemProperty -Path $labelKey -Name "(default)" -Value "${safeName}" -Force`
    ].join('\r\n');

    const startUserSessionRclone = () => {
      stopWinFspMount(cleanLetter, () => {
        runBridgePsScript(prepPs, () => {
          const pickedDrive = pickBestCacheDriveSync(cleanLetter);
          const effVfsCacheDir = pickedDrive !== 'C:'
            ? path.join(`${pickedDrive}\\`, 'StorageBank-Cache', `VfsCache-${cleanLetter}`)
            : vfsCacheDir;
          try { fs.mkdirSync(effVfsCacheDir, { recursive: true }); } catch { }
          const effCp = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
          const rcArgs = [
            'mount',
            ':webdav:',
            fullLetter,
            '--config', 'NUL',
            '--webdav-url', `http://127.0.0.1:${PORT}/vault`,
            '--webdav-vendor', 'rclone',
            '--volname', volLabel,
            '--fuse-flag', '--ExactFileSystemName=NTFS',
            '-o', 'FileSecurity=D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)',
            '-o', 'uid=-1',
            '-o', 'gid=-1',
            '--file-perms', '0777',
            '--dir-perms', '0777',
            '--vfs-links',
            '--vfs-cache-mode', 'full',
            '--vfs-cache-max-size', `${effCp.maxPcCacheMb}M`,
            '--vfs-cache-min-free-space', `${effCp.minFreeGb}G`,
            '--vfs-cache-max-age', `${effCp.vfsMaxAgeMin}m`,
            '--vfs-cache-poll-interval', '30s',
            '--cache-dir', effVfsCacheDir,
            '--vfs-read-chunk-size', '256K',
            '--vfs-read-chunk-size-limit', '16M',
            '--vfs-read-ahead', '1M',
            '--vfs-fast-fingerprint',
            '--buffer-size', '32M',
            '--vfs-write-back', '5s',
            '--dir-cache-time', '5m',
            '--attr-timeout', '30s',
            '--low-level-retries', '3',
            '--retries', '3',
            '--transfers', '12',
            '--checkers', '16',
            '--contimeout', '15s',
            '--timeout', '30m',
            '--no-modtime',
            '--rc',
            '--rc-addr', `127.0.0.1:${rcPort}`,
            '--rc-no-auth'
          ];

          const proc = spawn(rcloneExe, rcArgs, {
            detached: false,
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'pipe']
          });

          const logPath = path.join(STORAGEBANK_DATA_DIR, `rclone-${cleanLetter}.log`);
          const logHeader = `[${new Date().toISOString()}] pid=${proc.pid || 0} elevated=${IS_BRIDGE_ELEVATED} rclone=${rcloneExe}\n`;
          try { fs.writeFileSync(logPath, `${logHeader}rclone vfs mount starting on ${fullLetter} (v8.0 NTFS)\n`, 'utf8'); } catch { }
          let errText = '';
          let logFlushTimer = null;
          proc.stderr.on('data', (d) => {
            errText = (errText + d.toString('utf8')).slice(-8192);
            if (!logFlushTimer) {
              logFlushTimer = setTimeout(() => {
                logFlushTimer = null;
                try { fs.writeFileSync(logPath, logHeader + errText, 'utf8'); } catch { }
              }, 600);
            }
          });
          proc.on('exit', (code) => {
            if (logFlushTimer) {
              clearTimeout(logFlushTimer);
              logFlushTimer = null;
            }
            const cur = activeWinFspMounts.get(cleanLetter);
            if (cur && cur.proc === proc) activeWinFspMounts.delete(cleanLetter);
            try { fs.writeFileSync(logPath, `${logHeader}[exit=${code}]\n${errText}`, 'utf8'); } catch { }
          });

          activeWinFspMounts.set(cleanLetter, {
            proc,
            isSystemGlobal: false,
            rcPort,
            vfsCacheDir,
            label: volLabel,
            allowedLetters: [cleanLetter]
          });

          // Wait up to 10s for native WinFsp NTFS volume to register with Windows kernel
          let polls = 0;
          const waitMountReady = () => {
            let mountedOk = false;
            try { mountedOk = fs.existsSync(`${fullLetter}\\`); } catch { }
            const exitedEarly = proc.exitCode !== null;
            if (mountedOk || exitedEarly || polls >= 40) {
              const failErr = mountedOk
                ? null
                : new Error(exitedEarly ? `rclone exited with code ${proc.exitCode}` : 'WinFsp volume did not respond within 10s; check rclone log');
              finishMountRecord('winfsp', mountedOk, failErr, false);
              return;
            }
            polls++;
            setTimeout(waitMountReady, 250);
          };
          setTimeout(waitMountReady, 250);
        });
      });
    };

    if (globalSystemInstalled) {
      (async () => {
        const curSpec = readSystemMountSpec();
        const sysCp = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
        const bestCacheDrive = pickBestCacheDriveSync(cleanLetter);
        const effectiveSysCacheDir = bestCacheDrive !== 'C:'
          ? path.join(`${bestCacheDrive}\\`, 'StorageBank-Cache', `VfsCache-${cleanLetter}`)
          : systemVfsCacheDir;
        let letterAlive = false;
        try { letterAlive = fs.existsSync(`${fullLetter}\\`); } catch { }
        const rcAlive = letterAlive ? await postRcloneRc(rcPort, '/rc/noop', 1200) : false;
        const capMatches = Boolean(
          curSpec &&
          curSpec.cacheMode === 'full' &&
          (curSpec.cacheDrive || 'C:') === bestCacheDrive &&
          curSpec.vfsMaxSize === `${sysCp.maxPcCacheMb}M` &&
          curSpec.vfsMaxAge === `${sysCp.vfsMaxAgeMin}m` &&
          curSpec.vfsMinFree === `${sysCp.minFreeGb}G`
        );
        if (letterAlive && rcAlive && curSpec && curSpec.enabled === true && curSpec.letter === cleanLetter && curSpec.volName === volLabel && capMatches) {
          activeWinFspMounts.set(cleanLetter, {
            proc: null,
            isSystemGlobal: true,
            rcPort,
            vfsCacheDir: effectiveSysCacheDir,
            label: volLabel,
            allowedLetters: [cleanLetter]
          });
          finishMountRecord('winfsp-ntfs-global', true, null, true);
          return;
        }

        // Write updated spec so StorageBank-GlobalMount (SYSTEM) mounts inside \GLOBAL??\ with NTFS
        writeSystemMountSpec({
          enabled: true,
          letter: cleanLetter,
          volName: volLabel,
          rcPort,
          cacheMode: 'full',
          cacheDrive: bestCacheDrive,
          vfsMaxSize: `${sysCp.maxPcCacheMb}M`,
          vfsMaxAge: `${sysCp.vfsMaxAgeMin}m`,
          vfsMinFree: `${sysCp.minFreeGb}G`,
          updatedAt: new Date().toISOString()
        });

        await new Promise((resolve) => stopWinFspMount(cleanLetter, resolve));
        await new Promise((resolve) => runBridgePsScript(prepPs, resolve));

        let sysReady = false;
        for (let i = 0; i < 32; i++) {
          let existsNow = false;
          try { existsNow = fs.existsSync(`${fullLetter}\\`); } catch { }
          if (existsNow && await postRcloneRc(rcPort, '/rc/noop', 1000)) {
            sysReady = true;
            break;
          }
          await new Promise(r => setTimeout(r, 250));
        }

        if (sysReady) {
          activeWinFspMounts.set(cleanLetter, {
            proc: null,
            isSystemGlobal: true,
            rcPort,
            vfsCacheDir: effectiveSysCacheDir,
            label: volLabel,
            allowedLetters: [cleanLetter]
          });
          finishMountRecord('winfsp-ntfs-global', true, null, true);
          return;
        }

        if (rcloneExe) {
          startUserSessionRclone();
        } else {
          finishMountRecord('winfsp-ntfs-global', false, new Error('Global SYSTEM mount service did not start within 8s'), false);
        }
      })().catch((err) => {
        if (rcloneExe) startUserSessionRclone();
        else finishMountRecord('winfsp', false, err, false);
      });
      return;
    }

    startUserSessionRclone();
    return;
  }

  // Fallback legacy WebDAV shortcut mount ONLY when WinFsp or rclone has not been installed yet on this PC
  const { openVaultVbs } = writeExplorerHelperScripts();
  const uncTarget = `\\\\127.0.0.1@${PORT}\\DavWWWRoot\\vault`;
  const openCommand = openVaultVbs
    ? `wscript.exe "${openVaultVbs}"`
    : `explorer.exe "${uncTarget}"`;

  const allowedLetters = [cleanLetter];

  const psScript = [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `cmd /c "net use ${fullLetter} /delete /y >nul 2>&1"`,
    `cmd /c "subst ${fullLetter} /d >nul 2>&1"`,
    `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\${cleanLetter}" -Recurse -Force -ErrorAction SilentlyContinue`,
    buildPruneGhostCmds(allowedLetters),
    `Start-Service -Name WebClient -ErrorAction SilentlyContinue`,
    `$clsidPath = "HKCU:\\Software\\Classes\\CLSID\\${clsid}"`,
    `New-Item -Path $clsidPath -Force | Out-Null`,
    `Set-ItemProperty -Path $clsidPath -Name "(default)" -Value "${displayTitle}" -Force`,
    `Set-ItemProperty -Path $clsidPath -Name "LocalizedString" -Value "${displayTitle}" -Force`,
    `Set-ItemProperty -Path $clsidPath -Name "TileInfo" -Value "prop:System.ItemAuthors" -Force`,
    `Set-ItemProperty -Path $clsidPath -Name "System.ItemAuthors" -Value "${statusSubtitle}" -Force`,
    `Set-ItemProperty -Path $clsidPath -Name "InfoTip" -Value "${displayTitle} • ${statusSubtitle}" -Force`,
    `New-Item -Path "$clsidPath\\DefaultIcon" -Force | Out-Null`,
    `Set-ItemProperty -Path "$clsidPath\\DefaultIcon" -Name "(default)" -Value "${icoPath}" -Force`,
    `New-Item -Path "$clsidPath\\InprocServer32" -Force | Out-Null`,
    `Set-ItemProperty -Path "$clsidPath\\InprocServer32" -Name "(default)" -Value "$env:SystemRoot\\system32\\shdocvw.dll" -Force`,
    `Set-ItemProperty -Path "$clsidPath\\InprocServer32" -Name "ThreadingModel" -Value "Apartment" -Force`,
    `New-Item -Path "$clsidPath\\Instance" -Force | Out-Null`,
    `Set-ItemProperty -Path "$clsidPath\\Instance" -Name "CLSID" -Value "{0E5AAE11-A475-4c5b-AB00-C66DE400274E}" -Force`,
    `New-Item -Path "$clsidPath\\Instance\\InitPropertyBag" -Force | Out-Null`,
    `Set-ItemProperty -Path "$clsidPath\\Instance\\InitPropertyBag" -Name "Attributes" -Value 17 -Type DWord -Force`,
    `Set-ItemProperty -Path "$clsidPath\\Instance\\InitPropertyBag" -Name "TargetFolderPath" -Value "${uncTarget}" -Force`,
    `New-Item -Path "$clsidPath\\Shell\\Open\\Command" -Force | Out-Null`,
    `Set-ItemProperty -Path "$clsidPath\\Shell\\Open\\Command" -Name "(default)" -Value '${openCommand.replace(/'/g, "''")}' -Force`,
    `New-Item -Path "$clsidPath\\ShellFolder" -Force | Out-Null`,
    `Set-ItemProperty -Path "$clsidPath\\ShellFolder" -Name "Attributes" -Value ([int]0x48800108) -Type DWord -Force`,
    `Set-ItemProperty -Path "$clsidPath\\ShellFolder" -Name "PinToNameSpaceTree" -Value "" -Force`,
    `Set-ItemProperty -Path "$clsidPath\\ShellFolder" -Name "QueryForOverlay" -Value "" -Force`,
    `Set-ItemProperty -Path "$clsidPath\\ShellFolder" -Name "wantsFORPARSING" -Value "" -Force`,
    `$nsPath = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace\\${clsid}"`,
    `New-Item -Path $nsPath -Force | Out-Null`,
    `Set-ItemProperty -Path $nsPath -Name "(default)" -Value "${displayTitle}" -Force`,
    PS_REFRESH_EXPLORER,
    ...(openExplorer ? [`Start-Process explorer.exe -ArgumentList "shell:MyComputerFolder"`] : [])
  ].join('\r\n');

  runBridgePsScript(psScript, (err) => {
    const driveId = bridgeConfig.userId
      ? `pc_drive_${bridgeConfig.userId}_${DEVICE_ID}_${cleanLetter}`
      : `drive-${DEVICE_ID}-${cleanLetter}`;
    const nowIso = new Date().toISOString();
    const driveRecord = {
      id: driveId,
      userId: bridgeConfig.userId || vaultState.userId || null,
      deviceId: DEVICE_ID,
      deviceName: DEVICE_NAME,
      platform: 'Windows',
      engine: 'webdav',
      clsid,
      name: safeName,
      driveLetter: fullLetter,
      explorerLabel: displayTitle,
      statusSubtitle,
      quotaBytes: vaultState.quotaBytes,
      usedBytes: vaultState.usedBytes,
      planName: vaultState.planName,
      syncedFilesCount: vaultState.files.length,
      mountedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      status: 'mounted',
      bridgeOnline: true,
      lastHeartbeat: nowIso,
      updatedAt: nowIso
    };
    vaultState.mountedDrives = [driveRecord];
    schedulePersistState();
    publishDriveStateToSupabase(driveRecord);
    if (openExplorer && !is4gbEnabled) {
      enableWindows4gbLimit();
    }
    if (callback) callback(err, driveRecord);
  });
}

let webdavLimitBytes = 50000000;
let is4gbEnabled = false;
let upgrading4gb = false;

function refreshWebDavLimit(cb) {
  exec('reg query "HKLM\\SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters" /v FileSizeLimitInBytes', (err, stdout) => {
    if (!err && stdout) {
      const hexMatch = stdout.match(/FileSizeLimitInBytes\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
      if (hexMatch) {
        webdavLimitBytes = parseInt(hexMatch[1], 16);
      } else {
        const decMatch = stdout.match(/FileSizeLimitInBytes\s+REG_DWORD\s+(\d+)/i);
        if (decMatch) webdavLimitBytes = parseInt(decMatch[1], 10);
      }
      is4gbEnabled = webdavLimitBytes >= 100000000;
    }
    if (cb) cb(is4gbEnabled, webdavLimitBytes);
  });
}

function enableWindows4gbLimit(cb) {
  if (upgrading4gb) {
    return refreshWebDavLimit((enabled, bytes) => cb && cb({ ok: enabled, is4gbEnabled: enabled, webdavLimitBytes: bytes }));
  }
  upgrading4gb = true;
  try {
    if (!fs.existsSync(STORAGEBANK_DATA_DIR)) {
      fs.mkdirSync(STORAGEBANK_DATA_DIR, { recursive: true });
    }
    const psFile = path.join(STORAGEBANK_DATA_DIR, 'enable-4gb-webdav.ps1');
    fs.writeFileSync(
      psFile,
      [
        '$p = "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\WebClient\\Parameters"',
        'if (!(Test-Path $p)) { New-Item -Path $p -Force | Out-Null }',
        'Set-ItemProperty -Path $p -Name "FileSizeLimitInBytes" -Value 0xFFFFFFFF -Type DWord -Force',
        'Set-ItemProperty -Path $p -Name "FileAttributesLimitInBytes" -Value 0x04000000 -Type DWord -Force',
        'Set-ItemProperty -Path $p -Name "SendReceiveTimeoutInSec" -Value 86400 -Type DWord -Force',
        'Set-ItemProperty -Path $p -Name "LocalServerTimeoutInSec" -Value 120 -Type DWord -Force',
        'Set-ItemProperty -Path $p -Name "ServerNotFoundCacheLifeTimeInSec" -Value 5 -Type DWord -Force',
        'Set-Service -Name WebClient -StartupType Automatic -ErrorAction SilentlyContinue',
        'Restart-Service -Name WebClient -Force -ErrorAction SilentlyContinue'
      ].join('\r\n'),
      'utf8'
    );
    exec(
      `powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell.exe -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File','${psFile.replace(/'/g, "''")}' -Verb RunAs -Wait"`,
      () => {
        upgrading4gb = false;
        refreshWebDavLimit((enabled, bytes) => {
          if (cb) cb({ ok: enabled, is4gbEnabled: enabled, webdavLimitBytes: bytes });
        });
      }
    );
  } catch {
    upgrading4gb = false;
    if (cb) cb({ ok: is4gbEnabled, is4gbEnabled, webdavLimitBytes });
  }
}

refreshWebDavLimit();

let lastSyncedQuotaSig = '';
let subtitleUpdateTimer = null;
function updateMountedDrivesStorageSubtitle() {
  if (vaultState.mountedDrives.length === 0) return;
  const freeBytes = Math.max(0, vaultState.quotaBytes - vaultState.usedBytes);
  const statusSubtitle = `${formatBytesClean(freeBytes)} free of ${formatBytesClean(vaultState.quotaBytes)}`;

  // Always keep in-memory mountedDrives metadata live so UI / API never returns stale 512 GB subtitles
  vaultState.mountedDrives = vaultState.mountedDrives.map(d => ({
    ...d,
    deviceId: d.deviceId || DEVICE_ID,
    deviceName: d.deviceName || DEVICE_NAME,
    quotaBytes: vaultState.quotaBytes,
    usedBytes: vaultState.usedBytes,
    planName: vaultState.planName,
    syncedFilesCount: vaultState.files.length,
    statusSubtitle,
    status: d.status === 'unmounted' ? 'unmounted' : 'mounted'
  }));

  const sig = `${statusSubtitle}_${vaultState.mountedDrives.map(d => d.driveLetter).join(',')}`;
  if (sig === lastSyncedQuotaSig) return;
  lastSyncedQuotaSig = sig;
  schedulePersistState();

  // WinFsp native kernel NTFS drives display live free/total space natively; avoid spawning powershell.exe
  if (activeWinFspMounts.size > 0) return;

  if (subtitleUpdateTimer) clearTimeout(subtitleUpdateTimer);
  subtitleUpdateTimer = setTimeout(() => {
    subtitleUpdateTimer = null;
    const cmds = vaultState.mountedDrives.map(d => {
      const clsid = d.clsid || getClsidForLetter(d.driveLetter);
      const label = d.explorerLabel || `${d.name || vaultState.driveName} (${d.driveLetter})`;
      return [
        `Set-ItemProperty -Path "HKCU:\\Software\\Classes\\CLSID\\${clsid}" -Name "System.ItemAuthors" -Value "${statusSubtitle}" -Force -ErrorAction SilentlyContinue`,
        `Set-ItemProperty -Path "HKCU:\\Software\\Classes\\CLSID\\${clsid}" -Name "InfoTip" -Value "${label} • ${statusSubtitle}" -Force -ErrorAction SilentlyContinue`
      ].join('; ');
    }).join('; ');

    if (cmds) {
      exec(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${cmds.replace(/"/g, '\\"')}"`, () => { });
    }
  }, 1500);
}

function executeWindowsUnmount(driveLetter, callback) {
  if (isGlobalSystemMountInstalled()) {
    writeSystemMountSpec({ enabled: false, letter: '', updatedAt: new Date().toISOString() });
  }
  const isAll = String(driveLetter || '').trim().toUpperCase() === 'ALL';
  if (isAll) {
    const unmountedList = [...vaultState.mountedDrives];
    const lettersToStop = Array.from(new Set([
      ...Array.from(activeWinFspMounts.keys()),
      ...unmountedList.map(d => String(d.driveLetter || '').replace(':', '').trim().toUpperCase()).filter(Boolean)
    ]));
    vaultState.mountedDrives = [];
    for (const fid of Array.from(activeSpoolFiles.keys())) releaseSpoolFile(fid);
    clearAllReadCache();
    schedulePersistState();
    unmountedList.forEach(d => publishDriveStateToSupabase({ ...d, status: 'unmounted', bridgeOnline: false, updatedAt: new Date().toISOString() }));
    const stopAll = async () => {
      for (const ltr of lettersToStop) {
        await new Promise(resolve => stopWinFspMount(ltr, resolve, { wipeCache: true }));
      }
      wipeAllPersistentVfsCaches();
      pruneStaleExplorerDrives([], () => {
        if (callback) callback();
      });
    };
    stopAll();
    return;
  }

  const cleanLetter = (driveLetter || 'Z:').replace(':', '').trim().toUpperCase();
  const fullLetter = `${cleanLetter}:`;
  const removedDrive = vaultState.mountedDrives.find(d => d.driveLetter === fullLetter);
  vaultState.mountedDrives = vaultState.mountedDrives.filter(d => d.driveLetter !== fullLetter);
  schedulePersistState();

  if (removedDrive) {
    publishDriveStateToSupabase({
      ...removedDrive,
      status: 'unmounted',
      bridgeOnline: false,
      updatedAt: new Date().toISOString()
    });
  }

  const allowedLetters = vaultState.mountedDrives
    .map(d => (d.driveLetter || '').replace(':', '').trim().toUpperCase())
    .filter(Boolean);
  const clsid = getClsidForLetter(cleanLetter);
  const psScript = [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `cmd /c "net use ${fullLetter} /delete /y >nul 2>&1"`,
    `cmd /c "subst ${fullLetter} /d >nul 2>&1"`,
    `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\${cleanLetter}" -Recurse -Force -ErrorAction SilentlyContinue`,
    `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace\\${clsid}" -Recurse -Force -ErrorAction SilentlyContinue`,
    `Remove-Item -Path "HKCU:\\Software\\Classes\\CLSID\\${clsid}" -Recurse -Force -ErrorAction SilentlyContinue`,
    buildPruneGhostCmds(allowedLetters),
    PS_REFRESH_EXPLORER
  ].join('\r\n');

  stopWinFspMount(cleanLetter, () => {
    runBridgePsScript(psScript, () => {
      if (callback) callback();
    });
  }, { wipeCache: true });
}

function publishDriveStateToSupabase(driveRecord) {
  if (!bridgeConfig.userId || !bridgeConfig.accessToken || !driveRecord?.id) return;
  const payload = {
    ...driveRecord,
    userId: bridgeConfig.userId,
    deviceId: driveRecord.deviceId || DEVICE_ID,
    deviceName: driveRecord.deviceName || DEVICE_NAME,
    updatedAt: driveRecord.updatedAt || new Date().toISOString()
  };
  supabaseRest(
    'POST',
    'activity_logs?on_conflict=id',
    {
      id: payload.id,
      user_id: bridgeConfig.userId,
      action: 'PC_DRIVE_STATE',
      details: JSON.stringify(payload),
      timestamp: payload.updatedAt,
      status: payload.status || 'mounted'
    },
    { Prefer: 'resolution=merge-duplicates,return=minimal' }
  ).catch(() => { });
}

const escapeXml = (str = '') =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const pendingZeroByteMirrors = new Map(); // folderId::nameLower -> timeout

function cancelPendingZeroByteMirror(parentId, fileName) {
  const key = `${parentId || '__ROOT__'}::${String(fileName || '').toLowerCase()}`;
  const timer = pendingZeroByteMirrors.get(key);
  if (timer) {
    clearTimeout(timer);
    pendingZeroByteMirrors.delete(key);
  }
}

function upsertUniqueFileRecordInVault(fileRecord) {
  const parentKey = fileRecord.folderId && fileRecord.folderId !== 'null' ? String(fileRecord.folderId) : null;
  const nameLower = String(fileRecord.name || '').toLowerCase();
  let primaryIdx = -1;
  const duplicateIndices = [];

  for (let i = 0; i < vaultState.files.length; i++) {
    const f = vaultState.files[i];
    if (!f || f.inTrash) continue;
    if (f.id === fileRecord.id) {
      if (primaryIdx < 0) primaryIdx = i;
      else duplicateIndices.push(i);
      continue;
    }
    const fParent = f.folderId && f.folderId !== 'null' ? String(f.folderId) : null;
    if (fParent === parentKey && String(f.name || '').toLowerCase() === nameLower) {
      if (primaryIdx < 0) primaryIdx = i;
      else duplicateIndices.push(i);
    }
  }

  let canonicalId = fileRecord.id;
  if (primaryIdx >= 0) {
    canonicalId = vaultState.files[primaryIdx].id;
    const mergedRecord = {
      ...vaultState.files[primaryIdx],
      ...fileRecord,
      id: canonicalId
    };
    vaultState.files[primaryIdx] = mergedRecord;
    if (duplicateIndices.length > 0) {
      const dupSet = new Set(duplicateIndices);
      vaultState.files = vaultState.files.filter((_, idx) => !dupSet.has(idx));
    }
    return { record: mergedRecord, isUpdate: true };
  }

  vaultState.files.unshift(fileRecord);
  return { record: fileRecord, isUpdate: false };
}

const server = http.createServer(async (req, res) => {
  req.on('error', () => { });
  res.on('error', () => { });
  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }
  const method = req.method;
  const rawUrl = req.url || '/';
  let cleanUrl = '/';
  try {
    cleanUrl = decodeURIComponent(rawUrl.split('?')[0]);
  } catch {
    cleanUrl = rawUrl.split('?')[0];
  }

  res.setHeader('Server', 'StorageBank-CloudDrive/7.5');
  try {
    res.setHeader('DAV', '1, 2');
    res.setHeader('MS-Author-Via', 'DAV');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Vary', 'Origin, Access-Control-Request-Private-Network');
    res.setHeader('Access-Control-Allow-Methods', 'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK');
    res.setHeader('Access-Control-Allow-Headers', 'Depth, Content-Type, Authorization, If-Modified-Since, If-None-Match, Overwrite, Destination, Lock-Token, If, Timeout, Translate, X-File-Id, X-File-Name, X-Caption, Access-Control-Request-Private-Network');

    if (method === 'OPTIONS') {
      res.setHeader('Allow', 'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK');
      res.writeHead(200);
      return res.end();
    }

    if (cleanUrl === '/logo.ico' || cleanUrl === '/vault/favicon.ico') {
      res.setHeader('Content-Type', 'image/x-icon');
      res.setHeader('Content-Length', STORAGEBANK_ICO_BUFFER.length);
      res.writeHead(200);
      return res.end(STORAGEBANK_ICO_BUFFER);
    }

    // ── LOCAL BRIDGE REST API FOR WEB APP ───────────────────────────────────────
    if (cleanUrl.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      if (method === 'GET' && cleanUrl === '/api/status') {
        req.resume();
        const freeBytes = Math.max(0, vaultState.quotaBytes - vaultState.usedBytes);
        const liveSubtitle = `${formatBytesClean(freeBytes)} free of ${formatBytesClean(vaultState.quotaBytes)}`;
        const liveDrives = (vaultState.mountedDrives || []).map(d => ({
          ...d,
          deviceId: d.deviceId || DEVICE_ID,
          deviceName: d.deviceName || DEVICE_NAME,
          quotaBytes: vaultState.quotaBytes,
          usedBytes: vaultState.usedBytes,
          planName: vaultState.planName,
          statusSubtitle: liveSubtitle,
          status: d.status === 'unmounted' ? 'unmounted' : 'mounted',
          bridgeOnline: true
        }));
        const hasWinFsp = Boolean(findWinFspDll());
        const hasRclone = Boolean(findRcloneExe());
        const mountedLetters = [];
        for (const ltr of activeWinFspMounts.keys()) {
          try { if (fs.existsSync(`${ltr}:\\`)) mountedLetters.push(ltr); } catch { }
        }
        const effPolicy = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
        queryLiveCacheStats().then((cacheStats) => {
          res.writeHead(200);
          res.end(JSON.stringify({
            online: true,
            bridgeVersion: '8.8',
            isElevated: IS_BRIDGE_ELEVATED,
            globalMountInstalled: isGlobalSystemMountInstalled(),
            globalMountActive: Array.from(activeWinFspMounts.values()).some(m => m.isSystemGlobal),
            fileSystemName: 'NTFS',
            cachePolicy: effPolicy,
            cacheStats,
            mountedReady: mountedLetters.length > 0,
            mountedLetters,
            port: PORT,
            endpoint: `http://127.0.0.1:${PORT}/vault`,
            deviceId: DEVICE_ID,
            deviceName: DEVICE_NAME,
            userId: vaultState.userId || bridgeConfig.userId || null,
            driveName: vaultState.driveName,
            driveLetter: vaultState.driveLetter,
            planName: vaultState.planName,
            quotaBytes: vaultState.quotaBytes,
            usedBytes: vaultState.usedBytes,
            is4gbEnabled,
            webdavLimitBytes,
            winfspInstalled: hasWinFsp,
            rcloneInstalled: hasRclone,
            directTelegramUpload: hasDirectTelegramCreds(),
            mountEngine: hasWinFsp && hasRclone ? 'winfsp' : 'webdav',
            fileCount: vaultState.files.length,
            folderCount: vaultState.folders.length,
            mountedDrives: liveDrives,
            explorerEvents: []
          }));
        }).catch(() => {
          res.writeHead(200);
          res.end(JSON.stringify({
            online: true,
            bridgeVersion: '8.8',
            isElevated: IS_BRIDGE_ELEVATED,
            globalMountInstalled: isGlobalSystemMountInstalled(),
            globalMountActive: Array.from(activeWinFspMounts.values()).some(m => m.isSystemGlobal),
            fileSystemName: 'NTFS',
            cachePolicy: effPolicy,
            mountedReady: mountedLetters.length > 0,
            mountedLetters,
            port: PORT,
            endpoint: `http://127.0.0.1:${PORT}/vault`,
            deviceId: DEVICE_ID,
            deviceName: DEVICE_NAME,
            userId: vaultState.userId || bridgeConfig.userId || null,
            driveName: vaultState.driveName,
            driveLetter: vaultState.driveLetter,
            planName: vaultState.planName,
            quotaBytes: vaultState.quotaBytes,
            usedBytes: vaultState.usedBytes,
            is4gbEnabled,
            webdavLimitBytes,
            winfspInstalled: hasWinFsp,
            rcloneInstalled: hasRclone,
            directTelegramUpload: hasDirectTelegramCreds(),
            mountEngine: hasWinFsp && hasRclone ? 'winfsp' : 'webdav',
            fileCount: vaultState.files.length,
            folderCount: vaultState.folders.length,
            mountedDrives: liveDrives,
            explorerEvents: []
          }));
        });
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/clean-cache') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
            if (payload.policy && typeof payload.policy === 'object') {
              saveBridgeConfig({ cachePolicy: normalizeBridgeCachePolicy(payload.policy) });
            }
            const out = await runSafeCacheCleaner({ aggressive: Boolean(payload.aggressive ?? true) });
            res.writeHead(200);
            res.end(JSON.stringify({ ok: true, ...out, cachePolicy: normalizeBridgeCachePolicy(bridgeConfig.cachePolicy) }));
          } catch (e) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'Cache clean failed' }));
          }
        });
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/enable-4gb') {
        req.resume();
        enableWindows4gbLimit((result) => {
          res.writeHead(200);
          res.end(JSON.stringify(result));
        });
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/cleanup') {
        req.resume();
        const allowedLetters = vaultState.mountedDrives
          .map(d => (d.driveLetter || '').replace(':', '').trim().toUpperCase())
          .filter(Boolean);
        pruneStaleExplorerDrives(allowedLetters, () => {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true, activeLetters: allowedLetters }));
        });
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/sync') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            lastBrowserSyncAt = Date.now();
            if (payload.userId) switchUserVaultIfNeeded(payload.userId);
            if (payload.config && typeof payload.config === 'object') {
              saveBridgeConfig({ ...payload.config, userId: payload.userId || payload.config.userId });
            } else if (payload.userId) {
              saveBridgeConfig({ userId: payload.userId });
            }

            // Remotely unmounted drives for THIS PC should be wiped from Explorer immediately
            if (Array.isArray(payload.unmountLetters) && payload.unmountLetters.length > 0) {
              for (const ltr of payload.unmountLetters) {
                executeWindowsUnmount(ltr);
              }
            }

            if (payload.planName) vaultState.planName = normalizeBridgePlanName(payload.planName);
            vaultState.quotaBytes = getPlanQuotaBytes(vaultState.planName);
            vaultState.usedBytes = (vaultState.files || []).filter(f => !f.inTrash).reduce((acc, f) => acc + (f.size || 0), 0);

            if (payload.cachePolicy && typeof payload.cachePolicy === 'object') {
              const prevPol = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
              const nextPol = normalizeBridgeCachePolicy(payload.cachePolicy);
              saveBridgeConfig({ cachePolicy: nextPol });
              const capChanged = prevPol.maxPcCacheMb !== nextPol.maxPcCacheMb || prevPol.vfsMaxAgeMin !== nextPol.vfsMaxAgeMin || prevPol.minFreeGb !== nextPol.minFreeGb;
              if (nextPol.autoCleanEnabled) scheduleAutoCacheClean(800);
              if (capChanged && activeWinFspMounts.size > 0 && activeTelegramUploads === 0 && telegramUploadQueue.length === 0) {
                const curDrive = vaultState.mountedDrives?.[0];
                if (curDrive?.driveLetter) {
                  setTimeout(() => {
                    executeWindowsMount({
                      driveLetter: curDrive.driveLetter,
                      driveName: curDrive.name || vaultState.driveName || 'StorageBank Cloud',
                      planName: vaultState.planName,
                      openExplorer: false
                    });
                  }, 500);
                }
              }
            }

            updateMountedDrivesStorageSubtitle();
            schedulePersistState();
            refreshDirectTelegramConfigFromCloud(false).catch(() => { });

            res.writeHead(200);
            res.end(JSON.stringify({
              ok: true,
              unchanged: false,
              skippedOverwrite: false,
              deviceId: DEVICE_ID,
              deviceName: DEVICE_NAME,
              syncedFiles: vaultState.files.length,
              syncedFolders: vaultState.folders.length,
              quotaBytes: vaultState.quotaBytes,
              usedBytes: vaultState.usedBytes
            }));
          } catch (e) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/cache-file') {
        const fileIdHeader = req.headers['x-file-id'] ? decodeURIComponent(String(req.headers['x-file-id'])) : null;
        const fileNameHeader = req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : null;
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          const buf = Buffer.concat(chunks);
          const cacheKey = fileIdHeader || fileNameHeader;
          if (cacheKey) {
            cacheBufferInRam(cacheKey.toLowerCase(), buf);
            writeReadCacheAsync(cacheKey.toLowerCase(), buf);
          }
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true, cachedBytes: buf.length }));
        });
        return;
      }

      if (method === 'GET' && cleanUrl === '/api/cached-file') {
        const params = new URLSearchParams(rawUrl.split('?')[1] || '');
        const rawId = params.get('id') || '';
        const rawTgId = params.get('tgFileId') || '';
        const rawName = params.get('name') || '';
        const buf =
          (rawId && memoryBlobCache.get(rawId.toLowerCase())) ||
          (rawTgId && memoryBlobCache.get(`tg:${rawTgId.toLowerCase()}`)) ||
          (rawName && memoryBlobCache.get(rawName.toLowerCase())) ||
          null;
        if (buf) {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Length', buf.length);
          res.writeHead(200);
          return res.end(buf);
        }
        const spoolEntry = rawId ? activeSpoolFiles.get(rawId) : null;
        if (spoolEntry && spoolEntry.ready && spoolEntry.spoolPath && fs.existsSync(spoolEntry.spoolPath)) {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Length', spoolEntry.size);
          res.writeHead(200);
          const rs = fs.createReadStream(spoolEntry.spoolPath, { highWaterMark: 512 * 1024 });
          res.on('close', () => { if (!res.writableEnded) rs.destroy(); });
          rs.on('error', () => { try { res.end(); } catch { } });
          return rs.pipe(res);
        }
        const readEntry =
          (rawId && getReadCacheEntry(rawId)) ||
          (rawTgId && getReadCacheEntry(`tg:${rawTgId}`)) ||
          null;
        if (readEntry) {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Length', readEntry.size);
          res.writeHead(200);
          const rs = fs.createReadStream(readEntry.filePath, { highWaterMark: 512 * 1024 });
          res.on('close', () => { if (!res.writableEnded) rs.destroy(); });
          rs.on('error', () => { try { res.end(); } catch { } });
          return rs.pipe(res);
        }
        res.writeHead(404);
        return res.end(JSON.stringify({ ok: false, error: 'Not cached' }));
      }

      if (method === 'GET' && cleanUrl === '/api/direct-download') {
        const params = new URLSearchParams(rawUrl.split('?')[1] || '');
        const qId = params.get('id') || '';
        const qName = params.get('name') || '';
        const qTg = params.get('tg') || '';
        const qPartsRaw = params.get('parts') || '';
        const qOff = params.get('off');
        const qLen = params.get('len');
        const qSp = params.get('sp') || '';

        const matched = qId ? vaultState.files.find(f => String(f.id) === String(qId)) : null;
        let parsedParts = null;
        if (qPartsRaw) {
          try { parsedParts = JSON.parse(qPartsRaw); } catch { }
        }

        const targetItem = matched || {
          id: qId || '',
          name: qName || 'download',
          telegramFileId: qTg || null,
          parts: Array.isArray(parsedParts) ? parsedParts : null,
          isChunked: Array.isArray(parsedParts) && parsedParts.length > 0,
          packOffset: qOff !== null && qOff !== '' ? Number(qOff) : null,
          packLength: qLen !== null && qLen !== '' ? Number(qLen) : null,
          storagePath: qSp || null
        };

        const outName = sanitizeWindowsSegment(targetItem.name || qName || 'download', 'download');
        const asciiName = outName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
        let aborted = false;
        res.on('close', () => {
          if (!res.writableEnded) aborted = true;
        });

        (async () => {
          try {
            if (Array.isArray(targetItem.parts) && targetItem.parts.length > 0) {
              const sorted = [...targetItem.parts].sort((a, b) => (a.partIndex || 0) - (b.partIndex || 0));
              const totalLen = Number(targetItem.size || 0) || sorted.reduce((acc, p) => acc + Number(p.size || 0), 0);
              res.setHeader('Content-Type', 'application/octet-stream');
              res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(outName)}`);
              if (totalLen > 0) res.setHeader('Content-Length', totalLen);
              res.writeHead(200);
              for (const p of sorted) {
                if (aborted) return;
                const pBuf = await fetchBufferFromTelegramCloud(p.fileId, () => aborted);
                if (aborted) return;
                if (!res.write(pBuf)) {
                  const okDrain = await waitForDrainOrAbort(res, () => aborted);
                  if (!okDrain) return;
                }
              }
              res.end();
              return;
            }

            const buf = await resolveBufferForExternalFile(targetItem, () => aborted);
            if (aborted) return;
            if (!buf) {
              res.writeHead(404);
              return res.end(JSON.stringify({ ok: false, error: 'File binary unavailable' }));
            }
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Content-Length', buf.length);
            res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(outName)}`);
            res.writeHead(200);
            res.end(buf);
          } catch (dlErr) {
            if (!res.headersSent) {
              res.writeHead(500);
              res.end(JSON.stringify({ ok: false, error: dlErr?.message || 'Direct download failed' }));
            } else {
              try { res.end(); } catch { }
            }
          }
        })();
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/copy-to-windows-clipboard') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
            const reqFolders = Array.isArray(payload.folders) ? payload.folders : [];
            const reqFiles = Array.isArray(payload.files) ? payload.files : [];
            const cutMode = Boolean(payload.cut);

            if (reqFolders.length === 0 && reqFiles.length === 0) {
              res.writeHead(400);
              return res.end(JSON.stringify({ ok: false, error: 'Nothing selected to copy' }));
            }

            cleanOldClipboardStages();
            const stageRoot = path.join(CLIPBOARD_STAGE_DIR, `sb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
            await fs.promises.mkdir(stageRoot, { recursive: true });

            let folderCount = 0;
            for (const fRel of reqFolders) {
              const absDir = resolveSafeStagePath(stageRoot, fRel);
              if (absDir) {
                await fs.promises.mkdir(absDir, { recursive: true });
                folderCount++;
              }
            }

            let fileCount = 0;
            let failedCount = 0;
            await runConcurrentPool(reqFiles.length, 4, async (idx) => {
              const item = reqFiles[idx];
              if (!item || !item.relativePath) {
                failedCount++;
                return;
              }
              const absFile = resolveSafeStagePath(stageRoot, item.relativePath);
              if (!absFile) {
                failedCount++;
                return;
              }
              await fs.promises.mkdir(path.dirname(absFile), { recursive: true });
              try {
                if (Array.isArray(item.parts) && item.parts.length > 0) {
                  const sorted = [...item.parts].sort((a, b) => (a.partIndex || 0) - (b.partIndex || 0));
                  const ws = fs.createWriteStream(absFile);
                  try {
                    for (const p of sorted) {
                      const pBuf = await fetchBufferFromTelegramCloud(p.fileId);
                      if (!ws.write(pBuf)) {
                        await new Promise((resolve, reject) => {
                          ws.once('drain', resolve);
                          ws.once('error', reject);
                        });
                      }
                    }
                    await new Promise((resolve, reject) => {
                      ws.once('finish', resolve);
                      ws.once('error', reject);
                      ws.end();
                    });
                    fileCount++;
                    return;
                  } catch (streamErr) {
                    try { ws.destroy(); } catch { }
                    throw streamErr;
                  }
                }

                const resolvedItem = (!item.telegramFileId && !item.storagePath && item.id)
                  ? (vaultState.files.find(f => String(f.id) === String(item.id)) || item)
                  : item;
                const buf = await resolveBufferForExternalFile(resolvedItem);
                if (!buf) {
                  failedCount++;
                  return;
                }
                await fs.promises.writeFile(absFile, buf);
                fileCount++;
              } catch {
                failedCount++;
              }
            });

            const topEntries = fs.readdirSync(stageRoot).map(n => path.join(stageRoot, n));
            if (topEntries.length === 0) {
              res.writeHead(400);
              return res.end(JSON.stringify({ ok: false, error: 'No staged items could be materialized' }));
            }

            const psClip = [
              '$ErrorActionPreference = "Stop"',
              'Add-Type -AssemblyName System.Windows.Forms',
              '$col = New-Object System.Collections.Specialized.StringCollection',
              ...topEntries.map(p => `$col.Add(${JSON.stringify(p)}) | Out-Null`),
              '$dataObj = New-Object System.Windows.Forms.DataObject',
              '$dataObj.SetFileDropList($col)',
              `$eff = New-Object System.IO.MemoryStream(, [byte[]]@(${cutMode ? '2,0,0,0' : '5,0,0,0'}))`,
              '$dataObj.SetData("Preferred DropEffect", $eff)',
              '[System.Windows.Forms.Clipboard]::SetDataObject($dataObj, $true)'
            ].join('\r\n');

            const b64 = Buffer.from(psClip, 'utf16le').toString('base64');
            await new Promise((resolve, reject) => {
              execFile(
                'powershell.exe',
                ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64],
                { windowsHide: true, timeout: 15000 },
                (err, _stdout, stderr) => {
                  if (err) reject(new Error(stderr || err.message));
                  else resolve();
                }
              );
            });

            res.writeHead(200);
            res.end(JSON.stringify({
              ok: true,
              copiedPaths: topEntries,
              folderCount,
              fileCount,
              failedCount
            }));
          } catch (e) {
            res.writeHead(500);
            res.end(JSON.stringify({ ok: false, error: e?.message || 'Clipboard copy failed' }));
          }
        });
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/mount') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            executeWindowsMount(body, (err, driveRecord) => {
              res.writeHead(200);
              res.end(JSON.stringify({ ok: true, drive: driveRecord, deviceId: DEVICE_ID, deviceName: DEVICE_NAME, warning: err ? err.message : null }));
            });
          } catch (e) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/unmount') {
        if (startupMountTimer) {
          clearTimeout(startupMountTimer);
          startupMountTimer = null;
        }
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            executeWindowsUnmount(body.driveLetter, () => {
              res.writeHead(200);
              res.end(JSON.stringify({ ok: true }));
            });
          } catch (e) {
            res.writeHead(400);
            res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/shutdown') {
        req.resume();
        if (startupMountTimer) {
          clearTimeout(startupMountTimer);
          startupMountTimer = null;
        }
        if (isGlobalSystemMountInstalled()) {
          writeSystemMountSpec({ enabled: false, letter: '', updatedAt: new Date().toISOString() });
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, shuttingDown: true, isElevated: IS_BRIDGE_ELEVATED }));
        setTimeout(() => {
          shutdownWinFspMountsSync();
          flushPendingSupabaseMirrors();
          writePersistedStateSync();
          process.exit(0);
        }, 220);
        return;
      }

      if (method === 'POST' && cleanUrl === '/api/telegram-upload') {
        if (!canUploadToCloud()) {
          req.resume();
          res.writeHead(503);
          return res.end(JSON.stringify({ ok: false, error: 'Cloud upload credentials or app origin not configured' }));
        }
        const params = new URLSearchParams(rawUrl.split('?')[1] || '');
        const fastRateLimit = params.get('fastRateLimit') === '1';
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
          try {
            const buf = Buffer.concat(chunks);
            const rawName = req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : 'vault_file.bin';
            const caption = req.headers['x-caption']
              ? decodeURIComponent(String(req.headers['x-caption']))
              : `StorageBank Cloud Vault\nFile: ${rawName}`;
            if (fastRateLimit && hasRemoteHttpsProxyOrigin() && buf.length <= Math.floor(4.3 * 1024 * 1024)) {
              try {
                await waitForBridgeTelegramUploadSlot();
                const edgeRes = await fetch(`${getEffectiveAppOrigin()}/api/telegram-upload`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/octet-stream',
                    'X-File-Name': encodeURIComponent(rawName),
                    'X-Caption': encodeURIComponent(caption)
                  },
                  body: buf,
                  signal: AbortSignal.timeout(45000)
                });
                const edgeJson = await edgeRes.json().catch(() => ({}));
                if (edgeRes.ok && edgeJson?.ok && edgeJson?.fileId) {
                  res.writeHead(200);
                  return res.end(JSON.stringify({ ok: true, fileId: edgeJson.fileId, messageId: edgeJson.messageId }));
                }
                if (edgeRes.status === 429) {
                  const waitSec = edgeJson?.retryAfter || 5;
                  recordBridgeTelegramRateLimit(waitSec);
                  res.writeHead(429);
                  return res.end(JSON.stringify({ ok: false, retryAfter: waitSec, error: edgeJson?.error || 'Rate limited' }));
                }
                if (!hasDirectTelegramCreds()) {
                  res.writeHead(edgeRes.status || 502);
                  return res.end(JSON.stringify({ ok: false, error: edgeJson?.error || `Cloud proxy upload HTTP ${edgeRes.status}` }));
                }
              } catch (edgeErr) {
                if (!hasDirectTelegramCreds()) throw edgeErr;
                console.warn('[Cloud Upload] Fast edge proxy forward failed, falling back to direct:', edgeErr?.message || edgeErr);
              }
            }
            if (fastRateLimit && hasDirectTelegramCreds()) {
              try {
                await waitForBridgeTelegramUploadSlot();
                const upRes = await uploadSingleChunkToTelegramOnce(rawName, buf, caption);
                res.writeHead(200);
                return res.end(JSON.stringify({ ok: true, ...upRes }));
              } catch (fastErr) {
                const isRl = fastErr?.statusCode === 429 || fastErr?.retryAfter > 0 || /too many requests/i.test(fastErr?.message || '');
                if (isRl) {
                  const waitSec = fastErr?.retryAfter || 5;
                  recordBridgeTelegramRateLimit(waitSec);
                  res.writeHead(429);
                  return res.end(JSON.stringify({ ok: false, retryAfter: waitSec, error: fastErr?.message || 'Rate limited' }));
                }
                throw fastErr;
              }
            }
            const upRes = await uploadSingleChunkToTelegram(rawName, buf, caption);
            res.writeHead(200);
            return res.end(JSON.stringify({ ok: true, ...upRes }));
          } catch (err) {
            res.writeHead(500);
            return res.end(JSON.stringify({ ok: false, error: err?.message || 'Upload error' }));
          }
        });
        return;
      }

      if (method === 'GET' && cleanUrl === '/api/telegram-file') {
        if (!BOT_TOKEN && !getEffectiveAppOrigin()) {
          res.writeHead(503);
          return res.end(JSON.stringify({ ok: false, error: 'Cloud download credentials or app origin not configured' }));
        }
        const params = new URLSearchParams(rawUrl.split('?')[1] || '');
        const fileId = params.get('fileId');

        if (!fileId) {
          res.writeHead(400);
          return res.end(JSON.stringify({ ok: false, error: 'Missing fileId' }));
        }

        try {
          const buf = await fetchBufferFromTelegramCloud(fileId);
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Length', buf.length);
          res.writeHead(200);
          return res.end(buf);
        } catch (err) {
          res.writeHead(500);
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      }
    }

    // ── WEBDAV SERVER FOR WINDOWS EXPLORER (RFC 4918 Compliant) ─────────────────
    const relativePath = cleanUrl.replace(/^\/vault\/?/, '').replace(/^\/+|\/+$/g, '');
    const resolved = resolveVaultPath(relativePath);

    if (method === 'PROPFIND') {
      // Drain request body cleanly so keep-alive sockets never stall Windows WebClient
      req.resume();
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');

      // Handle server root "/" cleanly for Windows WebClient (mrxdav.sys) discovery handshake
      if (cleanUrl === '/' || cleanUrl === '') {
        const depthRoot = req.headers['depth'] || '1';
        const availableBytes = Math.max(0, vaultState.quotaBytes - vaultState.usedBytes);
        const nowUtc = new Date().toUTCString();
        res.setHeader('Content-Type', 'text/xml; charset="utf-8"');
        res.writeHead(207, 'Multi-Status');
        let rootXml = `<?xml version="1.0" encoding="utf-8" ?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>StorageBank</D:displayname>
        <D:getlastmodified>${nowUtc}</D:getlastmodified>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:quota-available-bytes>${availableBytes}</D:quota-available-bytes>
        <D:quota-used-bytes>${vaultState.usedBytes}</D:quota-used-bytes>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
        if (depthRoot !== '0') {
          rootXml += `
  <D:response>
    <D:href>/vault/</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(vaultState.driveName)}</D:displayname>
        <D:getlastmodified>${nowUtc}</D:getlastmodified>
        <D:resourcetype><D:collection/></D:resourcetype>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
        }
        rootXml += `\n</D:multistatus>`;
        return res.end(rootXml);
      }

      if (resolved.type === 'not_found' || resolved.type === 'missing_parent') {
        res.writeHead(404);
        return res.end('Not Found');
      }

      const depth = req.headers['depth'] || '1';
      const availableBytes = Math.max(0, vaultState.quotaBytes - vaultState.usedBytes);

      res.setHeader('Content-Type', 'text/xml; charset="utf-8"');
      res.writeHead(207, 'Multi-Status');

      if (resolved.type === 'file') {
        const f = resolved.file;
        const mtime = new Date(f.updatedAt || f.createdAt || Date.now()).toUTCString();
        const ctime = new Date(f.createdAt || Date.now()).toISOString();
        const href = buildHrefForPath(relativePath, false);
        const xml = `<?xml version="1.0" encoding="utf-8" ?>
<D:multistatus xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:">
  <D:response>
    <D:href>${href}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(f.name)}</D:displayname>
        <D:getcontentlength>${f.size || 0}</D:getcontentlength>
        <D:getcontenttype>${escapeXml(f.type || inferMimeFromName(f.name))}</D:getcontenttype>
        <D:creationdate>${ctime}</D:creationdate>
        <D:getlastmodified>${mtime}</D:getlastmodified>
        <D:getetag>"${escapeXml(f.id)}-${f.size || 0}"</D:getetag>
        <D:ishidden>0</D:ishidden>
        <Z:Win32FileAttributes>00000020</Z:Win32FileAttributes>
        <D:resourcetype/>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;
        return res.end(xml);
      }

      // Root or Folder collection
      const activeParentId = resolved.type === 'folder' ? String(resolved.folder.id) : null;
      const baseHref = buildHrefForPath(relativePath, true);
      const displayTitle = resolved.type === 'folder' ? resolved.folder.name : vaultState.driveName;
      const dirMtime = new Date((resolved.folder && (resolved.folder.updatedAt || resolved.folder.createdAt)) || Date.now()).toUTCString();

      const xmlParts = [`<?xml version="1.0" encoding="utf-8" ?>
<D:multistatus xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:">
  <D:response>
    <D:href>${baseHref}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(displayTitle)}</D:displayname>
        <D:getlastmodified>${dirMtime}</D:getlastmodified>
        <D:ishidden>0</D:ishidden>
        <Z:Win32FileAttributes>00000010</Z:Win32FileAttributes>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:quota-available-bytes>${availableBytes}</D:quota-available-bytes>
        <D:quota-used-bytes>${vaultState.usedBytes}</D:quota-used-bytes>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`];

      if (depth !== '0') {
        ensureVaultIndex();
        const parentKey = activeParentId || '__ROOT__';
        const childFolders = foldersByParent.get(parentKey) || [];

        for (const fold of childFolders) {
          const mtime = new Date(fold.updatedAt || fold.createdAt || Date.now()).toUTCString();
          const ctime = new Date(fold.createdAt || Date.now()).toISOString();
          xmlParts.push(`
  <D:response>
    <D:href>${baseHref}${encodeURIComponent(fold.name)}/</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(fold.name)}</D:displayname>
        <D:creationdate>${ctime}</D:creationdate>
        <D:getlastmodified>${mtime}</D:getlastmodified>
        <D:ishidden>0</D:ishidden>
        <Z:Win32FileAttributes>00000010</Z:Win32FileAttributes>
        <D:resourcetype><D:collection/></D:resourcetype>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`);
        }

        const childFiles = filesByFolder.get(parentKey) || [];

        for (const file of childFiles) {
          const mtime = new Date(file.updatedAt || file.createdAt || Date.now()).toUTCString();
          const ctime = new Date(file.createdAt || Date.now()).toISOString();
          xmlParts.push(`
  <D:response>
    <D:href>${baseHref}${encodeURIComponent(file.name)}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(file.name)}</D:displayname>
        <D:getcontentlength>${file.size || 0}</D:getcontentlength>
        <D:getcontenttype>${escapeXml(file.type || inferMimeFromName(file.name))}</D:getcontenttype>
        <D:creationdate>${ctime}</D:creationdate>
        <D:getlastmodified>${mtime}</D:getlastmodified>
        <D:getetag>"${escapeXml(file.id)}-${file.size || 0}"</D:getetag>
        <D:ishidden>0</D:ishidden>
        <Z:Win32FileAttributes>00000020</Z:Win32FileAttributes>
        <D:resourcetype/>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`);
        }
      }

      xmlParts.push(`\n</D:multistatus>`);
      return res.end(xmlParts.join(''));
    }

    if (method === 'GET' || method === 'HEAD') {
      if (!relativePath) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.writeHead(200);
        if (method === 'HEAD') return res.end();
        const freeBytes = Math.max(0, vaultState.quotaBytes - vaultState.usedBytes);
        return res.end(`<!DOCTYPE html>
<html><head><title>${escapeXml(vaultState.driveName)}</title></head>
<body style="font-family:-apple-system,sans-serif;background:#09090b;color:#ededed;padding:36px;">
  <div style="max-width:640px;margin:0 auto;background:#18181b;border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:24px;">
    <h2 style="margin:0 0 8px 0;color:#6366f1;">${escapeXml(vaultState.driveName)} (${escapeXml(vaultState.driveLetter)})</h2>
    <p style="margin:0;color:#a1a1aa;font-size:0.9rem;">${formatBytesClean(freeBytes)} free of ${formatBytesClean(vaultState.quotaBytes)} &bull; ${vaultState.files.length} files across ${vaultState.folders.length} folders</p>
  </div>
</body></html>`);
      }

      if (resolved.type === 'folder') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Length', 0);
        res.writeHead(200);
        return res.end();
      }

      if (resolved.type !== 'file') {
        res.writeHead(404);
        return res.end('Not found');
      }

      const targetFile = resolved.file;
      const contentType = targetFile.type || inferMimeFromName(targetFile.name);
      const metaSize = Number(targetFile.size || 0);
      const lastModUtc = new Date(targetFile.updatedAt || targetFile.createdAt || Date.now()).toUTCString();

      // CRITICAL EXPLORER PERF FIX: HEAD responds in <1ms from metadata without downloading multi-MB blobs from Telegram!
      if (method === 'HEAD') {
        req.resume();
        if (metaSize > 0 && !hasReadableSourceForBridge(targetFile)) {
          res.writeHead(404);
          return res.end('File binary not yet synced to cloud');
        }
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', contentType);
        res.setHeader('ETag', `"${targetFile.id}-${metaSize}"`);
        res.setHeader('Last-Modified', lastModUtc);
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.setHeader('Content-Length', metaSize);
        res.writeHead(200);
        return res.end();
      }

      // Node.js v24 fires req 'close' as soon as 0-byte GET body completes; only cancel on premature res 'close'
      req.resume();
      let aborted = false;
      res.on('close', () => {
        if (!res.writableEnded) aborted = true;
      });

      const parseHttpRange = (hdr, totalLen) => {
        if (!hdr) return { start: 0, end: Math.max(0, totalLen - 1), isRange: false, invalid: false };
        const match = String(hdr).match(/bytes=(\d*)-(\d*)/i);
        if (!match) return { start: 0, end: Math.max(0, totalLen - 1), isRange: false, invalid: false };
        let start = match[1] ? parseInt(match[1], 10) : 0;
        let end = match[2] ? parseInt(match[2], 10) : totalLen - 1;
        if (!match[1] && match[2]) {
          const suffixLen = parseInt(match[2], 10);
          start = Math.max(0, totalLen - suffixLen);
          end = totalLen - 1;
        }
        end = Math.min(end, totalLen - 1);
        if (isNaN(start) || isNaN(end) || start > end || start >= totalLen) {
          return { start: 0, end: 0, isRange: true, invalid: true };
        }
        return { start, end, isRange: true, invalid: false };
      };

      try {
        const rangeHeader = req.headers['range'];

        // Fast path 0: serve directly from active write-back spool at NVMe speed (instant before cloud finishes)
        const spoolEntry = activeSpoolFiles.get(targetFile.id);
        if (spoolEntry && spoolEntry.ready && spoolEntry.spoolPath && fs.existsSync(spoolEntry.spoolPath)) {
          const spoolSize = spoolEntry.size;
          const parsedRange = parseHttpRange(rangeHeader, spoolSize);
          if (parsedRange.invalid) {
            res.setHeader('Content-Range', `bytes */${spoolSize}`);
            res.writeHead(416);
            return res.end();
          }
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Type', contentType);
          res.setHeader('ETag', `"${targetFile.id}-${spoolSize}"`);
          res.setHeader('Last-Modified', lastModUtc);
          res.setHeader('Cache-Control', 'private, max-age=300');
          if (parsedRange.isRange && spoolSize > 0) {
            res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${spoolSize}`);
            res.setHeader('Content-Length', parsedRange.end - parsedRange.start + 1);
            res.writeHead(206);
          } else {
            res.setHeader('Content-Length', spoolSize);
            res.writeHead(200);
          }
          if (spoolSize === 0) return res.end();
          const rs = fs.createReadStream(spoolEntry.spoolPath, {
            start: parsedRange.start,
            end: parsedRange.end,
            highWaterMark: 512 * 1024
          });
          res.on('close', () => { if (!res.writableEnded) rs.destroy(); });
          rs.on('error', () => { try { res.end(); } catch { } });
          rs.pipe(res);
          return;
        }

        const fileCacheKey = targetFile.id.toLowerCase();
        const tgCacheKey = (!targetFile.isChunked && !Number.isFinite(targetFile.packOffset) && targetFile.telegramFileId)
          ? `tg:${targetFile.telegramFileId.toLowerCase()}`
          : null;
        let cachedWhole =
          memoryBlobCache.get(fileCacheKey) ||
          (tgCacheKey ? memoryBlobCache.get(tgCacheKey) : null) ||
          memoryBlobCache.get(targetFile.name.toLowerCase()) ||
          null;

        // Fast path 1: serve from bounded temp read-through disk cache at SSD speed on RAM LRU miss
        if (!cachedWhole) {
          const readEntry =
            getReadCacheEntry(fileCacheKey) ||
            (tgCacheKey ? getReadCacheEntry(tgCacheKey) : null);
          if (readEntry) {
            const diskSize = readEntry.size;
            const parsedRange = parseHttpRange(rangeHeader, diskSize);
            if (parsedRange.invalid) {
              res.setHeader('Content-Range', `bytes */${diskSize}`);
              res.writeHead(416);
              return res.end();
            }
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Type', contentType);
            res.setHeader('ETag', `"${targetFile.id}-${diskSize}"`);
            res.setHeader('Last-Modified', lastModUtc);
            res.setHeader('Cache-Control', 'private, max-age=300');
            if (parsedRange.isRange && diskSize > 0) {
              res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${diskSize}`);
              res.setHeader('Content-Length', parsedRange.end - parsedRange.start + 1);
              res.writeHead(206);
            } else {
              res.setHeader('Content-Length', diskSize);
              res.writeHead(200);
            }
            if (diskSize === 0) return res.end();
            const rs = fs.createReadStream(readEntry.filePath, {
              start: parsedRange.start,
              end: parsedRange.end,
              highWaterMark: 512 * 1024
            });
            res.on('close', () => { if (!res.writableEnded) rs.destroy(); });
            rs.on('error', () => { try { res.end(); } catch { } });
            rs.pipe(res);
            return;
          }
        }

        const hasCloudSource = Boolean(
          targetFile.telegramFileId ||
          (Array.isArray(targetFile.parts) && targetFile.parts.length > 0) ||
          targetFile.storagePath
        );
        if (!cachedWhole && metaSize > 0 && !hasCloudSource) {
          res.writeHead(404);
          return res.end('File binary not yet synced to cloud');
        }

        const checkAborted = () => aborted;

        // Cloud Pack byte-range extraction ({ off, len } inside shared <=4.2 MB Cloud Pack)
        const hasPackRange =
          !cachedWhole &&
          !targetFile.isChunked &&
          Boolean(targetFile.telegramFileId) &&
          Number.isFinite(targetFile.packOffset) &&
          Number.isFinite(targetFile.packLength) &&
          targetFile.packLength >= 0;

        if (hasPackRange) {
          const packBuf = targetFile.packLength > 0
            ? await fetchBufferFromTelegramCloud(targetFile.telegramFileId, checkAborted)
            : Buffer.alloc(0);
          if (aborted) return;
          const sliced = packBuf.subarray(targetFile.packOffset, targetFile.packOffset + targetFile.packLength);
          const unpackedBuf = Buffer.from(sliced);
          if (unpackedBuf.length > 0) {
            cacheBufferInRam(fileCacheKey, unpackedBuf);
          }
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Type', contentType);
          res.setHeader('ETag', `"${targetFile.id}-${unpackedBuf.length}"`);
          res.setHeader('Last-Modified', lastModUtc);
          res.setHeader('Cache-Control', 'private, max-age=300');
          if (rangeHeader && unpackedBuf.length > 0) {
            const parsedRange = parseHttpRange(rangeHeader, unpackedBuf.length);
            if (parsedRange.invalid) {
              res.setHeader('Content-Range', `bytes */${unpackedBuf.length}`);
              res.writeHead(416);
              return res.end();
            }
            if (parsedRange.isRange) {
              const slice = unpackedBuf.subarray(parsedRange.start, parsedRange.end + 1);
              res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${unpackedBuf.length}`);
              res.setHeader('Content-Length', slice.length);
              res.writeHead(206);
              return res.end(slice);
            }
          }
          res.setHeader('Content-Length', unpackedBuf.length);
          res.writeHead(200);
          return res.end(unpackedBuf);
        }

        // Zero-buffer fetch() streaming fast-path for uncached single-part Telegram files (with upstream Range passthrough)
        if (!cachedWhole && !targetFile.isChunked && targetFile.telegramFileId && BOT_TOKEN) {
          const parsedReqRange = rangeHeader ? parseHttpRange(rangeHeader, metaSize || 512 * 1024) : null;
          const isFastRange = Boolean(
            parsedReqRange &&
            parsedReqRange.isRange &&
            !parsedReqRange.invalid &&
            (parsedReqRange.end - parsedReqRange.start + 1) <= 512 * 1024
          );
          await enqueueTelegramDownload(async () => {
            if (aborted) return;
            const ac = new AbortController();
            let timeoutTimer = null;
            const resetStallTimer = (ms = 30000) => {
              if (timeoutTimer) clearTimeout(timeoutTimer);
              timeoutTimer = setTimeout(() => ac.abort(), ms);
            };
            resetStallTimer(15000);
            const abortStream = () => {
              if (!res.writableEnded) {
                aborted = true;
                ac.abort();
              }
            };
            res.on('close', abortStream);
            try {
              const tgUrl = await resolveBridgeTelegramFileUrl(targetFile.telegramFileId, ac.signal);
              const upstreamHeaders = rangeHeader ? { Range: rangeHeader } : {};
              const upstreamRes = await fetch(tgUrl, { headers: upstreamHeaders, signal: ac.signal });
              if (!upstreamRes.ok && upstreamRes.status !== 206) {
                if (upstreamRes.status === 404) bridgeTgPathCache.delete(targetFile.telegramFileId);
                const err = new Error(`Telegram file download HTTP ${upstreamRes.status}`);
                err.statusCode = upstreamRes.status;
                throw err;
              }
              if (aborted) return;
              resetStallTimer(30000);

              const upStatus = upstreamRes.status === 206 ? 206 : 200;
              const upLen = parseInt(upstreamRes.headers.get('content-length') || '0', 10);
              const upContentRange = upstreamRes.headers.get('content-range');
              const finalTotalLen = upStatus === 200 ? (upLen || metaSize) : metaSize;
              const expectedBytes = upLen > 0 ? upLen : (upStatus === 200 ? finalTotalLen : 0);

              res.setHeader('Accept-Ranges', 'bytes');
              res.setHeader('Content-Type', contentType);
              res.setHeader('ETag', `"${targetFile.id}-${finalTotalLen}"`);
              res.setHeader('Last-Modified', lastModUtc);
              res.setHeader('Cache-Control', 'private, max-age=300');
              if (upStatus === 206 && upContentRange) {
                res.setHeader('Content-Range', upContentRange);
                if (upLen > 0) res.setHeader('Content-Length', upLen);
                res.writeHead(206);
              } else {
                if (finalTotalLen > 0) res.setHeader('Content-Length', finalTotalLen);
                res.writeHead(200);
              }

              if (!upstreamRes.body) {
                res.end();
                return;
              }

              const shouldCacheWhole = upStatus === 200 && !rangeHeader && finalTotalLen <= 48 * 1024 * 1024;
              const collected = shouldCacheWhole ? [] : null;
              let bytesWritten = 0;
              for await (const rawChunk of upstreamRes.body) {
                resetStallTimer(30000);
                if (aborted) {
                  try { ac.abort(); } catch { }
                  break;
                }
                const chunkBuf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                bytesWritten += chunkBuf.length;
                if (collected) collected.push(chunkBuf);
                if (!res.write(chunkBuf)) {
                  const ok = await waitForDrainOrAbort(res, checkAborted);
                  if (!ok) {
                    try { ac.abort(); } catch { }
                    break;
                  }
                }
              }

              if (!aborted) {
                if (expectedBytes > 0 && bytesWritten < expectedBytes) {
                  try { res.destroy(); } catch { }
                  return;
                }
                res.end();
                if (collected && collected.length > 0) {
                  const fullBuf = Buffer.concat(collected);
                  if (fullBuf.length > 0 && (expectedBytes === 0 || fullBuf.length >= expectedBytes)) {
                    cacheBufferInRam(fileCacheKey, fullBuf);
                    writeReadCacheAsync(fileCacheKey, fullBuf);
                  }
                }
              }
            } finally {
              if (timeoutTimer) clearTimeout(timeoutTimer);
              res.removeListener('close', abortStream);
            }
          }, checkAborted, isFastRange ? 'fast' : 'normal');
          return;
        }

        // Fast path for chunked multi-part files: ranged seek + 6-concurrent ordered streaming + lookahead prefetch
        if (!cachedWhole && targetFile.isChunked && Array.isArray(targetFile.parts) && targetFile.parts.length > 0) {
          const sortedParts = [...targetFile.parts].sort((a, b) => (a.partIndex ?? 0) - (b.partIndex ?? 0));
          const hasAllSizes = sortedParts.every(p => typeof p.size === 'number' && p.size > 0);
          const totalSize = hasAllSizes
            ? sortedParts.reduce((sum, p) => sum + p.size, 0)
            : metaSize;

          if (hasAllSizes && totalSize > 0) {
            let cursor = 0;
            const partRanges = sortedParts.map((p, arrayIdx) => {
              const pStart = cursor;
              const pEnd = cursor + p.size - 1;
              cursor += p.size;
              return { ...p, arrayIdx, start: pStart, end: pEnd };
            });

            const parsedRange = parseHttpRange(rangeHeader, totalSize);
            if (parsedRange.invalid) {
              res.setHeader('Content-Range', `bytes */${totalSize}`);
              res.writeHead(416);
              return res.end();
            }
            const reqStart = parsedRange.start;
            const reqEnd = parsedRange.end;
            const isRange = parsedRange.isRange;

            const needed = partRanges.filter(p => p.end >= reqStart && p.start <= reqEnd);
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Type', contentType);
            res.setHeader('ETag', `"${targetFile.id}-${totalSize}"`);
            res.setHeader('Last-Modified', lastModUtc);
            res.setHeader('Cache-Control', 'private, max-age=300');
            if (isRange) {
              res.setHeader('Content-Range', `bytes ${reqStart}-${reqEnd}/${totalSize}`);
              res.setHeader('Content-Length', reqEnd - reqStart + 1);
              res.writeHead(206);
            } else {
              res.setHeader('Content-Length', totalSize);
              res.writeHead(200);
            }

            // Sliding-window 6-concurrent fetcher + speculative lookahead for the next 3 sequential parts
            const PREFETCH = 6;
            const activePromises = new Map();
            const startPartFetch = (idx) => {
              if (idx >= needed.length || activePromises.has(idx) || aborted) return;
              const part = needed[idx];
              const pr = part.fileId ? fetchBufferFromTelegramCloud(part.fileId, checkAborted) : Promise.resolve(Buffer.alloc(0));
              activePromises.set(idx, pr);
            };

            for (let w = 0; w < Math.min(PREFETCH, needed.length); w++) startPartFetch(w);
            if (needed.length > 0) {
              prefetchAheadParts(sortedParts, needed[needed.length - 1].arrayIdx + 1, 3);
            }

            const collectedForCache = !isRange && totalSize <= 32 * 1024 * 1024 ? [] : null;
            for (let i = 0; i < needed.length; i++) {
              if (aborted) break;
              startPartFetch(i + PREFETCH);
              const part = needed[i];
              const fullPartBuf = await activePromises.get(i);
              activePromises.delete(i);
              if (aborted) break;

              const sliceStart = Math.max(0, reqStart - part.start);
              const sliceEnd = Math.min(fullPartBuf.length, reqEnd - part.start + 1);
              const outSlice = (sliceStart === 0 && sliceEnd === fullPartBuf.length)
                ? fullPartBuf
                : fullPartBuf.subarray(sliceStart, sliceEnd);

              if (collectedForCache) collectedForCache.push(outSlice);
              if (!res.write(outSlice)) {
                const ok = await waitForDrainOrAbort(res, checkAborted);
                if (!ok) break;
              }
            }
            if (!aborted && collectedForCache && collectedForCache.length > 0) {
              const assembled = Buffer.concat(collectedForCache);
              cacheBufferInRam(fileCacheKey, assembled);
              writeReadCacheAsync(fileCacheKey, assembled);
            }
            return res.end();
          }
        }

        // Standard single-part or legacy multi-part fallback
        let buf = cachedWhole;
        let fetchedFresh = false;
        if (!buf && targetFile.isChunked && Array.isArray(targetFile.parts) && targetFile.parts.length > 0) {
          const sortedParts = [...targetFile.parts].sort((a, b) => (a.partIndex ?? 0) - (b.partIndex ?? 0));
          const partBuffers = new Array(sortedParts.length);
          await runConcurrentPool(sortedParts.length, 6, async (idx) => {
            const p = sortedParts[idx];
            partBuffers[idx] = p.fileId ? await fetchBufferFromTelegramCloud(p.fileId, checkAborted) : Buffer.alloc(0);
          });
          buf = Buffer.concat(partBuffers);
          fetchedFresh = true;
        } else if (!buf && targetFile.telegramFileId) {
          buf = await fetchBufferFromTelegramCloud(targetFile.telegramFileId, checkAborted);
          fetchedFresh = true;
        } else if (!buf && targetFile.storagePath) {
          buf = await fetchSupabaseStorageBuffer(targetFile.storagePath);
          if (buf) fetchedFresh = true;
        }
        if (!buf) {
          buf = Buffer.alloc(0);
        } else if (fetchedFresh && buf.length > 0) {
          cacheBufferInRam(fileCacheKey, buf);
          writeReadCacheAsync(fileCacheKey, buf);
        }

        if (aborted) return;

        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', contentType);
        res.setHeader('ETag', `"${targetFile.id}-${buf.length}"`);
        res.setHeader('Last-Modified', lastModUtc);
        res.setHeader('Cache-Control', 'private, max-age=300');

        if (rangeHeader && buf.length > 0) {
          const parsedRange = parseHttpRange(rangeHeader, buf.length);
          if (parsedRange.invalid) {
            res.setHeader('Content-Range', `bytes */${buf.length}`);
            res.writeHead(416);
            return res.end();
          }
          if (parsedRange.isRange) {
            const slice = buf.subarray(parsedRange.start, parsedRange.end + 1);
            res.setHeader('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${buf.length}`);
            res.setHeader('Content-Length', slice.length);
            res.writeHead(206);
            return res.end(slice);
          }
        }

        res.setHeader('Content-Length', buf.length);
        res.writeHead(200);
        res.end(buf);
        return;
      } catch (err) {
        if (aborted) return;
        if (!res.headersSent) {
          if (err?.statusCode === 503) {
            res.setHeader('Retry-After', '1');
            res.writeHead(503);
            return res.end(err.message);
          }
          res.writeHead(500);
          return res.end(err.message);
        }
        try { res.destroy(); } catch { }
        return;
      }
    }

    // STREAMING PUT (Instant <5ms for small/medium files; rolling chunked streaming for multi-GB files on ANY PC!)
    if (method === 'PUT') {
      const baseName = resolved.leafName;

      // Quietly accept Windows system junk files without polluting Cloud Vault
      if (!baseName || isSystemJunkFile(baseName)) {
        req.resume();
        res.writeHead(201);
        return res.end();
      }

      if (resolved.type === 'missing_parent') {
        req.resume();
        res.writeHead(409);
        return res.end('Conflict: parent folder missing');
      }

      const ROLLING_CHUNK = getUploadChunkSizeBytes();
      const canStreamCloud = canUploadToCloud();
      // Zero-disk streaming: NEVER dump multi-GB uploads into C:\...\StorageBank-Spool;
      // stream directly from HTTP PUT into rolling RAM chunks straight to Telegram Cloud.
      const canUseSpool = false;
      ensureVaultIndex();
      const parentId = resolved.parentId || null;
      const mimeType = inferMimeFromName(baseName);
      const existingFast = fileLookupByFolderAndName.get(`${parentId || '__ROOT__'}\u0000${baseName.toLowerCase()}`);
      const existingIdx = existingFast ? vaultState.files.indexOf(existingFast) : -1;
      const isUpdate = existingIdx >= 0;
      const fileId = isUpdate
        ? vaultState.files[existingIdx].id
        : `${PC_DRIVE_ID_PREFIX}file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      let mode = 'ram'; // 'ram' | 'spool' | 'direct'
      let chunks = [];
      let pendingBytes = 0;
      let totalBytes = 0;
      let putCompleted = false;
      let spoolPath = null;
      let spoolStream = null;
      const streamedParts = [];
      let nextPartIdx = 0;
      let streamError = null;
      const MAX_PUT_SLICE_WORKERS = 8;
      let activeSliceUploads = 0;
      const pendingSliceTasks = [];
      let drainResolvers = [];

      const waitAllSlicesIdle = () => new Promise((resolve) => {
        if (activeSliceUploads === 0 && pendingSliceTasks.length === 0) return resolve();
        drainResolvers.push(resolve);
      });

      const pumpSliceUploads = () => {
        while (activeSliceUploads < MAX_PUT_SLICE_WORKERS && pendingSliceTasks.length > 0 && !streamError) {
          const task = pendingSliceTasks.shift();
          activeSliceUploads++;
          (async () => {
            try {
              const tgRes = await uploadSingleChunkToTelegram(task.partName, task.sliceBuf, task.caption);
              streamedParts[task.partIdx] = {
                partIndex: task.partIdx,
                fileId: tgRes.fileId,
                messageId: tgRes.messageId,
                size: task.sliceBuf.length
              };
            } catch (err) {
              if (!streamError) streamError = err;
            } finally {
              activeSliceUploads--;
              if (pendingSliceTasks.length + activeSliceUploads < MAX_PUT_SLICE_WORKERS) {
                req.resume();
              }
              if (activeSliceUploads < MAX_PUT_SLICE_WORKERS && pendingSliceTasks.length > 0 && !streamError) {
                pumpSliceUploads();
              } else if (activeSliceUploads === 0 && (pendingSliceTasks.length === 0 || streamError)) {
                const resolvers = drainResolvers.splice(0, drainResolvers.length);
                resolvers.forEach(r => r());
              }
            }
          })();
        }
        if (activeSliceUploads === 0 && (pendingSliceTasks.length === 0 || streamError)) {
          const resolvers = drainResolvers.splice(0, drainResolvers.length);
          resolvers.forEach(r => r());
        }
      };

      const enqueueDirectSlices = () => {
        const joined = Buffer.concat(chunks);
        let offset = 0;
        while (offset + ROLLING_CHUNK <= joined.length) {
          const sliceBuf = Buffer.from(joined.subarray(offset, offset + ROLLING_CHUNK));
          offset += ROLLING_CHUNK;
          const partIdx = nextPartIdx++;
          const partName = `${baseName}.part_${String(partIdx + 1).padStart(3, '0')}`;
          const caption = `StorageBank Multi-Part Stream #${partIdx + 1}: ${baseName}`;
          pendingSliceTasks.push({ partIdx, partName, sliceBuf, caption });
        }
        const rem = joined.subarray(offset);
        chunks = rem.length > 0 ? [Buffer.from(rem)] : [];
        pendingBytes = rem.length;

        if (pendingSliceTasks.length + activeSliceUploads >= MAX_PUT_SLICE_WORKERS) {
          req.pause();
        }
        pumpSliceUploads();
      };

      let targetFileId = fileId;
      let targetUploadGen = 0;
      const commitUploadedCloudMeta = (tgInfo, expectedGen = 0) => {
        if (!tgInfo || !tgInfo.fileId) return;
        if (expectedGen && latestUploadGenByFileId.get(targetFileId) !== expectedGen) return;
        const idx = vaultState.files.findIndex(f => f.id === targetFileId);
        if (idx < 0 || vaultState.files[idx].inTrash) return;
        vaultState.files[idx] = {
          ...vaultState.files[idx],
          storageProvider: 'telegram',
          telegramFileId: tgInfo.fileId,
          telegramMessageId: tgInfo.messageId,
          parts: tgInfo.parts || null,
          isChunked: Boolean(tgInfo.isChunked)
        };
        trackExplorerMutation(targetFileId, 'file');
        markVaultIndexDirty();
        lastSyncPayloadSig = '';
        pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: { ...vaultState.files[idx] } });
        mirrorFileUpsertToSupabase(vaultState.files[idx]);
        flushPendingSupabaseMirrors();
        schedulePersistState();
      };

      activeWebDavWrites++;
      let writeGuardReleased = false;
      const releaseWriteGuard = () => {
        if (!writeGuardReleased) {
          writeGuardReleased = true;
          activeWebDavWrites = Math.max(0, activeWebDavWrites - 1);
        }
      };
      res.once('finish', releaseWriteGuard);
      res.once('close', releaseWriteGuard);

      const commitPutResponseAndState = (fileRecord, skipRefresh = false) => {
        cancelPendingZeroByteMirror(parentId, baseName);
        const prevExisting = existingIdx >= 0 ? vaultState.files[existingIdx] : null;
        const oldBytes = Number(prevExisting?.size || 0);
        const { record: committed, isUpdate: wasExisting } = upsertUniqueFileRecordInVault(fileRecord);
        targetFileId = committed.id;
        targetUploadGen = ++fileUploadGenCounter;
        latestUploadGenByFileId.set(targetFileId, targetUploadGen);
        const canonicalId = committed.id;
        if (canonicalId !== fileId && activeSpoolFiles.has(fileId)) {
          const sp = activeSpoolFiles.get(fileId);
          activeSpoolFiles.delete(fileId);
          releaseSpoolFile(canonicalId);
          activeSpoolFiles.set(canonicalId, sp);
          activeSpoolBytes += sp.size || 0;
        }
        trackExplorerMutation(canonicalId, 'file');
        markVaultIndexDirty();
        lastSyncPayloadSig = '';

        vaultState.usedBytes = Math.max(0, (vaultState.usedBytes || 0) - oldBytes + Number(committed.size || 0));
        updateMountedDrivesStorageSubtitle();

        res.setHeader('ETag', `"${canonicalId}-${committed.size}"`);
        res.writeHead(wasExisting ? 204 : 201);
        res.end();
        releaseWriteGuard();

        if ((committed.size || 0) === 0) {
          // Defer mirroring 0-byte Windows pre-allocation writes so non-empty overwrite cancels it cleanly
          const zeroKey = `${parentId || '__ROOT__'}::${String(baseName || '').toLowerCase()}`;
          const zeroTimer = setTimeout(() => {
            pendingZeroByteMirrors.delete(zeroKey);
            const stillZero = vaultState.files.find(f => f.id === canonicalId && !f.inTrash && (f.size || 0) === 0);
            if (stillZero) {
              pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: { ...stillZero } });
              mirrorFileUpsertToSupabase(stillZero);
              if (!isPlaceholderExplorerName(baseName)) scheduleExplorerDirRefresh(parentId);
              schedulePersistState();
            }
          }, 320);
          pendingZeroByteMirrors.set(zeroKey, zeroTimer);
          return;
        }

        pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: { ...committed } });
        if (committed.telegramFileId || (Array.isArray(committed.parts) && committed.parts.length > 0) || committed.storagePath) {
          mirrorFileUpsertToSupabase(committed);
        }
        if (!skipRefresh) scheduleExplorerDirRefresh(parentId);
        schedulePersistState();
      };

      req.on('close', () => {
        releaseWriteGuard();
        if (!putCompleted && spoolStream) {
          try { spoolStream.destroy(); } catch { }
          if (spoolPath) fs.unlink(spoolPath, () => { });
        }
      });

      req.on('data', (chunk) => {
        lastExplorerMutationAt = Date.now();
        totalBytes += chunk.length;

        if (mode === 'spool') {
          if (spoolStream && !spoolStream.destroyed && !streamError) {
            if (!spoolStream.write(chunk)) {
              req.pause();
              spoolStream.once('drain', () => req.resume());
            }
          }
          return;
        }

        chunks.push(chunk);
        pendingBytes += chunk.length;

        if (mode === 'direct') {
          if (pendingBytes >= ROLLING_CHUNK && !streamError) {
            enqueueDirectSlices();
          }
          return;
        }

        // Transition out of pure-RAM staging if file exceeds 48 MB (or exceeds direct-stream threshold for >1.5 GB)
        if (!canUseSpool && pendingBytes >= ROLLING_CHUNK && canStreamCloud && !streamError) {
          mode = 'direct';
          enqueueDirectSlices();
        } else if (canUseSpool && pendingBytes > RAM_STAGE_LIMIT && !streamError) {
          mode = 'spool';
          try {
            if (!fs.existsSync(SPOOL_DIR)) fs.mkdirSync(SPOOL_DIR, { recursive: true });
            spoolPath = path.join(SPOOL_DIR, `${fileId}-${Date.now()}.spool`);
            spoolStream = fs.createWriteStream(spoolPath, { highWaterMark: 1024 * 1024 });
            spoolStream.on('error', (err) => {
              if (!streamError) streamError = err;
            });
            const ramJoined = Buffer.concat(chunks);
            chunks = [];
            pendingBytes = 0;
            if (!spoolStream.write(ramJoined)) {
              req.pause();
              spoolStream.once('drain', () => req.resume());
            }
          } catch (err) {
            streamError = err;
          }
        }
      });

      req.on('end', async () => {
        putCompleted = true;
        lastExplorerMutationAt = Date.now();
        const now = new Date().toISOString();

        if (mode === 'spool') {
          try {
            if (streamError) throw streamError;
            await new Promise((resolve, reject) => {
              spoolStream.once('error', reject);
              spoolStream.once('finish', resolve);
              spoolStream.end();
            });

            releaseSpoolFile(fileId);
            activeSpoolFiles.set(fileId, { spoolPath, size: totalBytes, ready: true });
            activeSpoolBytes += totalBytes;

            const fileRecord = {
              id: fileId,
              userId: bridgeConfig.userId || vaultState.userId || null,
              name: baseName,
              size: totalBytes,
              type: mimeType,
              category: inferCategoryFromNameBridge(baseName, mimeType),
              folderId: parentId,
              storageProvider: 'cloud',
              telegramFileId: null,
              telegramMessageId: null,
              parts: null,
              isChunked: false,
              inTrash: false,
              starred: false,
              createdAt: isUpdate ? vaultState.files[existingIdx].createdAt : now,
              updatedAt: now
            };

            commitPutResponseAndState(fileRecord, false);

            if (totalBytes > 0 && canStreamCloud) {
              const queuedFileId = targetFileId;
              const queuedGen = targetUploadGen;
              pendingBackgroundUploadIds.add(queuedFileId);
              enqueueTelegramUpload(async () => {
                try {
                  if (latestUploadGenByFileId.get(queuedFileId) !== queuedGen) return;
                  if (!vaultState.files.some(f => f.id === queuedFileId && !f.inTrash)) return;
                  const tgInfo = await uploadSpoolFileToTelegramCloud(baseName, spoolPath, totalBytes);
                  commitUploadedCloudMeta(tgInfo, queuedGen);
                } catch (err) {
                  console.warn('[Cloud Drive] Async spool upload warning:', err.message);
                } finally {
                  pendingBackgroundUploadIds.delete(queuedFileId);
                  markVaultIndexDirty();
                  releaseSpoolFile(queuedFileId);
                }
              });
            } else {
              releaseSpoolFile(targetFileId);
            }
          } catch (err) {
            if (spoolPath) fs.unlink(spoolPath, () => { });
            res.writeHead(500);
            res.end(err?.message || 'Spool write failed');
          }
          return;
        }

        if (mode === 'direct') {
          pumpSliceUploads();
          await waitAllSlicesIdle();
          if (streamError) {
            res.writeHead(500);
            return res.end(streamError?.message || 'Streaming upload failed');
          }
          try {
            const remBuf = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
            chunks = [];
            if (remBuf.length > 0) {
              const partIdx = nextPartIdx++;
              const partName = `${baseName}.part_${String(partIdx + 1).padStart(3, '0')}_of_${String(partIdx + 1).padStart(3, '0')}`;
              const caption = `StorageBank Multi-Part Stream #${partIdx + 1} (Final): ${baseName}`;
              const tgRes = await uploadSingleChunkToTelegram(partName, remBuf, caption);
              streamedParts[partIdx] = {
                partIndex: partIdx,
                fileId: tgRes.fileId,
                messageId: tgRes.messageId,
                size: remBuf.length
              };
            }

            const finalParts = streamedParts.filter(Boolean);
            const fileRecord = {
              id: fileId,
              userId: bridgeConfig.userId || vaultState.userId || null,
              name: baseName,
              size: totalBytes,
              type: mimeType,
              category: inferCategoryFromNameBridge(baseName, mimeType),
              folderId: parentId,
              storageProvider: 'telegram',
              telegramFileId: finalParts[0]?.fileId || null,
              telegramMessageId: finalParts[0]?.messageId || null,
              parts: finalParts,
              isChunked: true,
              inTrash: false,
              starred: false,
              createdAt: isUpdate ? vaultState.files[existingIdx].createdAt : now,
              updatedAt: now
            };

            commitPutResponseAndState(fileRecord, false);
          } catch (err) {
            res.writeHead(500);
            res.end(err?.message || 'Final chunk upload failed');
          }
          return;
        }

        // Fast RAM path (<= 48 MB) -> 0ms response + 6-concurrent background Telegram sync
        if (streamError) {
          res.writeHead(500);
          return res.end(streamError?.message || 'Upload stream error');
        }

        const buffer = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
        chunks = [];
        releaseSpoolFile(fileId);
        cacheBufferInRam(fileId.toLowerCase(), buffer);

        const fileRecord = {
          id: fileId,
          userId: bridgeConfig.userId || vaultState.userId || null,
          name: baseName,
          size: buffer.length,
          type: mimeType,
          category: inferCategoryFromNameBridge(baseName, mimeType),
          folderId: parentId,
          storageProvider: 'cloud',
          telegramFileId: isUpdate && buffer.length === 0 ? vaultState.files[existingIdx].telegramFileId || null : null,
          telegramMessageId: isUpdate && buffer.length === 0 ? vaultState.files[existingIdx].telegramMessageId || null : null,
          parts: isUpdate && buffer.length === 0 ? vaultState.files[existingIdx].parts || null : null,
          isChunked: isUpdate && buffer.length === 0 ? Boolean(vaultState.files[existingIdx].isChunked) : false,
          inTrash: false,
          starred: false,
          createdAt: isUpdate ? vaultState.files[existingIdx].createdAt : now,
          updatedAt: now
        };

        const skipPlaceholderRefresh = buffer.length === 0 && isPlaceholderExplorerName(baseName);
        if (buffer.length > 0 && canStreamCloud) {
          // If background upload queue is busy, upload synchronously in RAM (backpressure)
          // instead of spilling temporary .spool files onto the user's C: drive.
          if (telegramUploadQueue.length + activeTelegramUploads >= 4) {
            try {
              const tgInfo = await uploadBufferToTelegramCloud(baseName, buffer);
              fileRecord.storageProvider = 'telegram';
              fileRecord.telegramFileId = tgInfo.fileId || null;
              fileRecord.telegramMessageId = tgInfo.messageId || null;
              fileRecord.parts = tgInfo.parts || null;
              fileRecord.isChunked = Boolean(tgInfo.isChunked);
              commitPutResponseAndState(fileRecord, skipPlaceholderRefresh);
              return;
            } catch (err) {
              res.writeHead(500);
              return res.end(err?.message || 'Direct cloud upload failed');
            }
          }
          pendingBackgroundUploadIds.add(fileId);
        }
        commitPutResponseAndState(fileRecord, skipPlaceholderRefresh);
        if (buffer.length > 0 && canStreamCloud && targetFileId !== fileId) {
          pendingBackgroundUploadIds.delete(fileId);
          pendingBackgroundUploadIds.add(targetFileId);
        }

        if (buffer.length > 0 && canStreamCloud) {
          const uploadBuf = buffer;
          const queuedFileId = targetFileId;
          const queuedGen = targetUploadGen;
          enqueueTelegramUpload(async () => {
            try {
              if (latestUploadGenByFileId.get(queuedFileId) !== queuedGen) return;
              if (!vaultState.files.some(f => f.id === queuedFileId && !f.inTrash)) return;
              const tgInfo = await uploadBufferToTelegramCloud(baseName, uploadBuf);
              commitUploadedCloudMeta(tgInfo, queuedGen);
            } catch (err) {
              console.warn('[Cloud Drive] Async cloud upload warning:', err.message);
            } finally {
              pendingBackgroundUploadIds.delete(queuedFileId);
              markVaultIndexDirty();
            }
          });
        }
      });
      return;
    }

    // INSTANT MKCOL (Create Folder anywhere, including nested subfolders!)
    if (method === 'MKCOL') {
      req.resume();
      if (resolved.type === 'missing_parent') {
        res.writeHead(409);
        return res.end('Conflict');
      }
      if (resolved.type === 'folder' || resolved.type === 'file') {
        res.writeHead(405);
        return res.end('Method Not Allowed: already exists');
      }

      const folderName = resolved.leafName;
      if (folderName && !isSystemJunkFile(folderName)) {
        const parentKey = resolved.parentId ? String(resolved.parentId) : null;
        const dupFold = vaultState.folders.find(fd => {
          if (!fd || fd.inTrash) return false;
          const p = fd.parentId && fd.parentId !== 'null' ? String(fd.parentId) : null;
          return p === parentKey && String(fd.name || '').toLowerCase() === folderName.toLowerCase();
        });
        if (dupFold) {
          res.writeHead(405);
          return res.end('Method Not Allowed: already exists');
        }
        lastExplorerMutationAt = Date.now();
        const now = new Date().toISOString();
        const folderRecord = {
          id: `${PC_DRIVE_ID_PREFIX}fold-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: folderName,
          parentId: resolved.parentId || null,
          category: 'all',
          color: '#6366f1',
          inTrash: false,
          starred: false,
          createdAt: now,
          updatedAt: now
        };
        vaultState.folders.unshift(folderRecord);
        trackExplorerMutation(folderRecord.id, 'folder');
        markVaultIndexDirty();
        lastSyncPayloadSig = '';
        pendingExplorerEvents.push({ type: 'CREATE_FOLDER', folder: folderRecord });
        mirrorFolderUpsertToSupabase(folderRecord);
        if (!isPlaceholderExplorerName(folderName)) {
          scheduleExplorerDirRefresh(resolved.parentId);
        }
        schedulePersistState();
      }
      res.writeHead(201);
      return res.end();
    }

    // FULL RFC 4918 MOVE (Handles Renaming Files/Folders AND Drag-Moving between Folders!)
    if (method === 'MOVE' || method === 'COPY') {
      req.resume();
      const destHeader = req.headers['destination'] || '';
      let destCleanPath = '';
      try {
        const parsedDest = destHeader.startsWith('http')
          ? new URL(destHeader).pathname
          : destHeader;
        destCleanPath = decodeURIComponent(parsedDest).replace(/^\/vault\/?/, '').replace(/^\/+|\/+$/g, '');
      } catch {
        destCleanPath = destHeader.replace(/^.*\/vault\/?/, '').replace(/^\/+|\/+$/g, '');
      }

      if (!destCleanPath || resolved.type === 'not_found' || resolved.type === 'missing_parent') {
        res.writeHead(404);
        return res.end('Not Found');
      }

      const destResolved = resolveVaultPath(destCleanPath);
      if (destResolved.type === 'missing_parent') {
        res.writeHead(409);
        return res.end('Conflict');
      }

      const overwrite = (req.headers['overwrite'] || 'T').toUpperCase() !== 'F';
      if (!overwrite && (destResolved.type === 'file' || destResolved.type === 'folder')) {
        res.writeHead(412);
        return res.end('Precondition Failed');
      }

      lastExplorerMutationAt = Date.now();
      const now = new Date().toISOString();
      const newName = destResolved.leafName;
      const newParentId = destResolved.parentId || null;

      if (resolved.type === 'file') {
        // Remove overwritten destination file if any
        if (destResolved.type === 'file' && destResolved.file.id !== resolved.file.id) {
          latestUploadGenByFileId.set(destResolved.file.id, ++fileUploadGenCounter);
          releaseSpoolFile(destResolved.file.id);
          vaultState.files = vaultState.files.filter(f => f.id !== destResolved.file.id);
          memoryBlobCache.delete(destResolved.file.id.toLowerCase());
          pendingExplorerEvents.push({ type: 'TRASH_FILE', id: destResolved.file.id, name: destResolved.file.name });
          supabaseRest('PATCH', `vault_files?id=eq.${encodeURIComponent(destResolved.file.id)}`, { in_trash: true, updated_at: now }).catch(() => { });
        }

        if (method === 'MOVE') {
          const updatedFile = {
            ...resolved.file,
            name: newName,
            folderId: newParentId,
            type: inferMimeFromName(newName),
            category: inferCategoryFromNameBridge(newName, inferMimeFromName(newName)),
            updatedAt: now
          };
          vaultState.files = vaultState.files.map(f => f.id === resolved.file.id ? updatedFile : f);
          trackExplorerMutation(updatedFile.id, 'file');
          pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: updatedFile });
          mirrorFileUpsertToSupabase(updatedFile);
        } else {
          // COPY file
          const copyId = `${PC_DRIVE_ID_PREFIX}file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          const cached = memoryBlobCache.get(resolved.file.id.toLowerCase());
          if (cached) {
            cacheBufferInRam(copyId.toLowerCase(), cached);
          } else {
            const srcSpool = activeSpoolFiles.get(resolved.file.id);
            if (srcSpool && srcSpool.ready && srcSpool.spoolPath && fs.existsSync(srcSpool.spoolPath)) {
              const dstSpool = path.join(SPOOL_DIR, `${copyId}-${Date.now()}.spool`);
              try {
                fs.copyFileSync(srcSpool.spoolPath, dstSpool);
                activeSpoolFiles.set(copyId, { spoolPath: dstSpool, size: srcSpool.size, ready: true });
                activeSpoolBytes += srcSpool.size;
                if (canUploadToCloud()) {
                  enqueueTelegramUpload(async () => {
                    try {
                      const tgInfo = await uploadSpoolFileToTelegramCloud(newName, dstSpool, srcSpool.size);
                      if (tgInfo && tgInfo.fileId) {
                        const cIdx = vaultState.files.findIndex(f => f.id === copyId);
                        if (cIdx >= 0) {
                          vaultState.files[cIdx] = {
                            ...vaultState.files[cIdx],
                            storageProvider: 'telegram',
                            telegramFileId: tgInfo.fileId,
                            telegramMessageId: tgInfo.messageId,
                            parts: tgInfo.parts || null,
                            isChunked: Boolean(tgInfo.isChunked)
                          };
                          trackExplorerMutation(copyId, 'file');
                          markVaultIndexDirty();
                          lastSyncPayloadSig = '';
                          pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: { ...vaultState.files[cIdx] } });
                          mirrorFileUpsertToSupabase(vaultState.files[cIdx]);
                          schedulePersistState();
                        }
                      }
                    } finally {
                      releaseSpoolFile(copyId);
                    }
                  });
                }
              } catch { }
            }
          }
          const copiedFile = {
            ...resolved.file,
            id: copyId,
            name: newName,
            folderId: newParentId,
            createdAt: now,
            updatedAt: now
          };
          vaultState.files.unshift(copiedFile);
          vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
          updateMountedDrivesStorageSubtitle();
          trackExplorerMutation(copiedFile.id, 'file');
          pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: copiedFile });
          mirrorFileUpsertToSupabase(copiedFile);
        }
        schedulePersistState();
        markVaultIndexDirty();
        lastSyncPayloadSig = '';
        scheduleExplorerDirRefresh([resolved.parentId, newParentId]);
        res.writeHead(destResolved.type === 'not_found' ? 201 : 204);
        return res.end();
      }

      if (resolved.type === 'folder') {
        if (method === 'MOVE') {
          const updatedFolder = {
            ...resolved.folder,
            name: newName,
            parentId: newParentId,
            updatedAt: now
          };
          vaultState.folders = vaultState.folders.map(f => f.id === resolved.folder.id ? updatedFolder : f);
          trackExplorerMutation(updatedFolder.id, 'folder');
          pendingExplorerEvents.push({ type: 'UPDATE_FOLDER', folder: updatedFolder });
          mirrorFolderUpsertToSupabase(updatedFolder);
        } else {
          // Recursive COPY for folders + all descendant subfolders & files
          const snapshotFolders = [...vaultState.folders];
          const snapshotFiles = [...vaultState.files];
          const newFoldersToAdd = [];
          const newFilesToAdd = [];

          const rootCopyId = `${PC_DRIVE_ID_PREFIX}fold-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          const copyRootFolder = {
            ...resolved.folder,
            id: rootCopyId,
            name: newName,
            parentId: newParentId,
            createdAt: now,
            updatedAt: now
          };
          newFoldersToAdd.push(copyRootFolder);

          const queue = [{ srcId: String(resolved.folder.id), destId: rootCopyId }];
          while (queue.length > 0) {
            const { srcId, destId } = queue.shift();

            const childFiles = snapshotFiles.filter(f => !f.inTrash && String(f.folderId || '') === srcId);
            for (const cf of childFiles) {
              const copyFileId = `${PC_DRIVE_ID_PREFIX}file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
              const cached = memoryBlobCache.get(cf.id.toLowerCase());
              if (cached) cacheBufferInRam(copyFileId.toLowerCase(), cached);
              const copiedChildFile = {
                ...cf,
                id: copyFileId,
                folderId: destId,
                createdAt: now,
                updatedAt: now
              };
              newFilesToAdd.push(copiedChildFile);
            }

            const childFolders = snapshotFolders.filter(fd => !fd.inTrash && String(fd.parentId || '') === srcId);
            for (const cfd of childFolders) {
              const copySubId = `${PC_DRIVE_ID_PREFIX}fold-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
              const copiedSub = {
                ...cfd,
                id: copySubId,
                parentId: destId,
                createdAt: now,
                updatedAt: now
              };
              newFoldersToAdd.push(copiedSub);
              queue.push({ srcId: String(cfd.id), destId: copySubId });
            }
          }

          vaultState.folders.unshift(...newFoldersToAdd);
          vaultState.files.unshift(...newFilesToAdd);
          vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
          updateMountedDrivesStorageSubtitle();

          newFoldersToAdd.forEach(cf => {
            trackExplorerMutation(cf.id, 'folder');
            pendingExplorerEvents.push({ type: 'CREATE_FOLDER', folder: cf });
            mirrorFolderUpsertToSupabase(cf);
          });
          newFilesToAdd.forEach(cf => {
            trackExplorerMutation(cf.id, 'file');
            pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: cf });
            mirrorFileUpsertToSupabase(cf);
          });
        }
        markVaultIndexDirty();
        lastSyncPayloadSig = '';
        schedulePersistState();
        scheduleExplorerDirRefresh([resolved.parentId, newParentId]);
        res.writeHead(destResolved.type === 'not_found' ? 201 : 204);
        return res.end();
      }

      res.writeHead(204);
      return res.end();
    }

    // SAFE DELETE -> MOVES TO VAULT TRASH (Files & Recursive Folders)
    if (method === 'DELETE') {
      req.resume();
      if (resolved.type === 'not_found' || resolved.type === 'missing_parent') {
        res.writeHead(404);
        return res.end('Not Found');
      }

      lastExplorerMutationAt = Date.now();
      const nowTrashIso = new Date().toISOString();

      if (resolved.type === 'file') {
        const target = resolved.file;
        latestUploadGenByFileId.set(target.id, ++fileUploadGenCounter);
        vaultState.files = vaultState.files.filter(f => f.id !== target.id);
        memoryBlobCache.delete(target.id.toLowerCase());
        deleteReadCacheKey(target.id);
        if (target.telegramFileId) deleteReadCacheKey(`tg:${target.telegramFileId}`);
        releaseSpoolFile(target.id);
        vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
        updateMountedDrivesStorageSubtitle();
        trackExplorerMutation(target.id, 'trash');
        pendingExplorerEvents.push({ type: 'TRASH_FILE', id: target.id, name: target.name });
        supabaseRest('PATCH', `vault_files?id=eq.${encodeURIComponent(target.id)}`, { in_trash: true, updated_at: nowTrashIso }).catch(() => { });
      } else if (resolved.type === 'folder') {
        // Collect folder + all nested descendant folders & files
        const idsToDelete = new Set([String(resolved.folder.id)]);
        let changed = true;
        while (changed) {
          changed = false;
          vaultState.folders.forEach(fd => {
            if (fd.parentId && idsToDelete.has(String(fd.parentId)) && !idsToDelete.has(String(fd.id))) {
              idsToDelete.add(String(fd.id));
              changed = true;
            }
          });
        }

        const filesInTree = vaultState.files.filter(f => f.folderId && idsToDelete.has(String(f.folderId)));
        const fileIdsToTrash = [];
        filesInTree.forEach(f => {
          latestUploadGenByFileId.set(f.id, ++fileUploadGenCounter);
          memoryBlobCache.delete(f.id.toLowerCase());
          deleteReadCacheKey(f.id);
          if (f.telegramFileId) deleteReadCacheKey(`tg:${f.telegramFileId}`);
          releaseSpoolFile(f.id);
          trackExplorerMutation(f.id, 'trash');
          fileIdsToTrash.push(f.id);
          pendingExplorerEvents.push({ type: 'TRASH_FILE', id: f.id, name: f.name });
        });
        for (let i = 0; i < fileIdsToTrash.length; i += 80) {
          const listParam = fileIdsToTrash.slice(i, i + 80).map(id => encodeURIComponent(id)).join(',');
          supabaseRest('PATCH', `vault_files?id=in.(${listParam})`, { in_trash: true, updated_at: nowTrashIso }).catch(() => { });
        }
        vaultState.files = vaultState.files.filter(f => !(f.folderId && idsToDelete.has(String(f.folderId))));

        const folderIdsToTrash = Array.from(idsToDelete);
        folderIdsToTrash.forEach(fid => {
          trackExplorerMutation(fid, 'trash');
          pendingExplorerEvents.push({ type: 'TRASH_FOLDER', id: fid });
        });
        for (let i = 0; i < folderIdsToTrash.length; i += 80) {
          const listParam = folderIdsToTrash.slice(i, i + 80).map(id => encodeURIComponent(id)).join(',');
          supabaseRest('PATCH', `vault_folders?id=in.(${listParam})`, { in_trash: true, updated_at: nowTrashIso }).catch(() => { });
        }
        vaultState.folders = vaultState.folders.filter(fd => !idsToDelete.has(String(fd.id)));

        vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
        updateMountedDrivesStorageSubtitle();
      }

      markVaultIndexDirty();
      lastSyncPayloadSig = '';
      scheduleExplorerDirRefresh(resolved.parentId);
      schedulePersistState();
      res.writeHead(204);
      return res.end();
    }

    // RFC 4918 LOCK with mandatory Lock-Token HTTP Header (Prevents Windows Explorer 30s freeze!)
    if (method === 'LOCK') {
      req.resume();
      const token = `opaquelocktoken:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      res.setHeader('Content-Type', 'text/xml; charset="utf-8"');
      res.setHeader('Lock-Token', `<${token}>`);
      res.writeHead(200);
      return res.end(`<?xml version="1.0" encoding="utf-8" ?>
<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>
<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>
<D:depth>0</D:depth><D:owner><D:href>StorageBank</D:href></D:owner>
<D:timeout>Second-3600</D:timeout>
<D:locktoken><D:href>${token}</D:href></D:locktoken>
</D:activelock></D:lockdiscovery></D:prop>`);
    }

    if (method === 'UNLOCK') {
      req.resume();
      res.writeHead(204);
      return res.end();
    }

    if (method === 'PROPPATCH') {
      req.resume();
      res.setHeader('Content-Type', 'text/xml; charset="utf-8"');
      res.writeHead(207, 'Multi-Status');
      return res.end(`<?xml version="1.0" encoding="utf-8" ?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escapeXml(cleanUrl)}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
    }

    req.resume();
    res.writeHead(200);
    res.end();
  } catch (unhandledErr) {
    console.warn('[Cloud Drive] Request handler error:', unhandledErr?.message || unhandledErr);
    if (!res.headersSent) {
      res.writeHead(500);
      res.end(unhandledErr?.message || 'Internal Cloud Drive error');
    } else {
      try { res.end(); } catch { }
    }
  }
});

function parseSupabaseStoragePath(rawPath) {
  let storageProvider = null;
  let telegramFileId = null;
  let telegramMessageId = null;
  let parts = null;
  let isChunked = false;
  let packOffset = null;
  let packLength = null;
  let storagePath = rawPath || null;

  if (typeof rawPath === 'string' && rawPath.startsWith('tg:')) {
    storageProvider = 'telegram';
    telegramFileId = rawPath.slice(3);
    storagePath = null;
  } else if (typeof rawPath === 'string' && rawPath.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawPath);
      if (parsed && (parsed.tg || parsed.parts)) {
        storageProvider = 'telegram';
        telegramFileId = parsed.tg || null;
        telegramMessageId = parsed.msg || null;
        parts = Array.isArray(parsed.parts) ? parsed.parts : null;
        isChunked = Boolean(parts && parts.length > 0);
        if (Number.isFinite(parsed.off) && Number.isFinite(parsed.len) && parsed.len >= 0) {
          packOffset = parsed.off;
          packLength = parsed.len;
        }
        storagePath = null;
      }
    } catch { }
  }
  return { storageProvider, telegramFileId, telegramMessageId, parts, isChunked, packOffset, packLength, storagePath };
}

let lastHeadlessRemoteSig = '';
let initialCloudHydrateDone = false;
let headlessReconcileRunning = false;
async function runHeadlessSupabaseReconcile() {
  if (headlessReconcileRunning) return;
  if (!bridgeConfig.userId || !bridgeConfig.accessToken) return;
  headlessReconcileRunning = true;
  try {
    // 1. Check remote PC_DRIVE_STATE & profile plan quota (lightweight 20s heartbeat)
    const [driveRes, profRes] = await Promise.all([
      supabaseRest(
        'GET',
        `activity_logs?user_id=eq.${encodeURIComponent(bridgeConfig.userId)}&action=eq.PC_DRIVE_STATE&select=id,details,status,timestamp&limit=50`
      ),
      supabaseRest(
        'GET',
        `profiles?id=eq.${encodeURIComponent(bridgeConfig.userId)}&select=plan&limit=1`
      )
    ]);
    if (profRes.ok && Array.isArray(profRes.data) && profRes.data[0]?.plan) {
      vaultState.planName = normalizeBridgePlanName(profRes.data[0].plan);
      vaultState.quotaBytes = getPlanQuotaBytes(vaultState.planName);
    }
    if (driveRes.ok && Array.isArray(driveRes.data)) {
      const remoteById = new Map();
      for (const row of driveRes.data) {
        try {
          const parsed = typeof row.details === 'string' ? JSON.parse(row.details) : (row.details || {});
          remoteById.set(row.id, { ...parsed, id: row.id, status: row.status || parsed.status });
        } catch { }
      }

      for (const localDrive of [...vaultState.mountedDrives]) {
        const letterClean = (localDrive.driveLetter || '').replace(':', '').trim().toUpperCase();
        const canonicalId = `pc_drive_${bridgeConfig.userId}_${DEVICE_ID}_${letterClean}`;
        const matchRemote = remoteById.get(localDrive.id) || remoteById.get(canonicalId);
        if (matchRemote && matchRemote.status === 'unmounted') {
          executeWindowsUnmount(localDrive.driveLetter);
        } else {
          // Heartbeat live mounted state so every device sees this PC is Online
          publishDriveStateToSupabase({
            ...localDrive,
            id: canonicalId,
            lastHeartbeat: new Date().toISOString(),
            bridgeOnline: true,
            status: 'mounted'
          });
        }
      }
    }

    // 2. Hydrate THIS PC's isolated cloud drive state from Supabase once per boot (prevents periodic lag/vfs-forget storms)
    const hasPending =
      pendingMirrorFiles.size > 0 ||
      pendingMirrorFolders.size > 0 ||
      activeTelegramUploads > 0 ||
      (Date.now() - lastExplorerMutationAt < 5000);
    if (!initialCloudHydrateDone && !hasPending) {
      const pcIdFilter = encodeURIComponent(`${PC_DRIVE_ID_PREFIX}*`);
      const [filesRes, foldersRes] = await Promise.all([
        supabaseRestPaginated(`vault_files?user_id=eq.${encodeURIComponent(bridgeConfig.userId)}&in_trash=eq.false&id=like.${pcIdFilter}&select=*&order=id.asc`),
        supabaseRestPaginated(`vault_folders?user_id=eq.${encodeURIComponent(bridgeConfig.userId)}&in_trash=eq.false&id=like.${pcIdFilter}&select=*&order=id.asc`)
      ]);

      if (filesRes.ok && Array.isArray(filesRes.data) && foldersRes.ok && Array.isArray(foldersRes.data)) {
        initialCloudHydrateDone = true;
        const pcFilesOnly = filesRes.data.filter(item => item && isThisPcDriveId(item.id));
        const pcFoldersOnly = foldersRes.data.filter(item => item && isThisPcDriveId(item.id));
        let remoteSig = `${vaultState.planName}:${pcFilesOnly.length}:${pcFoldersOnly.length}`;
        for (let i = 0; i < pcFilesOnly.length; i++) {
          const rf = pcFilesOnly[i];
          remoteSig += `|f:${rf.id}:${rf.updated_at || ''}:${rf.size || 0}:${rf.storage_path ? 1 : 0}`;
        }
        for (let i = 0; i < pcFoldersOnly.length; i++) {
          const rd = pcFoldersOnly[i];
          remoteSig += `|d:${rd.id}:${rd.updated_at || ''}:${rd.name || ''}`;
        }
        if (remoteSig === lastHeadlessRemoteSig && lastHeadlessRemoteSig) {
          return;
        }
        lastHeadlessRemoteSig = remoteSig;

        const mappedFiles = pcFilesOnly.map(item => {
          const sp = parseSupabaseStoragePath(item.storage_path);
          return {
            id: item.id,
            userId: item.user_id,
            folderId: item.folder_id,
            name: item.name,
            type: item.type,
            category: item.category,
            size: item.size || 0,
            storagePath: sp.storagePath,
            storageProvider: sp.storageProvider,
            telegramFileId: sp.telegramFileId,
            telegramMessageId: sp.telegramMessageId,
            parts: sp.parts,
            isChunked: sp.isChunked,
            packOffset: sp.packOffset,
            packLength: sp.packLength,
            starred: Boolean(item.starred),
            inTrash: Boolean(item.in_trash),
            createdAt: item.created_at,
            updatedAt: item.updated_at
          };
        });
        const mappedFolders = pcFoldersOnly.map(item => {
          const rawColor = item.color || '#6366f1';
          const [cleanColor, decodedCat] = rawColor.includes('|') ? rawColor.split('|') : [rawColor, 'all'];
          return {
            id: item.id,
            userId: item.user_id,
            parentId: item.parent_id,
            name: item.name,
            color: cleanColor || '#6366f1',
            category: decodedCat || 'all',
            starred: Boolean(item.starred),
            inTrash: Boolean(item.in_trash),
            createdAt: item.created_at,
            updatedAt: item.updated_at
          };
        });
        const prevFileKeys = new Set(vaultState.files.map(f => `${f.id}:${f.folderId || ''}:${f.name}:${f.updatedAt || ''}`));
        const prevFolderKeys = new Set(vaultState.folders.map(fd => `${fd.id}:${fd.parentId || ''}:${fd.name}:${fd.updatedAt || ''}`));
        const merged = mergeIncomingWithExplorerGrace(mappedFiles, mappedFolders);
        vaultState.files = merged.files;
        vaultState.folders = merged.folders;
        vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
        markVaultIndexDirty();
        updateMountedDrivesStorageSubtitle();

        const dirtyFolders = [];
        for (const f of vaultState.files) {
          if (!prevFileKeys.has(`${f.id}:${f.folderId || ''}:${f.name}:${f.updatedAt || ''}`)) {
            dirtyFolders.push(f.folderId || '__ROOT__');
          }
        }
        for (const fd of vaultState.folders) {
          if (!prevFolderKeys.has(`${fd.id}:${fd.parentId || ''}:${fd.name}:${fd.updatedAt || ''}`)) {
            dirtyFolders.push(fd.parentId || '__ROOT__');
          }
        }
        if (dirtyFolders.length > 0 || prevFileKeys.size !== vaultState.files.length || prevFolderKeys.size !== vaultState.folders.length) {
          scheduleExplorerDirRefresh(dirtyFolders);
          notifyWinFspVfsForget(dirtyFolders);
          schedulePersistState();
        }
      }
    }
  } catch { }
  finally {
    headlessReconcileRunning = false;
  }
}

server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;
server.maxRequestsPerSocket = 0;

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[StorageBank Cloud Drive v8.8] Online at http://127.0.0.1:${PORT}/vault`);
  console.log(`[StorageBank Cloud Drive v8.8] Engine: ${(findWinFspDll() && (findRcloneExe() || isGlobalSystemMountInstalled())) ? 'WinFsp Global Native NTFS (Smooth Full VFS + Non-C: Cache + 6-Ch 19MB Direct)' : 'WebDAV Bridge (install WinFsp + Rclone for NTFS)'}`);
  console.log(`[StorageBank Cloud Drive v8.8] Device: ${DEVICE_NAME} (${DEVICE_ID}) | Elevated=${IS_BRIDGE_ELEVATED} | GlobalMount=${isGlobalSystemMountInstalled()}`);
  console.log(`[StorageBank Cloud Drive v8.8] Icon Ready: ${PERSISTENT_ICO_PATH}`);
  console.log(`[StorageBank Cloud Drive v8.8] Cache File: ${VAULT_CACHE_FILE}`);
  refreshDirectTelegramConfigFromCloud(true).catch(() => { });

  writeExplorerHelperScripts();
  ensureShellNotifyHelper();
  const activeDrives = (vaultState.mountedDrives || []).filter(d => d && d.status !== 'unmounted' && d.driveLetter).slice(0, 1);
  if (activeDrives.length > 0) {
    const d = activeDrives[0];
    startupMountTimer = setTimeout(() => {
      startupMountTimer = null;
      executeWindowsMount({
        driveLetter: d.driveLetter,
        driveName: d.name || vaultState.driveName || 'StorageBank Cloud',
        planName: vaultState.planName,
        openExplorer: false
      });
    }, 1500);
  } else {
    // Clean any leftover/inactive ghost CLSIDs in Explorer while respecting empty unmounted state
    pruneStaleExplorerDrives([], () => { });
  }

  setInterval(runHeadlessSupabaseReconcile, 20000);
  setTimeout(runHeadlessSupabaseReconcile, 1200);
  setInterval(() => {
    const cp = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
    if (cp.autoCleanEnabled) runSafeCacheCleaner({ aggressive: false }).catch(() => { });
  }, 45000);
  setTimeout(() => {
    const cp = normalizeBridgeCachePolicy(bridgeConfig.cachePolicy);
    if (cp.autoCleanEnabled) runSafeCacheCleaner({ aggressive: false }).catch(() => { });
  }, 4000);
});

function shutdownWinFspMountsSync() {
  for (const [ltr, m] of activeWinFspMounts.entries()) {
    try {
      if (m.proc && !m.proc.killed) m.proc.kill('SIGTERM');
      else if (m.isSystemGlobal && m.rcPort) postRcloneRc(m.rcPort, '/core/quit', 800);
    } catch { }
    activeWinFspMounts.delete(ltr);
  }
}

process.on('SIGINT', () => {
  shutdownWinFspMountsSync();
  flushPendingSupabaseMirrors();
  writePersistedStateSync();
  process.exit(0);
});
process.on('SIGTERM', () => {
  shutdownWinFspMountsSync();
  flushPendingSupabaseMirrors();
  writePersistedStateSync();
  process.exit(0);
});
