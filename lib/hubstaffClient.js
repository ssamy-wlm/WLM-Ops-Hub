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

// Sums approved time-off/holiday seconds per Hubstaff user_id per date
// (both regular time off and company holidays — Hubstaff's own "tracked"
// total for a day includes an approved time-off/holiday request's hours
// for that day, confirmed against real December data, which is what lets
// getWeeklyTrackedSecondsByUser subtract them back out). No date filter
// is sent (the request's own span can start before our range) — results
// are filtered to [startDate, endDate] per-day below instead. Returns
// { [hubstaffUserId]: { [date]: seconds } }.
async function getApprovedTimeOffSecondsByUserDate(startDate, endDate) {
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

// Sums tracked seconds per Hubstaff user_id for the inclusive date range
// [startDate, endDate] (both 'YYYY-MM-DD'), via the daily (pre-aggregated)
// Activities endpoint — Hubstaff has no raw session GET and no "matches the
// web report" endpoint; daily Activities is the supported source for totals
// (per the spec), minus any approved time-off/holiday seconds already
// folded into that total for the same day (clamped at 0 per day, so a day
// with only partial time off never drops real tracked time, and a day
// with no time off at all is completely unchanged). Returns
// { [hubstaffUserId]: totalSeconds }.
export async function getWeeklyTrackedSecondsByUser(startDate, endDate) {
  const orgId = await getOrganizationId();
  const trackedByUserDate = {};
  let pageStartId;
  for (;;) {
    const json = await hubstaffGet(`/v2/organizations/${orgId}/activities/daily`, {
      'date[start]': startDate, 'date[stop]': endDate, page_limit: 500, page_start_id: pageStartId,
    });
    for (const a of json.daily_activities || []) {
      trackedByUserDate[a.user_id] = trackedByUserDate[a.user_id] || {};
      trackedByUserDate[a.user_id][a.date] = (trackedByUserDate[a.user_id][a.date] || 0) + (a.tracked || 0);
    }
    pageStartId = json.pagination?.next_page_start_id;
    if (!pageStartId) break;
  }

  const timeOffByUserDate = await getApprovedTimeOffSecondsByUserDate(startDate, endDate);

  const totals = {};
  for (const [userId, dates] of Object.entries(trackedByUserDate)) {
    let total = 0;
    for (const [date, trackedSeconds] of Object.entries(dates)) {
      const timeOff = (timeOffByUserDate[userId] || {})[date] || 0;
      total += Math.max(0, trackedSeconds - timeOff);
    }
    totals[userId] = total;
  }
  return totals;
}
