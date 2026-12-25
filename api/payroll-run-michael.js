// Michael's timesheet email (simplified 2026-12-25): his Hubstaff hours
// for an admin-picked, inclusive date range (filled via the "Pull from
// Hubstaff" button, see api/hubstaff-sync.js action 'michaelPreview', but
// editable before sending), plus holiday hours and rate, emailed straight
// to the admin — no Gmail drafts anymore (see the removed Payroll Run →
// Gmail Draft feature). Same send mechanism as the weekly Hubstaff
// payroll email (api/hubstaff-sync.js action 'email' → sendResendEmail).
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

  const { dateFrom, dateTo, hours, minutes, holidayHours, rate } = req.body || {};
  if (!dateFrom || !dateTo || typeof dateFrom !== 'string' || typeof dateTo !== 'string') {
    return res.status(400).json({ error: '"dateFrom" and "dateTo" (YYYY-MM-DD) are required' });
  }
  const safeHours = Number(hours) || 0;
  const safeMinutes = Number(minutes) || 0;
  const holiday = Number(holidayHours) || 0;
  const safeRate = Number(rate);
  if (!Number.isFinite(safeRate) || safeRate <= 0) return res.status(400).json({ error: '"rate" must be a positive number' });

  const regularDecimal = toDecimalHours(safeHours, safeMinutes);
  const grandDecimal = Math.round((regularDecimal + holiday) * 100) / 100;
  const totalAmount = Math.round(safeRate * grandDecimal * 100) / 100;

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#222;">
    <h2 style="margin:0 0 4px;color:#2D6BB6;">Payroll — Michael — ${escHtml(dateFrom)} to ${escHtml(dateTo)}</h2>
    <table style="border-collapse:collapse;width:100%;max-width:480px;margin-top:12px;">
      <tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">Dates</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">${escHtml(dateFrom)} to ${escHtml(dateTo)}</td></tr>
      <tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">Hours</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">${safeHours}h ${safeMinutes}m (${regularDecimal.toFixed(2)})</td></tr>
      ${holiday > 0 ? `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">Holiday/PTO hours</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">${holiday}</td></tr>` : ''}
      <tr><td style="padding:6px 10px;border-bottom:1px solid #eee;">Rate</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;">$${safeRate.toFixed(2)}/hour</td></tr>
      <tr><td style="padding:8px 10px;font-weight:700;">Total</td><td style="padding:8px 10px;text-align:right;font-weight:700;">$${totalAmount.toFixed(2)}</td></tr>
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
        holidayHours: holiday,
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
