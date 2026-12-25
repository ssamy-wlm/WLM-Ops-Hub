// Destructive confirm step for the quarterly Done-task cleanup
// (2026-12-22). Super tier only. Rule #6: a typed confirmation phrase,
// checked here on the server (never just gated in the UI), plus a token
// bound to the EXACT set of tasks reviewed in the dry run
// (quarterly-cleanup-dryrun.js) — so this can never delete a set the
// caller hasn't actually seen and approved. Before deleting, every id is
// re-checked to still be eligible right now (see
// deleteEligibleTasksById()) — anything that changed since the review
// (e.g. un-marked Done) is silently skipped, never force-deleted.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';
import { verifyReviewToken, deleteEligibleTasksById, FIRST_RUN_APPROVED_SETTINGS_KEY } from '../lib/quarterlyTaskCleanup.js';

const CONFIRM_PHRASE = 'DELETE DONE TASKS';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'quarterly-cleanup-confirm', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin only' });

  const { reviewToken, confirmPhrase } = req.body || {};
  if (confirmPhrase !== CONFIRM_PHRASE) {
    return res.status(400).json({ error: `Type the exact confirmation phrase: "${CONFIRM_PHRASE}"` });
  }
  const payload = verifyReviewToken(reviewToken);
  if (!payload) return res.status(400).json({ error: 'Review token is missing, invalid, or expired — run the dry run again.' });

  try {
    const { deletedIds, skippedIds } = await deleteEligibleTasksById(payload.ids, new Date(payload.cutoff), session.id);
    // Unlocks the recurring cron (2026-12-22) — the cron refuses to act at
    // all until a human has gone through this exact manual confirm flow
    // at least once, per the explicit instruction that nothing may be
    // deleted until Sarah approves. Written AFTER a real delete succeeds,
    // never before, and never on a run that deleted 0 (an empty dry-run
    // confirm shouldn't count as "the first run happened").
    if (deletedIds.length) {
      const supabase = getSupabaseAdmin();
      const { error: unlockErr } = await supabase.from('ops_settings')
        .upsert({ key: FIRST_RUN_APPROVED_SETTINGS_KEY, data: { approvedAt: new Date().toISOString(), approvedBy: session.id } }, { onConflict: 'key' });
      if (unlockErr) await logError({ endpoint: 'quarterly-cleanup-confirm:unlock', error: new Error(unlockErr.message), session });
    }
    return res.status(200).json({ ok: true, deletedCount: deletedIds.length, skippedCount: skippedIds.length, skippedIds });
  } catch (err) {
    await logError({ endpoint: 'quarterly-cleanup-confirm', error: err, session });
    return res.status(500).json({ error: err.message });
  }
}
