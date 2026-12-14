// Read/write the two small editable settings this feature needs — the
// payroll draft recipient (David) and CC email, both blank by default and
// editable any time, per spec-payroll-gmail-draft.md. Stored in the
// existing ops_settings table (key/data, already this app's established
// place for small admin-configurable values like notificationSettings) —
// no new table needed for these two fields.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';

const RECIPIENT_KEY = 'payrollDraftRecipientEmail';
const CC_KEY = 'payrollDraftCcEmail';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'payroll-settings', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

  const supabase = getSupabaseAdmin();

  if (req.method === 'GET') {
    try {
      const { data, error } = await supabase.from('ops_settings').select('key, data').in('key', [RECIPIENT_KEY, CC_KEY]);
      if (error) throw new Error(error.message);
      const byKey = Object.fromEntries((data || []).map(r => [r.key, r.data]));
      return res.status(200).json({
        recipientEmail: byKey[RECIPIENT_KEY] || '',
        ccEmail: byKey[CC_KEY] || '',
      });
    } catch (err) {
      await logError({ endpoint: 'payroll-settings:get', error: err, session });
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'POST') {
    const { recipientEmail, ccEmail } = req.body || {};
    try {
      const writes = [];
      if (typeof recipientEmail === 'string') writes.push({ key: RECIPIENT_KEY, data: recipientEmail.trim() });
      if (typeof ccEmail === 'string') writes.push({ key: CC_KEY, data: ccEmail.trim() });
      if (!writes.length) return res.status(400).json({ error: 'Nothing to save — provide recipientEmail and/or ccEmail.' });
      const { error } = await supabase.from('ops_settings').upsert(writes, { onConflict: 'key' });
      if (error) throw new Error(error.message);
      return res.status(200).json({ ok: true });
    } catch (err) {
      await logError({ endpoint: 'payroll-settings:post', error: err, session });
      return res.status(500).json({ error: err.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
