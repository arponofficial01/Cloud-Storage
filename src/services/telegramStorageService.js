// Universal Telegram Cloud Storage Engine for StorageBank
// Uses secure server-side upload/download proxies (/api/telegram-upload, /api/telegram-file) first,
// keeping Bot Token & Chat ID off the client in production.

const TELEGRAM_CONFIG_KEY = 'storagebank_telegram_config';

/**
 * Configuration provider (returns optional client overrides from localStorage or local .env).
 * In production Vercel deployments, credentials live purely server-side in env vars.
 */
export const getTelegramConfig = () => {
  try {
    const saved = localStorage.getItem(TELEGRAM_CONFIG_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed.botToken && parsed.chatId) {
        return {
          botToken: parsed.botToken.trim(),
          chatId: parsed.chatId.trim(),
          botUsername: parsed.botUsername || 'mystorage27_bot',
          chatTitle: parsed.chatTitle || 'My Cloud Vault',
          isConfigured: true,
          isEnv: false
        };
      }
    }
  } catch {}

  const envToken = import.meta.env.VITE_TELEGRAM_BOT_TOKEN || '';
  const envChatId = import.meta.env.VITE_TELEGRAM_CHAT_ID || '';

  return {
    botToken: envToken.trim(),
    chatId: envChatId.trim(),
    botUsername: 'mystorage27_bot',
    chatTitle: 'My Cloud Vault',
    isConfigured: true,
    isEnv: Boolean(envToken && envChatId)
  };
};

/**
 * Always enabled universally via server-side proxy or configured credentials
 */
export const isTelegramCloudEnabled = () => {
  return true;
};

/**
 * Saves and validates optional custom Telegram Cloud settings
 */
export const saveTelegramConfig = (botToken, chatId, extra = {}) => {
  const config = {
    botToken: (botToken || '').trim(),
    chatId: (chatId || '').trim(),
    botUsername: extra.botUsername || 'mystorage27_bot',
    chatTitle: extra.chatTitle || 'My Cloud Vault',
    updatedAt: new Date().toISOString()
  };
  localStorage.setItem(TELEGRAM_CONFIG_KEY, JSON.stringify(config));
  return config;
};

export const removeTelegramConfig = () => {
  localStorage.removeItem(TELEGRAM_CONFIG_KEY);
};

export const verifyTelegramBot = async (token) => {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = await res.json();
    return { ok: data.ok, username: data.result?.username };
  } catch (err) {
    return { ok: false, error: err.message };
  }
};

