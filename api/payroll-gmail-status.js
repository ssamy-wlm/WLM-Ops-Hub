// Reports whether a Gmail mailbox is connected for the payroll draft
// feature — Business Setup's connection-status indicator. Never returns the
// refresh token itself; only whether one exists and which address it's for.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { GMAIL_CREDENTIALS_ROW_ID } from '../lib/gmailAuth.js';
import { logError } from '../lib/errorLog.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'payroll-gmail-status', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase.from('ops_gmail_credentials').select('data').eq('id', GMAIL_CREDENTIALS_ROW_ID).maybeSingle();
    if (error) throw new Error(error.message);
    const row = data?.data || null;
    return res.status(200).json({
      connected: !!row?.refresh_token,
      googleEmail: row?.google_email || null,
      connectedAt: row?.connected_at || null,
    });
  } catch (err) {
    await logError({ endpoint: 'payroll-gmail-status', error: err, session });
    return res.status(500).json({ error: err.message });
  }
}
