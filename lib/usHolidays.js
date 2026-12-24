// US paid-holiday calendar (2026-11-17, corrected 2026-12-22 — the real
// list is only New Year's Day and Christmas Day). Moved HERE (2026-12-24)
// from api/cron-overdue-check.js, which previously defined this itself,
// so lib/resendClient.js's own US-holiday email suppression (see that
// file) reads the exact SAME list, not a second hand-copy that could
// drift — api/cron-overdue-check.js now imports from here too (see that
// file's own import). index.html/user.html keep their own separate
// hand-duplicated copies (CLAUDE.md rule #3 — zero shared code across the
// three browser frontends, which run no Node modules at all and can't
// import this file).
//
// Computed on the fly, every call, never written to any table (rule #2 —
// no load-time or background data mutation).
function _usDs(y, m, d) { return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
export function usHolidaysForYear(year) {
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
