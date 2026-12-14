// Gmail OAuth2 connect flow for the payroll → Gmail draft feature
// (spec-payroll-gmail-draft.md §1). One file handles both legs of the round
// trip, since Google's redirect_uri must be a single, exactly-registered
// URL:
//
//   GET /api/payroll-gmail-oauth?session=<token>
//     -> "start connect": verifies the admin's session via a QUERY param
//        (this is a plain browser navigation from a button/link, not a
//        fetch() call, so it can't carry an Authorization header the way
//        every other endpoint in this app does), checks super-tier, then
//        302-redirects to Google's consent screen with the minimal
//        gmail.compose scope, access_type=offline and prompt=consent (so a
//        RECONNECT always returns a fresh refresh_token too, not just the
//        first-ever connect).
//
//   GET /api/payroll-gmail-oauth?code=<...>&state=<...>
//     -> Google's own callback. `state` is this file's own signed,
//        short-lived token (lib/gmailOAuthState.js) — it is what proves
//        this callback is a genuine continuation of a request THIS server
//        issued (CSRF protection: Google's redirect carries no session of
//        its own at all) and names which admin to attribute the connection
//        to. Exchanges the code for tokens, stores the refresh_token in
//        ops_gmail_credentials (Supabase — never a Vercel env var, never
//        client code, never git, per the spec's explicit instruction), then
//        redirects back into the admin UI with a status flag for the
//        Business Setup page's own toast.
//
// This is the ONLY place the OAuth client secret or the stored refresh
// token are ever handled — nothing here is reachable by, or exposed to,
// the browser except the two redirects themselves.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { verifySession, tierOf } from '../lib/opsSession.js';
import { signOAuthState, verifyOAuthState } from '../lib/gmailOAuthState.js';
import { portalOrigin } from '../lib/portalLink.js';
import { logError } from '../lib/errorLog.js';
import { GMAIL_CREDENTIALS_ROW_ID } from '../lib/gmailAuth.js';

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.compose';

function redirectUri() {
  // Must exactly match the redirect URI registered on the Google Cloud
  // OAuth client — see the PR description for the one-time setup steps.
  return `${portalOrigin()}/api/payroll-gmail-oauth`;
}

function backToAdmin(res, params) {
  const url = new URL(`${portalOrigin()}/admin`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  res.writeHead(302, { Location: url.toString() });
  res.end();
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return res.status(500).json({ error: 'GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET are not configured on the server.' });
  }

  const { code, state, session: sessionParam } = req.query || {};

  // ── Leg 2: Google's callback ──
  if (code) {
    const statePayload = verifyOAuthState(Array.isArray(state) ? state[0] : state);
    if (!statePayload) {
      await logError({ endpoint: 'payroll-gmail-oauth', error: new Error('Invalid or expired OAuth state on callback') });
      return backToAdmin(res, { gmailConnect: 'error', reason: 'expired_state' });
    }

    let tokenJson;
    try {
      const resp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: Array.isArray(code) ? code[0] : code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri(),
          grant_type: 'authorization_code',
        }),
      });
      tokenJson = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(tokenJson.error_description || tokenJson.error || `HTTP ${resp.status}`);
    } catch (err) {
      await logError({ endpoint: 'payroll-gmail-oauth:tokenExchange', error: err });
      return backToAdmin(res, { gmailConnect: 'error', reason: 'token_exchange_failed' });
    }

    // Best-effort only — Gmail's own getProfile call needs no extra scope
    // beyond gmail.compose, but a failure here must never block the actual
    // connection (the refresh token is what the feature depends on; the
    // displayed email address is a convenience for the status UI only).
    let googleEmail = null;
    try {
      const profResp = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      });
      if (profResp.ok) {
        const prof = await profResp.json();
        googleEmail = prof.emailAddress || null;
      }
    } catch { /* non-fatal, see comment above */ }

    try {
      const supabase = getSupabaseAdmin();
      // Google only returns a refresh_token on first consent, or when
      // prompt=consent forces re-consent (always true here, see Leg 1) — so
      // this should always be present. If Google ever omits it anyway,
      // never overwrite a previously-stored, still-valid token with
      // nothing: read the existing row first and keep its refresh_token.
      let refreshToken = tokenJson.refresh_token || null;
      if (!refreshToken) {
        const { data: existing } = await supabase.from('ops_gmail_credentials').select('data').eq('id', GMAIL_CREDENTIALS_ROW_ID).maybeSingle();
        refreshToken = existing?.data?.refresh_token || null;
      }
      if (!refreshToken) {
        throw new Error('Google did not return a refresh token, and none was previously stored.');
      }
      const { error } = await supabase.from('ops_gmail_credentials').upsert({
        id: GMAIL_CREDENTIALS_ROW_ID,
        data: {
          refresh_token: refreshToken,
          google_email: googleEmail,
          scope: GMAIL_SCOPE,
          connected_at: new Date().toISOString(),
          connected_by: statePayload.adminId,
          connected_by_name: statePayload.adminName || null,
        },
        updated_at: new Date().toISOString(),
      }, { onConflict: 'id' });
      if (error) throw new Error(error.message);
    } catch (err) {
      await logError({ endpoint: 'payroll-gmail-oauth:storeCredentials', error: err });
      return backToAdmin(res, { gmailConnect: 'error', reason: 'store_failed' });
    }

    return backToAdmin(res, { gmailConnect: 'success' });
  }

  // ── Leg 1: start connect ──
  const token = Array.isArray(sessionParam) ? sessionParam[0] : sessionParam;
  const session = verifySession(token);
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

  const signedState = signOAuthState({
    adminId: session.id,
    adminName: session.name || null,
    nonce: Math.random().toString(36).slice(2),
  });

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri());
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', GMAIL_SCOPE);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('state', signedState);

  res.writeHead(302, { Location: authUrl.toString() });
  res.end();
}
