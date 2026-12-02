// Persistent L1 (in-memory ObjectURL) + L2 (Cache Storage) Thumbnail Engine
// Prevents card blanking across tab switches and avoids decoding multi-MB 12MP images in grid views.

const THUMB_CACHE_NAME = 'storagebank-thumbs-v1';
const THUMB_URL_PREFIX = 'https://storagebank.local/__thumb__/';
const MAX_L1_THUMBS = 1000;
const MAX_THUMB_DECODES = 4;

const l1ThumbUrls = new Map(); // cacheKey -> blobUrl (never revoked on card unmount)
const inFlightThumbGen = new Map(); // cacheKey -> Promise<string | null>
const thumbDecodeQueue = [];
let activeThumbDecodes = 0;

function enqueueThumbDecode(taskFn) {
  return new Promise((resolve, reject) => {
    thumbDecodeQueue.push({ taskFn, resolve, reject });
    const pump = () => {
      while (activeThumbDecodes < MAX_THUMB_DECODES && thumbDecodeQueue.length > 0) {
        const next = thumbDecodeQueue.shift();
        activeThumbDecodes++;
        Promise.resolve()
          .then(next.taskFn)
          .then(next.resolve, next.reject)
          .finally(() => {
            activeThumbDecodes = Math.max(0, activeThumbDecodes - 1);
            setTimeout(pump, 0);
          });
      }
    };
    pump();
  });
}

export function getThumbCacheKey(file) {
  if (!file || !file.id) return '';
  return `${file.id}:${file.size || 0}:${file.telegramFileId || file.updatedAt || ''}`;
}

function setL1ThumbUrl(key, url) {
  if (!key || !url) return url;
  if (l1ThumbUrls.has(key)) {
    const existing = l1ThumbUrls.get(key);
    if (existing !== url && existing.startsWith('blob:')) {
      try { URL.revokeObjectURL(existing); } catch {}
    }
    l1ThumbUrls.delete(key);
  }
  while (l1ThumbUrls.size >= MAX_L1_THUMBS) {
    const oldestKey = l1ThumbUrls.keys().next().value;
    const oldestUrl = l1ThumbUrls.get(oldestKey);
    l1ThumbUrls.delete(oldestKey);
    if (oldestUrl && oldestUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(oldestUrl); } catch {}
    }
  }
  l1ThumbUrls.set(key, url);
  return url;
}

export function getCachedThumbUrlSync(file) {
  const key = getThumbCacheKey(file);
  if (!key) return null;
  const url = l1ThumbUrls.get(key);
  if (!url) return null;
  // Touch LRU order
  l1ThumbUrls.delete(key);
  l1ThumbUrls.set(key, url);
  return url;
}

async function openThumbCacheStorage() {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(THUMB_CACHE_NAME);
  } catch {
    return null;
  }
}

export async function getCachedThumbUrlAsync(file) {
  const syncHit = getCachedThumbUrlSync(file);
  if (syncHit) return syncHit;

  const key = getThumbCacheKey(file);
  if (!key) return null;

  try {
    const store = await openThumbCacheStorage();
    if (!store) return null;
    const reqUrl = `${THUMB_URL_PREFIX}${encodeURIComponent(key)}`;
    const match = await store.match(reqUrl);
    if (!match) return null;
    const thumbBlob = await match.blob();
    if (!thumbBlob || thumbBlob.size === 0) return null;
    const blobUrl = URL.createObjectURL(thumbBlob);
    return setL1ThumbUrl(key, blobUrl);
  } catch {
    return null;
  }
}

async function putThumbInL2Cache(key, thumbBlob) {
  if (!key || !(thumbBlob instanceof Blob) || thumbBlob.size === 0) return;
  try {
    const store = await openThumbCacheStorage();
    if (!store) return;
    const reqUrl = `${THUMB_URL_PREFIX}${encodeURIComponent(key)}`;
    await store.put(
      reqUrl,
      new Response(thumbBlob, {
        headers: {
          'Content-Type': thumbBlob.type || 'image/webp',
          'Cache-Control': 'max-age=31536000'
        }
      })
    );
  } catch {}
}

function computeScaledDimensions(srcW, srcH, maxDim) {
  if (!srcW || !srcH) return { width: maxDim, height: maxDim };
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale))
  };
}

async function encodeCanvasToBlob(canvas, targetW, targetH, drawSource) {
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';
  ctx.drawImage(drawSource, 0, 0, targetW, targetH);

  if (typeof canvas.convertToBlob === 'function') {
    try {
      const webp = await canvas.convertToBlob({ type: 'image/webp', quality: 0.78 });
      if (webp && webp.size > 0) return webp;
    } catch {}
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  }

  return await new Promise((resolve) => {
    canvas.toBlob(
      (b) => {
        if (b && b.size > 0) return resolve(b);
        canvas.toBlob((jpg) => resolve(jpg || null), 'image/jpeg', 0.8);
      },
      'image/webp',
      0.78
    );
  });
}

