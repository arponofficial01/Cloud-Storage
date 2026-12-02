// Vercel Serverless Function: Administrator Credential Verification
// Keeps admin secrets strictly server-side with constant-time comparison and salted SHA-256 verification.

import crypto from 'node:crypto';

const DEFAULT_ADMIN_EMAIL = 'arponchakraborty02@gmail.com';
const DEFAULT_ADMIN_PASSWORD_SHA256 = '6fb8d0fa0622679f71e781f0ed3b9cbbf99855a1498ce9a18a2564aab0f2fd77';

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });

  const { email, password } = req.body || {};
  const enteredEmail = String(email || '').trim().toLowerCase();
  const enteredPassword = String(password || '');

  if (!enteredEmail || !enteredPassword) {
    return res.status(400).json({ ok: false, error: 'Email and password are required.' });
  }

  const configuredEmail = String(process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
  if (enteredEmail !== configuredEmail) {
    return res.status(401).json({ ok: false, error: 'Invalid Administrator Gmail or Password.' });
  }

  let matched = false;
  if (process.env.ADMIN_PASSWORD) {
    matched = safeTimingEqual(enteredPassword, process.env.ADMIN_PASSWORD);
  }
  if (!matched) {
    const expectedHash = (process.env.ADMIN_PASSWORD_SHA256 || DEFAULT_ADMIN_PASSWORD_SHA256).toLowerCase();
    const enteredHash = crypto
      .createHash('sha256')
      .update(`sbank-admin:${enteredPassword}`)
      .digest('hex')
      .toLowerCase();
    matched = safeTimingEqual(enteredHash, expectedHash);
  }

  if (!matched) {
    return res.status(401).json({ ok: false, error: 'Invalid Administrator Gmail or Password.' });
  }

  return res.status(200).json({ ok: true, email: configuredEmail });
}
