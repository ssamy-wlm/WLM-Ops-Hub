// Reads the stored Gmail OAuth refresh token (ops_gmail_credentials, see
// supabase/migrations/20261214120000_ops_payroll_runs.sql) and exchanges it
// for a short-lived access token via Google's own token endpoint, server-
// side only. The refresh token itself never leaves this file's callers
// (api/payroll-run-create.js, api/payroll-run-michael.js, api/payroll-
// gmail-status.js) and is never sent to the browser.
//
// GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET are the OAuth APP's
// own registration (one Google Cloud project, created once by Sarah) — a
// static, deploy-time secret exactly like this app's other API keys
// (RESEND_API_KEY, GEMINI_API_KEY), so these two stay Vercel env vars. Only
// the REFRESH TOKEN (which is per-mailbox and can be reconnected/rotated)
// lives in Supabase, per the spec's explicit instruction.
//
// This single row's id is a fixed constant, not per-admin — the connected
// Gmail mailbox is an app-level credential (there is exactly one "the
// connected mailbox" today, Sarah's own), not something selected by whoever
// happens to be logged in when a draft is created. `connected_by`/
// `connected_at` in the stored row are audit fields only (who completed the
// OAuth flow), not a lookup key. Supporting a second admin's own mailbox
// later is a deliberate future decision, out of this feature's scope.
const GMAIL_CREDENTIALS_ROW_ID = 'default';

export { GMAIL_CREDENTIALS_ROW_ID };

export async function getGmailCredentialsRow(supabase) {
  const { data, error } = await supabase
    .from('ops_gmail_credentials')
    .select('data')
    .eq('id', GMAIL_CREDENTIALS_ROW_ID)
    .maybeSingle();
  if (error) throw new Error(`Reading ops_gmail_credentials failed: ${error.message}`);
  return data?.data || null;
}

export async function getGmailAccessToken(supabase) {
  const row = await getGmailCredentialsRow(supabase);
  if (!row || !row.refresh_token) {
    throw new Error('No Gmail account is connected yet. Connect one in Business Setup before creating a draft.');
  }
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET are not configured on the server.');
  }

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: row.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.access_token) {
    throw new Error(`Google token refresh failed: ${json.error_description || json.error || resp.status}`);
  }
  return { accessToken: json.access_token, googleEmail: row.google_email || null };
}