export const verifyTelegramChannel = async (token, chatId) => {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getChat?chat_id=${chatId}`);
    const data = await res.json();
    return { ok: data.ok, title: data.result?.title };
  } catch (err) {
    return { ok: false, error: err.message };
  }
};

export const autoDetectChatId = async () => ({ ok: false });

/**
 * Helper to handle Telegram API rate limits (HTTP 429) gracefully
 */
const fetchWithRetry = async (url, options = {}, retries = 3) => {
  for (let attempt = 0; attempt < retries; attempt++) {
    const reqOpts = options.signal ? options : { ...options, signal: AbortSignal.timeout(60000) };
    const res = await fetch(url, reqOpts);
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      const waitSec = body.parameters?.retry_after || (attempt + 1) * 2;
      console.warn(`[Telegram API] Rate limited. Waiting ${waitSec}s before retry...`);
      await new Promise(r => setTimeout(r, waitSec * 1000));
      continue;
    }
    return res;
  }
  const finalOpts = options.signal ? options : { ...options, signal: AbortSignal.timeout(60000) };
  return await fetch(url, finalOpts);
};

let prodUploadEndpointAvailable = true;
let prodFileEndpointAvailable = true;
let localBridgeUploadReady = false;
const tgFilePathCache = new Map(); // fileId -> { filePath, expiresAt }
const TG_PATH_TTL_MS = 30 * 60 * 1000;

export const setLocalBridgeUploadReady = (ready) => {
  localBridgeUploadReady = Boolean(ready);
};

// Shared Telegram rate-limit coordinator & auto-scaling sliding-window pacer
const TG_RATE_WINDOW_MS = 62000;
const tgSendTimestamps = [];
let tgMaxSendsPerWindow = 18;
let tgChannelCount = 1;
let tgCapacityChecked = false;
let tgCapacityPromise = null;
let tgRateLimitUntil = 0;
let tgAdaptiveSpacingMs = 120;
let tgLastDispatchAt = 0;
let tgGateChain = Promise.resolve();

const isHttpsProductionOrigin = () =>
  typeof window !== 'undefined' &&
  /^https:/i.test(window.location.protocol) &&
  !/^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);

export const getTelegramUploadCapacity = () => ({
  channelCount: tgChannelCount,
  maxPerMinute: tgMaxSendsPerWindow
});

function updateUploadCapacityFromResponse(data) {
  if (!data || typeof data !== 'object') return;
  if (Number.isFinite(data.channelCount) && data.channelCount >= 1) {
    tgChannelCount = Math.max(1, Math.round(data.channelCount));
  }
  if (Number.isFinite(data.maxPerMinute) && data.maxPerMinute >= 18) {
    tgMaxSendsPerWindow = Math.max(18, Math.round(data.maxPerMinute));
    if (tgMaxSendsPerWindow >= 60 && Date.now() > tgRateLimitUntil) {
      tgAdaptiveSpacingMs = Math.min(tgAdaptiveSpacingMs, 80);
    }
  }
}

export async function syncUploadCapacityOnce() {
  if (tgCapacityChecked) return getTelegramUploadCapacity();
  if (tgCapacityPromise) return tgCapacityPromise;
  tgCapacityPromise = (async () => {
    try {
      if (prodUploadEndpointAvailable && isHttpsProductionOrigin() && typeof fetch === 'function') {
        const res = await fetch('/api/telegram-upload', {
          method: 'GET',
          signal: AbortSignal.timeout(2500)
        });
        if (res.ok) {
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            const data = await res.json().catch(() => null);
            updateUploadCapacityFromResponse(data);
          }
        }
      }
    } catch { }
    tgCapacityChecked = true;
    return getTelegramUploadCapacity();
  })();
  return tgCapacityPromise;
}

function recordTelegramRateLimit(retryAfterSec) {
  const sec = Math.min(120, Math.max(2, Number(retryAfterSec) || 5));
  tgRateLimitUntil = Math.max(tgRateLimitUntil, Date.now() + (sec + 1) * 1000);
  tgAdaptiveSpacingMs = Math.max(tgAdaptiveSpacingMs, tgChannelCount > 1 ? 1200 : 3100);
}

function waitForTelegramUploadSlot(onRateLimit = null) {
  const run = async () => {
    if (!tgCapacityChecked && isHttpsProductionOrigin()) {
      await Promise.race([
        syncUploadCapacityOnce(),
        new Promise(r => setTimeout(r, 800))
      ]);
    }
    while (true) {
      const now = Date.now();
      while (tgSendTimestamps.length > 0 && now - tgSendTimestamps[0] >= TG_RATE_WINDOW_MS) {
        tgSendTimestamps.shift();
      }
      const windowWaitUntil =
        tgSendTimestamps.length >= tgMaxSendsPerWindow
          ? tgSendTimestamps[0] + TG_RATE_WINDOW_MS
          : 0;
      const waitUntil = Math.max(tgRateLimitUntil, windowWaitUntil);
      if (waitUntil > now) {
        const remainingMs = waitUntil - now;
        const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));
        if (onRateLimit) onRateLimit(remainingSec);
        await new Promise(r => setTimeout(r, Math.min(1000, Math.max(80, remainingMs))));
        continue;
      }
      break;
    }
    if (onRateLimit) onRateLimit(0);
    const baselineSpacing = tgMaxSendsPerWindow >= 60 ? 80 : 120;
    if (tgLastDispatchAt > 0 && Date.now() - tgLastDispatchAt > 90000) {
      tgAdaptiveSpacingMs = baselineSpacing;
    }
    const elapsed = Date.now() - tgLastDispatchAt;
    if (tgLastDispatchAt > 0 && elapsed < tgAdaptiveSpacingMs) {
      await new Promise(r => setTimeout(r, tgAdaptiveSpacingMs - elapsed));
    }
    const dispatchedAt = Date.now();
    while (tgSendTimestamps.length > 0 && dispatchedAt - tgSendTimestamps[0] >= TG_RATE_WINDOW_MS) {
      tgSendTimestamps.shift();
    }
    tgSendTimestamps.push(dispatchedAt);
    tgLastDispatchAt = dispatchedAt;
  };
  const next = tgGateChain.then(run, run);
  tgGateChain = next.catch(() => {});
  return next;
}

function xhrUpload(url, { headers = {}, body, timeoutMs = 90000, onUploadProgress = null } = {}) {
  if (typeof XMLHttpRequest === 'undefined') {
    return fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs)
    }).then(async (res) => {
      const text = await res.text().catch(() => '');
      return {
        ok: res.ok,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        text,
        json: () => {
          try { return JSON.parse(text); } catch { return null; }
        }
      };
    });
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.timeout = timeoutMs;
    for (const [k, v] of Object.entries(headers || {})) {
      if (v !== undefined && v !== null) {
        xhr.setRequestHeader(k, String(v));
      }
    }
    if (xhr.upload && typeof onUploadProgress === 'function') {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          onUploadProgress(e.loaded, e.total);
        }
      };
    }
    xhr.onload = () => {
      const text = typeof xhr.responseText === 'string' ? xhr.responseText : '';
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        contentType: xhr.getResponseHeader('content-type') || '',
        text,
        json: () => {
          try { return JSON.parse(text); } catch { return null; }
        }
      });
    };
    xhr.onerror = () => reject(new Error('Network error during upload'));
    xhr.ontimeout = () => reject(new Error('Upload timed out'));
    xhr.onabort = () => reject(new Error('Upload aborted'));
    xhr.send(body);
  });
}

async function resolveTelegramFilePath(botToken, fileId) {
  if (!botToken || !fileId) return null;
  const cached = tgFilePathCache.get(fileId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.filePath;
  }
  const res = await fetchWithRetry(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const data = await res.json();
  if (!data.ok || !data.result?.file_path) {
    throw new Error('Could not resolve file path from Cloud Vault.');
  }
  const filePath = data.result.file_path;
  tgFilePathCache.set(fileId, { filePath, expiresAt: Date.now() + TG_PATH_TTL_MS });
  if (tgFilePathCache.size > 2000) {
    const firstKey = tgFilePathCache.keys().next().value;
    tgFilePathCache.delete(firstKey);
  }
  return filePath;
}

async function uploadSliceViaProxy(sliceBlob, sliceName, caption, options = {}) {
  const {
    maxRetries = 3,
    maxRateLimitRetries = 10,
    preferBridge = false,
    onUploadProgress = null,
    onRateLimit = null
  } = options;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-File-Name': encodeURIComponent(sliceName),
    'X-Caption': encodeURIComponent(caption || '')
  };

  let netAttempt = 0;
  let rlAttempt = 0;

  while (netAttempt < maxRetries && rlAttempt <= maxRateLimitRetries) {
    await waitForTelegramUploadSlot(onRateLimit);

    if (preferBridge) {
      try {
        const res = await xhrUpload('http://127.0.0.1:8080/api/telegram-upload?fastRateLimit=1', {
          headers,
          body: sliceBlob,
          timeoutMs: 90000,
          onUploadProgress
        });
        if (res.ok) {
          const data = res.json();
          if (data?.ok && data?.fileId) return data;
        }
        if (res.status === 429) {
          const errJson = res.json() || {};
          recordTelegramRateLimit(errJson.retryAfter || 5);
          rlAttempt++;
          continue;
        }
        if (res.status === 503 || res.status === 404 || res.status === 405) {
          localBridgeUploadReady = false;
          return null;
        }
        netAttempt++;
        if (netAttempt < maxRetries) {
          await new Promise(r => setTimeout(r, netAttempt * 1200));
        }
        continue;
      } catch {
        localBridgeUploadReady = false;
        return null;
      }
    }

    // 1. Production Vercel serverless proxy (skipped once proven unavailable on host)
    let tryBridgeFallback = !prodUploadEndpointAvailable;
    if (prodUploadEndpointAvailable) {
      try {
        const res = await xhrUpload('/api/telegram-upload', {
          headers,
          body: sliceBlob,
          timeoutMs: 60000,
          onUploadProgress
        });
        if (res.ok) {
          if (res.contentType.includes('application/json')) {
            const data = res.json();
            updateUploadCapacityFromResponse(data);
            if (data?.ok && data?.fileId) return data;
          } else {
            prodUploadEndpointAvailable = false;
            tryBridgeFallback = true;
          }
        } else if (res.status === 429) {
          const errJson = res.json() || {};
          updateUploadCapacityFromResponse(errJson);
          recordTelegramRateLimit(errJson.retryAfter || 5);
          rlAttempt++;
          continue;
        } else if (res.status === 404 || res.status === 405) {
          prodUploadEndpointAvailable = false;
          tryBridgeFallback = true;
        } else {
          netAttempt++;
          if (netAttempt < maxRetries) {
            await new Promise(r => setTimeout(r, netAttempt * 1200));
          }
          continue;
        }
      } catch {
        tryBridgeFallback = localBridgeUploadReady;
        if (!tryBridgeFallback) {
          netAttempt++;
          if (netAttempt < maxRetries) {
            await new Promise(r => setTimeout(r, netAttempt * 1200));
          }
          continue;
        }
      }
    }

    // 2. Local Cloud Drive Bridge upload proxy fallback (only when Vercel endpoint isn't available)
    if (tryBridgeFallback) {
      try {
        const res = await xhrUpload('http://127.0.0.1:8080/api/telegram-upload?fastRateLimit=1', {
          headers,
          body: sliceBlob,
          timeoutMs: 90000,
          onUploadProgress
        });
        if (res.ok) {
          const data = res.json();
          if (data?.ok && data?.fileId) return data;
        } else if (res.status === 429) {
          const errJson = res.json() || {};
          recordTelegramRateLimit(errJson.retryAfter || 5);
          rlAttempt++;
          continue;
        }
      } catch { }
    }

    netAttempt++;
    if (netAttempt < maxRetries) {
      await new Promise(r => setTimeout(r, netAttempt * 1200));
    }
  }

  return null;
}

async function uploadSingleDirectToTelegram(botToken, chatId, blob, fileName, caption, { onUploadProgress = null, onRateLimit = null } = {}) {
  const maxRetries = 3;
  const maxRateLimitRetries = 10;
  let netAttempt = 0;
  let rlAttempt = 0;

  while (netAttempt < maxRetries && rlAttempt <= maxRateLimitRetries) {
    await waitForTelegramUploadSlot(onRateLimit);
    const formData = new FormData();
    formData.append('chat_id', chatId);
    formData.append('document', blob, fileName);
    formData.append('caption', caption);

    try {
      const res = await xhrUpload(`https://api.telegram.org/bot${botToken}/sendDocument`, {
        body: formData,
        timeoutMs: 90000,
        onUploadProgress
      });
      const data = res.json() || {};
      if (res.status === 429) {
        recordTelegramRateLimit(data?.parameters?.retry_after || 5);
        rlAttempt++;
        continue;
      }
      if (!res.ok || !data.ok) {
        if (res.status >= 500 && netAttempt + 1 < maxRetries) {
          netAttempt++;
          await new Promise(r => setTimeout(r, netAttempt * 1200));
          continue;
        }
        throw new Error(data.description || `Failed to upload to Cloud Vault (HTTP ${res.status})`);
      }
      const doc = data.result.document || data.result.video || data.result.audio || data.result;
      return {
        fileId: doc.file_id,
        fileUniqueId: doc.file_unique_id || null,
        messageId: data.result.message_id,
        storageProvider: 'telegram'
      };
    } catch (err) {
      netAttempt++;
      if (netAttempt >= maxRetries) throw err;
      await new Promise(r => setTimeout(r, netAttempt * 1200));
    }
  }

  throw new Error('Failed to upload to Cloud Vault after retries');
}

