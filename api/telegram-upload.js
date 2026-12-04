// Vercel Serverless Function: Binary Cloud Upload Proxy
// Supports multi-channel round-robin sharding (TELEGRAM_CHAT_IDS) + instant 429 failover.

export const config = {
  api: {
    bodyParser: false
  }
};

const channelCooldownUntil = new Map();
let shardCursor = 0;

function resolveChatPool() {
  const rawList = [
    process.env.TELEGRAM_CHAT_IDS || '',
    process.env.VITE_TELEGRAM_CHAT_IDS || '',
    process.env.TELEGRAM_CHAT_ID || '',
    process.env.VITE_TELEGRAM_CHAT_ID || ''
  ].join(',');

  const seen = new Set();
  const chats = [];
  for (const token of rawList.split(/[\s,;]+/)) {
    const cleaned = token.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    chats.push(cleaned);
  }
  return chats;
}

function estimateMaxPerMinute(chatPool) {
  if (!chatPool || chatPool.length === 0) return 18;
  let total = 0;
  for (const cid of chatPool) {
    // Private bot DMs (positive numeric IDs) allow ~60 msg/min vs ~20 msg/min in groups/channels
    total += /^\d+$/.test(cid) ? 55 : 18;
  }
  return Math.max(18, total);
}

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-File-Name, X-Caption');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const botToken = process.env.TELEGRAM_BOT_TOKEN || process.env.VITE_TELEGRAM_BOT_TOKEN || '';
  const chatPool = resolveChatPool();
  const channelCount = chatPool.length;
  const maxPerMinute = estimateMaxPerMinute(chatPool);

  if (req.method === 'GET' || (req.method === 'POST' && new URL(req.url || '/api/telegram-upload', 'https://localhost').searchParams.get('mode') === 'direct')) {
    res.setHeader('Cache-Control', 'no-store');
    const urlObj = new URL(req.url || '/api/telegram-upload', 'https://localhost');
    if (urlObj.searchParams.get('mode') === 'direct') {
      const authHeader = String(req.headers.authorization || '');
      let bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!bearer && req.method === 'POST') {
        try {
          const rawBuf = await readRawBody(req);
          const parsed = rawBuf.length > 0 ? JSON.parse(rawBuf.toString('utf8')) : null;
          if (parsed?.accessToken) bearer = String(parsed.accessToken).trim();
        } catch { }
      }
      if (!bearer) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
      const sbUrl = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || 'https://nshouyvazixvyvxdbvwc.supabase.co').replace(/\/+$/, '');
      const sbKey = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';
      try {
        const userRes = await fetch(`${sbUrl}/auth/v1/user`, {
          headers: {
            Authorization: `Bearer ${bearer}`,
            ...(sbKey ? { apikey: sbKey } : {})
          },
          signal: AbortSignal.timeout(8000)
        });
        if (!userRes.ok) {
          return res.status(401).json({ ok: false, error: 'Invalid session' });
        }
        const userJson = await userRes.json().catch(() => null);
        if (!userJson?.id) {
          return res.status(401).json({ ok: false, error: 'Invalid user' });
        }
      } catch {
        return res.status(502).json({ ok: false, error: 'Auth verification failed' });
      }
      if (!botToken || channelCount === 0) {
        return res.status(503).json({ ok: false, error: 'Server Telegram storage credentials not configured' });
      }
      return res.status(200).json({
        ok: true,
        botToken,
        chatIds: chatPool,
        channelCount,
        maxPerMinute
      });
    }
    return res.status(200).json({
      ok: Boolean(botToken && channelCount > 0),
      channelCount,
      maxPerMinute
    });
  }

  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });

  if (!botToken || channelCount === 0) {
    return res.status(503).json({ ok: false, error: 'Server Telegram storage credentials not configured' });
  }

  try {
    const buffer = await readRawBody(req);
    const rawName = req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : 'vault_file.bin';
    const caption = req.headers['x-caption']
      ? decodeURIComponent(String(req.headers['x-caption']))
      : `StorageBank Cloud Vault\nFile: ${rawName}`;

    const startIdx = shardCursor % channelCount;
    shardCursor = (shardCursor + 1) % 1000000;

    const now = Date.now();
    const orderedChats = [];
    for (let i = 0; i < channelCount; i++) {
      orderedChats.push(chatPool[(startIdx + i) % channelCount]);
    }
    const readyChats = orderedChats.filter(cid => now >= (channelCooldownUntil.get(cid) || 0));

    if (readyChats.length === 0) {
      let shortestWaitSec = 5;
      for (const cid of orderedChats) {
        const remSec = Math.max(1, Math.ceil(((channelCooldownUntil.get(cid) || now) - now) / 1000));
        if (remSec < shortestWaitSec || orderedChats[0] === cid) {
          shortestWaitSec = remSec;
        }
      }
      return res.status(429).json({
        ok: false,
        retryAfter: shortestWaitSec,
        channelCount,
        maxPerMinute,
        error: `All ${channelCount} storage channel(s) cooling down; retry after ${shortestWaitSec}s`
      });
    }

    let lastError = 'Upload failed';
    let minRetryAfter = 0;

    for (const chatId of readyChats) {
      for (let attempt = 0; attempt < 2; attempt++) {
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
          const waitSec = Math.max(1, Number(json?.parameters?.retry_after) || 5);
          channelCooldownUntil.set(chatId, Date.now() + (waitSec + 1) * 1000);
          if (!minRetryAfter || waitSec < minRetryAfter) minRetryAfter = waitSec;
          lastError = json?.description || `Telegram rate limit; retry after ${waitSec}s`;
          break; // Immediately fail over to the next healthy channel in readyChats
        }

        if (!upstream.ok || !json.ok) {
          lastError = json?.description || `Upstream HTTP ${upstream.status}`;
          if (attempt === 0 && upstream.status >= 500) {
            await new Promise(r => setTimeout(r, 800));
            continue;
          }
          // Non-rate-limit 4xx (e.g. bot not admin in one channel): try next channel if available
          break;
        }

        const msg = json.result;
        const doc = msg.document || msg.video || msg.audio || msg;
        return res.status(200).json({
          ok: true,
          fileId: doc.file_id,
          fileUniqueId: doc.file_unique_id || null,
          messageId: msg.message_id,
          channelCount,
          maxPerMinute
        });
      }
    }

    if (minRetryAfter > 0) {
      return res.status(429).json({
        ok: false,
        retryAfter: minRetryAfter,
        channelCount,
        maxPerMinute,
        error: lastError
      });
    }

    return res.status(502).json({ ok: false, channelCount, maxPerMinute, error: lastError });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Proxy upload error' });
  }
}
