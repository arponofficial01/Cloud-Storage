// Vercel Serverless Function: Administrator User Directory & Governance API
// Authenticates Admin credentials server-side and, when SUPABASE_SERVICE_ROLE_KEY
// is configured, reads/syncs every registered auth.users + profiles account cleanly.

import crypto from 'node:crypto';

const DEFAULT_ADMIN_EMAIL = 'arponchakraborty02@gmail.com';
const DEFAULT_ADMIN_PASSWORD_SHA256 = '6fb8d0fa0622679f71e781f0ed3b9cbbf99855a1498ce9a18a2564aab0f2fd77';
const DEFAULT_SUPABASE_URL = 'https://nshouyvazixvyvxdbvwc.supabase.co';

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyAdminCredentials(email, password) {
  const enteredEmail = String(email || '').trim().toLowerCase();
  const enteredPassword = String(password || '');
  if (!enteredEmail || !enteredPassword) return false;

  const configuredEmail = String(process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
  if (enteredEmail !== configuredEmail) return false;

  if (process.env.ADMIN_PASSWORD && safeTimingEqual(enteredPassword, process.env.ADMIN_PASSWORD)) {
    return true;
  }
  const expectedHash = String(process.env.ADMIN_PASSWORD_SHA256 || DEFAULT_ADMIN_PASSWORD_SHA256).toLowerCase();
  const enteredHash = crypto
    .createHash('sha256')
    .update(`sbank-admin:${enteredPassword}`)
    .digest('hex')
    .toLowerCase();
  return safeTimingEqual(enteredHash, expectedHash);
}

function getSupabaseAdminConfig() {
  const url = String(
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    DEFAULT_SUPABASE_URL
  ).trim().replace(/\/+$/, '');
  const serviceKey = String(
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ''
  ).trim();
  return { url, serviceKey };
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, data };
}

async function fetchAllAuthUsers(supaUrl, serviceKey) {
  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`
  };
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const { ok, data } = await fetchJson(
      `${supaUrl}/auth/v1/admin/users?page=${page}&per_page=1000`,
      { headers }
    );
    if (!ok) break;
    const batch = Array.isArray(data?.users) ? data.users : (Array.isArray(data) ? data : []);
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 1000) break;
  }
  return all;
}

async function fetchAllTableRows(supaUrl, serviceKey, tablePath) {
  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`
  };
  const all = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 10000; offset += pageSize) {
    const { ok, data } = await fetchJson(`${supaUrl}/rest/v1/${tablePath}`, {
      headers: {
        ...headers,
        Range: `${offset}-${offset + pageSize - 1}`
      }
    });
    if (!ok || !Array.isArray(data) || data.length === 0) break;
    all.push(...data);
    if (data.length < pageSize) break;
  }
  return all;
}