async function runConcurrentPool(totalCount, concurrency, workerFn) {
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), totalCount);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < totalCount) {
        const idx = nextIndex++;
        await workerFn(idx);
      }
    })
  );
}

/**
 * Uploads a file (or Blob) of ANY size to Cloud Vault.
 * Route priority (fastest verified throughput first):
 * 1) Production Vercel Edge Proxy (/api/telegram-upload -> 4.2 MB chunks, 4 concurrent workers, ~3.5 MB/s via bom1)
 * 2) Local PC Cloud Bridge (4.2 MB chunks -> forwards via Vercel edge when configured, or direct)
 * 3) Direct Bot API (19 MB chunks, 4 concurrent workers) if client credentials exist
 * 4) Relative /api/telegram-upload fallback (localhost Vite proxy)
 */
export const uploadFileToTelegram = async (fileName, fileOrBlob, onProgress = null) => {
  const config = getTelegramConfig();
  const { botToken, chatId } = config;
  const hasDirectCreds = Boolean(botToken && chatId);

  const fileSize = fileOrBlob.size || 0;
  const PROXY_CHUNK_SIZE = Math.floor(4.2 * 1024 * 1024);
  const DIRECT_CHUNK_SIZE = 19 * 1024 * 1024;

  const uploadViaChunkPlan = async (chunkSize, mode) => {
    const totalChunks = Math.max(1, Math.ceil(fileSize / chunkSize));
    const chunkLoadedBytes = new Array(totalChunks).fill(0);
    let completedCount = 0;
    let activeCooldownSec = 0;

    const emitProgress = (loadedOverride = null) => {
      if (!onProgress) return;
      const sumLoaded = loadedOverride !== null
        ? Math.min(fileSize, loadedOverride)
        : Math.min(fileSize, chunkLoadedBytes.reduce((a, b) => a + b, 0));
      const pct = fileSize > 0 ? Math.min(100, Math.round((sumLoaded / fileSize) * 100)) : 100;
      onProgress({
        loadedBytes: sumLoaded,
        totalBytes: fileSize,
        percentage: pct,
        chunk: Math.max(1, completedCount),
        totalChunks,
        rateLimitSeconds: activeCooldownSec
      });
    };

    const handleRateLimit = (sec) => {
      activeCooldownSec = sec;
      emitProgress();
    };

    const sendOneSlice = async (sliceBlob, sliceName, caption, chunkIdx, expectedBytes) => {
      const onSliceProgress = (loaded, total) => {
        if (total > 0) {
          const scaled = Math.min(expectedBytes, Math.round((loaded / total) * expectedBytes));
          chunkLoadedBytes[chunkIdx] = scaled;
          emitProgress();
        }
      };

      if (mode === 'direct') {
        return await uploadSingleDirectToTelegram(botToken, chatId, sliceBlob, sliceName, caption, {
          onUploadProgress: onSliceProgress,
          onRateLimit: handleRateLimit
        });
      }
      return await uploadSliceViaProxy(sliceBlob, sliceName, caption, {
        preferBridge: mode === 'bridge',
        onUploadProgress: onSliceProgress,
        onRateLimit: handleRateLimit
      });
    };

    if (totalChunks === 1) {
      const caption = `StorageBank Cloud Vault\nFile: ${fileName}\nSize: ${(fileSize / (1024 * 1024)).toFixed(2)} MB`;
      const res = await sendOneSlice(fileOrBlob, fileName, caption, 0, fileSize);
      if (!res?.fileId) return null;
      chunkLoadedBytes[0] = fileSize;
      completedCount = 1;
      activeCooldownSec = 0;
      emitProgress(fileSize);
      return {
        fileId: res.fileId,
        fileUniqueId: res.fileUniqueId || null,
        messageId: res.messageId,
        storageProvider: 'telegram',
        size: fileSize,
        isChunked: false
      };
    }

    const parts = new Array(totalChunks);
    let aborted = false;
    await runConcurrentPool(totalChunks, 4, async (i) => {
      if (aborted) return;
      const start = i * chunkSize;
      const end = Math.min(fileSize, start + chunkSize);
      const sliceLen = end - start;
      const chunkBlob = fileOrBlob.slice(start, end);
      const partName = `${fileName}.part_${String(i + 1).padStart(3, '0')}_of_${String(totalChunks).padStart(3, '0')}`;
      const caption = `StorageBank Multi-Part (${i + 1}/${totalChunks}): ${fileName}`;
      const res = await sendOneSlice(chunkBlob, partName, caption, i, sliceLen);
      if (!res?.fileId) {
        aborted = true;
        throw new Error(`Failed to upload chunk ${i + 1} of ${totalChunks}.`);
      }
      parts[i] = {
        partIndex: i,
        fileId: res.fileId,
        messageId: res.messageId,
        size: sliceLen
      };
      chunkLoadedBytes[i] = sliceLen;
      completedCount++;
      emitProgress();
    });

    activeCooldownSec = 0;
    emitProgress(fileSize);
    return {
      fileId: parts[0].fileId,
      parts,
      storageProvider: 'telegram',
      size: fileSize,
      isChunked: true
    };
  };

  const canUseVercelEdge = prodUploadEndpointAvailable && isHttpsProductionOrigin();

  if (canUseVercelEdge) {
    try {
      const edgeRes = await uploadViaChunkPlan(PROXY_CHUNK_SIZE, 'proxy');
      if (edgeRes) return edgeRes;
    } catch { }
  }

  if (localBridgeUploadReady) {
    try {
      const bridgeRes = await uploadViaChunkPlan(PROXY_CHUNK_SIZE, 'bridge');
      if (bridgeRes) return bridgeRes;
    } catch {
      localBridgeUploadReady = false;
    }
  }

  if (hasDirectCreds) {
    const directRes = await uploadViaChunkPlan(DIRECT_CHUNK_SIZE, 'direct');
    if (directRes) return directRes;
  }

  if (!canUseVercelEdge) {
    const proxyRes = await uploadViaChunkPlan(PROXY_CHUNK_SIZE, 'proxy');
    if (proxyRes) return proxyRes;
  }
  throw new Error('Cloud storage proxy unavailable.');
};

