// Read-only dry run for the quarterly Done-task cleanup (2026-12-22). Super
// tier only. Computes exactly what the confirm endpoint / cron would
// delete, using the shared lib/quarterlyTaskCleanup.js filter, and never
// writes anything. Returns a signed reviewToken (bound to the exact id
// list + cutoff just shown) that quarterly-cleanup-confirm.js requires —
// so the delete can never run against a set the caller hasn't actually
// seen (rule #6).
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';
import { currentQuarterStart, loadEligibleTasks, signReviewToken } from '../lib/quarterlyTaskCleanup.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'quarterly-cleanup-dryrun', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin only' });

  // cutoff override (?cutoff=YYYY-MM-DD) — only ever for the one-time first
  // run at the ticket's own explicit historical cutoff (2026-10-01); with
  // none given, defaults to the start of the current quarter, same as every
  // later automatic run will use.
  let cutoff;
  const q = req.query?.cutoff;
  if (q) {
    const d = new Date(`${q}T00:00:00Z`);
    if (isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid cutoff date' });
    cutoff = d;
  } else {
    cutoff = currentQuarterStart().date;
  }

  try {
    const tasks = await loadEligibleTasks(cutoff);
    const reviewToken = signReviewToken({ ids: tasks.map(t => t.id).sort(), cutoff: cutoff.toISOString() });
    return res.status(200).json({ cutoff: cutoff.toISOString(), count: tasks.length, tasks, reviewToken });
  } catch (err) {
    await logError({ endpoint: 'quarterly-cleanup-dryrun', error: err, session });
    return res.status(500).json({ error: err.message });
  }
}
