// Vercel Serverless Function: CORS-Free Telegram Cloud Binary Stream Proxy
// Endpoint: /api/telegram-file?fileId=<telegram_file_id>&name=<filename>[&start=0&end=3999999]

const tgFilePathCache = new Map(); // fileId -> { filePath, expiresAt }
const TG_PATH_TTL_MS = 30 * 60 * 1000;

async function fetchSingleTelegramBuffer(botToken, singleFileId, directPath = null) {
  let resolvedPath = directPath;
  if (!resolvedPath) {
    const cached = tgFilePathCache.get(singleFileId);
    if (cached && cached.expiresAt > Date.now()) {
      resolvedPath = cached.filePath;
    } else {
      const metaRes = await fetch(
        `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(singleFileId)}`
      );
      const metaJson = await metaRes.json();
      if (!metaJson.ok || !metaJson.result?.file_path) {
        const err = new Error('Could not resolve Telegram file_path');
        err.statusCode = 404;
        throw err;
      }
      resolvedPath = metaJson.result.file_path;
      tgFilePathCache.set(singleFileId, { filePath: resolvedPath, expiresAt: Date.now() + TG_PATH_TTL_MS });
      if (tgFilePathCache.size > 2000) {
        tgFilePathCache.delete(tgFilePathCache.keys().next().value);
      }
    }
  }

  const fileRes = await fetch(`https://api.telegram.org/file/bot${botToken}/${resolvedPath}`);
  if (!fileRes.ok) {
    const err = new Error(`Upstream HTTP ${fileRes.status}`);
    err.statusCode = fileRes.status;
    throw err;
  }
  return Buffer.from(await fileRes.arrayBuffer());
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, X-Chunked-Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, X-Total-Length, Accept-Ranges');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const { fileId, fileIds, filePath: directPath, start: qStart, end: qEnd, allowChunked, thumb, w, download: qDownload, name: qName } = req.query || {};
  const isAttachment = qDownload === '1' || qDownload === 'true';
  const safeDownloadName = qName
    ? String(qName).replace(/[<>:"/\\|?*\r\n]/g, '_').replace(/[. ]+$/, '').slice(0, 180) || 'download'
    : 'download';
  const botToken = process.env.TELEGRAM_BOT_TOKEN || process.env.VITE_TELEGRAM_BOT_TOKEN || '';

  if (!botToken) {
    return res.status(503).json({ error: 'Server Telegram storage credentials not configured' });
  }

  const partIds = typeof fileIds === 'string' && fileIds.trim()
    ? fileIds.split(',').map(s => s.trim()).filter(Boolean).slice(0, 8)
    : null;

  if (!fileId && !directPath && (!partIds || partIds.length === 0)) {
    return res.status(400).json({ error: 'Missing fileId, fileIds, or filePath query parameter' });
  }

  try {
    let buffer;
    if (partIds && partIds.length > 0) {
      const partBuffers = await Promise.all(partIds.map(id => fetchSingleTelegramBuffer(botToken, id)));
      buffer = Buffer.concat(partBuffers);
    } else {
      buffer = await fetchSingleTelegramBuffer(botToken, fileId, directPath);
    }

    if ((thumb === '1' || thumb === 'true') && (qStart !== undefined || qEnd !== undefined)) {
      const s = Math.max(0, parseInt(qStart, 10) || 0);
      const e = qEnd !== undefined ? Math.min(buffer.length - 1, parseInt(qEnd, 10)) : buffer.length - 1;
      if (Number.isFinite(e) && e >= s && s < buffer.length) {
        buffer = buffer.subarray(s, e + 1);
      }
    }

    if (thumb === '1' || thumb === 'true') {
      try {
        const targetW = Math.min(800, Math.max(120, parseInt(w, 10) || 380));
        const sharpMod = await import('sharp');
        const sharp = sharpMod.default || sharpMod;
        const thumbBuf = await sharp(buffer, { failOn: 'none' })
          .rotate()
          .resize({ width: targetW, height: targetW, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 76 })
          .toBuffer();
        res.setHeader('Content-Type', 'image/webp');
        res.setHeader('Content-Length', thumbBuf.length);
        res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
        res.setHeader('CDN-Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('Vercel-CDN-Cache-Control', 'public, max-age=31536000, immutable');
        if (req.method === 'HEAD') return res.status(200).end();
        return res.status(200).send(thumbBuf);
      } catch (thumbErr) {
        return res.status(415).json({ error: thumbErr?.message || 'Thumbnail transcode unsupported' });
      }
    }

    const totalLength = buffer.length;
    const SAFE_SERVERLESS_SLICE = 4.0 * 1024 * 1024;

    const rangeHeader = req.headers?.range;
    const hasExplicitRange = Boolean(rangeHeader || qStart !== undefined || qEnd !== undefined);

    if (hasExplicitRange || (allowChunked && totalLength > SAFE_SERVERLESS_SLICE)) {
      let start = 0;
      let end = Math.min(totalLength - 1, Math.floor(SAFE_SERVERLESS_SLICE) - 1);

      if (qStart !== undefined) {
        start = Math.max(0, parseInt(qStart, 10) || 0);
        const parsedEnd = qEnd !== undefined ? parseInt(qEnd, 10) : start + Math.floor(SAFE_SERVERLESS_SLICE) - 1;
        end = Math.min(totalLength - 1, Math.min(parsedEnd, start + Math.floor(SAFE_SERVERLESS_SLICE) - 1));
      } else if (rangeHeader) {
        const m = String(rangeHeader).match(/bytes=(\d*)-(\d*)/i);
        if (m) {
          start = m[1] ? parseInt(m[1], 10) : 0;
          const requestedEnd = m[2] ? parseInt(m[2], 10) : start + Math.floor(SAFE_SERVERLESS_SLICE) - 1;
          end = Math.min(totalLength - 1, Math.min(requestedEnd, start + Math.floor(SAFE_SERVERLESS_SLICE) - 1));
        }
      }

      if (totalLength === 0) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', 0);
        res.setHeader('X-Total-Length', 0);
        return res.status(200).send(Buffer.alloc(0));
      }

      if (start >= totalLength || start > end) {
        res.setHeader('Content-Range', `bytes */${totalLength}`);
        res.setHeader('X-Total-Length', totalLength);
        return res.status(416).end();
      }

      const slice = buffer.subarray(start, end + 1);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalLength}`);
      res.setHeader('Content-Length', slice.length);
      res.setHeader('X-Total-Length', totalLength);
      if (isAttachment && qName) {
        const asciiName = safeDownloadName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
        res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeDownloadName)}`);
      }
      res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
      res.setHeader('CDN-Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Vercel-CDN-Cache-Control', 'public, max-age=31536000, immutable');
      if (req.method === 'HEAD') return res.status(206).end();
      return res.status(206).send(slice);
    }

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', totalLength);
    res.setHeader('X-Total-Length', totalLength);
    if (isAttachment && qName) {
      const asciiName = safeDownloadName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
      res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeDownloadName)}`);
    }
    res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
    res.setHeader('CDN-Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Vercel-CDN-Cache-Control', 'public, max-age=31536000, immutable');
    if (req.method === 'HEAD') return res.status(200).end();
    return res.status(200).send(buffer);
  } catch (err) {
    return res.status(err?.statusCode || 500).json({ error: err?.message || 'Proxy error' });
  }
}