import { inferMimeType } from './dbService';

/**
 * Fetches binary file bytes from Telegram Cloud using:
 * 1) Local Bridge Proxy (http://127.0.0.1:8080/api/telegram-file) — bypasses browser CORS
 * 2) Vite Dev Proxy (/tg-file/bot...) — bypasses browser CORS
 * 3) Direct Telegram CDN URL fallback
 */
const fetchTelegramBinaryBlob = async (fileId, fileName = '', mimeType = '', packRange = null) => {
  const config = getTelegramConfig();
  const { botToken } = config;
  const resolvedMime = inferMimeType(fileName, mimeType);
  const hasPackRange =
    Boolean(packRange) &&
    Number.isFinite(packRange.offset) &&
    Number.isFinite(packRange.length) &&
    packRange.offset >= 0 &&
    packRange.length >= 0;
  if (hasPackRange && packRange.length === 0) {
    return new Blob([], { type: resolvedMime });
  }
  const packStart = hasPackRange ? packRange.offset : 0;
  const packEnd = hasPackRange ? packStart + packRange.length - 1 : 0;
  const slicePackBuffer = (buf) =>
    hasPackRange
      ? new Blob([buf.slice(packStart, packStart + packRange.length)], { type: resolvedMime })
      : new Blob([buf], { type: resolvedMime });

  // 1. Try Serverless / Production API Proxy (/api/telegram-file) — works on Vercel & production domains
  if (prodFileEndpointAvailable) {
    const fetchProdProxyOnce = async (url) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await fetch(url);
          if (r.status === 429 || r.status >= 500) {
            if (attempt === 0) {
              await new Promise(resolve => setTimeout(resolve, 1000));
              continue;
            }
          }
          return r;
        } catch (err) {
          if (attempt === 0) {
            await new Promise(resolve => setTimeout(resolve, 600));
            continue;
          }
          throw err;
        }
      }
      return null;
    };

    try {
      const firstUrl = hasPackRange
        ? `/api/telegram-file?fileId=${encodeURIComponent(fileId)}&name=${encodeURIComponent(fileName)}&start=${packStart}&end=${packEnd}`
        : `/api/telegram-file?fileId=${encodeURIComponent(fileId)}&name=${encodeURIComponent(fileName)}&allowChunked=1`;
      const prodProxyRes = await fetchProdProxyOnce(firstUrl);
      if (prodProxyRes && (prodProxyRes.ok || prodProxyRes.status === 206)) {
        const ct = prodProxyRes.headers.get('content-type') || '';
        if (!ct.includes('text/html') && !ct.includes('application/json')) {
          const firstBuf = await prodProxyRes.arrayBuffer();
          if (hasPackRange) {
            if (prodProxyRes.status === 206 || prodProxyRes.headers.get('content-range')) {
              return new Blob([firstBuf], { type: resolvedMime });
            }
            return slicePackBuffer(firstBuf);
          }
          const totalHeader = parseInt(prodProxyRes.headers.get('x-total-length') || '0', 10);
          if (prodProxyRes.status === 206 && totalHeader > firstBuf.byteLength) {
            const SLICE_SIZE = Math.floor(4.0 * 1024 * 1024);
            const remainingRanges = [];
            for (let offset = firstBuf.byteLength; offset < totalHeader; offset += SLICE_SIZE) {
              remainingRanges.push({
                start: offset,
                end: Math.min(totalHeader - 1, offset + SLICE_SIZE - 1)
              });
            }
            const sliceBuffers = new Array(remainingRanges.length);
            await runConcurrentPool(remainingRanges.length, 6, async (idx) => {
              const r = remainingRanges[idx];
              const sliceRes = await fetchProdProxyOnce(
                `/api/telegram-file?fileId=${encodeURIComponent(fileId)}&name=${encodeURIComponent(fileName)}&start=${r.start}&end=${r.end}`
              );
              if (!sliceRes || (!sliceRes.ok && sliceRes.status !== 206)) {
                throw new Error(`HTTP ${sliceRes?.status || 0} on range slice`);
              }
              sliceBuffers[idx] = await sliceRes.arrayBuffer();
            });
            return new Blob([firstBuf, ...sliceBuffers], { type: resolvedMime });
          }
          if (firstBuf.byteLength > 0) {
            return new Blob([firstBuf], { type: resolvedMime });
          }
        } else {
          prodFileEndpointAvailable = false;
        }
      } else if (prodProxyRes && (prodProxyRes.status === 404 || prodProxyRes.status === 405)) {
        prodFileEndpointAvailable = false;
      }
    } catch {
      // Transient network errors should not permanently disable the production proxy endpoint
    }
  }

  // 2. Try Local Node Cloud Bridge (CORS-enabled + RAM cached)
  try {
    const bridgeRes = await fetch(
      `http://127.0.0.1:8080/api/telegram-file?fileId=${encodeURIComponent(fileId)}&name=${encodeURIComponent(fileName)}`
    );
    if (bridgeRes.ok) {
      const buf = await bridgeRes.arrayBuffer();
      if (buf.byteLength > 0) {
        return slicePackBuffer(buf);
      }
    }
  } catch {}

  // 3. Resolve file_path from Telegram getFile API (cached 30m per fileId)
  const filePath = await resolveTelegramFilePath(botToken, fileId);

  // 4. Try Vite local proxy (/tg-file/bot...) to avoid browser CORS block on api.telegram.org/file
  try {
    const proxyRes = await fetch(`/tg-file/bot${botToken}/${filePath}`);
    if (proxyRes.ok) {
      const contentType = proxyRes.headers.get('content-type') || '';
      if (!contentType.includes('text/html')) {
        const buf = await proxyRes.arrayBuffer();
        return slicePackBuffer(buf);
      }
    }
  } catch {}

  // 5. Direct CDN fallback
  const directRes = await fetch(`https://api.telegram.org/file/bot${botToken}/${filePath}`);
  if (!directRes.ok) throw new Error(`HTTP error ${directRes.status} downloading file.`);
  const buf = await directRes.arrayBuffer();
  return slicePackBuffer(buf);
};

