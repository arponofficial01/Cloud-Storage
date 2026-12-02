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
const tgFilePathCache = new Map(); // fileId -> { filePath, expiresAt }
const TG_PATH_TTL_MS = 30 * 60 * 1000;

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

async function uploadSliceViaProxy(sliceBlob, sliceName, caption, maxRetries = 3) {
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-File-Name': encodeURIComponent(sliceName),
    'X-Caption': encodeURIComponent(caption || '')
  };

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    let waitMs = (attempt + 1) * 1500;

    // 1. Production Vercel serverless proxy (skipped on retries once proven unavailable on host)
    if (prodUploadEndpointAvailable) {
      try {
        const res = await fetch('/api/telegram-upload', {
          method: 'POST',
          headers,
          body: sliceBlob,
          signal: AbortSignal.timeout(60000)
        });
        if (res.ok) {
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            const data = await res.json();
            if (data?.ok && data?.fileId) return data;
          } else {
            prodUploadEndpointAvailable = false;
          }
        } else if (res.status === 429) {
          const errJson = await res.json().catch(() => ({}));
          waitMs = (errJson.retryAfter || (attempt + 1) * 3) * 1000;
        } else if (res.status === 404 || res.status === 405) {
          prodUploadEndpointAvailable = false;
        }
      } catch {
        // Transient network/timeout errors should not permanently disable prod proxy
      }
    }

    // 2. Local Cloud Drive Bridge upload proxy fallback
    try {
      const res = await fetch('http://127.0.0.1:8080/api/telegram-upload', {
        method: 'POST',
        headers,
        body: sliceBlob,
        signal: AbortSignal.timeout(60000)
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.ok && data?.fileId) return data;
      } else if (res.status === 429) {
        const errJson = await res.json().catch(() => ({}));
        waitMs = (errJson.retryAfter || (attempt + 1) * 3) * 1000;
      }
    } catch {}

    if (attempt < maxRetries - 1) {
      await new Promise(r => setTimeout(r, waitMs));
    }
  }

  return null;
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
 * - Uses secure server-side proxy (/api/telegram-upload -> 3.5 MB chunks, 4 concurrent workers) when no client token is needed.
 * - Uses direct Bot API upload (19 MB chunks, 4 concurrent workers) when credentials are available.
 */
