// Vercel Serverless Function: Binary Cloud Upload Proxy
// Keeps Telegram Bot Token & Chat ID strictly server-side (supports chunks up to ~4 MB cleanly).

export const config = {
  api: {
    bodyParser: false
  }
};

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-File-Name, X-Caption');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });

  const botToken = process.env.TELEGRAM_BOT_TOKEN || process.env.VITE_TELEGRAM_BOT_TOKEN || '';
  const chatId = process.env.TELEGRAM_CHAT_ID || process.env.VITE_TELEGRAM_CHAT_ID || '';

  if (!botToken || !chatId) {
    return res.status(503).json({ ok: false, error: 'Server Telegram storage credentials not configured' });
  }

  try {
    const buffer = await readRawBody(req);
    const rawName = req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : 'vault_file.bin';
    const caption = req.headers['x-caption']
      ? decodeURIComponent(String(req.headers['x-caption']))
      : `StorageBank Cloud Vault\nFile: ${rawName}`;

    const maxRetries = 3;
    let lastError = 'Upload failed';

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const formData = new FormData();
      formData.append('chat_id', chatId);
      formData.append('caption', caption);
      formData.append('document', new Blob([buffer], { type: 'application/octet-stream' }), rawName);

      const upstream = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
        method: 'POST',
        body: formData
      });
      const json = await upstream.json().catch(() => ({}));

      if (upstream.status === 429) {
        const waitSec = json?.parameters?.retry_after || (attempt + 1) * 2;
        if (waitSec <= 2 && attempt < 1) {
          await new Promise(r => setTimeout(r, waitSec * 1000));
          continue;
        }
        return res.status(429).json({
          ok: false,
          retryAfter: waitSec,
          error: json?.description || `Telegram rate limit; retry after ${waitSec}s`
        });
      }

      if (!upstream.ok || !json.ok) {
        lastError = json?.description || `Upstream HTTP ${upstream.status}`;
        if (attempt < maxRetries && upstream.status >= 500) {
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }
        return res.status(upstream.status || 502).json({ ok: false, error: lastError });
      }

      const msg = json.result;
      const doc = msg.document || msg.video || msg.audio || msg;
      return res.status(200).json({
        ok: true,
        fileId: doc.file_id,
        fileUniqueId: doc.file_unique_id || null,
        messageId: msg.message_id
      });
    }

    return res.status(502).json({ ok: false, error: lastError });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Proxy upload error' });
  }
}
