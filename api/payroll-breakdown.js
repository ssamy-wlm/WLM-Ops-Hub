// READ-ONLY. Given a period and a list of employee ids, aggregates the
// chosen employees' existing saved weekly ops_payroll records that overlap
// that period into a per-employee breakdown for the admin to review before
// creating a run (api/payroll-run-create.js). Never writes anything —
// per spec-payroll-gmail-draft.md's "Read-only on existing data" guardrail,
// this feature only ever READS ops_payroll/ops_users; it writes only to the
// two new ops_payroll_run* tables, and only from the separate create-run
// endpoint, only on an explicit button click.
//
// A payroll week record's own rate/otRate are the values frozen at the time
// that week was saved (CLAUDE.md rule #8, non-retroactivity) — never
// re-derived from the employee's CURRENT pay rate, which may have changed
// since. When a period spans a rate change, hours/OT pay are still summed
// correctly per week; the displayed "Pay Rate" column uses the most recent
// overlapping week's rate (informational only — Total Pay is always the
// true per-week sum, never recomputed from a single displayed rate).
//
// Period-overlap semantics (not spelled out in the spec, since payroll
// weeks are fixed Mon–Fri blocks that don't generally align to a calendar
// month/half-month boundary): a saved week is included if it overlaps the
// requested period AT ALL (weekStart <= period_end AND weekEnd >=
// period_start), not only if fully contained — this is the only reading
// that doesn't silently drop a boundary week's hours from a "Full month"
// or semi-monthly run.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';

const PAGE_SIZE = 1000;

async function fetchAllRows(supabase, table, columns) {
  let offset = 0;
  const all = [];
  for (;;) {
    const { data, error } = await supabase.from(table).select(columns).order('id', { ascending: true }).range(offset, offset + PAGE_SIZE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    all.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return all;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'payroll-breakdown', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

  const { employeeIds, periodStart, periodEnd } = req.body || {};
  if (!Array.isArray(employeeIds) || !employeeIds.length) return res.status(400).json({ error: '"employeeIds" must be a non-empty array' });
  if (!periodStart || !periodEnd || typeof periodStart !== 'string' || typeof periodEnd !== 'string') {
    return res.status(400).json({ error: '"periodStart" and "periodEnd" (YYYY-MM-DD) are required' });
  }

  try {
    const supabase = getSupabaseAdmin();
    const [payrollRows, userRows] = await Promise.all([
      fetchAllRows(supabase, 'ops_payroll', 'id, data'),
      supabase.from('ops_users').select('id, data').in('id', employeeIds).then(r => { if (r.error) throw new Error(`ops_users: ${r.error.message}`); return r.data || []; }),
    ]);

    const usersById = Object.fromEntries(userRows.map(u => [u.id, u.data]));
    const idSet = new Set(employeeIds);

    // weekStart, weekEnd, rate/otRate are strings ('YYYY-MM-DD' / numbers
    // stored as-is) frozen on each saved record — never re-derived live.
    const overlapping = payrollRows
      .map(r => r.data)
      .filter(rec => rec && rec.weekStart && rec.weekEnd && Array.isArray(rec.entries))
      .filter(rec => rec.weekStart <= periodEnd && rec.weekEnd >= periodStart)
      .sort((a, b) => (a.weekStart || '').localeCompare(b.weekStart || ''));

    const byEmployee = {};
    for (const id of employeeIds) {
      byEmployee[id] = {
        userId: id,
        name: usersById[id]?.name || null,
        role: usersById[id]?.title || usersById[id]?.role || '',
        rate: null,
        hours: 0,
        otHours: 0,
        otRate: null,
        otPay: 0,
        totalPay: 0,
        weeksIncluded: [],
      };
    }

    for (const week of overlapping) {
      for (const entry of week.entries) {
        if (!idSet.has(entry.userId)) continue;
        const agg = byEmployee[entry.userId];
        if (!agg) continue;
        agg.hours += entry.hours || 0;
        agg.otHours += entry.otHours || 0;
        agg.otPay += entry.otPay || 0;
        agg.totalPay += entry.pay || 0;
        // Most-recent overlapping week's rate wins for display — see the
        // file-header comment on why this is informational only.
        agg.rate = entry.rate ?? agg.rate;
        if (entry.otHours) agg.otRate = entry.otRate ?? agg.otRate;
        if (!agg.name) agg.name = entry.name || null;
        agg.weeksIncluded.push({ weekStart: week.weekStart, weekEnd: week.weekEnd, hours: entry.hours || 0, pay: entry.pay || 0 });
      }
    }

    const employees = employeeIds.map(id => byEmployee[id]);
    const totalPay = employees.reduce((s, e) => s + (e.totalPay || 0), 0);

    return res.status(200).json({ employees, totalPay, weeksConsidered: overlapping.length });
  } catch (err) {
    await logError({ endpoint: 'payroll-breakdown', error: err, session });
    return res.status(500).json({ error: err.message });
  }
}
