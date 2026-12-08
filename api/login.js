// Real, server-side credential check. Previously, "login" was a plain-text
// comparison that ran entirely in the browser (and for the primary admin,
// against a password hardcoded right in the page source) — this endpoint
// replaces that: the server reads the shared record, checks the submitted
// password against it, and only then issues a signed session token. Every
// other endpoint that reads/writes app data (api/cloud-data.js) now requires
// that token, so credential-checking is the one place that still needs to
// read the record before a session exists.
//
// Hash-on-login: a legacy plain-text password still works, but the moment it
// is used successfully, it is replaced with a bcrypt hash in the same write
// — no flag day, no breaking the many existing UI flows that still set a
// plain `password` field when someone changes their password.

import bcrypt from 'bcryptjs';
import { dualGet, dualPut } from './_blob-dual.js';
import { signSession } from './_auth.js';

const BLOB_PATH = 'wlm-ops-hub/cloud-data.json';
const PRIMARY_ADMIN_EMAIL = 'ssamy@weblightmedia.com';
const PRIMARY_ADMIN_NAME = 'Sarah Samy';
const PRIMARY_ADMIN_TITLE = 'Operations Manager';

async function readRecord() {
  const blob = await dualGet(BLOB_PATH, { access: 'private', useCache: false });
  if (!blob) return {};
  const text = await new Response(blob.stream).text();
  return text ? JSON.parse(text) : {};
}

async function writeRecord(record) {
  await dualPut(BLOB_PATH, JSON.stringify(record), {
    access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60,
  });
}

function checkPassword(entry, password) {
  if (entry.passwordHash) return bcrypt.compareSync(password, entry.passwordHash);
  if (entry.password) return entry.password === password;
  return false;
}

// Migrates a legacy plain-text password to a bcrypt hash in place. Returns
// true if the record was changed (caller should persist it).
function migrateToHash(entry, password) {
  if (entry.passwordHash) return false;
  entry.passwordHash = bcrypt.hashSync(password, 10);
  delete entry.password;
  return true;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { email, password } = req.body || {};
  if (!email || typeof email !== 'string' || !password || typeof password !== 'string') {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  const normalizedEmail = email.trim().toLowerCase();

  function issueToken(payload) {
    try {
      return signSession(payload);
    } catch (err) {
      return null;
    }
  }
  const genericFail = () => res.status(401).json({ error: 'Invalid email or password' });

  let record;
  try {
    record = await readRecord();
  } catch (err) {
    return res.status(500).json({ error: 'Login is temporarily unavailable' });
  }

  // ── Primary/master admin. Its password now lives wherever the app already
  // let the admin set it (record.primaryAdminPw) or a server env var — never
  // a hardcoded default baked into shipped code. ──
  if (normalizedEmail === PRIMARY_ADMIN_EMAIL) {
    const primaryPw = record.primaryAdminPw || process.env.PRIMARY_ADMIN_PASSWORD || null;
    if (!primaryPw || password !== primaryPw) return genericFail();
    const token = issueToken({ role: 'admin', level: 'owner', email: PRIMARY_ADMIN_EMAIL, name: PRIMARY_ADMIN_NAME });
    if (!token) return res.status(500).json({ error: 'Login is not configured on the server (SESSION_SECRET missing).' });
    return res.status(200).json({ ok: true, token, role: 'admin', level: 'owner', email: PRIMARY_ADMIN_EMAIL, name: PRIMARY_ADMIN_NAME, title: PRIMARY_ADMIN_TITLE });
  }

  const admins = Array.isArray(record.admins) ? record.admins : [];
  const admin = admins.find(a => (a.email || '').toLowerCase() === normalizedEmail);
  if (admin) {
    if (!checkPassword(admin, password)) return genericFail();
    if (migrateToHash(admin, password)) {
      try { await writeRecord(record); } catch (err) { console.error('[login] admin password-hash migration failed:', err.message || err); }
    }
    const token = issueToken({ role: 'admin', level: admin.level || 'admin', email: admin.email, name: admin.name, id: admin.id });
    if (!token) return res.status(500).json({ error: 'Login is not configured on the server (SESSION_SECRET missing).' });
    return res.status(200).json({ ok: true, token, role: 'admin', level: admin.level || 'admin', email: admin.email, name: admin.name, title: admin.title || '', id: admin.id });
  }

  const users = Array.isArray(record.users) ? record.users : [];
  const user = users.find(u => (u.email || '').toLowerCase() === normalizedEmail);
  if (user) {
    if (!checkPassword(user, password)) return genericFail();
    if (migrateToHash(user, password)) {
      try { await writeRecord(record); } catch (err) { console.error('[login] user password-hash migration failed:', err.message || err); }
    }
    const token = issueToken({ role: 'user', email: user.email, name: user.name, id: user.id });
    if (!token) return res.status(500).json({ error: 'Login is not configured on the server (SESSION_SECRET missing).' });
    return res.status(200).json({ ok: true, token, role: 'user', email: user.email, name: user.name, id: user.id });
  }

  return genericFail();
}