/**
 * Retrieves the direct download URL for a file from Telegram CDN
 */
export const getTelegramDownloadUrl = async (fileId) => {
  const config = getTelegramConfig();
  const { botToken } = config;

  try {
    const filePath = await resolveTelegramFilePath(botToken, fileId);
    if (filePath) {
      return `https://api.telegram.org/file/bot${botToken}/${filePath}`;
    }
  } catch (err) {
    console.warn('Failed to retrieve Telegram file path:', err);
  }
  return null;
};

/**
 * Downloads and reassembles a file (single or multi-part) back into an accurately-typed Blob
 */
export const downloadTelegramFileBlob = async (fileRecord) => {
  const resolvedMime = inferMimeType(fileRecord.name, fileRecord.type);

  // Single-part (or packed binary range) download
  const packRange =
    Number.isFinite(fileRecord.packOffset) && Number.isFinite(fileRecord.packLength)
      ? { offset: fileRecord.packOffset, length: fileRecord.packLength }
      : null;
  if (!fileRecord.isChunked && fileRecord.telegramFileId) {
    return await fetchTelegramBinaryBlob(fileRecord.telegramFileId, fileRecord.name, resolvedMime, packRange);
  }

  // Multi-part reassembly with concurrent worker pool (8 concurrent streams for maximum speed)
  if (fileRecord.parts && fileRecord.parts.length > 0) {
    const sortedParts = [...fileRecord.parts].sort((a, b) => a.partIndex - b.partIndex);
    const chunkBlobs = new Array(sortedParts.length);

    await runConcurrentPool(sortedParts.length, 8, async (idx) => {
      const part = sortedParts[idx];
      chunkBlobs[idx] = await fetchTelegramBinaryBlob(part.fileId, '', 'application/octet-stream');
    });

    return new Blob(chunkBlobs, { type: resolvedMime });
  }

  throw new Error('No Cloud Vault file identifier found on this record.');
};
