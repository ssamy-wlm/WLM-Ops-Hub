// Signed, short-lived `state` tokens for the Gmail OAuth2 connect flow
// (api/payroll-gmail-oauth.js). The flow is two separate HTTP requests —
// a plain browser navigation to Google's consent screen, then a second
// plain navigation back from Google — neither of which is a fetch() call,
// so neither can carry the app's own Authorization: Bearer session header.
// This token is how the callback request (1) proves it's a genuine
// continuation of a request THIS server itself issued (CSRF protection —
// without a signature, anyone could hit the callback URL with a stolen or
// guessed `code` and have it attributed to an arbitrary admin), and (2)
// knows which admin to attribute the connection to, without needing a live
// session at callback time (there isn't one — Google's redirect carries no
// app cookies or headers of its own).
//
// Deliberately its own small HMAC implementation rather than reusing
// lib/opsSession.js's signSession()/verifySession() or lib/
// backlinksToken.js's pair: this token has nothing to do with being signed
// into the app, and nothing to do with the backlinks reminder — same
// reasoning backlinksToken.js itself already documents for why it isn't
// signSession/verifySession. Shares the same SESSION_SECRET env var (no new
// secret to configure) but is a fully separate code path.
import crypto from 'crypto';

// The whole connect round trip (click "Connect Google Account" -> approve on
// Google's consent screen -> redirected back) normally takes well under a
// minute; 10 minutes is generous headroom for a slow approval without
// leaving a stale, still-valid state token usable for long.
const MAX_AGE_MS = 10 * 60 * 1000;

function b64url(input) { return Buffer.from(input).toString('base64url'); }

export function signOAuthState(payload) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not configured on the server.');
  const body = JSON.stringify({ ...payload, iat: Date.now() });
  const sig = crypto.createHmac('sha256', secret).update(body).digest();
  return `${b64url(body)}.${b64url(sig)}`;
}

export function verifyOAuthState(token) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not configured on the server.');
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [bodyB64, sigB64] = token.split('.');
  let body, gotSig;
  try {
    body = Buffer.from(bodyB64, 'base64url').toString('utf8');
    gotSig = Buffer.from(sigB64, 'base64url');
  } catch { return null; }
  const expectedSig = crypto.createHmac('sha256', secret).update(body).digest();
  if (expectedSig.length !== gotSig.length || !crypto.timingSafeEqual(expectedSig, gotSig)) return null;
  let payload;
  try { payload = JSON.parse(body); } catch { return null; }
  if (!payload.iat || Date.now() - payload.iat > MAX_AGE_MS) return null;
  return payload; // { adminId, adminName, nonce, iat }
}
