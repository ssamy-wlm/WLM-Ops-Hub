// Generates the canonical payroll-run .xlsx export, per spec-payroll-gmail-
// draft.md §4. Canonical column format (a superset standardizing the six
// inconsistent sample exports Sarah already sends David — Hours/OT columns
// present some weeks and missing others, a stray one-off column in one
// file, a hand-typed "$241.62 + $960" in a single Total Pay cell):
//
//   Name | Role | Pay Rate | Hours Worked | OT Hours | OT Rate | OT Pay |
//   Additional Expenses | Total Pay | Period
//
// Hours/OT cells are left BLANK (not zero, not the column dropped) when not
// applicable, matching the spec's own instruction. "Additional Expenses" is
// a run-level concept (the manually-added line items from §3), not tied to
// any one employee, so every per-employee row's own "Additional Expenses"
// cell is blank and that per-employee "Total Pay" cell is payroll-only
// (hours × rate ± OT) — never has an expense folded into it. The expenses
// themselves are shown itemized in their own block below the employee
// table, per the spec's explicit "NOT jammed into the Total Pay cell"
// instruction, followed by a payroll subtotal, an expenses subtotal, and
// one combined grand total.
import ExcelJS from 'exceljs';

const HEADER = ['Name', 'Role', 'Pay Rate', 'Hours Worked', 'OT Hours', 'OT Rate', 'OT Pay', 'Additional Expenses', 'Total Pay', 'Period'];

function money(n) {
  return typeof n === 'number' && !Number.isNaN(n) ? n : null;
}

export async function generatePayrollXlsxBuffer({ periodLabel, employees, expenses }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'WebLight Media Operations Hub';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Payroll');
  sheet.columns = HEADER.map(h => ({ header: h, width: Math.max(14, h.length + 2) }));
  sheet.getRow(1).font = { bold: true };

  let payrollTotal = 0;
  (employees || []).forEach(e => {
    payrollTotal += e.totalPay || 0;
    sheet.addRow([
      e.name || '',
      e.role || '',
      money(e.rate),
      money(e.hours),
      e.otHours ? money(e.otHours) : null,
      e.otHours ? money(e.otRate) : null,
      e.otHours ? money(e.otPay) : null,
      null, // Additional Expenses — run-level, shown in its own block below
      money(e.totalPay) ?? 0,
      periodLabel || '',
    ]);
  });

  const payrollTotalRow = sheet.addRow(['Payroll Total', '', '', '', '', '', '', '', payrollTotal, periodLabel || '']);
  payrollTotalRow.font = { bold: true };

  sheet.addRow([]);

  let expensesTotal = 0;
  if (Array.isArray(expenses) && expenses.length) {
    const expHeaderRow = sheet.addRow(['Additional Expenses', 'Description', 'Amount', 'Category']);
    expHeaderRow.font = { bold: true };
    expenses.forEach(x => {
      expensesTotal += x.amount || 0;
      sheet.addRow(['', x.description || '', money(x.amount) ?? 0, x.category || '']);
    });
    const expTotalRow = sheet.addRow(['', 'Expenses Subtotal', expensesTotal, '']);
    expTotalRow.font = { bold: true };
    sheet.addRow([]);
  }

  const grandTotalRow = sheet.addRow(['Grand Total (Payroll + Expenses)', '', '', '', '', '', '', expensesTotal || '', payrollTotal + expensesTotal, periodLabel || '']);
  grandTotalRow.font = { bold: true };

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

export { HEADER as PAYROLL_XLSX_HEADER };
