// US paid-holiday calendar (2026-11-17, corrected 2026-12-22 — the real
// list is only New Year's Day and Christmas Day; 2027-only override added
// 2026-12-28 per the approved Calendar_2027 sheet). Moved HERE (2026-12-24)
// from api/cron-overdue-check.js, which previously defined this itself,
// so lib/resendClient.js's own US-holiday email suppression (see that
// file) reads the exact SAME list, not a second hand-copy that could
// drift — api/cron-overdue-check.js and api/payroll-run-michael.js now
// import from here too (see each file's own import). index.html/user.html
// keep their own separate hand-duplicated copies (CLAUDE.md rule #3 —
// zero shared code across the three browser frontends, which run no Node
// modules at all and can't import this file).
//
// Computed on the fly, every call, never written to any table (rule #2 —
// no load-time or background data mutation).
//
// 2027 is an exact, approved 10-day list from the company's Calendar_2027
// sheet — it REPLACES the default 2-day rule for 2027 only. 2026 and
// earlier are untouched; any year after 2027 keeps falling back to the
// default 2-day rule until a new list is approved for it (per the
// instruction — never silently extend the 2027 list to later years).
function _usDs(y, m, d) { return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
const US_HOLIDAYS_2027 = [
  { date: '2027-01-01', name: "New Year's Day" },
  { date: '2027-01-18', name: 'Martin Luther King Jr. Day' },
  { date: '2027-05-31', name: 'Memorial Day' },
  { date: '2027-07-05', name: 'Independence Day (substitute)' },
  { date: '2027-09-06', name: 'Labor Day' },
  { date: '2027-11-25', name: 'Thanksgiving Day' },
  { date: '2027-11-26', name: 'Black Friday' },
  { date: '2027-12-24', name: 'Christmas Eve' },
  { date: '2027-12-25', name: 'Christmas Day' },
  { date: '2027-12-31', name: "New Year's Eve" },
];
export function usHolidaysForYear(year) {
  if (year === 2027) return US_HOLIDAYS_2027.slice();
  return [
    { date: _usDs(year, 1, 1), name: "New Year's Day" },
    { date: _usDs(year, 12, 25), name: 'Christmas Day' },
  ];
}

// Fail-open by design: a bug in the date math returns null/false rather
// than throwing — this must never be able to crash a suppression loop
// (alerts, email sends) and silently drop something for everyone, US and
// Egypt alike. Scoped to team==='US' at every call site, never applied
// unconditionally.
export function isUsHolidayDate(dateStr) {
  try {
    const year = Number(String(dateStr || '').slice(0, 4));
    if (!year || !dateStr) return null;
    return usHolidaysForYear(year).find(h => h.date === dateStr) || null;
  } catch { return null; }
}

export function anyUsHolidayInRange(startStr, endStr) {
  try {
    if (!startStr || !endStr) return false;
    let d = new Date(`${startStr}T00:00:00Z`);
    const end = new Date(`${endStr}T00:00:00Z`);
    while (d <= end) {
      if (isUsHolidayDate(d.toISOString().slice(0, 10))) return true;
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return false;
  } catch { return false; }
}
