// Server-side-only Hubstaff API client for the Hours Sync feature
// (spec: "Hubstaff → Payroll Hours Sync"). HUBSTAFF_PAT is an Organization
// API *refresh* token (Hubstaff's own terminology — not a usable bearer
// token on its own); exchanged here for a real access token (valid 24h,
// cached in-memory per warm serverless instance, refreshed only on 401 or
// when the cached one is missing/near expiry — never on every request).
// Read-only against Hubstaff: this file never writes anything to Hubstaff.
let _cachedAccessToken = null; // { token, expiresAt }

async function exchangeAccessToken() {
  const refreshToken = process.env.HUBSTAFF_PAT;
  if (!refreshToken) throw new Error('HUBSTAFF_PAT is not configured on the server.');
  const r = await fetch('https://account.hubstaff.com/access_tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || !json.access_token) throw new Error(json.message || `Hubstaff auth exchange failed (${r.status})`);
  // expires_in is seconds (documented ~24h); 60s safety buffer before expiry.
  _cachedAccessToken = { token: json.access_token, expiresAt: Date.now() + (Number(json.expires_in) || 86400) * 1000 - 60000 };
  return _cachedAccessToken.token;
}

async function getAccessToken() {
  if (_cachedAccessToken && _cachedAccessToken.expiresAt > Date.now()) return _cachedAccessToken.token;
  return exchangeAccessToken();
}

async function hubstaffGet(path, params) {
  const url = new URL('https://api.hubstaff.com' + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach(item => url.searchParams.append(k + '[]', item));
    else url.searchParams.set(k, v);
  }
  let token = await getAccessToken();
  let r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 401) {
    // Refresh once and retry — never refresh pre-emptively on every call.
    token = await exchangeAccessToken();
    r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  }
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

// Sums tracked seconds per Hubstaff user_id for the inclusive date range
// [startDate, endDate] (both 'YYYY-MM-DD'), via the daily (pre-aggregated)
// Activities endpoint — Hubstaff has no raw session GET and no "matches the
// web report" endpoint; daily Activities is the supported source for totals
// (per the spec). Returns { [hubstaffUserId]: totalSeconds }.
export async function getWeeklyTrackedSecondsByUser(startDate, endDate) {
  const orgId = await getOrganizationId();
  const totals = {};
  let pageStartId;
  for (;;) {
    const json = await hubstaffGet(`/v2/organizations/${orgId}/activities/daily`, {
      'date[start]': startDate, 'date[stop]': endDate, page_limit: 500, page_start_id: pageStartId,
    });
    for (const a of json.daily_activities || []) {
      totals[a.user_id] = (totals[a.user_id] || 0) + (a.tracked || 0);
    }
    pageStartId = json.pagination?.next_page_start_id;
    if (!pageStartId) break;
  }
  return totals;
}
