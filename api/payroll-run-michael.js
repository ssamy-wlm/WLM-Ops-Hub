// Michael's semi-monthly NARRATIVE payroll run (spec-payroll-gmail-draft.md
// §4b) — a plain-text email draft, not the team spreadsheet. His hours are
// entered manually per run (his schedule is occasional/irregular, which is
// exactly why this is an editable draft, never an auto-send) as whole
// hours + minutes per week, plus an optional Final Day entry and optional
// holiday/PTO hours. This endpoint only computes and drafts; it has no
// timesheet/tracker data of its own to read (out of scope, no Hubstaff).
//
// Runs ONLY on an explicit admin click, writes only a new ops_payroll_runs
// row (run_type: 'michael_narrative') — same per-record, no-page-load-write
// discipline as api/payroll-run-create.js.
import crypto from 'crypto';
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';
import { getGmailAccessToken } from '../lib/gmailAuth.js';
import { createGmailDraft } from '../lib/gmailDraft.js';

// "16:08 = 16.13h, NOT 16.08" — true H+M/60 decimal conversion, never a
// literal decimal-point substitution of the minutes digits.
function toDecimalHours(hours, minutes) {
  return Math.round((Number(hours || 0) + Number(minutes || 0) / 60) * 100) / 100;
}

function formatHoursMinutes(hours, minutes) {
  const h = Number(hours || 0), m = Number(minutes || 0);
  const parts = [];
  if (h || !m) parts.push(`${h} hour${h === 1 ? '' : 's'}`);
  if (m) parts.push(`${m} minute${m === 1 ? '' : 's'}`);
  return parts.join(' ');
}

function buildMichaelBody({ runLetter, month, weeks, finalDay, holidayHours, rate }) {
  const lines = [
    'Hi David,',
    '',
    runLetter === 'B'
      ? `Here is the rest of Michael's timesheet for ${month}:`
      : `Here is Michael's ${month} timesheet:`,
    '',
  ];

  let totalMinutes = 0;
  weeks.forEach((w, i) => {
    totalMinutes += Number(w.hours || 0) * 60 + Number(w.minutes || 0);
    lines.push(`Week ${w.weekNumber ?? i + 1}: ${formatHoursMinutes(w.hours, w.minutes)}`);
  });
  if (finalDay && (finalDay.hours || finalDay.minutes)) {
    totalMinutes += Number(finalDay.hours || 0) * 60 + Number(finalDay.minutes || 0);
    lines.push(`Final Day (${finalDay.date}): ${formatHoursMinutes(finalDay.hours, finalDay.minutes)}`);
  }

  const totalH = Math.floor(totalMinutes / 60);
  const totalM = totalMinutes % 60;
  const regularDecimal = toDecimalHours(totalH, totalM);
  const holiday = Number(holidayHours || 0);
  const grandDecimal = Math.round((regularDecimal + holiday) * 100) / 100;

  lines.push('', `Total Hours: ${formatHoursMinutes(totalH, totalM)} (${regularDecimal.toFixed(2)} hours)`);
  if (holiday > 0) {
    lines.push(`${regularDecimal.toFixed(2)} regular + ${holiday} holiday = ${grandDecimal.toFixed(2)}`);
  }
  lines.push('', `Rate: $${Number(rate).toFixed(2)}/hour`, `Total Amount: $${(Number(rate) * grandDecimal).toFixed(2)}`);
  lines.push('', '📎 Remember to attach Michael\'s timesheet screenshots from the tracker before sending — the app has no tracker integration to pull these automatically.');

  return { bodyText: lines.join('\n'), regularDecimal, holiday, grandDecimal, totalAmount: Number(rate) * grandDecimal };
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

  const { runLetter, month, periodLabel, periodStart, periodEnd, weeks, finalDay, holidayHours, rate, toEmail, ccEmail } = req.body || {};
  if (runLetter !== 'A' && runLetter !== 'B') return res.status(400).json({ error: '"runLetter" must be "A" or "B"' });
  if (!month || typeof month !== 'string') return res.status(400).json({ error: '"month" is required' });
  if (!Array.isArray(weeks) || !weeks.length) return res.status(400).json({ error: '"weeks" must be a non-empty array of {weekNumber, hours, minutes}' });
  if (!periodLabel || !periodStart || !periodEnd) return res.status(400).json({ error: '"periodLabel", "periodStart", "periodEnd" are required' });
  const safeRate = Number(rate);
  if (!Number.isFinite(safeRate) || safeRate <= 0) return res.status(400).json({ error: '"rate" must be a positive number' });

  const { bodyText, regularDecimal, holiday, grandDecimal, totalAmount } = buildMichaelBody({ runLetter, month, weeks, finalDay, holidayHours, rate: safeRate });
  const subject = `Payroll breakdown — Michael — ${periodLabel}`;

  const supabase = getSupabaseAdmin();

  let accessToken;
  try {
    ({ accessToken } = await getGmailAccessToken(supabase));
  } catch (err) {
    await logError({ endpoint: 'payroll-run-michael:gmailAuth', error: err, session });
    return res.status(409).json({ error: err.message });
  }

  let draftResult;
  try {
    draftResult = await createGmailDraft({
      accessToken,
      to: (toEmail || '').trim() || null,
      cc: (ccEmail || '').trim() || null,
      subject,
      bodyText,
      attachment: null, // no .xlsx for Michael's narrative mode — see file header comment
    });
  } catch (err) {
    await logError({ endpoint: 'payroll-run-michael:gmailDraft', error: err, session });
    return res.status(502).json({ error: `Could not create the Gmail draft: ${err.message}` });
  }

  const runId = `payrun_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  try {
    const { error } = await supabase.from('ops_payroll_runs').insert({
      id: runId,
      data: {
        createdBy: session.id,
        createdByName: session.name || null,
        runType: 'michael_narrative',
        runLetter,
        periodLabel,
        periodStart,
        periodEnd,
        regularHours: regularDecimal,
        holidayHours: holiday,
        totalHours: grandDecimal,
        rate: safeRate,
        totalAmount,
        status: 'draft_created',
        gmailDraftId: draftResult.draftId,
      },
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    // Same reasoning as payroll-run-create.js: the draft already exists at
    // this point, so a failed persist is logged, never reported as a
    // failed draft.
    await logError({ endpoint: 'payroll-run-michael:persistRun', error: err, session, extra: { gmailDraftId: draftResult.draftId } });
  }

  return res.status(200).json({ ok: true, runId, gmailDraftId: draftResult.draftId, totalAmount });
}
