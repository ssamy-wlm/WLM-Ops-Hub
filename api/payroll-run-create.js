// The one real write-and-draft action for the TEAM payroll run flow
// (spec-payroll-gmail-draft.md §3–6). Runs ONLY on an explicit admin click
// (the front-end's "Create Gmail Draft" button) — never on load, login, or
// any sync/poll. Per-record writes only: one new ops_payroll_runs row, and
// one new ops_payroll_run_expenses row per manually-added expense line —
// never a whole-dataset replace, and never a write to ops_clients/
// ops_users/ops_admins/ops_payroll itself (this endpoint reads payroll data
// via the already-computed breakdown the client sends back from api/
// payroll-breakdown.js; it does not re-read or touch ops_payroll).
import crypto from 'crypto';
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';
import { getGmailAccessToken } from '../lib/gmailAuth.js';
import { createGmailDraft } from '../lib/gmailDraft.js';
import { generatePayrollXlsxBuffer } from '../lib/payrollXlsx.js';

function money(n) { return (Number(n) || 0).toFixed(2); }

function buildBodyText({ periodLabel, employees, expenses, payrollTotal, expensesTotal, grandTotal }) {
  const lines = [
    `Payroll breakdown — ${periodLabel}`,
    '',
    ...employees.map(e => `• ${e.name || e.userId}: ${e.hours || 0}h${e.otHours ? ` + ${e.otHours}h OT` : ''} = $${money(e.totalPay)}`),
    '',
    `Payroll total: $${money(payrollTotal)}`,
  ];
  if (expenses && expenses.length) {
    lines.push('', 'Additional expenses:', ...expenses.map(x => `• ${x.description}${x.category ? ` (${x.category})` : ''}: $${money(x.amount)}`));
    lines.push(`Expenses total: $${money(expensesTotal)}`);
  }
  lines.push('', `Grand total: $${money(grandTotal)}`, '', 'Full per-employee breakdown is attached as an Excel file.');
  return lines.join('\n');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'payroll-run-create', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  if (tierOf(session) !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

  const { periodLabel, periodStart, periodEnd, employees, expenses, toEmail, ccEmail } = req.body || {};
  if (!periodLabel || !periodStart || !periodEnd) return res.status(400).json({ error: '"periodLabel", "periodStart", "periodEnd" are required' });
  if (!Array.isArray(employees) || !employees.length) return res.status(400).json({ error: '"employees" must be a non-empty array — the already-computed breakdown from /api/payroll-breakdown' });
  const safeExpenses = Array.isArray(expenses) ? expenses.filter(x => x && typeof x.description === 'string' && x.description.trim() && Number.isFinite(Number(x.amount))) : [];

  const payrollTotal = employees.reduce((s, e) => s + (Number(e.totalPay) || 0), 0);
  const expensesTotal = safeExpenses.reduce((s, x) => s + Number(x.amount), 0);
  const grandTotal = payrollTotal + expensesTotal;

  const supabase = getSupabaseAdmin();

  let accessToken;
  try {
    ({ accessToken } = await getGmailAccessToken(supabase));
  } catch (err) {
    await logError({ endpoint: 'payroll-run-create:gmailAuth', error: err, session });
    return res.status(409).json({ error: err.message });
  }

  let xlsxBuffer;
  try {
    xlsxBuffer = await generatePayrollXlsxBuffer({ periodLabel, employees, expenses: safeExpenses });
  } catch (err) {
    await logError({ endpoint: 'payroll-run-create:xlsx', error: err, session });
    return res.status(500).json({ error: `Could not generate the Excel file: ${err.message}` });
  }

  const subject = `Payroll breakdown — ${employees.map(e => e.name || e.userId).join(', ')} — ${periodLabel}`;
  const bodyText = buildBodyText({ periodLabel, employees, expenses: safeExpenses, payrollTotal, expensesTotal, grandTotal });
  const filename = `payroll-${periodStart}-to-${periodEnd}.xlsx`;

  let draftResult;
  try {
    draftResult = await createGmailDraft({
      accessToken,
      to: (toEmail || '').trim() || null,
      cc: (ccEmail || '').trim() || null,
      subject,
      bodyText,
      attachment: {
        filename,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        base64: xlsxBuffer.toString('base64'),
      },
    });
  } catch (err) {
    await logError({ endpoint: 'payroll-run-create:gmailDraft', error: err, session });
    return res.status(502).json({ error: `Could not create the Gmail draft: ${err.message}` });
  }

  const runId = `payrun_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const expenseRows = safeExpenses.map(x => ({
    id: `payrunexp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    data: { runId, description: x.description.trim(), amount: Number(x.amount), category: x.category || null },
  }));

  try {
    if (expenseRows.length) {
      const { error } = await supabase.from('ops_payroll_run_expenses').insert(expenseRows);
      if (error) throw new Error(`ops_payroll_run_expenses: ${error.message}`);
    }
    const { error: runError } = await supabase.from('ops_payroll_runs').insert({
      id: runId,
      data: {
        createdBy: session.id,
        createdByName: session.name || null,
        runType: 'team',
        periodLabel,
        periodStart,
        periodEnd,
        employeeIds: employees.map(e => e.userId),
        expenseIds: expenseRows.map(r => r.id),
        payrollTotal,
        expensesTotal,
        grandTotal,
        status: 'draft_created',
        gmailDraftId: draftResult.draftId,
      },
    });
    if (runError) throw new Error(`ops_payroll_runs: ${runError.message}`);
  } catch (err) {
    // The Gmail draft was already created successfully at this point — a
    // failure to persist the run record is logged but must not be reported
    // as a failed draft (it isn't one); the admin still has a real draft to
    // review in Gmail, it just won't show up in this app's own run history.
    await logError({ endpoint: 'payroll-run-create:persistRun', error: err, session, extra: { gmailDraftId: draftResult.draftId } });
  }

  return res.status(200).json({ ok: true, runId, gmailDraftId: draftResult.draftId, payrollTotal, expensesTotal, grandTotal });
}
