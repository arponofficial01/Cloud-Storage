// StorageBank Native Windows Cloud Drive Engine (v5.0 — Persistent Cache, Private Network Access & Safe Trash)
// - Registers directly under "This PC > Devices and drives" (identical architecture to TeraBox)
// - Displays custom Drive Name, custom 64x64 StorageBank Cloud Logo .ICO, and exact Web Storage Available
// - Persists vault index & pending Explorer queue to %APPDATA%\StorageBank\vault-cache.json across reboots
// - Instant non-blocking PUT/MKCOL/MOVE/COPY/DELETE with proper 404/Lock-Token & PNA headers so Explorer NEVER freezes

const http = require('http');
const https = require('https');
const { exec } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

// Load local .env automatically so Telegram/Cloud credentials never need hardcoding in source files
(function loadLocalEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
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
  } catch {}
})();

const PORT = 8080;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || process.env.VITE_TELEGRAM_BOT_TOKEN || '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || process.env.VITE_TELEGRAM_CHAT_ID || '';

const STORAGEBANK_DATA_DIR = path.join(process.env.APPDATA || os.tmpdir(), 'StorageBank');
const VAULT_CACHE_FILE = path.join(STORAGEBANK_DATA_DIR, 'vault-cache.json');

let vaultState = {
  driveName: 'StorageBank Cloud',
  driveLetter: 'Z:',
  planName: 'Free Tier (512 GB)',
  quotaBytes: 512 * 1024 * 1024 * 1024,
  usedBytes: 0,
  folders: [],
  files: [],
  mountedDrives: []
};

// RAM cache for instant Windows Explorer read/write with LRU eviction (keyed strictly by fileId)
const memoryBlobCache = new Map();
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
let currentCacheBytes = 0;
const pendingExplorerEvents = [];
let lastExplorerMutationAt = 0;
let persistStateTimer = null;

