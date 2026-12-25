// Server-side-only Hubstaff API client for the Hours Sync feature
// (spec: "Hubstaff → Payroll Hours Sync"). HUBSTAFF_PAT is a Hubstaff
// Organization API *access* token (hsoat_... — already a usable bearer
// token, not a refresh token) — sent directly as "Authorization: Bearer
// <HUBSTAFF_PAT>" on every request. No token exchange, no caching, no
// refresh, no DPoP: there is nothing to cache or refresh with this token
// type. A rejected token (401) is a dead end the server can't recover
// from on its own — the human has to issue a new one. Read-only against
// Hubstaff: this file never writes anything to Hubstaff.
const HUBSTAFF_REJECTED_MESSAGE = 'Hubstaff token rejected. Create a new one and update HUBSTAFF_PAT.';

async function hubstaffGet(path, params) {
  const token = process.env.HUBSTAFF_PAT;
  if (!token) throw new Error('HUBSTAFF_PAT is not configured on the server.');
  const url = new URL('https://api.hubstaff.com' + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach(item => url.searchParams.append(k + '[]', item));
    else url.searchParams.set(k, v);
  }
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 401) throw new Error(HUBSTAFF_REJECTED_MESSAGE);
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(json.message || `Hubstaff API error (${r.status}) on ${path}`);
  return json;
}

let _cachedOrgId = null;
export async function getOrganizationId() {
  if (_cachedOrgId) return _cachedOrgId;
  const json = await hubstaffGet('/v2/organizations', {});
  const org = (json.organizations || [])[0];
  if (!org) throw new Error('No Hubstaff organization found for this token.');
  _cachedOrgId = org.id;
  return _cachedOrgId;
}

// Returns [{ hubstaffUserId, name, email }] for every member of the org.
export async function listMembers() {
  const orgId = await getOrganizationId();
  const out = [];
  let pageStartId;
  for (;;) {
    const json = await hubstaffGet(`/v2/organizations/${orgId}/members`, {
      include: ['users'], page_limit: 500, page_start_id: pageStartId,
    });
    const usersById = Object.fromEntries((json.users || []).map(u => [u.id, u]));
    for (const m of json.members || []) {
      const u = usersById[m.user_id] || {};
      out.push({ hubstaffUserId: m.user_id, name: u.name || `User ${m.user_id}`, email: u.email || '' });
    }
    pageStartId = json.pagination?.next_page_start_id;
    if (!pageStartId) break;
  }
  return out;
}

// Sums tracked seconds per Hubstaff user_id per date, via the daily
// (pre-aggregated) Activities endpoint. Shared by the raw weekly total
// below and by the holiday-excluding individual pull further down.
// Returns { [hubstaffUserId]: { [date]: seconds } }.
async function trackedSecondsByUserDate(startDate, endDate) {
  const orgId = await getOrganizationId();
  const out = {};
  let pageStartId;
  for (;;) {
    const json = await hubstaffGet(`/v2/organizations/${orgId}/activities/daily`, {
      'date[start]': startDate, 'date[stop]': endDate, page_limit: 500, page_start_id: pageStartId,
    });
    for (const a of json.daily_activities || []) {
      out[a.user_id] = out[a.user_id] || {};
      out[a.user_id][a.date] = (out[a.user_id][a.date] || 0) + (a.tracked || 0);
    }
    pageStartId = json.pagination?.next_page_start_id;
    if (!pageStartId) break;
  }
  return out;
}

// Sums tracked seconds per Hubstaff user_id for the inclusive date range
// [startDate, endDate] (both 'YYYY-MM-DD') — raw total, exactly as
// Hubstaff reports it, with no holiday/time-off adjustment. Used by the
// weekly team payroll pull, whose calculator does not add holiday/PTO
// hours as a separate line — they must stay inside this total. Returns
// { [hubstaffUserId]: totalSeconds }.
export async function getWeeklyTrackedSecondsByUser(startDate, endDate) {
  const byUserDate = await trackedSecondsByUserDate(startDate, endDate);
  const totals = {};
  for (const [userId, dates] of Object.entries(byUserDate)) {
    totals[userId] = Object.values(dates).reduce((a, b) => a + b, 0);
  }
  return totals;
}

