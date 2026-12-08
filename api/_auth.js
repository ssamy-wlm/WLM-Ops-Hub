// Signed session tokens for the custom (non-Supabase-Auth) login system.
// Requires SESSION_SECRET (pick any long random string, set it in Vercel env
// vars) — without it, nothing here will issue or accept a session, so the
// app fails closed instead of falling back to an unsigned/guessable token.

import crypto from 'crypto';

const SECRET = process.env.SESSION_SECRET || '';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function sign(data) {
  return crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
}

export function signSession(payload) {
  if (!SECRET) throw new Error('SESSION_SECRET is not configured on the server.');
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + SESSION_TTL_MS })).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifySession(token) {
  if (!SECRET || !token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let expected;
  try { expected = sign(body); } catch { return null; }
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

// Throws a 401 if the request carries no valid session — call this at the
// top of any endpoint that must not be reachable by an unauthenticated caller.
export function requireSession(req) {
  const header = req.headers['authorization'] || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const session = verifySession(token);
  if (!session) {
    const err = new Error('Not authenticated');
    err.statusCode = 401;
    throw err;
  }
  return session;
}
