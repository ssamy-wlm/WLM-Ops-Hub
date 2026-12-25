// Vercel Cron: quarterly cleanup of old Done tasks (2026-12-22). Runs on
// Jan 1 / Apr 1 / Jul 1 / Oct 1 (vercel.json: "0 13 1 1,4,7,10 *", 13:00
// UTC — comfortably within the 1st's calendar day in America/New_York, no
// day-boundary lockstep risk the way a near-midnight time would have) and
// deletes every 'Done' task dated (completedAt, else createdAt, else
// dueDate) before the start of the PREVIOUS quarter — e.g. on Jan 1 2027
// this protects both Q4 2026 (Oct-Dec) and Q1 2027 (the quarter just
// starting) and deletes only tasks dated before Oct 1 2026 (2026-12-25
// revision, lib/quarterlyTaskCleanup.js's cronCutoff()). The per-quarter
// idempotency row is still named by the quarter that's STARTING today
// (currentQuarterStart's own key), unchanged — only how far back the
// actual delete reaches moved. Same CRON_SECRET Bearer-token auth every
// other cron in this app uses.
//
// Safety, per the ticket: the CSV is emailed to Sarah BEFORE anything is
// deleted. If the email fails, nothing is deleted this run — logged as an
// error (visible in the error log) rather than silently retried; the next
// real attempt is next quarter's own scheduled run. No tasks changing
// since means a future run reconsiders the exact same still-eligible set
// plus whatever's accrued since, so nothing is permanently missed.
//
// Idempotent per quarter via one ops_settings row
// (quarterlyTaskCleanupDone:<quarterKey>) — a repeat invocation the same
// quarter (a platform retry, or the cron firing again before the row is
// written) is a no-op once that row exists.
//
// One-time human-approval gate: "nothing may be deleted until I approve"
// covers the very first deletion this feature ever performs, not just the
// first manual review — so this cron also refuses to act at all (a true
// no-op) until api/quarterly-cleanup-confirm.js has actually deleted
// something for real at least once (see FIRST_RUN_APPROVED_SETTINGS_KEY
// in lib/quarterlyTaskCleanup.js). Once that's happened, every later
// quarter's cron run is fully automatic, as asked.
//
// Reuses the exact same eligibility filter and delete+tombstone path the
// manual dry-run/confirm endpoints use (lib/quarterlyTaskCleanup.js) — the
// recurring run can never disagree with what a manual review would have
// shown for the same cutoff.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { logError } from '../lib/errorLog.js';
import { sendResendEmail } from '../lib/resendClient.js';
import { currentQuarterStart, cronCutoff, loadEligibleTasks, deleteEligibleTasksById, buildCsv, FIRST_RUN_APPROVED_SETTINGS_KEY } from '../lib/quarterlyTaskCleanup.js';

const SARAH_EMAIL = 'ssamy@weblightmedia.com';

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  const header = req.headers.authorization || '';
  if (!secret || header !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  let supabase;
  try { supabase = getSupabaseAdmin(); }
  catch (err) { await logError({ endpoint: 'cron-quarterly-task-cleanup', error: err }); return res.status(500).json({ error: err.message }); }

  // The idempotency row is named for the quarter STARTING today
  // (currentQuarterStart's own key) — unchanged. The actual delete uses
  // cronCutoff(), which reaches one quarter further back (protects the
  // current quarter AND the previous one), per the 2026-12-25 revision.
  const { key: quarterKey } = currentQuarterStart();
  const { date: cutoff } = cronCutoff();
  const settingsKey = `quarterlyTaskCleanupDone:${quarterKey}`;

  try {
    // One-time human-approval gate (2026-12-22) — see
    // FIRST_RUN_APPROVED_SETTINGS_KEY's own comment: this cron must never
    // delete anything, including a brand-new quarter's own eligible
    // backlog, until a human has actually run the manual dry-run ->
    // confirm flow for real at least once. Checked BEFORE the per-quarter
    // idempotency row below, so this is a true no-op (nothing read beyond
    // this one flag, nothing written) on every invocation until that
    // happens.
    const { data: unlockRow, error: unlockReadErr } = await supabase.from('ops_settings').select('data').eq('key', FIRST_RUN_APPROVED_SETTINGS_KEY).maybeSingle();
    if (unlockReadErr) throw new Error(unlockReadErr.message);
    if (!unlockRow?.data) {
      return res.status(200).json({ ok: true, acted: false, reason: 'the manual first run has not been confirmed yet — nothing deleted' });
    }

    const { data: row, error: readErr } = await supabase.from('ops_settings').select('data').eq('key', settingsKey).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (row?.data) {
      return res.status(200).json({ ok: true, acted: false, reason: `already ran for ${quarterKey}` });
    }

    const tasks = await loadEligibleTasks(cutoff);
    if (!tasks.length) {
      await supabase.from('ops_settings').upsert({ key: settingsKey, data: { ranAt: new Date().toISOString(), deletedCount: 0 } }, { onConflict: 'key' });
      return res.status(200).json({ ok: true, acted: true, deletedCount: 0 });
    }

    const csv = buildCsv(tasks);
    const emailResult = await sendResendEmail({
      to: SARAH_EMAIL,
      subject: `Quarterly Done-task cleanup — ${tasks.length} task(s) to be deleted (${quarterKey})`,
      html: `<p>${tasks.length} Done task(s) dated before ${cutoff.toISOString().slice(0,10)} are about to be permanently deleted from the Ops Hub. The full list is attached as a CSV.</p>`,
      attachments: [{ filename: `quarterly-cleanup-${quarterKey}.csv`, content: Buffer.from(csv).toString('base64'), type: 'text/csv' }],
      type: 'quarterlyTaskCleanup',
    });
    if (emailResult?.error || emailResult?.suppressed) {
      throw new Error(`CSV email failed or was suppressed — nothing deleted this run: ${JSON.stringify(emailResult)}`);
    }

    const { deletedIds, skippedIds } = await deleteEligibleTasksById(tasks.map(t => t.id), cutoff, 'cron-quarterly-task-cleanup');
    await supabase.from('ops_settings').upsert({ key: settingsKey, data: { ranAt: new Date().toISOString(), deletedCount: deletedIds.length, skippedCount: skippedIds.length } }, { onConflict: 'key' });
    return res.status(200).json({ ok: true, acted: true, deletedCount: deletedIds.length, skippedCount: skippedIds.length });
  } catch (err) {
    await logError({ endpoint: 'cron-quarterly-task-cleanup', error: err });
    return res.status(500).json({ error: err.message });
  }
}
