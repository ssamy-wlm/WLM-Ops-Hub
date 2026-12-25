// Hubstaff → Payroll Hours Sync (spec: "Hubstaff → Payroll Hours Sync —
// Build Spec"). Super Admin/Owner only. Two actions, no page-load/timer
// trigger — both only ever run from an explicit button click:
//   'preview' — fetches each mapped employee's Mon–Sun tracked hours for
//     the given week from Hubstaff and returns them. Writes NOTHING to
//     payroll — the existing manual payroll inputs are filled client-side
//     (Calculate button) and saved through the existing, untouched
//     savePayrollWeek()/ops_payroll write path (rule #1, per-record sync;
//     rule #8, non-retroactive — this endpoint never reads or writes
//     ops_payroll itself).
//   'email' — builds an HTML table from the already-calculated rows the
//     client sends (the same numbers on screen, computed by the existing
//     _computePayrollRow()/calcPayroll() — never recomputed here) and
//     emails it to Sarah only via the existing Resend path. No CSV, no
//     send to David (Sarah forwards herself, per the spec).
//   'michaelPreview' — sums one mapped member's tracked hours over an
//     admin-picked, inclusive date range (not tied to a Mon–Sun week),
//     for api/payroll-run-michael.js's "Pull from Hubstaff" button.
//     Read-only, same as 'preview'. Unlike 'preview', this excludes any
//     approved time-off/company-holiday seconds already folded into
//     Hubstaff's tracked total — payroll-run-michael.js shows holiday
//     hours on its own line, so Hubstaff's own holiday credit must come
//     out of "worked" first or the app double-counts it. The weekly
//     'preview' pull above does NOT add holiday/PTO separately, so it
//     keeps the raw tracked total untouched.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';
import { sendResendEmail } from '../lib/resendClient.js';
import { getWeeklyTrackedSecondsByUser, getIndividualWorkedSecondsExcludingTimeOff } from '../lib/hubstaffClient.js';

const MAPPING_KEY = 'hubstaffMemberMapping';
const SARAH_EMAIL = 'ssamy@weblightmedia.com';

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function money(n) { return '$' + (Number(n) || 0).toFixed(2); }

async function handlePreview(req, res, session, supabase) {
  const { weekStart, weekEnd } = req.body || {};
  if (!weekStart || !weekEnd || typeof weekStart !== 'string' || typeof weekEnd !== 'string') {
    return res.status(400).json({ error: '"weekStart" and "weekEnd" (YYYY-MM-DD) are required' });
  }
  const { data: mapRow, error: mapErr } = await supabase.from('ops_settings').select('data').eq('key', MAPPING_KEY).maybeSingle();
  if (mapErr) throw new Error(mapErr.message);
  const mapping = mapRow?.data || {};
  const opsUserIds = [...new Set(Object.values(mapping))].filter(Boolean);
  if (!opsUserIds.length) return res.status(200).json({ rows: [], warning: 'No Hubstaff members mapped yet — map members first.' });

  const [{ data: userRows, error: userErr }, secondsByHubstaffId] = await Promise.all([
    supabase.from('ops_users').select('id, data').in('id', opsUserIds),
    getWeeklyTrackedSecondsByUser(weekStart, weekEnd),
  ]);
  if (userErr) throw new Error(userErr.message);
  const usersById = Object.fromEntries((userRows || []).map(u => [u.id, u.data]));

  const rows = Object.entries(mapping).map(([hubstaffUserId, opsUserId]) => {
    const seconds = secondsByHubstaffId[hubstaffUserId] || secondsByHubstaffId[Number(hubstaffUserId)] || 0;
    const hoursDecimal = Math.round((seconds / 3600) * 100) / 100;
    return {
      opsUserId,
      name: usersById[opsUserId]?.name || opsUserId,
      seconds,
      hmm: `${Math.floor(seconds / 3600)}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}`,
      hoursDecimal,
    };
  });
  return res.status(200).json({ rows });
}

async function handleMichaelPreview(req, res, session, supabase) {
  const { opsUserId, dateFrom, dateTo } = req.body || {};
  if (!opsUserId || !dateFrom || !dateTo) {
    return res.status(400).json({ error: '"opsUserId", "dateFrom" and "dateTo" (YYYY-MM-DD) are required' });
  }
  const { data: mapRow, error: mapErr } = await supabase.from('ops_settings').select('data').eq('key', MAPPING_KEY).maybeSingle();
  if (mapErr) throw new Error(mapErr.message);
  const mapping = mapRow?.data || {};
  const hubstaffUserId = Object.entries(mapping).find(([, v]) => v === opsUserId)?.[0];
  if (!hubstaffUserId) {
    return res.status(200).json({ hours: 0, minutes: 0, warning: 'Not mapped to a Hubstaff member yet — map them in Hubstaff Member Mapping first.' });
  }
  const seconds = await getIndividualWorkedSecondsExcludingTimeOff(hubstaffUserId, dateFrom, dateTo);
  return res.status(200).json({ hours: Math.floor(seconds / 3600), minutes: Math.floor((seconds % 3600) / 60) });
}

async function handleEmail(req, res, session) {
  const { rows, weekLabel, grandTotal } = req.body || {};
  if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: '"rows" must be a non-empty array' });

  const bodyRows = rows.map(r => `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;">${escHtml(r.name)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right;">${escHtml(r.hours)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right;">${r.otHours ? escHtml(r.otHours) + ' @ ' + money(r.otRate) : '—'}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right;">${money(r.rate)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #eee;text-align:right;font-weight:700;">${money(r.pay)}</td>
    </tr>`).join('');

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#222;">
    <h2 style="margin:0 0 4px;color:#2D6BB6;">Payroll — ${escHtml(weekLabel || '')}</h2>
    <p style="margin:0 0 16px;color:#666;">Hours pulled from Hubstaff and calculated through the Ops Hub payroll calculator.</p>
    <table style="border-collapse:collapse;width:100%;max-width:640px;">
      <thead><tr style="background:#f5f5f5;">
        <th style="padding:8px 10px;text-align:left;">Employee</th>
        <th style="padding:8px 10px;text-align:right;">Hours</th>
        <th style="padding:8px 10px;text-align:right;">Overtime</th>
        <th style="padding:8px 10px;text-align:right;">Rate</th>
        <th style="padding:8px 10px;text-align:right;">Amount</th>
      </tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>
    <p style="margin-top:16px;font-size:16px;"><strong>Grand Total: ${money(grandTotal)}</strong></p>
  </div>`;

  await sendResendEmail({ to: SARAH_EMAIL, subject: `Payroll — ${weekLabel || 'this week'}`, html, type: 'hubstaffPayrollEmail' });
  return res.status(200).json({ ok: true });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'hubstaff-sync', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

  const { action } = req.body || {};
  try {
    const supabase = getSupabaseAdmin();
    if (action === 'preview') return await handlePreview(req, res, session, supabase);
    if (action === 'email') return await handleEmail(req, res, session);
    if (action === 'michaelPreview') return await handleMichaelPreview(req, res, session, supabase);
    return res.status(400).json({ error: '"action" must be "preview", "email", or "michaelPreview"' });
  } catch (err) {
    await logError({ endpoint: `hubstaff-sync:${action}`, error: err, session });
    return res.status(500).json({ error: err.message });
  }
}