function loadPersistedState() {
  try {
    if (!fs.existsSync(VAULT_CACHE_FILE)) return;
    const raw = fs.readFileSync(VAULT_CACHE_FILE, 'utf8');
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const s = parsed.vaultState || {};
      if (s.driveName) vaultState.driveName = s.driveName;
      if (s.driveLetter) vaultState.driveLetter = s.driveLetter;
      if (s.planName) vaultState.planName = s.planName;
      if (s.quotaBytes) vaultState.quotaBytes = Number(s.quotaBytes);
      if (s.usedBytes !== undefined) vaultState.usedBytes = Number(s.usedBytes);
      if (Array.isArray(s.folders)) vaultState.folders = s.folders;
      if (Array.isArray(s.files)) vaultState.files = s.files;
      if (Array.isArray(s.mountedDrives)) vaultState.mountedDrives = s.mountedDrives;
      if (Array.isArray(parsed.pendingExplorerEvents) && parsed.pendingExplorerEvents.length > 0) {
        pendingExplorerEvents.push(...parsed.pendingExplorerEvents);
      }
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
      pendingExplorerEvents
    });
    const tmpFile = `${VAULT_CACHE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, snapshot, 'utf8');
    fs.renameSync(tmpFile, VAULT_CACHE_FILE);
  } catch (err) {
    console.warn('[Cloud Drive] Persist warning:', err.message);
  }
}

function schedulePersistState() {
  if (persistStateTimer) clearTimeout(persistStateTimer);
  persistStateTimer = setTimeout(() => {
    persistStateTimer = null;
    writePersistedStateSync();
  }, 400);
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

function ensureVaultIndex() {
  if (!vaultIndexDirty) return;
  foldersByParent = new Map();
  filesByFolder = new Map();
  folderLookupByParentAndName = new Map();
  fileLookupByFolderAndName = new Map();

  for (const fd of vaultState.folders) {
    if (!fd || fd.inTrash) continue;
    const pKey = fd.parentId && fd.parentId !== 'null' ? String(fd.parentId) : '__ROOT__';
    let list = foldersByParent.get(pKey);
    if (!list) {
      list = [];
      foldersByParent.set(pKey, list);
    }
    list.push(fd);
    const nameKey = `${pKey}\u0000${String(fd.name || '').toLowerCase()}`;
    if (!folderLookupByParentAndName.has(nameKey)) {
      folderLookupByParentAndName.set(nameKey, fd);
    }
  }

  for (const f of vaultState.files) {
    if (!f || f.inTrash) continue;
    const fKey = f.folderId && f.folderId !== 'null' ? String(f.folderId) : '__ROOT__';
    let list = filesByFolder.get(fKey);
    if (!list) {
      list = [];
      filesByFolder.set(fKey, list);
    }
    list.push(f);
    const nameKey = `${fKey}\u0000${String(f.name || '').toLowerCase()}`;
    if (!fileLookupByFolderAndName.has(nameKey)) {
      fileLookupByFolderAndName.set(nameKey, f);
    }
  }

  vaultIndexDirty = false;
}

function cacheBufferInRam(key, buf) {
  if (!Buffer.isBuffer(buf) || buf.length > 64 * 1024 * 1024) return;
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
    try { fs.writeFileSync(fallback, STORAGEBANK_ICO_BUFFER); } catch {}
    return fallback;
  }
}

const PERSISTENT_ICO_PATH = ensurePersistentLogoIco();

function getClsidForLetter(letter) {
  const clean = (letter || 'Z').replace(':', '').trim().toUpperCase();
  const hexCode = clean.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
  return `{B9E83A14-46C1-4D56-8A33-87E7BC8528${hexCode}}`;
}

function uploadSingleChunkToTelegramOnce(filename, buffer, caption = '') {
  return new Promise((resolve, reject) => {
    const boundary = '----StorageBankCloud' + Date.now().toString(16) + Math.random().toString(16).slice(2, 6);
    const safeName = filename || 'vault_file.bin';

    const header = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="chat_id"\r\n\r\n` +
      `${CHAT_ID}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="caption"\r\n\r\n` +
      `${caption || `StorageBank Cloud Drive: ${safeName}`}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="document"; filename="${safeName}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
      'utf-8'
    );
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8');
    const body = Buffer.concat([header, buffer, footer]);

    const req = https.request(
      {
        hostname: 'api.telegram.org',
        path: `/bot${BOT_TOKEN}/sendDocument`,
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', d => chunks.push(d));
        res.on('end', () => {
          try {
            const json = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            if (!json.ok || res.statusCode === 429) {
              const err = new Error(json.description || `HTTP ${res.statusCode} Upload error`);
              err.statusCode = res.statusCode;
              err.retryAfter = json.parameters?.retry_after || 0;
              return reject(err);
            }
            const msg = json.result;
            const doc = msg.document || msg.video || msg.audio || (msg.photo && msg.photo[msg.photo.length - 1]);
            resolve({
              fileId: doc ? doc.file_id : null,
              messageId: msg.message_id
            });
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function uploadSingleChunkToTelegram(filename, buffer, caption = '') {
  const maxRetries = 4;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await uploadSingleChunkToTelegramOnce(filename, buffer, caption);
    } catch (err) {
      const isRateLimit = err?.statusCode === 429 || err?.retryAfter > 0 || /too many requests/i.test(err?.message || '');
      if (attempt < maxRetries && isRateLimit) {
        const waitSec = err?.retryAfter || (attempt + 1) * 2;
        await new Promise(r => setTimeout(r, waitSec * 1000));
        continue;
      }
      if (attempt < maxRetries && /ECONNRESET|ETIMEDOUT|socket/i.test(err?.message || '')) {
        await new Promise(r => setTimeout(r, (attempt + 1) * 1500));
        continue;
      }
      throw err;
    }
  }
}

// Concurrency-limited background Telegram upload queue (max 2 concurrent) to prevent 429 drops on bulk Explorer paste
const telegramUploadQueue = [];
let activeTelegramUploads = 0;
const MAX_CONCURRENT_TG_UPLOADS = 2;

function pumpTelegramUploadQueue() {
  while (activeTelegramUploads < MAX_CONCURRENT_TG_UPLOADS && telegramUploadQueue.length > 0) {
    const taskFn = telegramUploadQueue.shift();
    activeTelegramUploads++;
    Promise.resolve()
      .then(taskFn)
      .catch(() => {})
      .finally(() => {
        activeTelegramUploads = Math.max(0, activeTelegramUploads - 1);
        pumpTelegramUploadQueue();
      });
  }
}

function enqueueTelegramUpload(taskFn) {
  telegramUploadQueue.push(taskFn);
  pumpTelegramUploadQueue();
}

async function uploadBufferToTelegramCloud(filename, buffer) {
  const CHUNK_SIZE = 19 * 1024 * 1024;
  if (buffer.length <= CHUNK_SIZE) {
    const res = await uploadSingleChunkToTelegram(filename, buffer);
    return { ...res, isChunked: false, parts: null };
  }

  const totalChunks = Math.ceil(buffer.length / CHUNK_SIZE);
  const parts = [];
  for (let i = 0; i < totalChunks; i++) {
    const slice = buffer.subarray(i * CHUNK_SIZE, Math.min(buffer.length, (i + 1) * CHUNK_SIZE));
    const partName = `${filename}.part_${String(i + 1).padStart(3, '0')}_of_${String(totalChunks).padStart(3, '0')}`;
    const res = await uploadSingleChunkToTelegram(partName, slice, `StorageBank Multi-Part (${i + 1}/${totalChunks}): ${filename}`);
    parts.push({ partIndex: i, fileId: res.fileId, messageId: res.messageId, size: slice.length });
  }
  return {
    fileId: parts[0]?.fileId || null,
    messageId: parts[0]?.messageId || null,
    isChunked: true,
    parts
  };
}

function fetchBufferFromTelegramCloud(fileId) {
  return new Promise((resolve, reject) => {
    https.get(`https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`, (res) => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          if (!data.ok || !data.result?.file_path) {
            return reject(new Error('Could not resolve cloud file path'));
          }
          const downloadUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${data.result.file_path}`;
          https.get(downloadUrl, (fileRes) => {
            const fileChunks = [];
            fileRes.on('data', c => fileChunks.push(c));
            fileRes.on('end', () => resolve(Buffer.concat(fileChunks)));
            fileRes.on('error', reject);
          }).on('error', reject);
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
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

