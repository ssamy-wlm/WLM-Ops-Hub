// One-time member-mapping UI backing endpoint for the Hubstaff Hours Sync
// feature. GET returns the live Hubstaff org member list (for the mapping
// UI to pick from) plus the currently-saved mapping; POST saves the
// mapping. The mapping itself ({ hubstaffUserId: opsUserId }) is stored in
// ops_settings (key 'hubstaffMemberMapping'), super-only on read — the
// existing small-admin-value convention (see api/payroll-settings.js).
// Read-only against Hubstaff/Ops Hub data otherwise — no payroll write.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';
import { listMembers } from '../lib/hubstaffClient.js';

const MAPPING_KEY = 'hubstaffMemberMapping';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'hubstaff-settings', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

  const supabase = getSupabaseAdmin();

  if (req.method === 'GET') {
    try {
      const { data, error } = await supabase.from('ops_settings').select('data').eq('key', MAPPING_KEY).maybeSingle();
      if (error) throw new Error(error.message);
      const members = await listMembers();
      return res.status(200).json({ mapping: data?.data || {}, members });
    } catch (err) {
      await logError({ endpoint: 'hubstaff-settings:get', error: err, session });
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'POST') {
    const { mapping } = req.body || {};
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      return res.status(400).json({ error: '"mapping" must be an object of { hubstaffUserId: opsUserId }.' });
    }
    try {
      const { error } = await supabase.from('ops_settings').upsert({ key: MAPPING_KEY, data: mapping }, { onConflict: 'key' });
      if (error) throw new Error(error.message);
      return res.status(200).json({ ok: true });
    } catch (err) {
      await logError({ endpoint: 'hubstaff-settings:post', error: err, session });
      return res.status(500).json({ error: err.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