// Sums approved time-off seconds per Hubstaff user_id per date (both
// regular time off and an individual's own approved holiday request —
// see time_off_requests/time_off_request_days in Hubstaff's API). No
// date filter is sent on the request itself (its own span can start
// before our range) — results are filtered to [startDate, endDate]
// per-day below instead. Returns { [hubstaffUserId]: { [date]: seconds } }.
async function approvedTimeOffSecondsByUserDate(startDate, endDate) {
  const orgId = await getOrganizationId();
  const out = {};
  let pageStartId;
  for (;;) {
    const json = await hubstaffGet(`/v2/organizations/${orgId}/time_off_requests`, {
      status: 'approved', page_limit: 500, page_start_id: pageStartId,
    });
    for (const r of json.time_off_requests || []) {
      for (const day of r.time_off_request_days || []) {
        if (!day.date || day.date < startDate || day.date > endDate) continue;
        out[r.user_id] = out[r.user_id] || {};
        out[r.user_id][day.date] = (out[r.user_id][day.date] || 0) + (day.amount_used || 0);
      }
    }
    pageStartId = json.pagination?.next_page_start_id;
    if (!pageStartId) break;
  }
  return out;
}

// Sums *company* paid-holiday seconds per date (Hubstaff's separate
// Holidays API — a company holiday like Christmas may not have a
// corresponding time_off_requests row for every member at all, so that
// endpoint alone can miss it). The Holiday model is org-wide (no
// per-user field), so a paid holiday's credited seconds are treated as
// applying to any member on that date. Returns { [date]: seconds }.
async function paidCompanyHolidaySecondsByDate(startDate, endDate) {
  const orgId = await getOrganizationId();
  const out = {};
  let pageStartId;
  for (;;) {
    const json = await hubstaffGet(`/v2/organizations/${orgId}/holidays`, {
      'date[start]': startDate, 'date[stop]': endDate, page_limit: 500, page_start_id: pageStartId,
    });
    for (const h of json.holidays || []) {
      if (!h.paid || !h.date) continue;
      out[h.date] = Math.max(out[h.date] || 0, h.amount_used || 0);
    }
    pageStartId = json.pagination?.next_page_start_id;
    if (!pageStartId) break;
  }
  return out;
}

// Michael's individual pull only (api/payroll-run-michael.js shows
// holiday hours on their own line, so Hubstaff's tracked total must have
// any holiday/time-off credit it already folded in removed first, or the
// app double-counts it). The weekly team pull above is untouched — this
// is a separate function, not a shared one, by design. Per-day credit is
// the larger of an approved time-off request and a company holiday for
// that date (never summed — they can describe the same credited day
// twice), clamped at 0 so a day with only partial time off never drops
// real tracked time. Returns workedSeconds for the one requested user.
export async function getIndividualWorkedSecondsExcludingTimeOff(hubstaffUserId, startDate, endDate) {
  const [byUserDate, timeOffByUserDate, holidaySecondsByDate] = await Promise.all([
    trackedSecondsByUserDate(startDate, endDate),
    approvedTimeOffSecondsByUserDate(startDate, endDate),
    paidCompanyHolidaySecondsByDate(startDate, endDate),
  ]);
  const dates = byUserDate[hubstaffUserId] || byUserDate[Number(hubstaffUserId)] || {};
  const timeOffDates = timeOffByUserDate[hubstaffUserId] || timeOffByUserDate[Number(hubstaffUserId)] || {};
  let total = 0;
  for (const [date, trackedSeconds] of Object.entries(dates)) {
    const credit = Math.max(timeOffDates[date] || 0, holidaySecondsByDate[date] || 0);
    total += Math.max(0, trackedSeconds - credit);
  }
  return total;
}