export const uploadFileToTelegram = async (fileName, fileOrBlob, onProgress = null) => {
  const config = getTelegramConfig();
  const { botToken, chatId } = config;
  const hasDirectCreds = Boolean(botToken && chatId);

  const fileSize = fileOrBlob.size;
  const PROXY_CHUNK_SIZE = 3.5 * 1024 * 1024;
  const DIRECT_CHUNK_SIZE = 19 * 1024 * 1024;

  // Prefer proxy whenever file <= 3.5 MB OR no client botToken is exposed
  if (fileSize <= PROXY_CHUNK_SIZE || !hasDirectCreds) {
    const totalChunks = Math.max(1, Math.ceil(fileSize / PROXY_CHUNK_SIZE));
    if (totalChunks === 1) {
      const caption = `StorageBank Cloud Vault\nFile: ${fileName}\nSize: ${(fileSize / (1024 * 1024)).toFixed(2)} MB`;
      const proxied = await uploadSliceViaProxy(fileOrBlob, fileName, caption);
      if (proxied?.fileId) {
        return {
          fileId: proxied.fileId,
          fileUniqueId: proxied.fileUniqueId || null,
          messageId: proxied.messageId,
          storageProvider: 'telegram',
          size: fileSize,
          isChunked: false
        };
      }
      if (!hasDirectCreds) {
        throw new Error('Cloud storage proxy unavailable.');
      }
    } else if (!hasDirectCreds) {
      const parts = new Array(totalChunks);
      let completedCount = 0;
      await runConcurrentPool(totalChunks, 6, async (i) => {
        const start = i * PROXY_CHUNK_SIZE;
        const end = Math.min(fileSize, start + PROXY_CHUNK_SIZE);
        const chunkBlob = fileOrBlob.slice(start, end);
        const partName = `${fileName}.part_${String(i + 1).padStart(3, '0')}_of_${String(totalChunks).padStart(3, '0')}`;
        const caption = `StorageBank Multi-Part (${i + 1}/${totalChunks}): ${fileName}`;
        const proxied = await uploadSliceViaProxy(chunkBlob, partName, caption);
        if (!proxied?.fileId) {
          throw new Error(`Failed to upload chunk ${i + 1} of ${totalChunks} via cloud proxy.`);
        }
        parts[i] = {
          partIndex: i,
          fileId: proxied.fileId,
          messageId: proxied.messageId,
          size: end - start
        };
        completedCount++;
        if (onProgress) {
          onProgress({ percentage: Math.round((completedCount / totalChunks) * 100), chunk: completedCount, totalChunks });
        }
      });
      return {
        fileId: parts[0].fileId,
        parts,
        storageProvider: 'telegram',
        size: fileSize,
        isChunked: true
      };
    }
  }

  // Direct Bot API fallback (when local/user credentials are configured and file exceeds 3.5 MB)
  if (fileSize <= DIRECT_CHUNK_SIZE) {
    const formData = new FormData();
    formData.append('chat_id', chatId);
    formData.append('document', fileOrBlob, fileName);
    formData.append('caption', `📦 StorageBank Cloud Vault\n📄 File: ${fileName}\n⚖️ Size: ${(fileSize / (1024 * 1024)).toFixed(2)} MB\n⏰ ${new Date().toLocaleString()}`);

    const res = await fetchWithRetry(`https://api.telegram.org/bot${botToken}/sendDocument`, {
      method: 'POST',
      body: formData
    });

    const data = await res.json();
    if (!data.ok) {
      throw new Error(data.description || 'Failed to upload to Cloud Vault');
    }

    const doc = data.result.document || data.result.video || data.result.audio || data.result;
    return {
      fileId: doc.file_id,
      fileUniqueId: doc.file_unique_id,
      messageId: data.result.message_id,
      storageProvider: 'telegram',
      size: fileSize,
      isChunked: false
    };
  } else {
    // Parallel Multi-Part Slicing Engine (4 concurrent 19 MB chunk uploads)
    const totalChunks = Math.ceil(fileSize / DIRECT_CHUNK_SIZE);
    const parts = new Array(totalChunks);
    let completedCount = 0;

    await runConcurrentPool(totalChunks, 6, async (i) => {
      const start = i * DIRECT_CHUNK_SIZE;
      const end = Math.min(fileSize, start + DIRECT_CHUNK_SIZE);
      const chunkBlob = fileOrBlob.slice(start, end);
      const partName = `${fileName}.part_${String(i + 1).padStart(3, '0')}_of_${String(totalChunks).padStart(3, '0')}`;

      const formData = new FormData();
      formData.append('chat_id', chatId);
      formData.append('document', chunkBlob, partName);
      formData.append('caption', `📦 StorageBank Multi-Part (${i + 1}/${totalChunks})\n📄 Original: ${fileName}\n🧩 Slice: ${(chunkBlob.size / (1024 * 1024)).toFixed(2)} MB`);

      const res = await fetchWithRetry(`https://api.telegram.org/bot${botToken}/sendDocument`, {
        method: 'POST',
        body: formData
      });

      const data = await res.json();
      if (!data.ok) {
        throw new Error(`Failed to upload chunk ${i + 1} of ${totalChunks}: ${data.description}`);
      }

      const doc = data.result.document || data.result;
      parts[i] = {
        partIndex: i,
        fileId: doc.file_id,
        messageId: data.result.message_id,
        size: end - start
      };
      completedCount++;

      if (onProgress) {
        onProgress({
          percentage: Math.round((completedCount / totalChunks) * 100),
          chunk: completedCount,
          totalChunks
        });
      }
    });

    return {
      fileId: parts[0].fileId,
      parts,
      storageProvider: 'telegram',
      size: fileSize,
      isChunked: true
    };
  }
};

import { inferMimeType } from './dbService';

/**
 * Fetches binary file bytes from Telegram Cloud using:
 * 1) Local Bridge Proxy (http://127.0.0.1:8080/api/telegram-file) — bypasses browser CORS
 * 2) Vite Dev Proxy (/tg-file/bot...) — bypasses browser CORS
 * 3) Direct Telegram CDN URL fallback
 */
const fetchTelegramBinaryBlob = async (fileId, fileName = '', mimeType = '') => {
  const config = getTelegramConfig();
  const { botToken } = config;
  const resolvedMime = inferMimeType(fileName, mimeType);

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
      const firstUrl = `/api/telegram-file?fileId=${encodeURIComponent(fileId)}&name=${encodeURIComponent(fileName)}&allowChunked=1`;
      const prodProxyRes = await fetchProdProxyOnce(firstUrl);
      if (prodProxyRes && (prodProxyRes.ok || prodProxyRes.status === 206)) {
        const ct = prodProxyRes.headers.get('content-type') || '';
        if (!ct.includes('text/html') && !ct.includes('application/json')) {
          const firstBuf = await prodProxyRes.arrayBuffer();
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
        return new Blob([buf], { type: resolvedMime });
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
        return new Blob([buf], { type: resolvedMime });
      }
    }
  } catch {}

  // 5. Direct CDN fallback
  const directRes = await fetch(`https://api.telegram.org/file/bot${botToken}/${filePath}`);
  if (!directRes.ok) throw new Error(`HTTP error ${directRes.status} downloading file.`);
  const buf = await directRes.arrayBuffer();
  return new Blob([buf], { type: resolvedMime });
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

  // Single-part download
  if (!fileRecord.isChunked && fileRecord.telegramFileId) {
    return await fetchTelegramBinaryBlob(fileRecord.telegramFileId, fileRecord.name, resolvedMime);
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