function executeWindowsMount({ driveLetter, driveName, quotaBytes, usedBytes, planName, openExplorer = true }, callback) {
  const cleanLetter = (driveLetter || 'Z:').replace(':', '').trim().toUpperCase();
  const fullLetter = `${cleanLetter}:`;
  const safeName = (driveName || 'StorageBank Cloud').replace(/["'`]/g, '').trim();

  if (quotaBytes) vaultState.quotaBytes = Number(quotaBytes);
  if (usedBytes !== undefined) vaultState.usedBytes = Number(usedBytes);
  if (planName) vaultState.planName = planName;
  vaultState.driveName = safeName;
  vaultState.driveLetter = fullLetter;

  const icoPath = ensurePersistentLogoIco();
  const clsid = getClsidForLetter(cleanLetter);
  const freeBytes = Math.max(0, vaultState.quotaBytes - vaultState.usedBytes);
  const statusSubtitle = `${formatBytesClean(freeBytes)} free of ${formatBytesClean(vaultState.quotaBytes)}`;
  const displayTitle = `${safeName} (${fullLetter})`;
  const uncTarget = `\\\\127.0.0.1@${PORT}\\DavWWWRoot\\vault`;

  const psCommands = [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `cmd /c "net use ${fullLetter} /delete /y >nul 2>&1"`,
    `cmd /c "subst ${fullLetter} /d >nul 2>&1"`,
    `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\${cleanLetter}" -Recurse -Force -ErrorAction SilentlyContinue`,
    ...(clsid !== '{B9E83A14-46C1-4D56-8A33-87E7BC852899}'
      ? [
          `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace\\{B9E83A14-46C1-4D56-8A33-87E7BC852899}" -Recurse -Force -ErrorAction SilentlyContinue`,
          `Remove-Item -Path "HKCU:\\Software\\Classes\\CLSID\\{B9E83A14-46C1-4D56-8A33-87E7BC852899}" -Recurse -Force -ErrorAction SilentlyContinue`
        ]
      : []),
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
    `Set-ItemProperty -Path "$clsidPath\\Instance\\InitPropertyBag" -Name "TargetFolderPath" -Value "${uncTarget}" -Force`,
    `New-Item -Path "$clsidPath\\Shell\\Open\\Command" -Force | Out-Null`,
    `Set-ItemProperty -Path "$clsidPath\\Shell\\Open\\Command" -Name "(default)" -Value "explorer.exe \`"${uncTarget}\`"" -Force`,
    `New-Item -Path "$clsidPath\\ShellFolder" -Force | Out-Null`,
    `Set-ItemProperty -Path "$clsidPath\\ShellFolder" -Name "Attributes" -Value ([int]0x48800108) -Type DWord -Force`,
    `Set-ItemProperty -Path "$clsidPath\\ShellFolder" -Name "PinToNameSpaceTree" -Value "" -Force`,
    `Set-ItemProperty -Path "$clsidPath\\ShellFolder" -Name "QueryForOverlay" -Value "" -Force`,
    `Set-ItemProperty -Path "$clsidPath\\ShellFolder" -Name "wantsFORPARSING" -Value "" -Force`,
    `$nsPath = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace\\${clsid}"`,
    `New-Item -Path $nsPath -Force | Out-Null`,
    `Set-ItemProperty -Path $nsPath -Name "(default)" -Value "${displayTitle}" -Force`,
    ...(openExplorer ? [`Start-Process explorer.exe -ArgumentList "shell:MyComputerFolder"`] : [])
  ].join('; ');

  exec(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${psCommands.replace(/"/g, '\\"')}"`, (err) => {
    const driveRecord = {
      id: `drive-${cleanLetter}`,
      clsid,
      name: safeName,
      driveLetter: fullLetter,
      explorerLabel: displayTitle,
      statusSubtitle,
      quotaBytes: vaultState.quotaBytes,
      usedBytes: vaultState.usedBytes,
      syncedFilesCount: vaultState.files.length,
      mountedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      status: statusSubtitle
    };
    vaultState.mountedDrives = [
      driveRecord,
      ...vaultState.mountedDrives.filter(d => d.driveLetter !== fullLetter)
    ];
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
  const sig = `${statusSubtitle}_${vaultState.mountedDrives.map(d => d.driveLetter).join(',')}`;
  if (sig === lastSyncedQuotaSig) return;
  lastSyncedQuotaSig = sig;

  if (subtitleUpdateTimer) clearTimeout(subtitleUpdateTimer);
  subtitleUpdateTimer = setTimeout(() => {
    subtitleUpdateTimer = null;
    const cmds = vaultState.mountedDrives.map(d => {
      const clsid = d.clsid || getClsidForLetter(d.driveLetter);
      return `Set-ItemProperty -Path "HKCU:\\Software\\Classes\\CLSID\\${clsid}" -Name "System.ItemAuthors" -Value "${statusSubtitle}" -Force -ErrorAction SilentlyContinue`;
    }).join('; ');

    if (cmds) {
      exec(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${cmds.replace(/"/g, '\\"')}"`, () => {});
    }
  }, 2000);
}

function executeWindowsUnmount(driveLetter, callback) {
  const cleanLetter = (driveLetter || 'Z:').replace(':', '').trim().toUpperCase();
  const fullLetter = `${cleanLetter}:`;
  const clsid = getClsidForLetter(cleanLetter);
  const psCommands = [
    `cmd /c "net use ${fullLetter} /delete /y >nul 2>&1"`,
    `cmd /c "subst ${fullLetter} /d >nul 2>&1"`,
    `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\DriveIcons\\${cleanLetter}" -Recurse -Force -ErrorAction SilentlyContinue`,
    `Remove-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MyComputer\\NameSpace\\${clsid}" -Recurse -Force -ErrorAction SilentlyContinue`,
    `Remove-Item -Path "HKCU:\\Software\\Classes\\CLSID\\${clsid}" -Recurse -Force -ErrorAction SilentlyContinue`
  ].join('; ');

  exec(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${psCommands.replace(/"/g, '\\"')}"`, () => {
    vaultState.mountedDrives = vaultState.mountedDrives.filter(d => d.driveLetter !== fullLetter);
    if (callback) callback();
  });
}

const escapeXml = (str = '') =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const server = http.createServer(async (req, res) => {
  const method = req.method;
  const rawUrl = req.url || '/';
  let cleanUrl = '/';
  try {
    cleanUrl = decodeURIComponent(rawUrl.split('?')[0]);
  } catch {
    cleanUrl = rawUrl.split('?')[0];
  }

  res.setHeader('Server', 'StorageBank-CloudDrive/5.0');
  res.setHeader('DAV', '1, 2');
  res.setHeader('MS-Author-Via', 'DAV');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK');
  res.setHeader('Access-Control-Allow-Headers', 'Depth, Content-Type, Authorization, If-Modified-Since, If-None-Match, Overwrite, Destination, Lock-Token, If, Timeout, Translate, X-File-Id, X-File-Name, X-Caption');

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
      const params = new URLSearchParams(rawUrl.split('?')[1] || '');
      const isPeek = params.get('peek') === '1' || params.get('peek') === 'true';
      const events = isPeek ? [] : pendingExplorerEvents.splice(0, pendingExplorerEvents.length);
      if (events.length > 0) schedulePersistState();
      res.writeHead(200);
      return res.end(JSON.stringify({
        online: true,
        port: PORT,
        endpoint: `http://127.0.0.1:${PORT}/vault`,
        driveName: vaultState.driveName,
        driveLetter: vaultState.driveLetter,
        planName: vaultState.planName,
        quotaBytes: vaultState.quotaBytes,
        usedBytes: vaultState.usedBytes,
        is4gbEnabled,
        webdavLimitBytes,
        fileCount: vaultState.files.length,
        folderCount: vaultState.folders.length,
        mountedDrives: vaultState.mountedDrives,
        explorerEvents: events
      }));
    }

    if (method === 'POST' && cleanUrl === '/api/enable-4gb') {
      req.resume();
      enableWindows4gbLimit((result) => {
        res.writeHead(200);
        res.end(JSON.stringify(result));
      });
      return;
    }

    if (method === 'POST' && cleanUrl === '/api/sync') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          // Do NOT overwrite vaultState while Windows Explorer has pending undrained mutations (< 5s ago)
          const hasPending = pendingExplorerEvents.length > 0 || (Date.now() - lastExplorerMutationAt < 5000);

          const inFiles = Array.isArray(payload.files) ? payload.files : [];
          const inFolders = Array.isArray(payload.folders) ? payload.folders : [];
          let incomingSig = `${payload.quotaBytes || vaultState.quotaBytes}|${payload.usedBytes ?? vaultState.usedBytes}|${payload.planName || vaultState.planName}|${inFolders.length}:${inFiles.length}`;
          for (let i = 0; i < inFolders.length; i++) {
            const fd = inFolders[i];
            incomingSig += `|d:${fd.id}:${fd.name}:${fd.parentId || ''}:${fd.updatedAt || ''}`;
          }
          for (let i = 0; i < inFiles.length; i++) {
            const f = inFiles[i];
            incomingSig += `|f:${f.id}:${f.name}:${f.folderId || ''}:${f.updatedAt || ''}:${f.telegramFileId ? 1 : 0}`;
          }

          if (!hasPending && incomingSig === lastSyncPayloadSig) {
            res.writeHead(200);
            return res.end(JSON.stringify({
              ok: true,
              unchanged: true,
              skippedOverwrite: false,
              syncedFiles: vaultState.files.length,
              syncedFolders: vaultState.folders.length,
              quotaBytes: vaultState.quotaBytes,
              usedBytes: vaultState.usedBytes
            }));
          }

          if (!hasPending) {
            if (Array.isArray(payload.files)) vaultState.files = payload.files;
            if (Array.isArray(payload.folders)) vaultState.folders = payload.folders;
            if (payload.usedBytes !== undefined) vaultState.usedBytes = Number(payload.usedBytes);
            lastSyncPayloadSig = incomingSig;
            markVaultIndexDirty();
          }
          if (payload.quotaBytes) vaultState.quotaBytes = Number(payload.quotaBytes);
          if (payload.planName) vaultState.planName = payload.planName;

          updateMountedDrivesStorageSubtitle();
          if (!hasPending) schedulePersistState();

          res.writeHead(200);
          res.end(JSON.stringify({
            ok: true,
            unchanged: false,
            skippedOverwrite: hasPending,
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
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, cachedBytes: buf.length }));
      });
      return;
    }

    if (method === 'GET' && cleanUrl === '/api/cached-file') {
      const params = new URLSearchParams(rawUrl.split('?')[1] || '');
      const key = (params.get('id') || params.get('name') || '').toLowerCase();
      const buf = memoryBlobCache.get(key);
      if (!buf) {
        res.writeHead(404);
        return res.end(JSON.stringify({ ok: false, error: 'Not cached' }));
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', buf.length);
      res.writeHead(200);
      return res.end(buf);
    }

    if (method === 'POST' && cleanUrl === '/api/mount') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          executeWindowsMount(body, (err, driveRecord) => {
            res.writeHead(200);
            res.end(JSON.stringify({ ok: true, drive: driveRecord, warning: err ? err.message : null }));
          });
        } catch (e) {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }

    if (method === 'POST' && cleanUrl === '/api/unmount') {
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

    if (method === 'POST' && cleanUrl === '/api/telegram-upload') {
      if (!BOT_TOKEN || !CHAT_ID) {
        req.resume();
        res.writeHead(503);
        return res.end(JSON.stringify({ ok: false, error: 'Telegram credentials missing in .env' }));
      }
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', async () => {
        try {
          const buf = Buffer.concat(chunks);
          const rawName = req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : 'vault_file.bin';
          const caption = req.headers['x-caption']
            ? decodeURIComponent(String(req.headers['x-caption']))
            : `StorageBank Cloud Vault\nFile: ${rawName}`;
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
      if (!BOT_TOKEN) {
        res.writeHead(503);
        return res.end(JSON.stringify({ ok: false, error: 'Telegram credentials missing in .env' }));
      }
      const params = new URLSearchParams(rawUrl.split('?')[1] || '');
      const fileId = params.get('fileId');

      if (!fileId) {
        res.writeHead(400);
        return res.end(JSON.stringify({ ok: false, error: 'Missing fileId' }));
      }

      try {
        const tgCacheKey = `tg:${fileId.toLowerCase()}`;
        let buf = memoryBlobCache.get(tgCacheKey) || null;
        if (!buf) {
          buf = await fetchBufferFromTelegramCloud(fileId);
          cacheBufferInRam(tgCacheKey, buf);
        }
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
<D:multistatus xmlns:D="DAV:">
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
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${baseHref}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(displayTitle)}</D:displayname>
        <D:getlastmodified>${dirMtime}</D:getlastmodified>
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

    if (resolved.type !== 'file') {
      res.writeHead(404);
      return res.end('Not found');
    }

    const targetFile = resolved.file;
    try {
      let buf = memoryBlobCache.get(targetFile.id.toLowerCase());
      if (!buf && targetFile.isChunked && Array.isArray(targetFile.parts) && targetFile.parts.length > 0) {
        const sortedParts = [...targetFile.parts].sort((a, b) => (a.partIndex ?? 0) - (b.partIndex ?? 0));
        const partBuffers = [];
        for (const p of sortedParts) {
          if (p.fileId) {
            partBuffers.push(await fetchBufferFromTelegramCloud(p.fileId));
          }
        }
        buf = Buffer.concat(partBuffers);
        cacheBufferInRam(targetFile.id.toLowerCase(), buf);
      } else if (!buf && targetFile.telegramFileId) {
        buf = await fetchBufferFromTelegramCloud(targetFile.telegramFileId);
        cacheBufferInRam(targetFile.id.toLowerCase(), buf);
      }
      if (!buf) {
        buf = Buffer.alloc(0);
      }

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', targetFile.type || inferMimeFromName(targetFile.name));
      res.setHeader('ETag', `"${targetFile.id}-${buf.length}"`);

      const rangeHeader = req.headers['range'];
      if (rangeHeader && method === 'GET' && buf.length > 0) {
        const match = String(rangeHeader).match(/bytes=(\d*)-(\d*)/i);
        if (match) {
          let start = match[1] ? parseInt(match[1], 10) : 0;
          let end = match[2] ? parseInt(match[2], 10) : buf.length - 1;
          if (!match[1] && match[2]) {
            const suffixLen = parseInt(match[2], 10);
            start = Math.max(0, buf.length - suffixLen);
            end = buf.length - 1;
          }
          end = Math.min(end, buf.length - 1);
          if (isNaN(start) || isNaN(end) || start > end || start >= buf.length) {
            res.setHeader('Content-Range', `bytes */${buf.length}`);
            res.writeHead(416);
            return res.end();
          }
          const slice = buf.subarray(start, end + 1);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${buf.length}`);
          res.setHeader('Content-Length', slice.length);
          res.writeHead(206);
          return res.end(slice);
        }
      }

      res.setHeader('Content-Length', buf.length);
      res.writeHead(200);
      if (method === 'HEAD') return res.end();
      return res.end(buf);
    } catch (err) {
      res.writeHead(500);
      return res.end(err.message);
    }
  }

  // STREAMING PUT (Instant <5ms for <=19 MB files; bounded-RAM rolling 19 MB multi-part streaming for multi-GB files!)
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

    const ROLLING_CHUNK = 19 * 1024 * 1024;
    const parentId = resolved.parentId || null;
    const mimeType = inferMimeFromName(baseName);
    const existingIdx = vaultState.files.findIndex(f => {
      if (f.inTrash) return false;
      const fId = f.folderId && f.folderId !== 'null' ? String(f.folderId) : null;
      return fId === parentId && f.name.toLowerCase() === baseName.toLowerCase();
    });
    const isUpdate = existingIdx >= 0;
    const fileId = isUpdate
      ? vaultState.files[existingIdx].id
      : `file-pc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    let chunks = [];
    let pendingBytes = 0;
    let totalBytes = 0;
    let streamingMode = false;
    const streamedParts = [];
    let nextPartIdx = 0;
    let streamError = null;
    let activeFlushPromise = Promise.resolve();

    req.on('data', (chunk) => {
      chunks.push(chunk);
      pendingBytes += chunk.length;
      totalBytes += chunk.length;

      if (pendingBytes >= ROLLING_CHUNK && BOT_TOKEN && CHAT_ID && !streamError) {
        streamingMode = true;
        req.pause();
        activeFlushPromise = activeFlushPromise.then(async () => {
          try {
            while (pendingBytes >= ROLLING_CHUNK) {
              const joined = Buffer.concat(chunks);
              const slice = Buffer.from(joined.subarray(0, ROLLING_CHUNK));
              const rem = joined.subarray(ROLLING_CHUNK);
              chunks = rem.length > 0 ? [Buffer.from(rem)] : [];
              pendingBytes = rem.length;

              const partIdx = nextPartIdx++;
              const partName = `${baseName}.part_${String(partIdx + 1).padStart(3, '0')}`;
              const caption = `StorageBank Multi-Part Stream #${partIdx + 1}: ${baseName}`;
              const tgRes = await uploadSingleChunkToTelegram(partName, slice, caption);
              streamedParts.push({
                partIndex: partIdx,
                fileId: tgRes.fileId,
                messageId: tgRes.messageId,
                size: slice.length
              });
            }
          } catch (err) {
            streamError = err;
          } finally {
            req.resume();
          }
        });
      }
    });

    req.on('end', async () => {
      await activeFlushPromise;
      if (streamError) {
        res.writeHead(500);
        return res.end(streamError?.message || 'Streaming upload failed');
      }

      lastExplorerMutationAt = Date.now();
      const now = new Date().toISOString();

      if (streamingMode) {
        try {
          const remBuf = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
          chunks = [];
          if (remBuf.length > 0) {
            const partIdx = nextPartIdx++;
            const partName = `${baseName}.part_${String(partIdx + 1).padStart(3, '0')}_of_${String(partIdx + 1).padStart(3, '0')}`;
            const caption = `StorageBank Multi-Part Stream #${partIdx + 1} (Final): ${baseName}`;
            const tgRes = await uploadSingleChunkToTelegram(partName, remBuf, caption);
            streamedParts.push({
              partIndex: partIdx,
              fileId: tgRes.fileId,
              messageId: tgRes.messageId,
              size: remBuf.length
            });
          }

          const fileRecord = {
            id: fileId,
            name: baseName,
            size: totalBytes,
            type: mimeType,
            folderId: parentId,
            storageProvider: 'telegram',
            telegramFileId: streamedParts[0]?.fileId || null,
            telegramMessageId: streamedParts[0]?.messageId || null,
            parts: streamedParts,
            isChunked: true,
            inTrash: false,
            starred: false,
            createdAt: isUpdate ? vaultState.files[existingIdx].createdAt : now,
            updatedAt: now
          };

          if (isUpdate) {
            vaultState.files[existingIdx] = { ...vaultState.files[existingIdx], ...fileRecord };
          } else {
            vaultState.files.unshift(fileRecord);
          }
          markVaultIndexDirty();
          lastSyncPayloadSig = '';

          vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
          updateMountedDrivesStorageSubtitle();

          res.setHeader('ETag', `"${fileId}-${totalBytes}"`);
          res.writeHead(isUpdate ? 204 : 201);
          res.end();

          pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: { ...fileRecord } });
          schedulePersistState();
        } catch (err) {
          res.writeHead(500);
          res.end(err?.message || 'Final chunk upload failed');
        }
        return;
      }

      const buffer = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
      chunks = [];
      cacheBufferInRam(fileId.toLowerCase(), buffer);

      const fileRecord = {
        id: fileId,
        name: baseName,
        size: buffer.length,
        type: mimeType,
        folderId: parentId,
        storageProvider: 'cloud',
        telegramFileId: isUpdate ? vaultState.files[existingIdx].telegramFileId || null : null,
        telegramMessageId: isUpdate ? vaultState.files[existingIdx].telegramMessageId || null : null,
        parts: isUpdate ? vaultState.files[existingIdx].parts || null : null,
        isChunked: isUpdate ? Boolean(vaultState.files[existingIdx].isChunked) : false,
        inTrash: false,
        starred: false,
        createdAt: isUpdate ? vaultState.files[existingIdx].createdAt : now,
        updatedAt: now
      };

      if (isUpdate) {
        vaultState.files[existingIdx] = { ...vaultState.files[existingIdx], ...fileRecord };
      } else {
        vaultState.files.unshift(fileRecord);
      }
      markVaultIndexDirty();
      lastSyncPayloadSig = '';

      vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
      updateMountedDrivesStorageSubtitle();

      // Respond IMMEDIATELY to Windows Explorer so copy/paste feels native and instantaneous!
      res.setHeader('ETag', `"${fileId}-${buffer.length}"`);
      res.writeHead(isUpdate ? 204 : 201);
      res.end();

      // Push event to Web App (Web App fetches bytes from /api/cached-file?id=... if needed)
      pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: { ...fileRecord } });
      schedulePersistState();

      // Queue binary upload to Telegram Cloud with concurrency throttling & 429 retry (never blocks Explorer!)
      if (buffer.length > 0 && BOT_TOKEN && CHAT_ID) {
        enqueueTelegramUpload(async () => {
          try {
            const tgInfo = await uploadBufferToTelegramCloud(baseName, buffer);
            if (tgInfo && tgInfo.fileId) {
              const idx = vaultState.files.findIndex(f => f.id === fileId);
              if (idx >= 0) {
                vaultState.files[idx] = {
                  ...vaultState.files[idx],
                  storageProvider: 'telegram',
                  telegramFileId: tgInfo.fileId,
                  telegramMessageId: tgInfo.messageId,
                  parts: tgInfo.parts || null,
                  isChunked: Boolean(tgInfo.isChunked)
                };
                markVaultIndexDirty();
                lastSyncPayloadSig = '';
                pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: { ...vaultState.files[idx] } });
                schedulePersistState();
              }
            }
          } catch (err) {
            console.warn('[Cloud Drive] Async Telegram upload warning:', err.message);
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
      lastExplorerMutationAt = Date.now();
      const now = new Date().toISOString();
      const folderRecord = {
        id: `fold-pc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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
      markVaultIndexDirty();
      lastSyncPayloadSig = '';
      pendingExplorerEvents.push({ type: 'CREATE_FOLDER', folder: folderRecord });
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
        vaultState.files = vaultState.files.filter(f => f.id !== destResolved.file.id);
        memoryBlobCache.delete(destResolved.file.id.toLowerCase());
        pendingExplorerEvents.push({ type: 'TRASH_FILE', id: destResolved.file.id, name: destResolved.file.name });
      }

      if (method === 'MOVE') {
        const updatedFile = {
          ...resolved.file,
          name: newName,
          folderId: newParentId,
          type: inferMimeFromName(newName),
          updatedAt: now
        };
        vaultState.files = vaultState.files.map(f => f.id === resolved.file.id ? updatedFile : f);
        pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: updatedFile });
      } else {
        // COPY file
        const copyId = `file-pc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const cached = memoryBlobCache.get(resolved.file.id.toLowerCase());
        if (cached) {
          cacheBufferInRam(copyId.toLowerCase(), cached);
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
        pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: copiedFile });
      }
      schedulePersistState();
      markVaultIndexDirty();
      lastSyncPayloadSig = '';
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
        pendingExplorerEvents.push({ type: 'UPDATE_FOLDER', folder: updatedFolder });
      } else {
        // Recursive COPY for folders + all descendant subfolders & files
        const snapshotFolders = [...vaultState.folders];
        const snapshotFiles = [...vaultState.files];
        const newFoldersToAdd = [];
        const newFilesToAdd = [];

        const rootCopyId = `fold-pc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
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
            const copyFileId = `file-pc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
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
            const copySubId = `fold-pc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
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

        newFoldersToAdd.forEach(cf => pendingExplorerEvents.push({ type: 'CREATE_FOLDER', folder: cf }));
        newFilesToAdd.forEach(cf => pendingExplorerEvents.push({ type: 'UPSERT_FILE', file: cf }));
      }
      markVaultIndexDirty();
      lastSyncPayloadSig = '';
      schedulePersistState();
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

    if (resolved.type === 'file') {
      const target = resolved.file;
      vaultState.files = vaultState.files.filter(f => f.id !== target.id);
      memoryBlobCache.delete(target.id.toLowerCase());
      vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
      updateMountedDrivesStorageSubtitle();
      pendingExplorerEvents.push({ type: 'TRASH_FILE', id: target.id, name: target.name });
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
      filesInTree.forEach(f => {
        memoryBlobCache.delete(f.id.toLowerCase());
        pendingExplorerEvents.push({ type: 'TRASH_FILE', id: f.id, name: f.name });
      });
      vaultState.files = vaultState.files.filter(f => !(f.folderId && idsToDelete.has(String(f.folderId))));

      Array.from(idsToDelete).forEach(fid => {
        pendingExplorerEvents.push({ type: 'TRASH_FOLDER', id: fid });
      });
      vaultState.folders = vaultState.folders.filter(fd => !idsToDelete.has(String(fd.id)));

      vaultState.usedBytes = vaultState.files.reduce((acc, f) => acc + (f.size || 0), 0);
      updateMountedDrivesStorageSubtitle();
    }

    markVaultIndexDirty();
    lastSyncPayloadSig = '';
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
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[StorageBank Cloud Drive v5.0] Online at http://127.0.0.1:${PORT}/vault`);
  console.log(`[StorageBank Cloud Drive v5.0] Icon Ready: ${PERSISTENT_ICO_PATH}`);
  console.log(`[StorageBank Cloud Drive v5.0] Cache File: ${VAULT_CACHE_FILE}`);
  executeWindowsMount({
    driveLetter: vaultState.driveLetter || 'Z:',
    driveName: vaultState.driveName || 'StorageBank Cloud',
    quotaBytes: vaultState.quotaBytes,
    usedBytes: vaultState.usedBytes,
    planName: vaultState.planName,
    openExplorer: false
  });
});

process.on('SIGINT', () => {
  writePersistedStateSync();
  process.exit(0);
});
process.on('SIGTERM', () => {
  writePersistedStateSync();
  process.exit(0);
});
