// Michael's timesheet email (simplified 2026-12-25, holidays added
// 2026-12-25): his Hubstaff hours for an admin-picked, inclusive date
// range (filled via the "Pull from Hubstaff" button, see api/hubstaff-
// sync.js action 'michaelPreview', but editable before sending), plus
// holiday days/hours (auto-filled client-side from the US holiday list
// but editable) and rate, emailed straight to the admin — no Gmail
// drafts anymore (see the removed Payroll Run → Gmail Draft feature).
// Same send mechanism as the weekly Hubstaff payroll email (api/
// hubstaff-sync.js action 'email' → sendResendEmail).
//
// Runs ONLY on an explicit admin click, writes only a new ops_payroll_runs
// row (run_type: 'michael_narrative') — same per-record, no-page-load-write
// discipline as before.
import crypto from 'crypto';
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';
import { sendResendEmail } from '../lib/resendClient.js';

const SARAH_EMAIL = 'ssamy@weblightmedia.com';

// "16:08 = 16.13h, NOT 16.08" — true H+M/60 decimal conversion, never a
// literal decimal-point substitution of the minutes digits.
function toDecimalHours(hours, minutes) {
  return Math.round((Number(hours || 0) + Number(minutes || 0) / 60) * 100) / 100;
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// US paid-holiday calendar — hand-duplicated from index.html/user.html/
// api/cron-overdue-check.js (CLAUDE.md rule #3, no shared module exists).
// Computed fresh, never stored. Used here only to list each real holiday
// (name + date) that falls inside the chosen range for the email — the
// days/hours themselves are whatever the admin submitted (editable),
// never recomputed server-side.
function _usHolidayDs(y, m, d) { return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
function usHolidaysForYear(year) {
  return [
    { date: _usHolidayDs(year, 1, 1), name: "New Year's Day" },
    { date: _usHolidayDs(year, 12, 25), name: 'Christmas Day' },
  ];
}
function holidaysInRange(dateFrom, dateTo) {
  try {
    const y1 = Number(String(dateFrom || '').slice(0, 4));
    const y2 = Number(String(dateTo || '').slice(0, 4));
    if (!y1 || !y2) return [];
    const out = [];
    for (let y = y1; y <= y2; y++) {
      usHolidaysForYear(y).forEach(h => { if (h.date >= dateFrom && h.date <= dateTo) out.push(h); });
    }
    return out;
  } catch { return []; }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'payroll-run-michael', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

  const { dateFrom, dateTo, hours, minutes, holidayDays, holidayHours, rate } = req.body || {};
  if (!dateFrom || !dateTo || typeof dateFrom !== 'string' || typeof dateTo !== 'string') {
    return res.status(400).json({ error: '"dateFrom" and "dateTo" (YYYY-MM-DD) are required' });
  }
  const safeHours = Number(hours) || 0;
  const safeMinutes = Number(minutes) || 0;
  const safeHolidayDays = Number(holidayDays) || 0;
  const safeHolidayHours = Number(holidayHours) || 0;
  const safeRate = Number(rate);
  if (!Number.isFinite(safeRate) || safeRate <= 0) return res.status(400).json({ error: '"rate" must be a positive number' });

  const regularDecimal = toDecimalHours(safeHours, safeMinutes);
  const grandDecimal = Math.round((regularDecimal + safeHolidayHours) * 100) / 100;
  const totalAmount = Math.round(safeRate * grandDecimal * 100) / 100;
  const holidays = holidaysInRange(dateFrom, dateTo);

  const holidaySection = holidays.length
    ? `${safeHolidayDays} day(s), ${safeHolidayHours} hour(s)<div style="margin-top:4px;font-size:12px;color:#555;">${holidays.map(h => `${escHtml(h.name)} — ${escHtml(h.date)}`).join('<br>')}</div>`
    : '0 days, 0 hours';

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#222;">
    <h2 style="margin:0 0 4px;color:#2D6BB6;">Payroll — Michael — ${escHtml(dateFrom)} to ${escHtml(dateTo)}</h2>
    <table style="border-collapse:collapse;width:100%;max-width:480px;margin-top:12px;">
      <tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">Dates</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">${escHtml(dateFrom)} to ${escHtml(dateTo)}</td></tr>
      <tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">Worked hours</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">${safeHours}h ${safeMinutes}m (${regularDecimal.toFixed(2)})</td></tr>
      <tr><td style="padding:6px 10px;border-bottom:1px solid #eee;vertical-align:top;">Holidays</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">${holidaySection}</td></tr>
      <tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">Total hours</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">${grandDecimal.toFixed(2)}</td></tr>
      <tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">Rate</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">$${safeRate.toFixed(2)}/hour</td></tr>
      <tr><td style="padding:8px 10px;font-weight:700;">Total amount</td><td style="padding:8px 10px;text-align:right;font-weight:700;">$${totalAmount.toFixed(2)}</td></tr>
    </table>
  </div>`;

  try {
    await sendResendEmail({ to: SARAH_EMAIL, subject: `Payroll — Michael — ${dateFrom} to ${dateTo}`, html, type: 'michaelPayrollEmail' });
  } catch (err) {
    await logError({ endpoint: 'payroll-run-michael:email', error: err, session });
    return res.status(502).json({ error: `Could not send the email: ${err.message}` });
  }

  const supabase = getSupabaseAdmin();
  const runId = `payrun_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  try {
    const { error } = await supabase.from('ops_payroll_runs').insert({
      id: runId,
      data: {
        createdBy: session.id,
        createdByName: session.name || null,
        runType: 'michael_narrative',
        dateFrom,
        dateTo,
        hours: safeHours,
        minutes: safeMinutes,
        regularHours: regularDecimal,
        holidayDays: safeHolidayDays,
        holidayHours: safeHolidayHours,
        totalHours: grandDecimal,
        rate: safeRate,
        totalAmount,
        status: 'emailed',
      },
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    // The email already went out successfully at this point — a failed
    // persist is logged, never reported as a failed send.
    await logError({ endpoint: 'payroll-run-michael:persistRun', error: err, session });
  }

  return res.status(200).json({ ok: true, runId, totalAmount });
}