function buildMergedUserList(authUsers, profileRows, adminEmail) {
  const profileById = new Map();
  const profileByEmail = new Map();
  for (const p of profileRows) {
    if (!p) continue;
    if (p.id) profileById.set(String(p.id), p);
    if (p.email) profileByEmail.set(String(p.email).toLowerCase(), p);
  }

  const usersByEmail = new Map();
  const missingProfiles = [];

  for (const au of authUsers) {
    if (!au?.id) continue;
    const em = String(au.email || `${au.id}@storagebank.vault`).trim().toLowerCase();
    const meta = au.user_metadata || {};
    const appMeta = au.app_metadata || {};
    const prof = profileById.get(String(au.id)) || profileByEmail.get(em) || null;

    const username =
      prof?.username ||
      meta.username ||
      em.split('@')[0] ||
      'Vault Owner';
    const avatar =
      prof?.avatar ||
      meta.avatar_url ||
      `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(au.id)}`;
    const plan = prof?.plan || meta.plan || 'Free Tier (10 TB)';
    const pin = prof?.pin !== undefined ? prof.pin : (meta.pin ?? null);
    const status = prof?.status || 'active';
    const providers = Array.isArray(appMeta.providers) && appMeta.providers.length > 0
      ? appMeta.providers
      : [appMeta.provider || 'email'];

    if (!prof || !prof.email) {
      missingProfiles.push({
        id: String(au.id),
        email: em,
        username,
        avatar,
        plan,
        theme: prof?.theme || meta.theme || 'dark',
        pin,
        status,
        created_at: au.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    }

    usersByEmail.set(em, {
      id: String(au.id),
      email: em,
      username,
      avatar,
      plan,
      pin,
      status,
      role: em === adminEmail ? 'Owner / Admin' : 'User',
      createdAt: prof?.created_at || au.created_at || new Date().toISOString(),
      lastSignInAt: au.last_sign_in_at || null,
      emailConfirmed: Boolean(au.email_confirmed_at || au.confirmed_at),
      providers
    });
  }

  for (const p of profileRows) {
    if (!p) continue;
    const em = String(p.email || `${p.username || p.id}@storagebank.vault`).trim().toLowerCase();
    if (usersByEmail.has(em)) continue;
    usersByEmail.set(em, {
      id: String(p.id),
      email: em,
      username: p.username || em.split('@')[0],
      avatar: p.avatar || '',
      plan: p.plan || 'Free Tier (10 TB)',
      pin: p.pin ?? null,
      status: p.status || 'active',
      role: em === adminEmail ? 'Owner / Admin' : 'User',
      createdAt: p.created_at || new Date().toISOString(),
      lastSignInAt: null,
      emailConfirmed: true,
      providers: ['profile']
    });
  }

  return { users: Array.from(usersByEmail.values()), missingProfiles };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });

  const body = req.body || {};
  const { email, password, action = 'list' } = body;

  if (!verifyAdminCredentials(email, password)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized Administrator Credentials.' });
  }

  const { url: supaUrl, serviceKey } = getSupabaseAdminConfig();
  if (!supaUrl || !serviceKey) {
    return res.status(200).json({
      ok: true,
      mode: 'fallback',
      needsServiceRoleKey: true,
      users: []
    });
  }

  const adminHeaders = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json'
  };
  const adminEmail = String(process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();

  try {
    if (action === 'list') {
      const [authUsers, profileRows, files, folders, bkashRows] = await Promise.all([
        fetchAllAuthUsers(supaUrl, serviceKey),
        fetchAllTableRows(supaUrl, serviceKey, 'profiles?select=*'),
        fetchAllTableRows(supaUrl, serviceKey, 'vault_files?select=id,user_id,name,category,size,in_trash'),
        fetchAllTableRows(supaUrl, serviceKey, 'vault_folders?select=id,user_id,in_trash'),
        fetchAllTableRows(supaUrl, serviceKey, 'activity_logs?action=eq.BKASH_REQUEST&order=timestamp.desc&select=*')
      ]);

      const { users, missingProfiles } = buildMergedUserList(authUsers, profileRows, adminEmail);
      if (missingProfiles.length > 0) {
        for (let i = 0; i < missingProfiles.length; i += 100) {
          await fetch(`${supaUrl}/rest/v1/profiles?on_conflict=id`, {
            method: 'POST',
            headers: { ...adminHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(missingProfiles.slice(i, i + 100))
          }).catch(() => {});
        }
      }

      return res.status(200).json({
        ok: true,
        mode: 'service_role',
        users,
        files,
        folders,
        bkashRows
      });
    }

    if (action === 'update_profile') {
      const { userId, targetEmail, patch } = body;
      if (!patch || typeof patch !== 'object') {
        return res.status(400).json({ ok: false, error: 'Missing patch object.' });
      }
      const allowedPatch = {};
      if (patch.plan !== undefined) allowedPatch.plan = patch.plan;
      if (patch.status !== undefined) allowedPatch.status = patch.status;
      if (patch.pin !== undefined) allowedPatch.pin = patch.pin;
      if (patch.username !== undefined) allowedPatch.username = patch.username;
      allowedPatch.updated_at = new Date().toISOString();

      let result = null;
      if (userId && userId !== 'local') {
        result = await fetchJson(`${supaUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
          method: 'PATCH',
          headers: { ...adminHeaders, Prefer: 'return=representation' },
          body: JSON.stringify(allowedPatch)
        });
      }
      if ((!result || !result.ok || (Array.isArray(result.data) && result.data.length === 0)) && targetEmail) {
        const em = String(targetEmail).trim().toLowerCase();
        result = await fetchJson(`${supaUrl}/rest/v1/profiles?email=eq.${encodeURIComponent(em)}`, {
          method: 'PATCH',
          headers: { ...adminHeaders, Prefer: 'return=representation' },
          body: JSON.stringify(allowedPatch)
        });
        if (userId && (!Array.isArray(result.data) || result.data.length === 0)) {
          result = await fetchJson(`${supaUrl}/rest/v1/profiles?on_conflict=id`, {
            method: 'POST',
            headers: { ...adminHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify({
              id: String(userId),
              email: em,
              username: em.split('@')[0],
              ...allowedPatch
            })
          });
        }
      }

      return res.status(200).json({ ok: Boolean(result?.ok) });
    }

    if (action === 'create_user') {
      const { userRecord } = body;
      if (!userRecord?.id || !userRecord?.email) {
        return res.status(400).json({ ok: false, error: 'Invalid userRecord.' });
      }
      const resUpsert = await fetchJson(`${supaUrl}/rest/v1/profiles?on_conflict=id`, {
        method: 'POST',
        headers: { ...adminHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: String(userRecord.id),
          email: String(userRecord.email).trim().toLowerCase(),
          username: userRecord.username || String(userRecord.email).split('@')[0],
          plan: userRecord.plan || 'Free Tier (10 TB)',
          theme: userRecord.theme || 'dark',
          pin: userRecord.pin ?? null,
          status: userRecord.status || 'active',
          created_at: userRecord.createdAt || new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
      });
      return res.status(200).json({ ok: resUpsert.ok });
    }

    if (action === 'update_bkash') {
      const { txId, status, details, userId, targetEmail, plan } = body;
      if (!txId || !status) {
        return res.status(400).json({ ok: false, error: 'Missing txId or status.' });
      }
      await fetchJson(`${supaUrl}/rest/v1/activity_logs?id=eq.${encodeURIComponent(txId)}`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({
          status,
          details: typeof details === 'string' ? details : JSON.stringify(details || {})
        })
      });
      if (status === 'approved' && plan && (userId || targetEmail)) {
        const targetFilter = userId && userId !== 'local'
          ? `id=eq.${encodeURIComponent(userId)}`
          : `email=eq.${encodeURIComponent(String(targetEmail).trim().toLowerCase())}`;
        await fetchJson(`${supaUrl}/rest/v1/profiles?${targetFilter}`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ plan, updated_at: new Date().toISOString() })
        });
      }
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ ok: false, error: `Unsupported action: ${action}` });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Admin users API error.' });
  }
}