async function createScaledImageThumbBlob(rawBlob, maxDim = 380) {
  if (typeof createImageBitmap !== 'function') return rawBlob;
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(rawBlob);
    const { width, height } = computeScaledDimensions(bitmap.width, bitmap.height, maxDim);
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
    const thumbBlob = await encodeCanvasToBlob(canvas, width, height, bitmap);
    return thumbBlob && thumbBlob.size > 0 ? thumbBlob : rawBlob;
  } catch {
    return rawBlob;
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      try { bitmap.close(); } catch {}
    }
  }
}

async function createVideoPosterThumbBlob(rawBlob, maxDim = 380) {
  if (typeof document === 'undefined') return null;
  return await new Promise((resolve) => {
    const video = document.createElement('video');
    const srcUrl = URL.createObjectURL(rawBlob);
    let settled = false;

    const cleanup = () => {
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {}
      try { URL.revokeObjectURL(srcUrl); } catch {}
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => finish(null), 4000);

    const captureFrame = async () => {
      try {
        const vw = video.videoWidth || 380;
        const vh = video.videoHeight || 240;
        const { width, height } = computeScaledDimensions(vw, vh, maxDim);
        const canvas = typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(width, height)
          : Object.assign(document.createElement('canvas'), { width, height });
        const thumbBlob = await encodeCanvasToBlob(canvas, width, height, video);
        finish(thumbBlob);
      } catch {
        finish(null);
      }
    };

    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';

    video.onloadedmetadata = () => {
      const targetTime = Number.isFinite(video.duration) && video.duration > 0
        ? Math.min(0.15, video.duration * 0.1)
        : 0;
      if (targetTime > 0.01) {
        video.onseeked = () => captureFrame();
        try {
          video.currentTime = targetTime;
        } catch {
          captureFrame();
        }
      }
    };
    video.onloadeddata = () => {
      if (!video.onseeked) captureFrame();
    };
    video.onerror = () => finish(null);
    video.src = srcUrl;
  });
}

export async function generateAndCacheThumb(file, rawBlob, maxDim = 380) {
  if (!file || !(rawBlob instanceof Blob) || rawBlob.size === 0) return null;
  const syncHit = getCachedThumbUrlSync(file);
  if (syncHit) return syncHit;

  const key = getThumbCacheKey(file);
  if (!key) return null;

  if (inFlightThumbGen.has(key)) {
    return await inFlightThumbGen.get(key);
  }

  const job = (async () => {
    const l2Hit = await getCachedThumbUrlAsync(file);
    if (l2Hit) return l2Hit;

    const mime = String(rawBlob.type || file.type || '').toLowerCase();
    const ext = (file.name?.split('.').pop() || '').toLowerCase();
    const isVectorOrSmallGif =
      (mime === 'image/svg+xml' || ext === 'svg' || mime === 'image/gif' || ext === 'gif') &&
      rawBlob.size <= 512 * 1024;

    let thumbBlob = null;
    if (isVectorOrSmallGif) {
      thumbBlob = rawBlob;
    } else if (file.category === 'video' || mime.startsWith('video/')) {
      thumbBlob = await enqueueThumbDecode(() => createVideoPosterThumbBlob(rawBlob, maxDim));
    } else {
      thumbBlob = await enqueueThumbDecode(() => createScaledImageThumbBlob(rawBlob, maxDim));
    }

    if (!(thumbBlob instanceof Blob) || thumbBlob.size === 0) {
      return null;
    }

    await putThumbInL2Cache(key, thumbBlob);
    const thumbUrl = URL.createObjectURL(thumbBlob);
    return setL1ThumbUrl(key, thumbUrl);
  })().finally(() => {
    inFlightThumbGen.delete(key);
  });

  inFlightThumbGen.set(key, job);
  return await job;
}

export async function clearThumbCacheForFile(file) {
  const key = getThumbCacheKey(file);
  if (!key) return;
  const existing = l1ThumbUrls.get(key);
  if (existing) {
    l1ThumbUrls.delete(key);
    if (existing.startsWith('blob:')) {
      try { URL.revokeObjectURL(existing); } catch {}
    }
  }
  try {
    const store = await openThumbCacheStorage();
    if (store) {
      await store.delete(`${THUMB_URL_PREFIX}${encodeURIComponent(key)}`);
    }
  } catch {}
}
