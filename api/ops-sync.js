// Replaces PUT /api/cloud-data. Instead of overwriting the whole shared
// record, this endpoint upserts ONLY the specific rows the caller says
// changed. There is no "replace all" code path anywhere in this file, which
// is what makes the old "empty/stale browser silently wipes everyone else's
// data" bug structurally impossible here — a browser with a stale or empty
// local cache simply has nothing to send.
//
// Body shape: { changes: { users?, admins?, clients?, goals?, feed?,
// messages?, roadmapTasks?, timeOffRequests?, timeOffLedger?, payroll?,
// summaries?, settings?, orgNodes?, orgLinks?, catalogSuggestions?,
// notifications?, salesFunnel?, salesFunnelGrants?, tasks?, commissions?,
// commissionGrants? },
// tombstones?: { users?: [ids], orgNodes?: [ids], orgLinks?: [ids], taskIds?: [ids] },
// restoreUserIds?: [ids] }
//
// orgNodes/orgLinks tombstones set `deleted_at` on the targeted row(s) in
// place (ops_org_nodes/ops_org_links) rather than a separate exclusion
// table — those tables already carry/gain a `deleted_at` column for this
// exact purpose (see the migration adding it to ops_org_links). ops-state.js
// filters both on `deleted_at is null`. Never a hard SQL DELETE.
//
// tombstones.taskIds is the one exception to that: ops_tasks has no
// deleted_at column at all, so "undo this import" (Task Assignments/Daily
// Tasks) really does issue a hard SQL DELETE against ops_tasks — see the
// dedicated block below for the permission scoping (admin: any id;
// member: only a task where they themselves are assignedById).
//
// Every array in `changes` is a list of ONLY the records that actually
// changed (new or edited) — never the full dataset. Role comes from the
// signed session token, never from the request body.
//
// Notifications (assignment / time-off decision / new message) are NEVER
// created via `changes.notifications` — the client can only mark its own
// rows read there. Every notification row is created server-side, inside
// the clients/timeOffRequests/messages write paths below, at the exact
// moment the triggering write happens in THIS request (current row already
// fetched vs. incoming row in the same request body) — never by a
// page-load or scheduled scan diffing old vs new state over time. That
// load-time whole-record diffing pattern is what corrupted data before and
// is deliberately not used anywhere in this file.

import crypto from 'crypto';
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { requireSession, tierOf, canEditUsers } from '../lib/opsSession.js';
import { sendResendEmail, buildEmailHtml, buildPlainEmailHtml, DAVID_EMAIL, isEmailSuppressedForDavid } from '../lib/resendClient.js';
import { portalLinkForRole } from '../lib/portalLink.js';

// Re-exported so this file's own existing importers (api/send-assignment-
// email.js, api/cron-weekly-team-completion.js, api/cron-pto-report.js)
// needed no import-path change when this moved to lib/resendClient.js
// (2026-09-28) — see that file's own comment for why it lives there now.
export { DAVID_EMAIL, isEmailSuppressedForDavid };
import { logError } from '../lib/errorLog.js';
import { isHashed, hashPassword, verifyPassword } from '../lib/passwordHash.js';
import { clampToWeekday } from '../lib/dateUtils.js';
import { isWithinQuietHours } from '../lib/quietHours.js';

// NOTE: the Blob-era task-change email notifications (api/_task-notifications.js)
// are deferred to a follow-up PR — they depended on the whole-record diffing
// this endpoint intentionally no longer does. On-demand assignment emails
// (api/send-assignment-email.js) are untouched and still work.

// Three access bands (see lib/opsSession.js tierOf() for the level mapping):
//   'super'   — unrestricted.
//   'manager' — every other admin level: team + client management, but NOT
//               payroll/pay rates and NOT business settings/org chart/roadmap.
//   'member'  — clients only, restricted to their own assigned items.
// Dropped for members outright (never a legitimate member write); within the
// isAdmin branch below, admins/roadmapTasks/orgNodes/orgLinks/timeOffLedger/
// settings are further narrowed to tier === 'super' only.
const ADMIN_TABLES = new Set(['users', 'admins', 'roadmapTasks', 'timeOffLedger', 'payroll', 'summaries', 'orgNodes', 'orgLinks', 'settings', 'commissions']);
const PAYROLL_FIELDS = ['payRate', 'hours'];

// Sales Funnel access level resolution — kept identical to (but deliberately
// not imported from) api/ops-state.js's own copy, same duplicate-not-shared
// convention as every other cross-file helper in this codebase. A row whose
// own admin `level` is super/owner always resolves to 'owner'; otherwise an
// explicit salesFunnelLevel wins, falling back to 'editor' for a legacy
// salesFunnelAccess:true (from before the 3-tier upgrade) so nobody's access
// silently changes — this is read-only, recomputed fresh every request,
// never written back, so there is no migration step to run.
const FUNNEL_SUPER_LEVELS = new Set(['super', 'owner']);
function funnelLevelOf(row) {
  if (FUNNEL_SUPER_LEVELS.has(row?.level)) return 'owner';
  if (row?.salesFunnelLevel) return row.salesFunnelLevel;
  if (row?.salesFunnelAccess === true) return 'editor';
  return null;
}

function hasContent(v) { return v !== undefined && v !== null && v !== ''; }

// ── per-table row guards: never let an empty/missing record overwrite a real one ──
function validUserOrAdmin(row) {
  return row && typeof row === 'object' && hasContent(row.id) && (hasContent(row.name) || hasContent(row.email));
}
function validClient(row) {
  return row && typeof row === 'object' && hasContent(row.id) && hasContent(row.name);
}
function validGeneric(row) {
  return row && typeof row === 'object' && hasContent(row.id);
}
// Commissions (Phase 1): a row must at least identify who it's for and
// which month — mirrors validUserOrAdmin/validClient's "shape check
// before it's allowed near the DB" convention above.
function validCommissionRow(row) {
  return row && typeof row === 'object' && hasContent(row.id) && hasContent(row.recipientId)
    && (row.recipientType === 'user' || row.recipientType === 'admin') && hasContent(row.month);
}
// commissionPercent is a separate, explicit guard from the shape check
// above (own clear rejection reason, CLAUDE.md rule #4's "reject the whole
// record with a clear reason, never a silent partial merge" convention) —
// the client auto-fills a default (month net >= $20,000 -> 10, else 5) but
// the admin can override to either value; anything else is rejected
// outright, never coerced to the nearest valid value.
function validCommissionPercent(row) {
  return row.commissionPercent === 5 || row.commissionPercent === 10;
}
// net and the commission total are ALWAYS recomputed here from entries[]/
// commissionPercent, never trusted from the client — same "server owns the
// math" discipline CLAUDE.md's rule #4 already applies to role/tier,
// applied here to the dollar figures themselves. Contractor was removed
// entirely (2026-09-11 rework) — entries are just {client, gross, adSpend,
// net}. Each entry's net defaults to (gross - adSpend); a client-supplied
// override is honored only when it's a real number, >= 0, and <= gross —
// anything else (missing, NaN, negative, or greater than gross) falls back
// to the default rather than rejecting the whole row, since a single bad
// entry shouldn't block every other client's line on the same month.
// commissionPercent itself is validated separately (validCommissionPercent,
// above) BEFORE this ever runs — by the time recomputeCommission sees a
// row, commissionPercent is already known to be exactly 5 or 10.
// updatedBy/updatedByName are stamped server-side from the caller's own
// verified session (2026-09-11 fix) — the client previously sent a field
// called `updatedBy` holding a plain display-name string it read off its
// own local admin object, and there was no `updatedByName` at all, so the
// stored row genuinely never had that key (hence reading NULL). Matches
// every other "who did this" field already established in this file
// (reportedMisassignedByName, requestedByName, submittedByName,
// reviewedByName, createdByName/updatedByName on the sibling feature at
// the client-write block below) — never trusted from the client, always
// the resolved session. Whatever the client sends for either key here is
// completely ignored: the spread below runs BEFORE these two overrides,
// so they always win regardless of what `row` contains.
function recomputeCommission(row, session) {
  const entries = Array.isArray(row.entries) ? row.entries.map(e => {
    const gross = Number(e?.gross) || 0;
    const adSpend = Number(e?.adSpend) || 0;
    // Net can be entered directly (the agency fee) when there's no gross/
    // ad-spend to derive it from — honor a provided net >= 0 regardless of
    // gross. The old `overrideNet <= gross` cap silently REJECTED a real
    // typed net whenever gross was blank/0, falling back to gross-adSpend and
    // producing a NEGATIVE net (e.g. agency fee typed into Ad spend with a
    // blank Gross gave net = 0 - adSpend). The auto-fill is now floored at 0
    // so a blank gross can never drive the commission negative either.
    const hasNet = e?.net !== undefined && e?.net !== null && e?.net !== '';
    const overrideNet = Number(e?.net);
    const defaultNet = Math.max(0, gross - adSpend);
    const net = (hasNet && Number.isFinite(overrideNet) && overrideNet >= 0) ? overrideNet : defaultNet;
    // Per-client rate: each entry may carry its own rate (%), so a month can
    // mix rates (e.g. one client at 10%, the rest at 5%). A finite rate >= 0
    // is kept per entry; an entry with no rate of its own falls back to the
    // month-level default (`commissionPercent`) below — which preserves every
    // legacy record (entries with no `rate`) exactly as before.
    const rateNum = Number(e?.rate);
    const rate = (e?.rate !== undefined && e?.rate !== null && e?.rate !== '' && Number.isFinite(rateNum) && rateNum >= 0) ? rateNum : null;
    const entry = { client: e?.client || '', gross, adSpend, net };
    if (rate !== null) entry.rate = rate;
    return entry;
  }) : [];
  const monthNet = entries.reduce((s, e) => s + e.net, 0);
  const commissionPercent = row.commissionPercent;
  const defaultPct = Number(commissionPercent);
  // Commission = sum over entries of net * that entry's effective rate. An
  // entry with no rate of its own uses the month-level default; a record with
  // no per-entry rates at all therefore computes exactly month-net * default,
  // identical to the old single-rate behavior.
  const computedCommission = entries.reduce((s, e) => {
    const r = (e.rate !== undefined && e.rate !== null) ? e.rate : (Number.isFinite(defaultPct) ? defaultPct : 0);
    return s + e.net * (r / 100);
  }, 0);
  return { ...row, entries, computedCommission, commissionPercent, updatedBy: session.id, updatedByName: session.name };
}

// A NEW incoming ops_users/ops_admins row may carry a plaintext password
// (account creation, an admin/manager password reset, "Grant manager role"'s
// initial password) — the client only ever sends a fresh plaintext value
// here, never an existing hash round-tripped back (see api/ops-state.js's
// unconditional password strip), so hash any password field present before
// it reaches storage. isHashed() guards against double-hashing in the
// unlikely event a hash rides along anyway.
function hashIncomingPasswords(rows) {
  return rows.map(r => (hasContent(r.password) && !isHashed(r.password)) ? { ...r, password: hashPassword(r.password) } : r);
}

// api/ops-state.js strips `password` from every user/admin record before it
// ever reaches a browser, for every tier — so the client-side cache an
// ordinary edit (title, phone, role, etc., no new password typed) is built
// from NEVER has a password field to begin with, and the resulting payload
// carries no `password` key at all. upsertRows() below does a full JSONB
// replace of `data`, not a merge, so without this the account's stored
// password/hash would be silently deleted by any unrelated field edit —
// same class of bug preserveMissingPayrollFields() above exists to prevent
// for payRate/hours, after the real incident that pattern is named for.
// Only fills the gap when the incoming row is missing the field entirely;
// an incoming row that DOES carry a password (a deliberate new one) always
// wins, same "incoming wins if present" rule as the payroll helper.
function preserveMissingPasswordField(incoming, current) {
  if (!current || hasContent(incoming.password)) return incoming;
  return { ...incoming, password: current.password };
}

// A user's employment startDate is write-once (2026-09-14) — reported
// incident: it kept getting blanked because an ordinary user save (edit
// title/role/etc., no startDate field touched) didn't preserve it, since
// upsertRows() does a full JSONB replace of `data`, not a merge. Same root
// cause preserveMissingPasswordField/preserveMissingPayrollFields above
// already exist to prevent for other fields — but startDate needs a
// STRICTER rule than either of those (which only fall back when the
// incoming value is missing/empty): once a real value is stored, this
// ALWAYS wins over whatever the incoming payload carries, even a
// deliberate non-empty edit — mirrors ops_tasks' assignedDate immutability
// (2026-08-20, "only reads cur, never inc" once set). A genuine correction
// to a wrong startDate is a deliberate one-off DB action, not something a
// casual form re-save should be able to silently overwrite. First-time set
// (current row has no startDate yet) passes the incoming value through
// unchanged, whatever it is.
function preserveStartDateWriteOnce(incoming, current) {
  if (hasContent(current?.startDate)) return { ...incoming, startDate: current.startDate };
  return incoming;
}

// A genuine password change (this row existed before, and the incoming
// payload itself carries a new password value — not one merely carried
// forward by preserveMissingPasswordField above, which is why this must run
// BEFORE that) invalidates that account's existing sessions, so a stolen
// pre-change token can't keep riding on the old credentials. Must run on the
// RAW incoming row, before any other transform fills in a missing password
// field, or a same-value carry-forward would be indistinguishable from a
// real change by the time it reaches here.
export function stampSessionRevocationOnPasswordChange(incoming, current) {
  if (!current || !hasContent(incoming.password)) return incoming;
  return { ...incoming, sessionsRevokedAt: new Date().toISOString() };
}

// Manager tier may edit users (team management) but never payroll/pay-rate
// fields — those stay Super Admin/CEO exclusive. Preserves the CURRENT value
// for any protected field rather than silently accepting whatever the payload
// carried, so an unrelated title/role edit isn't blocked by a stale payRate
// riding along in the same payload.
function stripPayrollFields(incoming, current) {
  const row = { ...incoming };
  PAYROLL_FIELDS.forEach(f => { row[f] = current ? current[f] : undefined; });
  return row;
}

// Super/CEO tier MAY write payroll fields, but a save must never CLEAR them
// as a side effect of an unrelated write — only an explicit edit should. A
// broad dirty-sync push (cloudAutoSync()) can carry a user record whose
// local cache copy of payRate/hours is genuinely missing (stale/partial
// cache, a form that never round-tripped those fields, etc.), with no way
// for the server to otherwise tell that apart from a deliberate clear. So:
// fall back to the CURRENT db value only when the incoming field is
// actually missing (undefined/null/''); a real, deliberate value — including
// an explicit 0 — always wins. Brand-new users (no current row) pass through
// unmodified, same as `stripPayrollFields` above.
function preserveMissingPayrollFields(incoming, current) {
  if (!current) return incoming;
  const row = { ...incoming };
  PAYROLL_FIELDS.forEach(f => { if (!hasContent(row[f])) row[f] = current[f]; });
  return row;
}

// Generic clobber-protection merge (2026-09-17), mirroring
// preserveMissingClientFields's own convention below — extended here to
// ops_users/ops_admins/ops_commissions/ops_time_off_requests (super path)/
// ops_org_nodes/ops_org_links/ops_roadmap_tasks/ops_catalog_suggestions.
// Every one of those tables previously went through upsertRows()/a raw
// .upsert() with NO merge at all (only ops_clients had this protection) —
// a field this file doesn't know to name individually (managerId,
// salesFunnelLevel, managedUserIds, linkedUserId, earnsCommission, status,
// or any future field) would be silently reverted by an admin resaving an
// unrelated field from a stale local cache that predates it, with no
// error, no rejection, and no log entry — same root cause already fixed
// once for ops_tasks.reportedMisassigned (#395) and .dueDateChangeRequest
// (#396), now closed generically for every OTHER raw-upsert table that
// shares it.
//
// Same key-PRESENCE rule as preserveMissingClientFields (not hasContent())
// — a key entirely ABSENT from `incoming` falls back to `current`; a key
// PRESENT, even as an explicit '', false, or null, always wins. Verified
// against every real "clear" action reachable through these 8 tables
// before this was added (see PR body, STEP 1) — none of them clear a
// field by omitting its key, so this can never silently undo a genuine
// clear. A shallow merge is deliberately sufficient here: unlike
// ops_clients.services[] (which legitimately gets edited one item at a
// time via _mergeClientItemsById), none of these 8 tables' array/object
// fields (ops_users.credentials, ops_commissions.entries, managedUserIds,
// assignedUsers, org node x/y/photo, etc.) are ever partially updated by
// any real write path — each is always sent as a complete replacement
// when touched at all, so "key present -> incoming wins outright" is
// already correct, with no per-item id-merge needed.
//
// Deliberately NOT a substitute for the field-specific guards that already
// run on users/admins (preserveMissingPasswordField, preserveMissingPayrollFields/
// stripPayrollFields, preserveStartDateWriteOnce) — those have their own
// stricter semantics (write-once, tier-based stripping) a generic
// key-presence merge can't express, and must keep running AFTER this one,
// on its output, so their own overrides still win (see call sites below).
function preserveMissingFields(incoming, current) {
  if (!current) return incoming;
  return { ...current, ...incoming };
}

// Same class of incident as preserveMissingPayrollFields/
// preserveMissingPasswordField above, for clients (2026-08-21): a browser
// whose local cache predates an out-of-band field being set on this row
// (e.g. the clientEmails[] salvage import, a hosting/platform note set
// directly in the DB) genuinely lacks that key on the object it re-saves.
// upsertRows()/a raw .update() does a full JSONB replace of `data`, not a
// merge, so without this the field would be silently deleted by ANY
// unrelated edit to that client. Unlike the payroll helper, this uses key
// PRESENCE (a plain object spread), not hasContent() — a client-edit form
// that deliberately clears a field to '' (e.g. website) always wins; only a
// key entirely ABSENT from the incoming payload falls back to the stored
// value. Also protects service-level fields (e.g. a service's `platforms`/
// `sitePlatform`/`hostingProvider`) on any service — top-level or inside a
// franchise location — present in BOTH the current and incoming arrays,
// matched by id. A service/location present in `current` but missing
// entirely from `incoming` is never resurrected here — that's still a
// legitimate add/remove, unchanged; this only ever fills in missing FIELDS
// on an item both sides already agree exists.
function _mergeClientItemsById(currentArr, incomingArr) {
  if (!Array.isArray(incomingArr)) return currentArr;
  const curById = new Map((Array.isArray(currentArr) ? currentArr : []).filter(x => x && x.id != null).map(x => [x.id, x]));
  return incomingArr.map(item => {
    const cur = item && item.id != null ? curById.get(item.id) : null;
    return cur ? { ...cur, ...item } : item;
  });
}
function preserveMissingClientFields(incoming, current) {
  if (!current) return incoming;
  const merged = { ...current, ...incoming };
  merged.services = _mergeClientItemsById(current.services, incoming.services);
  if (Array.isArray(incoming.locations)) {
    const curLocsById = new Map((current.locations || []).filter(l => l && l.id != null).map(l => [l.id, l]));
    merged.locations = incoming.locations.map(loc => {
      const curLoc = loc && loc.id != null ? curLocsById.get(loc.id) : null;
      if (!curLoc) return loc;
      return { ...curLoc, ...loc, services: _mergeClientItemsById(curLoc.services, loc.services) };
    });
  }
  return merged;
}

// ── member client-write validation ──────────────────────────────────────────
// A member may edit ONLY items they're assigned to: services[]/
// recurringServices[] (matched by assigneeId/assigneeName/assignedUserIds —
// the actual convention this app uses, see index.html ~5722-5723) and
// projects whose progress/progressLog they're updating (userUpdateProgress())
// via an assigned service, or whose tasks are assigned to them directly
// (userMarkTaskDone()). This function is always run against the output of
// restrictClientWriteToOwnItems() above (see its own comment), never the raw
// payload — an item NOT assigned to this member can no longer differ from
// `current` by the time this check runs, so the only way it still fails is a
// genuine attempted change to the client itself or a scalar field; an actual
// attempt to edit another person's item is equally ineffective either way
// (that item's value is pinned to `current` before storage), it just no
// longer rejects the member's OWN, legitimate edits bundled in the same write.
export function isAssignedToMember(item, memberId, memberName) {
  if (!item) return false;
  if (item.assigneeId === memberId) return true;
  if (Array.isArray(item.assigneeIds) && item.assigneeIds.includes(memberId)) return true;
  if (Array.isArray(item.assignedUserIds) && item.assignedUserIds.includes(memberId)) return true;
  // Assignment-module Feature B: a member assigned ONLY to one sub-item
  // (not the whole service) still needs to be able to save that one write
  // (checking their own step off) — checkMemberClientWrite() authorizes at
  // the whole-service granularity, there's no per-field write path, so this
  // is a write-authorization allowance, not a scoping widening: it doesn't
  // touch _svcAssignedTo()/badge counts/the Services-tab filter, which stay
  // scoped to the service's own assigneeIds exactly as before.
  if (Array.isArray(item.subitems) && item.subitems.some(si => si && si.assigneeId === memberId)) return true;
  const assigneeName = String(item.assigneeName || item.assignee || '').trim().toLowerCase();
  const nameLower = String(memberName || '').trim().toLowerCase();
  return !!nameLower && assigneeName === nameLower;
}

// A currently-non-empty list key that's entirely ABSENT from the incoming
// payload is NOT the same as the member explicitly clearing it to [] — an
// absent key collapses to [] downstream (diffArrayById's `oldArr || []`)
// and reads as "every item removed," which gets authorized if the member
// happens to be assigned to all of them. Catch it before that diff ever
// runs, so an omitted key (a client bug, a partial payload) can never
// silently wipe a list nobody meant to touch.
function listKeyMissingButNonEmpty(current, incoming, key) {
  return Array.isArray(current[key]) && current[key].length > 0 && !(key in incoming);
}

function diffArrayById(oldArr, newArr) {
  const oldById = new Map((oldArr || []).filter(x => x && x.id != null).map(x => [String(x.id), x]));
  const newById = new Map((newArr || []).filter(x => x && x.id != null).map(x => [String(x.id), x]));
  const changed = [];
  for (const [id, item] of newById) {
    const prev = oldById.get(id);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(item)) changed.push({ id, prev, next: item });
  }
  for (const [id, item] of oldById) {
    if (!newById.has(id)) changed.push({ id, prev: item, next: null });
  }
  return changed;
}

// A member's own client write shares the SAME record as every other
// member's services on that client — the record this function returns a
// cleaned copy of is what checkMemberClientWrite() validates AND what
// actually gets stored, never the raw, possibly-stale `incoming` a browser
// sent (2026-10-14, fixing the #460 regression this created: a member's
// LEGITIMATE edit to their own service was getting the WHOLE client write
// rejected — "not assigned to services item svc_X" — whenever their local
// cache simply hadn't seen a since-changed service belonging to someone
// else on the same client; that staleness has nothing to do with what this
// member actually touched). Every list item the member ISN'T assigned to is
// replaced with the server's own CURRENT value, verbatim, regardless of
// what the incoming payload said about it (including items the incoming
// payload omitted entirely) — so checkMemberClientWrite() only ever judges
// the member's OWN items (where a real diff still means a real edit), and
// storage can never drift an unowned item OR silently drop it just because
// this member's browser had a stale or incomplete copy. A member genuinely
// trying to edit (or delete, by omission) someone else's item still ends
// up with that item's CURRENT value here — ineffective, exactly as before,
// just without collaterally blocking their own legitimate edit.
export function restrictClientWriteToOwnItems(incoming, current, memberId, memberName) {
  if (!current) return incoming;
  const restrictList = (curArr, incArr) => {
    if (!Array.isArray(incArr)) return incArr; // key absent entirely — listKeyMissingButNonEmpty already guards this case
    const curById = new Map((curArr || []).filter(x => x && x.id != null).map(x => [String(x.id), x]));
    const incIds = new Set(incArr.filter(x => x && x.id != null).map(x => String(x.id)));
    const kept = incArr.map(item => {
      const curItem = item && item.id != null ? curById.get(String(item.id)) : null;
      // Not theirs — always take the server's own current value, never
      // whatever this member's payload (stale or not) happened to carry.
      if (curItem && !isAssignedToMember(curItem, memberId, memberName)) return curItem;
      return item;
    });
    // An unowned item the member's payload dropped entirely (a stale local
    // cache that never had it) must not vanish from storage just because it
    // isn't in `incArr` — restore it from current.
    for (const curItem of (curArr || [])) {
      if (curItem && curItem.id != null && !incIds.has(String(curItem.id)) && !isAssignedToMember(curItem, memberId, memberName)) {
        kept.push(curItem);
      }
    }
    return kept;
  };
  const out = { ...incoming };
  out.services = restrictList(current.services, incoming.services);
  out.recurringServices = restrictList(current.recurringServices, incoming.recurringServices);
  if (Array.isArray(incoming.locations)) {
    const curLocsById = new Map((current.locations || []).filter(l => l && l.id != null).map(l => [l.id, l]));
    out.locations = incoming.locations.map(loc => {
      const curLoc = loc && loc.id != null ? curLocsById.get(loc.id) : null;
      if (!curLoc) return loc;
      return { ...loc, services: restrictList(curLoc.services, loc.services) };
    });
  }
  return out;
}

// Plain server-side Date usage (this is a serverless request handler, not
// a Workflow script) — used to default a task's assignedDate when a client
// doesn't send one, so it's never blank in storage.
function todayIsoUtc() { return new Date().toISOString().slice(0, 10); }

const CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH = [
  'name', 'status', 'pinned', 'color', 'code', 'industry', 'accountManager',
  'clientName', 'clientEmail', 'clientPhone', 'referredBy', 'notes',
  'internalNotes', 'website', 'logo', 'brandColors', 'brandDetails', 'startDate',
  // Task-assignment email-matching data (Task Assignments feature) — loaded
  // via a one-time admin salvage import, never a member-facing edit.
  'clientEmails',
  // Client-level Platform/Registrar/Hosting Provider (2026-08-27) — same
  // admin-only edit modal as website/industry above; added here for the
  // same defense-in-depth reason, even though the client never sends these
  // in a member payload today (the edit modal itself is admin-only in the
  // UI). The SERVICE-level sitePlatform/registrar/hostingProvider fields
  // are deliberately NOT restricted here — those already inherit ordinary
  // per-service member write access (an assigned member can edit any field
  // on their own service, same as sitePlatform/hostingProvider already
  // could before this change), unchanged.
  'sitePlatform', 'registrar', 'hostingProvider',
];

// Pin-not-reject for client scalar fields (2026-11-05 — same fix, same
// reasoning, as pinMemberForbiddenTaskFields() below: a member clearing/
// reading their own notifications flushes their WHOLE local cache via the
// generic cloudPushData(), which can carry a client record whose
// CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH field (e.g. `logo`) simply went
// stale — an admin changed it elsewhere — with no actual attempted edit
// by this member at all. The OLD behavior (checkMemberClientWrite()
// rejecting the WHOLE client write the instant any one of these fields
// merely differed from `cur`) surfaced as a scary, unrelated "❌ Not
// saved: members cannot edit client.logo" toast on an action that has
// nothing to do with clients. Every CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH
// field is forced to the server's own CURRENT value here, BEFORE
// checkMemberClientWrite() ever looks at the payload — a member still can
// NEVER actually change one of these fields (always pinned back to
// `cur`'s value, same outcome a genuine attempted edit would have gotten
// from the old reject), but a merely-stale copy of one can no longer
// block an unrelated write that happens to carry it along. Applied at the
// same call site, right alongside restrictClientWriteToOwnItems() — list-
// item ownership is a completely separate protection and is NOT touched
// here (a member genuinely trying to edit/delete someone else's service
// must still be rejected/ineffective exactly as today).
export function pinMemberForbiddenClientFields(cur, inc) {
  const safe = { ...inc };
  for (const key of CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH) {
    safe[key] = cur[key];
  }
  return safe;
}

// A member editing an EXISTING task assigned to them (Daily Tasks) may only
// touch status/notes/tags — everything else (who it's for, what it's
// about, where it lives) is admin-only, same allow-list-of-untouchable-
// fields pattern as CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH above.
// 'type' deliberately excluded (Security & Cleanup batch, "drop the Type
// field") — a task carrying a legacy stored `type` value from before that
// change would otherwise permanently fail this comparison the instant a
// client stops sending the field at all (JSON.stringify(cur.type) !==
// JSON.stringify(undefined)), rejecting an otherwise-legitimate status/
// notes/tags update forever. Never re-add it without handling that.
// 'blockReason' is likewise deliberately excluded (2026-08-20, "Blocked"
// status) — a member marking their OWN task Blocked needs to write both
// `status` (already allowed) and `blockReason` together in the same
// request; treating blockReason like status/notes/tags here is what makes
// that possible without any other server change.
// 'subject' removed 2026-08-26 (employee task-text-editing feature) — the
// task title/name is now editable by the assigned employee, same as
// notes/tags already were. Still scoped by the ownership check right above
// this list (cur.assigneeId !== session.id -> "not your task") — a member
// can only ever edit the subject of a task already assigned to them, never
// anyone else's.
// clientId/clientName removed (2026-09-01, My Tasks batch item 5) — the
// parser sometimes misses or wrong-guesses the client, and the assignee
// often knows it better than anyone; a member may now correct it on a
// task already assigned to them, same scope as subject/notes/status. The
// existing "not your task" ownership check just above this list's use
// site is still the actual gate — this only widens which FIELDS are
// touchable on a task already theirs, never whose tasks they can touch.
// "Report task" required reason (2026-09-11) — the employee-facing report
// button (user.html) now requires picking exactly one of these two before
// it can submit; validated here too (never trust the client-side guard
// alone, rule #7) — a genuine transition into reportedMisassigned with
// anything else (missing, free text, a stale/mismatched value) is
// rejected outright rather than silently accepted with a blank reason.
const REPORT_REASONS = ['Duplicated', 'Not my task'];

export const TASK_KEYS_MEMBER_MAY_NOT_TOUCH = [
  'assigneeId', 'assignedById',
  'category', 'priority', 'dueDate', 'dueDateLocked', 'source', 'origin',
  'emailReceivedDate', 'emailThreadId', 'assignedDate', 'selfAssignedAt',
  // SOP links (2026-09-11) — admin-editable only, same as category/
  // priority above; attach-only in this PR (no gate logic here).
  'sopLinks',
];

// Pin-not-reject (2026-10-15 — fixes a real, 100%-of-members-affecting
// regression: 659 tasks across all 9 members carry selfAssignedAt, so the
// OLD flat "any TASK_KEYS_MEMBER_MAY_NOT_TOUCH field differs from cur ->
// reject the WHOLE write" rule below rejected essentially every ordinary
// status/notes edit a member ever made on their own self-assigned task,
// the instant their local cache was simply stale on one of these fields —
// exactly the same class of false-positive #469's
// restrictClientWriteToOwnItems() fixed for client/service writes, same
// fix applied here). Every protected field is pinned to the server's own
// CURRENT value, verbatim, regardless of what the incoming payload said —
// a member still can NEVER actually change one of these fields (it's
// always forced back to `cur`'s value, same outcome as the old reject
// would have produced for a genuine attempted edit), but a merely-STALE
// copy of one can no longer block or roll back an otherwise-legitimate
// edit to an allowed field (status, notes, etc.) on a task that IS
// theirs. dueDate keeps its own pre-existing fill-only semantics instead
// of a flat pin: a member may still FILL a previously-empty dueDate (the
// duplicate-merge feature's "fill the due date only if missing" rule,
// 2026-08-26), just never change one already set — pinned to cur.dueDate
// only when cur.dueDate already has a value.
export function pinMemberForbiddenTaskFields(cur, inc) {
  const safe = { ...inc };
  for (const key of TASK_KEYS_MEMBER_MAY_NOT_TOUCH) {
    if (key === 'dueDate') continue;
    safe[key] = cur[key];
  }
  safe.dueDate = cur.dueDate ? cur.dueDate : inc.dueDate;
  return safe;
}

// Recurring tasks (2026-09-08) — a task the assignee (or an admin) has
// flagged as permanently repeating, stored as `recurring:{frequency,
// nextDate}` right on the task itself, per this feature's own explicit
// data shape. `recurring` is deliberately NOT in
// TASK_KEYS_MEMBER_MAY_NOT_TOUCH above — a member needs to set/clear it
// on their own task the same way they already can with `status`/`notes`/
// `reportedMisassigned`; the existing "not your task" ownership check is
// still the real gate on which TASKS a member can touch, this only
// widens which fields are touchable on one already theirs.
const RECURRING_FREQUENCIES = ['weekly', 'biweekly', 'monthly'];
// Advances a YYYY-MM-DD date by one cycle of the given frequency, then
// weekend-clamps the result (respecting the same rule every other due-
// date computation in this file already applies via clampToWeekday()) —
// "regenerates for the next cycle" never means landing back on a
// Saturday/Sunday. An unrecognized frequency falls back to weekly rather
// than silently not advancing at all, which would leave the task due
// today forever.
function advanceRecurringDate(dateStr, frequency) {
  if (!dateStr) return dateStr;
  const parts = String(dateStr).slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || parts.some(n => Number.isNaN(n))) return dateStr;
  const [y, m, d] = parts;
  const dt = new Date(y, m - 1, d);
  if (frequency === 'biweekly') dt.setDate(dt.getDate() + 14);
  else if (frequency === 'monthly') dt.setMonth(dt.getMonth() + 1);
  else dt.setDate(dt.getDate() + 7); // 'weekly' and any unrecognized value
  const next = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  return clampToWeekday(next);
}
// Single entry point called from both the admin and member update
// branches, right before each one's own `.update()` call — does two
// things, in order:
//
// 1. Sanitizes `row.recurring` rather than trusting it blindly (same
//    "never trust a malformed client value" discipline validDueDate() in
//    api/process-transcript.js already established for dates): a
//    `frequency` outside RECURRING_FREQUENCIES drops the whole field to
//    null (never silently guessed at); a valid frequency with a missing/
//    malformed `nextDate` falls back to the task's own dueDate, weekend-
//    clamped either way — a recurring task's nextDate can never itself
//    land on a Saturday/Sunday.
// 2. Detects the actual Done TRANSITION on a (now-sanitized) recurring
//    task — cur wasn't Done, the incoming write makes it Done — never a
//    resave that leaves an already-Done recurring task alone, and never
//    fired just because `recurring` happens to be present with no status
//    change at all. On that transition, the row is regenerated for its
//    next cycle IN PLACE (per this feature's own "permanent recurring
//    task" framing — no new task row is created; the same one just
//    reopens) rather than left sitting on Done forever: dueDate and
//    recurring.nextDate both advance one cycle from whichever is
//    currently later (nextDate can lag behind an admin-edited dueDate, or
//    vice versa — always advancing from the more current of the two
//    avoids silently regressing), status resets to 'Not started', and
//    completedAt is cleared since the task is no longer actually finished
//    going forward — a fresh cycle, not a permanently-closed one.
//
// Applied LAST in each branch, after every other field resolution that
// branch already does, so a regenerated row still carries whatever else
// this same write correctly changed — only status/dueDate/recurring/
// completedAt are ever touched here.
// Shared by both finalizeRecurring() below (existing-task updates) and the
// brand-new-task insert branches — a directly-crafted invalid `recurring`
// payload must never sneak into a task unfiltered regardless of which path
// created/touched it. Returns null (never a malformed shape) or a clean
// {frequency, nextDate} pair, nextDate always weekend-clamped.
function sanitizeRecurringField(recurring, dueDate) {
  if (!recurring || !RECURRING_FREQUENCIES.includes(recurring.frequency)) return null;
  return { frequency: recurring.frequency, nextDate: clampToWeekday(recurring.nextDate || dueDate || '') };
}
function finalizeRecurring(cur, row) {
  row = { ...row, recurring: sanitizeRecurringField(row.recurring, row.dueDate) };
  if (!row.recurring || cur.status === 'Done' || row.status !== 'Done') return row;
  const from = (row.recurring.nextDate && row.recurring.nextDate > (row.dueDate || '')) ? row.recurring.nextDate : (row.dueDate || row.recurring.nextDate);
  const nextDate = advanceRecurringDate(from, row.recurring.frequency);
  return {
    ...row,
    status: 'Not started',
    dueDate: nextDate,
    recurring: { frequency: row.recurring.frequency, nextDate },
    completedAt: null,
  };
}

// Returns { allowed: true } or { allowed: false, reason } — never a partial merge.
// CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH is deliberately NOT checked here
// any more (2026-11-05) — pinMemberForbiddenClientFields() is applied to
// `incoming` at the one real call site BEFORE this function ever runs, so
// every one of those fields already equals `current`'s value by the time
// this check sees it; a flat reject-if-differs loop here would now be
// permanently dead code, same reasoning as TASK_KEYS_MEMBER_MAY_NOT_TOUCH's
// own reject loop being fully replaced (not kept alongside) by
// pinMemberForbiddenTaskFields() below.
export function checkMemberClientWrite(current, incoming, memberId, memberName) {
  for (const listKey of ['services', 'recurringServices']) {
    if (listKeyMissingButNonEmpty(current, incoming, listKey)) {
      return { allowed: false, reason: `client.${listKey} is missing from the payload — refusing to treat that as "remove everything"` };
    }
    for (const { id, prev, next } of diffArrayById(current[listKey], incoming[listKey])) {
      const item = next || prev;
      if (!isAssignedToMember(item, memberId, memberName)) {
        return { allowed: false, reason: `not assigned to ${listKey} item ${id}` };
      }
    }
  }

  // Franchises/locations (e.g. Servpro -> Yonkers): each holds its own
  // services[], diffed the same way as top-level services above. Members can
  // never add/remove/rename a location itself — that's structural, admin-only,
  // like the scalar keys above.
  // Compared by id-set, not array position — a client-side reorder of
  // locations[] (e.g. a drag-reorder, or an unrelated resave that happens to
  // resort the array) must never look like "members renamed/removed a
  // franchise" just because index i no longer lines up.
  const curLocs = current.locations || [], incLocs = incoming.locations || [];
  const incLocsById = new Map(incLocs.map(l => [l.id, l]));
  const locsStructurallyEqual = curLocs.length === incLocs.length
    && curLocs.every(l => incLocsById.get(l.id)?.name === l.name);
  if (!locsStructurallyEqual) {
    return { allowed: false, reason: 'members cannot add/remove/rename franchises (locations)' };
  }
  for (const loc of curLocs) {
    const incLoc = incLocs.find(l => l.id === loc.id);
    if (incLoc && listKeyMissingButNonEmpty(loc, incLoc, 'services')) {
      return { allowed: false, reason: `location ${loc.id} services is missing from the payload — refusing to treat that as "remove everything"` };
    }
    for (const { id, prev, next } of diffArrayById(loc.services, incLoc?.services)) {
      const item = next || prev;
      if (!isAssignedToMember(item, memberId, memberName)) {
        return { allowed: false, reason: `not assigned to location ${loc.id} service ${id}` };
      }
    }
  }

  for (const { id, prev, next } of diffArrayById(current.projects, incoming.projects)) {
    const project = next || prev;
    const projectAssigned =
      isAssignedToMember(project, memberId, memberName) ||
      (Array.isArray(project?.users) && project.users.includes(memberId));
    // A project with no explicit assignee (the common case — progress/
    // progressLog updates via userUpdateProgress()) is touchable if it
    // belongs to an already-assigned service, matched by name.
    const belongsToAssignedService = (incoming.services || current.services || []).some(
      s => s.name === project?.name && isAssignedToMember(s, memberId, memberName)
    );
    if (!projectAssigned && !belongsToAssignedService) {
      return { allowed: false, reason: `not assigned to project ${id}` };
    }
    // Task-level assignment inside a project/subproject (userMarkTaskDone()) is
    // always allowed once the project itself is touchable by this member —
    // task.assigneeId narrows WHICH tasks display as theirs client-side, but
    // the project-level assignment above is what actually gates the write.
  }

  return { allowed: true };
}

// ── Notifications ────────────────────────────────────────────────────────
// Fired ONLY from inside the write paths below, at the exact moment a
// relevant change is written in THIS request — never by a page-load or
// scheduled scan comparing old vs new state across time. Each event compares
// the "current" row already fetched for this same request against the
// "incoming" row in the same request's body, which is the legitimate,
// non-corrupting version of "diff old vs new": the diff only ever spans one
// write, never a background reconciliation pass.
let _notifSettingsCache; // per-request cache, avoids re-querying ops_settings per event
export async function getNotificationSettings(supabase) {
  if (_notifSettingsCache) return _notifSettingsCache;
  const { data } = await supabase.from('ops_settings').select('data').eq('key', 'notificationSettings').maybeSingle();
  _notifSettingsCache = { assignment: true, timeOff: true, message: true, serviceUpdate: true, done: true, overdue: true, submittedForReview: true, ...(data?.data || {}) };
  return _notifSettingsCache;
}

function genNotifId() {
  return `notif_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

// Per-admin "team activity" notification-type toggles (managedUserIds-based
// escalation + opt-in broadcast to owner/super) — see resolveNotifyRecipients
// below. Stored per-admin in ops_settings (key 'teamNotifPrefs_<adminId>'),
// never a field on the ops_users/ops_admins row itself (same reasoning as
// tourFlags — works uniformly for the primary-admin sentinel, which has no
// row). "assigned"/"comment" default OFF (noisier events); "done"/"overdue"
// default ON, matching the spec's requested defaults.
export const DEFAULT_TEAM_NOTIF_PREFS = { assigned: false, done: true, comment: false, overdue: true, broadcastAll: false };

// Resolves "the affected person + their admin/manager": the assignee
// themselves, plus — in order of preference — their configured manager
// (users[].managerId), or any admin scoped to them (admins[].assignedUsers),
// or, if neither is configured, every super/owner admin as a fallback so a
// notification is never silently dropped for lack of a configured manager.
//
// `teamEventType` ('assigned'|'done'|'comment'|'overdue'), when passed,
// ADDITIVELY escalates to two more kinds of recipient, on top of whatever
// the block above already resolved: (a) any admin whose managedUserIds[]
// (id-based — unlike the dead name-based assignedUsers escalation above)
// includes this person, and (b) any owner/super admin who's opted into
// teamNotifPrefs.broadcastAll — each gated by that admin's OWN
// teamNotifPrefs[teamEventType] toggle. Existing dedup-by-id below means an
// admin who's already a recipient via managerId/assignedUsers/fallback is
// never double-notified just because they're also a manager or broadcaster.
export function resolveNotifyRecipients(userId, users, admins, teamEventType) {
  // A service/task can be assigned to either a team member OR an admin —
  // detect which so the primary recipient's own kind is stored correctly
  // (personOf() below looks them up in the matching list).
  const user = users.find(u => u.id === userId);
  const primaryKind = user ? 'user' : (admins.some(a => a.id === userId) ? 'admin' : 'user');
  const out = [{ id: userId, kind: primaryKind }];
  if (user && user.managerId && user.managerId !== userId) {
    const asAdmin = admins.find(a => a.id === user.managerId);
    const asUser = users.find(u => u.id === user.managerId);
    if (asAdmin) out.push({ id: user.managerId, kind: 'admin' });
    else if (asUser) out.push({ id: user.managerId, kind: 'user' });
  } else {
    const scoped = admins.filter(a => Array.isArray(a.assignedUsers) && a.assignedUsers.includes(userId));
    if (scoped.length) scoped.forEach(a => out.push({ id: a.id, kind: 'admin' }));
    else admins.filter(a => a.level === 'super' || a.level === 'owner').forEach(a => out.push({ id: a.id, kind: 'admin' }));
  }
  if (teamEventType) {
    admins.forEach(a => {
      if (a.id === userId) return;
      const prefs = a.teamNotifPrefs || DEFAULT_TEAM_NOTIF_PREFS;
      const isManager = Array.isArray(a.managedUserIds) && a.managedUserIds.includes(userId);
      const isBroadcaster = (a.level === 'super' || a.level === 'owner') && prefs.broadcastAll;
      if ((isManager || isBroadcaster) && prefs[teamEventType]) out.push({ id: a.id, kind: 'admin' });
    });
  }
  const seen = new Set();
  return out.filter(r => (seen.has(r.id) ? false : seen.add(r.id)));
}

export function assigneeChanged(prev, next) {
  const prevId = prev?.assigneeId || '';
  const nextId = next?.assigneeId || '';
  return nextId && nextId !== prevId;
}

// Multiple assignees per service (assigneeIds[], see CLAUDE.md's assignment-
// module project, Feature A): returns every id present in the incoming
// service's assigneeIds that was NOT already on the current DB row — i.e.
// exactly the people newly added in THIS write, never someone already
// assigned (re-saving an unchanged assignment fires nothing) and never
// someone who was removed. Falls back to the single assigneeId/assignedUserIds
// fields for a service that hasn't been migrated to assigneeIds yet, so an
// old-style single reassignment still fires its one notification exactly as
// it always did.
function currentAssigneeIdSet(svc) {
  if (Array.isArray(svc?.assigneeIds) && svc.assigneeIds.length) return new Set(svc.assigneeIds);
  if (Array.isArray(svc?.assignedUserIds) && svc.assignedUserIds.length) return new Set(svc.assignedUserIds);
  return new Set(svc?.assigneeId ? [svc.assigneeId] : []);
}
export function newlyAssignedServiceIds(prev, next) {
  const prevIds = currentAssigneeIdSet(prev);
  return [...currentAssigneeIdSet(next)].filter(id => id && !prevIds.has(id));
}

// Walks one client's services (top-level + every franchise location's own
// services) comparing current vs incoming, returning one event per service
// PER newly-added assignee in THIS write (see newlyAssignedServiceIds above).
export function collectServiceAssignmentEvents(client, curClient, incClient) {
  const events = [];
  const scan = (curList, incList, locationName) => {
    const curById = new Map((curList || []).filter(s => s?.id).map(s => [s.id, s]));
    (incList || []).forEach(s => {
      if (!s?.id) return;
      const prev = curById.get(s.id);
      newlyAssignedServiceIds(prev, s).forEach(assigneeId => {
        events.push({
          serviceId: s.id, serviceName: s.name, locationName,
          assigneeId, clientId: client.id, clientName: client.name,
        });
      });
    });
  };
  scan(curClient.services, incClient.services, null);
  const curLocs = curClient.locations || [], incLocs = incClient.locations || [];
  incLocs.forEach(loc => {
    const curLoc = curLocs.find(l => l.id === loc.id);
    scan(curLoc?.services, loc.services, loc.name);
  });
  return events;
}

// Assignment-module Feature B: a sub-item's assigneeId is single-valued
// (one person per step, not an array like a service's assigneeIds), so this
// reuses the same single-id assigneeChanged() comparison collectTaskAssignmentEvents
// already uses for tasks — walks each service's subitems[] (current vs
// incoming, same request), firing one event per sub-item whose assignee
// newly changed in THIS write. A sub-item assignment event is intentionally
// SEPARATE from a service assignment event (see newlyAssignedServiceIds) —
// assigning a step never touches the service's own assigneeIds.
export function collectSubitemAssignmentEvents(client, curClient, incClient) {
  const events = [];
  const scanSubitems = (curSvc, incSvc, locationName) => {
    if (!Array.isArray(incSvc?.subitems)) return;
    const curById = new Map((curSvc?.subitems || []).filter(si => si?.id).map(si => [si.id, si]));
    incSvc.subitems.forEach(si => {
      if (!si?.id) return;
      const prev = curById.get(si.id);
      if (assigneeChanged(prev, si)) {
        events.push({
          subitemId: si.id, subitemText: si.text, serviceId: incSvc.id, serviceName: incSvc.name,
          locationName, assigneeId: si.assigneeId, clientId: client.id, clientName: client.name,
        });
      }
    });
  };
  const scanServices = (curList, incList, locationName) => {
    const curById = new Map((curList || []).filter(s => s?.id).map(s => [s.id, s]));
    (incList || []).forEach(s => scanSubitems(curById.get(s.id), s, locationName));
  };
  scanServices(curClient.services, incClient.services, null);
  const curLocs2 = curClient.locations || [], incLocs2 = incClient.locations || [];
  incLocs2.forEach(loc => {
    const curLoc = curLocs2.find(l => l.id === loc.id);
    scanServices(curLoc?.services, loc.services, loc.name);
  });
  return events;
}

// Same idea for project tasks (top-level tasks + subproject tasks).
export function collectTaskAssignmentEvents(client, curClient, incClient) {
  const events = [];
  const curProjById = new Map((curClient.projects || []).filter(p => p?.id).map(p => [p.id, p]));
  (incClient.projects || []).forEach(proj => {
    const curProj = curProjById.get(proj.id);
    const scanTasks = (curTasks, incTasks, subName) => {
      const curById = new Map((curTasks || []).filter(t => t?.id).map(t => [t.id, t]));
      (incTasks || []).forEach(t => {
        if (!t?.id) return;
        const prev = curById.get(t.id);
        if (assigneeChanged(prev, t)) {
          events.push({
            taskId: t.id, taskName: t.name || t.text, projectName: proj.name, subName,
            assigneeId: t.assigneeId, clientId: client.id, clientName: client.name,
          });
        }
      });
    };
    scanTasks(curProj?.tasks, proj.tasks, null);
    const curSubById = new Map((curProj?.subprojects || []).filter(sp => sp?.id).map(sp => [sp.id, sp]));
    (proj.subprojects || []).forEach(sp => {
      const curSub = curSubById.get(sp.id);
      scanTasks(curSub?.tasks, sp.tasks, sp.name);
    });
  });
  return events;
}

// Same "current vs incoming, same request" comparison as
// collectServiceAssignmentEvents above — walks a service's updates[] thread
// (Monday feature pack #1: service comments) and returns one event per
// update newly APPENDED in THIS write, detected by id so a client whose
// updates[] didn't change produces zero events regardless of how many prior
// updates already existed on that service.
export function collectServiceUpdateEvents(client, curClient, incClient) {
  const events = [];
  const scan = (curList, incList, locationName) => {
    const curById = new Map((curList || []).filter(s => s?.id).map(s => [s.id, s]));
    (incList || []).forEach(s => {
      if (!s?.id || !Array.isArray(s.updates)) return;
      const prev = curById.get(s.id);
      const prevUpdateIds = new Set((prev?.updates || []).filter(u => u?.id).map(u => u.id));
      s.updates.forEach(u => {
        if (!u?.id || prevUpdateIds.has(u.id)) return;
        events.push({
          serviceId: s.id, serviceName: s.name, locationName,
          assigneeId: s.assigneeId, clientId: client.id, clientName: client.name,
          authorId: u.authorId, authorName: u.authorName, updateText: u.text,
        });
      });
    });
  };
  scan(curClient.services, incClient.services, null);
  const curLocs2 = curClient.locations || [], incLocs2 = incClient.locations || [];
  incLocs2.forEach(loc => {
    const curLoc = curLocs2.find(l => l.id === loc.id);
    scan(curLoc?.services, loc.services, loc.name);
  });
  return events;
}

// Manager/team notifications: "marked done" — a service's lastDone
// transitioning to a new value (completed this cycle), or a sub-item's done
// flag flipping from falsy to true. Same current-vs-incoming, same-request
// diff pattern as every collector above — never a load-time scan.
//
// Requires `prev` (the service/sub-item must have already been seen by the
// server under this exact id) before firing ANY event here (2026-10-23,
// "Stop phantom assigned/submitted/done notifications") — a service whose id
// the server has never seen before is a (re)appearance, not a live
// transition: if it already carries a non-blank lastDone/subitem.done (e.g.
// an admin logging already-completed historical work as a brand-new entry,
// or any other path that hands the server a fresh id with pre-populated
// state), the old `prev?.lastDone` comparison read as undefined !== truthy
// and fired "marked done" for something that never just happened. Reported
// live: a service first-seen by the server with lastDone/reviewSubmittedAt/
// assigneeIds already set fired assignment + submittedForReview + serviceDone
// simultaneously, naming a long-inactive employee as the actor. Does NOT
// touch the assignment detectors (collectServiceAssignmentEvents/
// collectSubitemAssignmentEvents/collectTaskAssignmentEvents) — a genuinely
// new service+assignment should still notify its assignee; only the
// completion/review TRANSITION detectors are guarded here.
// TEMP hotfix (2026-12-22, see CLAUDE.md "Stop stale-data repeat notification
// emails"): a stale browser kept resending an old copy of a client crediting
// Assmaa (left the company) to assignment/review fields, firing 11 repeat
// "submitted for review" emails today. A DB trigger already drops the actual
// stale write, but this file built notification events from it BEFORE the
// trigger could act. Drop any incoming client that assigns/credits her
// anywhere — before both storage and notification-event building — scoped
// to exactly the fields named in the report (never a client's name/notes
// text). Remove once the real stale-data fix (asOf/snapshot-based, matching
// the rest of this codebase's stale-write guards) lands and the one stale
// browser has reloaded.
const ASSMAA_CREDIT_KEYS = ['assigneeIds', 'assigneeId', 'assignee', 'reviewSubmittedBy'];
function mentionsAssmaa(value) {
  if (typeof value === 'string') return value.trim().toLowerCase().includes('assmaa');
  if (Array.isArray(value)) return value.some(mentionsAssmaa);
  if (value && typeof value === 'object') return Object.values(value).some(mentionsAssmaa);
  return false;
}
function clientCreditsAssmaa(node) {
  if (Array.isArray(node)) return node.some(clientCreditsAssmaa);
  if (!node || typeof node !== 'object') return false;
  for (const key of ASSMAA_CREDIT_KEYS) {
    if (key in node && mentionsAssmaa(node[key])) return true;
  }
  if (Array.isArray(node.projects) && node.projects.some(p => p && mentionsAssmaa(p.users))) return true;
  return Object.values(node).some(clientCreditsAssmaa);
}

export function collectServiceDoneEvents(client, curClient, incClient) {
  const events = [];
  const scanServices = (curList, incList, locationName) => {
    const curById = new Map((curList || []).filter(s => s?.id).map(s => [s.id, s]));
    (incList || []).forEach(s => {
      if (!s?.id) return;
      const prev = curById.get(s.id);
      if (prev && s.lastDone && s.lastDone !== prev.lastDone) {
        events.push({
          serviceId: s.id, serviceName: s.name, locationName,
          assigneeId: s.assigneeId, clientId: client.id, clientName: client.name,
        });
      }
      if (Array.isArray(s.subitems)) {
        const prevSubById = new Map((prev?.subitems || []).filter(si => si?.id).map(si => [si.id, si]));
        s.subitems.forEach(si => {
          if (!si?.id) return;
          const prevSi = prevSubById.get(si.id);
          if (!prevSi || !si.done || prevSi.done) return;
          events.push({
            serviceId: s.id, serviceName: s.name, locationName, subitemId: si.id, subitemText: si.text,
            assigneeId: si.assigneeId || s.assigneeId, clientId: client.id, clientName: client.name,
          });
        });
      }
    });
  };
  scanServices(curClient.services, incClient.services, null);
  const curLocs3 = curClient.locations || [], incLocs3 = incClient.locations || [];
  incLocs3.forEach(loc => {
    const curLoc = curLocs3.find(l => l.id === loc.id);
    scanServices(curLoc?.services, loc.services, loc.name);
  });
  return events;
}

// "Submit for review" on Done (My Work redesign follow-on) — reviewSubmittedAt
// is a flag/timestamp layered ON TOP of workStatus:'done', never a 5th
// SERVICE_STATUSES value (see submitServiceForReview() in each frontend —
// Done stays the status; this is a separate recorded event). Same current-
// vs-incoming, same-request diff pattern as collectServiceDoneEvents: fires
// once per service whose reviewSubmittedAt newly became truthy in THIS
// write, so a resave of an already-submitted service (or any other edit to
// it) produces zero events.
//
// Requires `prev` before firing (2026-10-23, same fix and same reasoning as
// collectServiceDoneEvents's own comment above) — a service first-seen by
// the server with reviewSubmittedAt already set is a (re)appearance, not a
// live submission, and must never fire "submitted for review" naming
// whoever's name happens to be stamped in reviewSubmittedByName.
export function collectSubmittedForReviewEvents(client, curClient, incClient) {
  const events = [];
  const scanServices = (curList, incList, locationName) => {
    const curById = new Map((curList || []).filter(s => s?.id).map(s => [s.id, s]));
    (incList || []).forEach(s => {
      if (!s?.id) return;
      const prev = curById.get(s.id);
      if (prev && s.reviewSubmittedAt && s.reviewSubmittedAt !== prev.reviewSubmittedAt) {
        events.push({
          serviceId: s.id, serviceName: s.name, locationName,
          assigneeId: s.assigneeId, clientId: client.id, clientName: client.name,
          submittedBy: s.reviewSubmittedBy, submittedByName: s.reviewSubmittedByName,
        });
      }
    });
  };
  scanServices(curClient.services, incClient.services, null);
  const curLocs4 = curClient.locations || [], incLocs4 = incClient.locations || [];
  incLocs4.forEach(loc => {
    const curLoc = curLocs4.find(l => l.id === loc.id);
    scanServices(curLoc?.services, loc.services, loc.name);
  });
  return events;
}

let _directoryCache; // per-request cache — users/admins are fetched at most once per request
async function getDirectory(supabase) {
  if (_directoryCache) return _directoryCache;
  const [{ data: usersData }, { data: adminsData }, { data: teamPrefRows }] = await Promise.all([
    supabase.from('ops_users').select('id, data'),
    supabase.from('ops_admins').select('id, data'),
    supabase.from('ops_settings').select('key, data').like('key', 'teamNotifPrefs_%'),
  ]);
  const prefsByAdminId = new Map((teamPrefRows || []).map(r => [r.key.slice('teamNotifPrefs_'.length), r.data]));
  _directoryCache = {
    users: (usersData || []).map(r => ({ id: r.id, ...r.data })),
    admins: (adminsData || []).map(r => ({
      id: r.id, ...r.data,
      teamNotifPrefs: { ...DEFAULT_TEAM_NOTIF_PREFS, ...(prefsByAdminId.get(r.id) || {}) },
    })),
  };
  return _directoryCache;
}

export function personOf(id, kind, { users, admins }) {
  return kind === 'admin' ? admins.find(a => a.id === id) : users.find(u => u.id === id);
}

// A task's assigneeName resolved fresh from the live roster whenever the
// incoming value is missing (2026-09-04) — self-assign, admin-assign, and
// reassignment all route through this, so a task can never save with a
// real assigneeId but a blank assigneeName: a blank name is what makes a
// task render person-less and drop out of the admin's assignee-grouped
// task list. This is a FALLBACK FILL, not a forced overwrite — a client
// that already resolved the correct name (the normal case, since every
// assignee picker in both portals already knows the name at selection
// time) is left completely untouched, so a deliberate rename mid-flight
// can never be silently clobbered by a stale roster snapshot. 'primary-
// admin' is the one id with no real ops_users/ops_admins row to look up
// (Sarah Samy's login sentinel — see api/ops-auth.js), special-cased the
// same way every other notification resolver in this file already
// treats her; an id matching nobody in the live roster (a typo, or a
// stale local cache pointing at a removed record) falls back to whatever
// name the client sent, never invented.
function resolveAssigneeName(assigneeId, incomingName, { users, admins }) {
  if (hasContent(incomingName)) return incomingName;
  if (!assigneeId) return incomingName || '';
  if (assigneeId === 'primary-admin') return 'Sarah Samy';
  const person = users.find(u => u.id === assigneeId) || admins.find(a => a.id === assigneeId);
  return person?.name || incomingName || '';
}

// Assignment emails go to the ASSIGNEE ONLY (2026-09-03) — no manager/
// leader escalation on a routine assignment (that used to come from
// resolveNotifyRecipients()'s own manager-fallback/broadcaster logic,
// removed here entirely rather than gated off, since this event type never
// wants it regardless of any admin's teamNotifPrefs.assigned toggle;
// resolveNotifyRecipients() itself is untouched and still used exactly as
// before for every OTHER event type — overdue/done/comment/etc.). No
// notification at all for a genuine self-assign: `ev.assignedById` is
// attached at every push site below (never trusted from the collector
// functions, which have no such field on a service/legacy-task/sub-item —
// see each push site's own comment), compared by the same literal
// field-equality definition of "self-assigned" already established
// elsewhere in this codebase (the 2026-09-02 self-assigned-badge feature:
// assignedById===assigneeId, not a session-id proxy).
async function fireAssignmentNotifications(supabase, events, warnings) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    if (!ev.assigneeId) return;
    if (ev.assignedById && ev.assignedById === ev.assigneeId) return;
    const kind = users.find(u => u.id === ev.assigneeId) ? 'user' : 'admin';
    const person = personOf(ev.assigneeId, kind, { users, admins });
    // A deactivated person is never a legitimate assignment target — never
    // notified (in-app row, not just the email PR #470 already suppresses),
    // never named as the "newly assigned" actor (2026-10-23, "Stop phantom
    // assigned/submitted/done notifications"). `person` undefined here means
    // "unresolvable id", not "inactive" — left alone, same fail-open
    // convention every other status check in this file already uses.
    if (person && person.status === 'inactive') return;
    const isTask = !!ev.taskId;
    const isSubitem = !!ev.subitemId;
    const title = isSubitem ? `New sub-item assigned: ${ev.subitemText}`
      : isTask ? `New task assigned: ${ev.taskName}` : `New service assigned: ${ev.serviceName}`;
    const body = isSubitem
      ? `${ev.serviceName} — ${ev.clientName}${ev.locationName ? ' — ' + ev.locationName : ''}`
      : isTask
      ? `${ev.clientName} — ${ev.projectName}${ev.subName ? ' / ' + ev.subName : ''}`
      : `${ev.clientName}${ev.locationName ? ' — ' + ev.locationName : ''}`;
    rows.push({
      type: 'assignment', recipientId: ev.assigneeId, recipientKind: kind,
      recipientName: person?.name || '', recipientEmail: person?.email || '',
      title, body, link: '',
      context: { clientId: ev.clientId, serviceId: ev.serviceId || null, taskId: ev.taskId || null, subitemId: ev.subitemId || null },
    });
  });
  await insertNotifications(supabase, rows, warnings);
}

// Task Assignments / Daily Tasks (ops_tasks — a standalone top-level table,
// NOT the client.projects[] "tasks" the functions above already use that
// name for, hence the distinct "opsTask" naming throughout this block).
// Deliberately named/shaped differently from fireAssignmentNotifications
// above rather than folded into it: an ops_task has no projectName/
// locationName, and reuses the SAME established mechanism
// (resolveNotifyRecipients + insertNotifications, which already sends the
// email itself via Resend — see insertNotifications' own comment) rather
// than the separate api/send-assignment-email.js tool, for consistency with
// every other assignment-type notification in this file.
//
// Assignee only, no manager escalation, no self-assign email (2026-09-03) —
// same rule and same reasoning as fireAssignmentNotifications() above.
async function fireOpsTaskAssignmentNotifications(supabase, events, warnings) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    if (!ev.assigneeId) return;
    if (ev.assignedById && ev.assignedById === ev.assigneeId) return;
    const kind = users.find(u => u.id === ev.assigneeId) ? 'user' : 'admin';
    const person = personOf(ev.assigneeId, kind, { users, admins });
    // See fireAssignmentNotifications()'s own comment above — same guard,
    // same reasoning, same fail-open-on-unresolvable-id behavior.
    if (person && person.status === 'inactive') return;
    rows.push({
      type: 'taskAssignment', recipientId: ev.assigneeId, recipientKind: kind,
      recipientName: person?.name || '', recipientEmail: person?.email || '',
      title: `New task assigned: ${ev.subject}`,
      body: `${ev.clientName || 'No client'}${ev.dueDate ? ' — due ' + ev.dueDate : ''}`,
      link: '',
      context: { taskId: ev.taskId, clientId: ev.clientId || null },
    });
  });
  await insertNotifications(supabase, rows, warnings);
}

// Monday feature pack #1: notifies a service's assignee when someone posts
// an update/comment on it. Reuses the same recipient-resolution and manager-
// escalation logic as fireAssignmentNotifications — the target ("the
// service's assignee") is exactly what resolveNotifyRecipients already
// resolves for that event type. Never notifies the author of their own
// comment, and never fires for a service with no assignee (nobody to tell).
async function fireServiceUpdateNotifications(supabase, events, warnings) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    if (!ev.assigneeId) return;
    resolveNotifyRecipients(ev.assigneeId, users, admins, 'comment')
      .filter(r => r.id !== ev.authorId)
      .forEach(r => {
        const person = personOf(r.id, r.kind, { users, admins });
        rows.push({
          type: 'serviceUpdate', recipientId: r.id, recipientKind: r.kind,
          recipientName: person?.name || '', recipientEmail: person?.email || '',
          title: `New update on service: ${ev.serviceName}`,
          body: `${ev.authorName || 'Someone'}${ev.locationName ? ' (' + ev.locationName + ')' : ''} — ${ev.clientName}: ${String(ev.updateText || '').slice(0, 140)}`,
          link: '',
          context: { clientId: ev.clientId, serviceId: ev.serviceId },
        });
      });
  });
  await insertNotifications(supabase, rows, warnings);
}

// Manager/team notifications: fires when a service or sub-item is marked
// done. Manager-facing only — the person who marked it done already knows,
// so (unlike fireAssignmentNotifications) the assignee themselves is always
// filtered out here, same way fireServiceUpdateNotifications filters the
// comment's own author.
async function fireServiceDoneNotifications(supabase, events, warnings) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    if (!ev.assigneeId) return;
    resolveNotifyRecipients(ev.assigneeId, users, admins, 'done')
      .filter(r => r.id !== ev.assigneeId)
      .forEach(r => {
        const person = personOf(r.id, r.kind, { users, admins });
        const title = ev.subitemId ? `Sub-item marked done: ${ev.subitemText}` : `Service marked done: ${ev.serviceName}`;
        const body = ev.subitemId
          ? `${ev.serviceName} — ${ev.clientName}${ev.locationName ? ' — ' + ev.locationName : ''}`
          : `${ev.clientName}${ev.locationName ? ' — ' + ev.locationName : ''}`;
        rows.push({
          type: 'serviceDone', recipientId: r.id, recipientKind: r.kind,
          recipientName: person?.name || '', recipientEmail: person?.email || '',
          title, body, link: '',
          context: { clientId: ev.clientId, serviceId: ev.serviceId, subitemId: ev.subitemId || null },
        });
      });
  });
  await insertNotifications(supabase, rows, warnings);
}

// "Submit for review" reviewer resolution — deliberately NOT
// resolveNotifyRecipients(): that function's no-manager-configured fallback
// notifies whichever ops_admins rows happen to have level 'super'/'owner',
// which is not necessarily Sarah — she is the PRIMARY_ADMIN_EMAIL sentinel
// (session id 'primary-admin', see api/ops-auth.js), with no row in
// ops_admins at all, so she'd never be reached by an admins-array scan.
// Instead: try the assignee's configured manager (users[].managerId) same
// as resolveNotifyRecipients does, and ALWAYS additionally include Sarah by
// her literal sentinel id — this is what makes "manager AND Super Admin"
// (manager resolves) collapse correctly into "Super Admin only" (it
// doesn't) without ever double-guessing who counts as "super". Returns
// managerResolved so the caller can report/log which path a given event
// took, per the task's explicit ask to "report that path".
export function resolveReviewRecipients(assigneeId, users, admins) {
  const out = [];
  let managerResolved = false;
  const user = users.find(u => u.id === assigneeId);
  // No `user` match at all covers "assignee is an admin" (admins have no
  // managerId concept here) exactly as much as "no managerId configured" —
  // both are simply "the manager lookup found nothing", same as the
  // resolveNotifyRecipients pattern above.
  if (user && user.managerId && user.managerId !== assigneeId) {
    const asAdmin = admins.find(a => a.id === user.managerId);
    const asUser = users.find(u => u.id === user.managerId);
    if (asAdmin) { out.push({ id: user.managerId, kind: 'admin' }); managerResolved = true; }
    else if (asUser) { out.push({ id: user.managerId, kind: 'user' }); managerResolved = true; }
  }
  out.push({ id: 'primary-admin', kind: 'admin' });
  const seen = new Set();
  return { recipients: out.filter(r => (seen.has(r.id) ? false : seen.add(r.id))), managerResolved };
}

// "Submit for review" on Done (My Work redesign follow-on) — notifies the
// resolved reviewer(s) (see resolveReviewRecipients above), never the
// submitter themselves.
async function fireSubmittedForReviewNotifications(supabase, events, warnings, notices) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    if (!ev.assigneeId) return;
    const { recipients, managerResolved } = resolveReviewRecipients(ev.assigneeId, users, admins);
    // Correct, expected fallback — the review still goes out, just to Super
    // Admin instead of an unresolved manager. Not a failure of anything.
    if (!managerResolved) notices.push(`submittedForReview(${ev.serviceId}): no manager resolved for assignee ${ev.assigneeId} — Super Admin notified only`);
    recipients
      .filter(r => r.id !== ev.submittedBy)
      .forEach(r => {
        // The primary-admin sentinel (Sarah) has no ops_admins row, so
        // personOf() can't look her up — same literal id/email/name
        // api/ops-auth.js's login path already uses for her.
        const isPrimary = r.id === 'primary-admin';
        const person = isPrimary ? null : personOf(r.id, r.kind, { users, admins });
        rows.push({
          type: 'submittedForReview', recipientId: r.id, recipientKind: r.kind,
          recipientName: isPrimary ? 'Sarah Samy' : (person?.name || ''),
          recipientEmail: isPrimary ? 'ssamy@weblightmedia.com' : (person?.email || ''),
          title: `Submitted for review: ${ev.serviceName}`,
          body: `${ev.submittedByName || 'Someone'} submitted "${ev.serviceName}"${ev.locationName ? ' — ' + ev.locationName : ''} for ${ev.clientName} for review.`,
          link: '',
          context: { clientId: ev.clientId, serviceId: ev.serviceId },
        });
      });
  });
  await insertNotifications(supabase, rows, warnings);
}

// "Report task" (My Tasks batch, item 3, 2026-09-01) — an employee flagging
// an admin-assigned task they think isn't theirs. Recipients are a fixed
// rule, not the usual manager-escalation resolveNotifyRecipients() logic:
// always every super/owner-tier admin (today that's just David — plus the
// primary-admin sentinel by her literal id, same reason
// resolveReviewRecipients() above pushes her explicitly: Sarah has no
// ops_admins row for an admins-array scan to ever find), PLUS the admin who
// actually assigned the task, only when that assigner is NOT already
// super/owner (e.g. Abby, production_manager) — an already-included
// super/owner assigner is just deduped below, never double-notified.
export function resolveReportRecipients(assignedById, admins) {
  const out = [{ id: 'primary-admin', kind: 'admin' }];
  admins.filter(a => a.level === 'super' || a.level === 'owner').forEach(a => out.push({ id: a.id, kind: 'admin' }));
  if (assignedById && assignedById !== 'primary-admin') {
    const assigner = admins.find(a => a.id === assignedById);
    if (assigner && assigner.level !== 'super' && assigner.level !== 'owner') out.push({ id: assignedById, kind: 'admin' });
  }
  const seen = new Set();
  return out.filter(r => (seen.has(r.id) ? false : seen.add(r.id)));
}

async function fireTaskReportedNotifications(supabase, events, warnings) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    resolveReportRecipients(ev.assignedById, admins).forEach(r => {
      // Same primary-admin-sentinel special-case resolveReviewRecipients'
      // own caller already needs — see the comment there.
      const isPrimary = r.id === 'primary-admin';
      const person = isPrimary ? null : personOf(r.id, r.kind, { users, admins });
      rows.push({
        type: 'taskReported', recipientId: r.id, recipientKind: r.kind,
        recipientName: isPrimary ? 'Sarah Samy' : (person?.name || ''),
        recipientEmail: isPrimary ? 'ssamy@weblightmedia.com' : (person?.email || ''),
        title: `Task reported: ${ev.subject}`,
        // Reason (2026-09-11) — the employee's own required pick
        // ("Duplicated"/"Not my task"), appended when present. Not itself
        // part of this feature's acceptance criteria (only the Reported
        // tab's own Reason column and the dismiss-notification text were
        // asked for), but the identical data was already flowing through
        // this same event object, so surfacing it here too costs nothing
        // and gives the admin the reason before they even open the task.
        body: `${ev.reportedByName || 'Someone'} flagged "${ev.subject}" as possibly not theirs${ev.reason ? ` (${ev.reason})` : ''}.`,
        link: '',
        context: { taskId: ev.taskId, clientId: ev.clientId || null },
      });
    });
  });
  await insertNotifications(supabase, rows, warnings);
}

// Reported/dismiss (2026-09-04, given a required admin's-reason
// 2026-09-11) — "optionally notify the reporter it was kept," per this
// feature's own spec: fired only for a genuine DISMISS (the isAdmin
// update branch below only ever pushes an event here when assigneeId did
// NOT also change in the same write — a reassignment already gets its own
// real notification via fireOpsTaskAssignmentNotifications, so this never
// double-notifies for that case). Recipient is the ORIGINAL REPORTER
// only — never the admin who dismissed it, who obviously already knows.
// Same user-or-admin-lookup shape fireDueDateChangeResolvedNotification()
// below already uses, since reportedMisassignedBy can be either kind.
// dismissReason (2026-09-11) is optional — the admin may leave it blank —
// so the body always states the revoke plainly and only appends a
// "Reason:" clause when one was actually given.
async function fireTaskReportDismissedNotification(supabase, events, warnings) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    if (!ev.reportedBy) return;
    const kind = users.find(u => u.id === ev.reportedBy) ? 'user' : 'admin';
    const person = personOf(ev.reportedBy, kind, { users, admins });
    if (!person) return;
    const who = ev.dismissedByName || 'An admin';
    const reasonClause = ev.dismissReason ? ` Reason: ${ev.dismissReason}` : '';
    rows.push({
      type: 'taskReportDismissed', recipientId: ev.reportedBy, recipientKind: kind,
      recipientName: person.name || '', recipientEmail: person.email || '',
      title: `Report revoked: ${ev.subject}`,
      body: `${who} revoked your report on "${ev.subject}".${reasonClause}`,
      link: '',
      context: { taskId: ev.taskId, clientId: ev.clientId || null },
    });
  });
  await insertNotifications(supabase, rows, warnings);
}


// Due-date-change request approver resolution (2026-09-03) — deliberately
// NOT resolveReviewRecipients(): that function ALWAYS additionally includes
// Sarah's primary-admin sentinel even when a real manager resolves, which
// is right for "submit for review" (a manager AND Sarah both plausibly want
// to know) but wrong here — this feature's own spec is a strict either/or
// ("the requester's direct manager... if no manager, route to the super
// admin"), never both at once. Same manager-lookup shape as
// resolveNotifyRecipients()/resolveReviewRecipients() (users[].managerId,
// resolved against either table), falling back to JUST the primary-admin
// sentinel by her literal id when no manager is configured — the same
// special case those two functions already need, since she has no real
// ops_admins row for an admins-array scan to ever find.
export function resolveDueDateApprover(requesterId, users, admins) {
  const user = users.find(u => u.id === requesterId);
  if (user && user.managerId && user.managerId !== requesterId) {
    const asAdmin = admins.find(a => a.id === user.managerId);
    if (asAdmin) return [{ id: user.managerId, kind: 'admin' }];
    const asUser = users.find(u => u.id === user.managerId);
    if (asUser) return [{ id: user.managerId, kind: 'user' }];
  }
  return [{ id: 'primary-admin', kind: 'admin' }];
}

// Stable content-based delete key for a task (2026-10-20, "Deleted tasks
// must stay deleted") — NOT the random ops_tasks.id, which is minted fresh
// every time a task gets (re-)materialized; that's exactly why an id-keyed
// tombstone (the ops_deleted_user_ids convention) structurally can't catch
// this class of bug — see supabase/migrations/20261020120000_ops_deleted_
// task_ids.sql for the full incident writeup this closes.
//
// Deliberately scoped to tasks that carry an `importBatchId` — a parsed/
// imported batch, or an "Everyone" (whole-team) commit via index.html's
// _taBuildEveryoneClones() — the exact class the real reported incident
// involved. Returns null for anything else (a plain one-off manually-
// created task has no importBatchId): nothing ever re-derives such a task
// from a template, so there's no resurrection risk to tombstone, and
// reusing subject text alone as a key would risk two completely unrelated
// future tasks that happen to share common wording ("Daily standup")
// colliding — flagged, not an oversight (rule #7).
//
// Includes assigneeId so deleting ONE team member's copy of a whole-team
// import tombstones only THAT copy — a sibling clone from the same batch,
// still legitimately assigned to someone else, is a different key and is
// never affected.
export function computeTaskDeleteKey(row) {
  if (!row?.importBatchId) return null;
  return `${row.importBatchId}|${row.subject || ''}|${row.assigneeId || ''}`;
}

// Fired when a member's request is written (see the member-write branch
// below) — notifies the resolved approver only, never the requester
// themselves (resolveDueDateApprover() never returns the requester's own
// id, since it only ever returns a manager or the fallback super-admin).
async function fireDueDateChangeRequestedNotification(supabase, events, warnings) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    resolveDueDateApprover(ev.requestedBy, users, admins).forEach(r => {
      const isPrimary = r.id === 'primary-admin';
      const person = isPrimary ? null : personOf(r.id, r.kind, { users, admins });
      rows.push({
        type: 'dueDateChangeRequested', recipientId: r.id, recipientKind: r.kind,
        recipientName: isPrimary ? 'Sarah Samy' : (person?.name || ''),
        recipientEmail: isPrimary ? 'ssamy@weblightmedia.com' : (person?.email || ''),
        title: `Due-date change requested: ${ev.subject}`,
        body: `${ev.requestedByName || 'Someone'} requested moving the due date to ${ev.proposedDate}${ev.reason ? ` — "${ev.reason}"` : ''}.`,
        link: '',
        context: { taskId: ev.taskId, clientId: ev.clientId || null },
      });
    });
  });
  await insertNotifications(supabase, rows, warnings);
}

// Fired when an admin resolves a pending request (approve or decline — see
// the isAdmin update branch below, which detects which one happened by
// comparing the incoming dueDate to the request's own proposedDate).
// Notifies the ORIGINAL REQUESTER only — never the approver, who obviously
// already knows what they just did.
async function fireDueDateChangeResolvedNotification(supabase, events, warnings) {
  if (!events.length) return;
  const { users, admins } = await getDirectory(supabase);
  const rows = [];
  events.forEach(ev => {
    const kind = users.find(u => u.id === ev.requestedBy) ? 'user' : 'admin';
    const person = personOf(ev.requestedBy, kind, { users, admins });
    if (!person) return;
    rows.push({
      type: ev.approved ? 'dueDateChangeApproved' : 'dueDateChangeDeclined',
      recipientId: ev.requestedBy, recipientKind: kind,
      recipientName: person.name || '', recipientEmail: person.email || '',
      title: ev.approved ? `Due-date change approved: ${ev.subject}` : `Due-date change declined: ${ev.subject}`,
      body: ev.approved ? `Your requested due date (${ev.proposedDate}) was approved.` : `Your requested due date (${ev.proposedDate}) was declined — the due date is unchanged.`,
      link: '',
      context: { taskId: ev.taskId, clientId: ev.clientId || null },
    });
  });
  await insertNotifications(supabase, rows, warnings);
}

// Resolves the requester's real id for a time-off request (2026-09-17).
// Checks the server-stamped userId FIRST (see the timeOffRequests write
// block below — userId is now always set at creation, never trusted from
// the client) against BOTH ops_users and ops_admins, then falls back to
// the legacy name-string match — also checked against both tables now —
// for any request created before this fix, which has no userId stored at
// all. The original name-only lookup checked ops_users exclusively, which
// silently dropped the decision notification for every admin-submitted
// request (e.g. via index.html's "My Time Off" tab, 2026-09-10 — an admin
// has no ops_users row to ever match).
function resolveTimeOffRequesterId(request, users, admins) {
  if (request.userId) {
    if (users.some(u => u.id === request.userId) || admins.some(a => a.id === request.userId)) return request.userId;
  }
  const nameLower = String(request.userName || '').toLowerCase();
  const asUser = users.find(u => String(u.name || '').toLowerCase() === nameLower);
  if (asUser) return asUser.id;
  const asAdmin = admins.find(a => String(a.name || '').toLowerCase() === nameLower);
  if (asAdmin) return asAdmin.id;
  return null;
}

async function fireTimeOffNotification(supabase, request, warnings, notices) {
  const { users, admins } = await getDirectory(supabase);
  const requesterId = resolveTimeOffRequesterId(request, users, admins);
  const recipients = requesterId
    ? resolveNotifyRecipients(requesterId, users, admins)
    : [];
  // The time-off approve/deny write itself already succeeded — this is only
  // the notification side finding nobody to notify, same "expected, not a
  // failure" shape as the review fallback above.
  if (!recipients.length) { notices.push(`notifications: could not resolve user "${request.userName}" for time-off decision notification`); return; }
  const decision = request.status === 'approved' ? 'approved' : 'denied';
  const rows = recipients.map(r => {
    const person = personOf(r.id, r.kind, { users, admins });
    return {
      type: 'timeOff', recipientId: r.id, recipientKind: r.kind,
      recipientName: person?.name || '', recipientEmail: person?.email || '',
      title: `Time-off request ${decision}`,
      body: `${request.userName}'s request${request.startDate ? ` (${request.startDate}${request.endDate ? ' – ' + request.endDate : ''})` : ''} was ${decision}.`,
      link: '', context: { requestId: request.id },
    };
  });
  await insertNotifications(supabase, rows, warnings);
}

// Time-off SUBMISSION recipients (2026-09-17) — always the primary-admin
// sentinel + every real super/owner admin, regardless of who submitted
// (an employee via user.html, or a non-super admin via index.html's "My
// Time Off" tab) — "everyone reports up to the super admins for time
// off," per this feature's own explicit instruction; deliberately no
// manager-routing concept here at all. Same fixed-rule dedup shape as
// resolveReportRecipients() above, minus its own "+ the assigner" extra,
// which doesn't apply to a submission (there's no assigner).
export function resolveTimeOffSubmittedRecipients(admins) {
  const out = [{ id: 'primary-admin', kind: 'admin' }];
  admins.filter(a => a.level === 'super' || a.level === 'owner').forEach(a => out.push({ id: a.id, kind: 'admin' }));
  const seen = new Set();
  return out.filter(r => (seen.has(r.id) ? false : seen.add(r.id)));
}

// Moved here from api/cron-pto-report.js (2026-10-14, leave-aware alerts) so
// both that file and api/cron-overdue-check.js share the exact same
// overlap test — true if [start, end] (an approved time-off range) overlaps
// [window.startDate, window.endDate] at all, not only if fully contained.
// cron-pto-report.js's own collectApprovedPtoItems() now imports this
// instead of keeping its own copy; behavior is byte-identical to before.
export function overlapsWindow(start, end, window) {
  if (!start) return false;
  return start <= window.endDate && (end || start) >= window.startDate;
}

// Set of raw person ids on APPROVED, non-reversed, non-cancelled time off
// whose range overlaps [win.startDate .. win.endDate] — the exact same
// request/ledger predicates api/cron-pto-report.js's own
// collectApprovedPtoItems() already uses (kept in sync deliberately: a
// ledger isReversal:true entry, or one another entry's reversalOf points
// at, is never "approved leave"; a PENDING request never suppresses either
// — only a literal status==='approved' row does, per this feature's own
// explicit owner decision that a pending request, e.g. Sarah Ibrahim's,
// must not quiet her alerts).
//
// Reads are best-effort: on any error, a warning is pushed and an EMPTY
// set is returned so the caller still ALERTS — fail TOWARD alerting, never
// toward silently hiding a real overdue/inactive person because this read
// happened to fail. Returns RAW ids (userId/employeeId) — every caller is
// responsible for canonicalizing both sides with its own block's
// canonMap/canonicalId before comparing, same as every other per-person
// signal in cron-overdue-check.js already does, so a dual-role person's
// leave still suppresses them regardless of which identity their time-off
// row happens to be filed under.
//
// Optional `directory` param (2026-10-14, `{ users, admins }`, same shape
// loadDirectory() already returns) — a reliability net, not a behavior
// change for existing callers: omitting it keeps this function exactly
// id-only, byte-for-byte as before. api/cron-pto-report.js's own
// collectApprovedPtoItems() already matches a time-off row by id OR name
// (`r.userId === person.id || String(r.userName||'').toLowerCase() ===
// nameLower`); this function only ever matched by id, so a row filed under
// a name with a missing/stale id was counted by the PTO report yet missed
// here. When a directory is passed, buildNameIdMap() below resolves each
// row's `userName`/`employeeName` against the live roster too — but ONLY
// for a name that's unique across the whole roster; a name shared by 2+
// people is deliberately left unresolved (never guess which one — rule #7)
// and a warning is pushed once per ambiguous name. Name resolution is
// strictly additive: the raw id (when present) is still added exactly as
// before regardless of whether a name match also fires.
function buildNameIdMap(directory, warnings) {
  const map = new Map();
  const ambiguous = new Set();
  const people = [...(directory?.users || []), ...(directory?.admins || [])];
  for (const p of people) {
    const name = String(p?.name || '').trim().toLowerCase();
    if (!name) continue;
    if (map.has(name) && map.get(name) !== p.id) ambiguous.add(name);
    else map.set(name, p.id);
  }
  for (const name of ambiguous) {
    map.delete(name);
    warnings?.push(`leaveSet: ambiguous roster name "${name}" (2+ people share it) — name-fallback match skipped, id-only match still applies`);
  }
  return map;
}

export async function getApprovedLeaveIdSet(supabase, win, warnings, directory) {
  const ids = new Set();
  const nameIdMap = directory ? buildNameIdMap(directory, warnings) : null;
  try {
    const [{ data: reqRows, error: rErr }, { data: ledRows, error: lErr }] = await Promise.all([
      supabase.from('ops_time_off_requests').select('id, data'),
      supabase.from('ops_time_off_ledger').select('id, data'),
    ]);
    if (rErr) warnings?.push(`leaveSet requests: ${rErr.message}`);
    if (lErr) warnings?.push(`leaveSet ledger: ${lErr.message}`);
    const requests = (reqRows || []).map(r => r.data).filter(Boolean);
    // {id: r.id, ...r.data} (not a bare r.data) — same defensive merge
    // cron-pto-report.js's own collectApprovedPtoItems() caller already
    // uses for this table: the row's `id` normally already lives inside
    // `data` too (every ledger entry is written via insertNewOnly(), which
    // stores `data: r` — the full incoming record including its own `id`
    // property), but falling back to the outer column id here too is what
    // makes the reversedIds.has(e.id) check below reliable even for a
    // malformed/legacy row that's missing it from the payload.
    const ledger = (ledRows || []).map(r => (r.data ? { id: r.id, ...r.data } : null)).filter(Boolean);
    const reversedIds = new Set(ledger.filter(e => e.reversalOf).map(e => e.reversalOf));
    requests
      .filter(r => r.status === 'approved')
      .filter(r => overlapsWindow(r.startDate, r.endDate || r.startDate, win))
      .forEach(r => {
        if (r.userId) ids.add(r.userId);
        if (nameIdMap && r.userName) {
          const match = nameIdMap.get(String(r.userName).trim().toLowerCase());
          if (match) ids.add(match);
        }
      });
    ledger
      .filter(e => e.status === 'approved' && !e.isReversal && !reversedIds.has(e.id))
      .filter(e => overlapsWindow(e.startDate, e.endDate || e.startDate, win))
      .forEach(e => {
        if (e.employeeId) ids.add(e.employeeId);
        if (nameIdMap && e.employeeName) {
          const match = nameIdMap.get(String(e.employeeName).trim().toLowerCase());
          if (match) ids.add(match);
        }
      });
  } catch (err) {
    warnings?.push(`leaveSet: ${err.message}`);
  }
  return ids;
}

async function fireTimeOffSubmittedNotification(supabase, request, warnings) {
  const { users, admins } = await getDirectory(supabase);
  const rows = resolveTimeOffSubmittedRecipients(admins).map(r => {
    const isPrimary = r.id === 'primary-admin';
    const person = isPrimary ? null : personOf(r.id, r.kind, { users, admins });
    return {
      type: 'timeOffSubmitted', recipientId: r.id, recipientKind: r.kind,
      recipientName: isPrimary ? 'Sarah Samy' : (person?.name || ''),
      recipientEmail: isPrimary ? 'ssamy@weblightmedia.com' : (person?.email || ''),
      title: `Time-off request submitted: ${request.userName}`,
      body: `${request.userName} requested time off${request.startDate ? ` (${request.startDate}${request.endDate ? ' – ' + request.endDate : ''})` : ''}${request.days ? ` · ${request.days} day${request.days !== 1 ? 's' : ''}` : ''}.`,
      link: '', context: { requestId: request.id },
    };
  });
  await insertNotifications(supabase, rows, warnings);
}

async function fireMessageNotification(supabase, message, warnings, notices) {
  const { users, admins } = await getDirectory(supabase);
  const toEmail = String(message.to || '').toLowerCase();
  const person = users.find(u => String(u.email || '').toLowerCase() === toEmail)
    || admins.find(a => String(a.email || '').toLowerCase() === toEmail);
  // The message write itself already succeeded — same "notification side
  // found nobody to notify" shape as the two fallbacks above.
  if (!person) { notices.push(`notifications: could not resolve recipient "${message.to}" for message notification`); return; }
  const kind = users.includes(person) ? 'user' : 'admin';
  await insertNotifications(supabase, [{
    type: 'message', recipientId: person.id, recipientKind: kind,
    recipientName: person.name || '', recipientEmail: person.email || '',
    title: `New message from ${message.fromName || message.from}`,
    body: String(message.content || '').slice(0, 200),
    link: '', context: { messageId: message.id },
  }], warnings);
}

export async function insertNotifications(supabase, rows, warnings, opts = {}) {
  if (!rows.length) return;
  const payload = rows.map(r => ({ id: genNotifId(), data: { ...r, read: false, createdAt: new Date().toISOString() } }));
  const { error } = await supabase.from('ops_notifications').insert(payload);
  if (error) { warnings.push(`notifications: ${error.message}`); return; }
  // Email is dormant until RESEND_API_KEY is configured — attempt fires only
  // then, and any failure is logged, never surfaced to the caller or allowed
  // to affect the (already-succeeded) write this notification came from.
  //
  // Batched by recipient email (2026-09-02) — insertNotifications is called
  // once per write request with every notification row THAT request
  // produced (e.g. committing a 15-task import for one person fires 15
  // separate 'taskAssignment' rows, all for the same recipient). The old
  // loop below sent one email per row — 15 emails for one commit. Grouped
  // here into at most one email per distinct recipientEmail per request,
  // never touching the in-app rows already inserted above (those stay one
  // row per item, exactly as before, so the notification bell still shows
  // each individually). A recipient with no email is skipped, same as
  // before. Respecting notification-settings toggles needs no extra check
  // here — every caller of insertNotifications already gates on the
  // relevant notifSettings.* flag before ever building these rows.
  if (process.env.RESEND_API_KEY) {
    // Per-team weekend quiet hours (2026-09-13) — resolved HERE, once, for
    // every notification type this function ever sends, rather than at each
    // of the ~24 call sites that build a `rows` entry: every row already
    // carries recipientId/recipientKind (used for personOf() lookups
    // upstream), which is exactly what's needed to look up that person's
    // `team` from the same directory this file already loads elsewhere —
    // so no call site needed to change at all. See lib/quietHours.js.
    // Suppression is email-only: the in-app ops_notifications row for a
    // suppressed item was already inserted above, unaffected.
    //
    // opts.directory (2026-09-16) — an explicit {users, admins} override
    // for the quiet-hours team lookup right below, used by a caller that
    // already has its own fresh roster in scope and wants to avoid this
    // file's per-request _directoryCache going stale across a long-running
    // batch (see api/cron-overdue-check.js's own call site). Every other
    // existing caller in this file omits opts.directory, so this is a
    // purely additive, backward-compatible change — getDirectory(supabase)
    // still runs exactly as before for all of them.
    //
    // opts.bypassQuietHours (2026-09-15) — an explicit, caller-scoped opt-out
    // for api/cron-overdue-check.js's own daily digest/escalation sends ONLY
    // (its four insertNotifications() call sites pass this; every other
    // caller in this codebase — every other event type in this file,
    // api/inbound-email.js's confirmation replies, etc. — omits it and keeps
    // the normal per-team quiet-hours check unchanged). That cron now runs
    // weekdays-only at 11:00 UTC (6-7 AM ET) instead of daily at 22:00 UTC;
    // without this bypass, a Monday-morning run would fall inside the US
    // team's own Fri-18:00-through-Mon-08:00 quiet window and get silently
    // dropped — exactly the opposite of "moved to mornings so people see it
    // at the start of the day." Weekend suppression for this cron is now the
    // schedule's own job (it simply never fires Sat/Sun), not this gate's.
    const { users, admins } = opts.directory || await getDirectory(supabase);
    const teamOf = (id, kind) => {
      if (id === 'primary-admin') return undefined; // no row -> falls back to the default (Egypt) window
      const rec = kind === 'admin' ? admins.find(a => a.id === id) : users.find(u => u.id === id);
      return rec?.team;
    };
    // opts.suppressEmailForLeave (2026-12-31) — an explicit, caller-scoped
    // opt-in for api/cron-overdue-check.js's own automated reminder/digest/
    // alert sends only ('overdue' escalation, attentionDigest+taskReminder,
    // focusDigest, managerOverdueSummary+superAdminAlert) — every event-
    // driven type elsewhere (assignment, taskAssignment, serviceDone, etc.)
    // omits this and is unaffected; overdueNag/dailyTaskReminder already
    // have their own, separately-built leave suppression and don't need
    // this either. Email-only, same as every other suppression in this
    // function — the in-app ops_notifications row was already inserted
    // above regardless. Resolved by EMAIL, not by canonicalized id: this
    // function has no access to cron-overdue-check.js's own canonMap, and
    // every row here already carries recipientEmail, so matching on that
    // directly sidesteps needing one. Sarah's two identities (flagged by
    // the ticket, not guessed): her leave is filed under 'sarah_ibrahim',
    // but the "superAdminAlert"/report-recipient sentinel resolves to the
    // separate 'ssamy@weblightmedia.com' address with no row of its own —
    // so leave filed under the employee id must also cover that literal
    // address, one direction only (nothing is ever filed AS primary-admin).
    // Fails open on any error — if this check itself throws, email sends
    // exactly as if nobody were on leave, never the reverse.
    let suppressedLeaveEmails = new Set();
    if (opts.suppressEmailForLeave) {
      try {
        const todayStr = new Date().toISOString().slice(0, 10);
        const onLeaveIds = await getApprovedLeaveIdSet(supabase, { startDate: todayStr, endDate: todayStr }, warnings, { users, admins });
        onLeaveIds.forEach(id => {
          const person = admins.find(a => a.id === id) || users.find(u => u.id === id);
          if (person?.email) suppressedLeaveEmails.add(String(person.email).toLowerCase());
        });
        if (onLeaveIds.has('sarah_ibrahim')) suppressedLeaveEmails.add('ssamy@weblightmedia.com');
      } catch (err) {
        warnings.push(`notifications leave-suppression: ${err.message}`);
        suppressedLeaveEmails = new Set();
      }
    }
    const now = new Date();
    const byEmail = new Map();
    for (const row of payload) {
      const to = row.data.recipientEmail;
      if (!to) continue;
      // David email overhaul (2026-09-25) — see isEmailSuppressedForDavid()'s
      // own comment in lib/resendClient.js for the full rationale. Checked
      // HERE too (redundantly with sendResendEmail()'s own 2026-09-28
      // centralized check below) so a suppressed row never even reaches
      // the byEmail batching map — maybeEmailNotification() below passes
      // bypassDavidSuppression on its own sendResendEmail() calls
      // precisely because a combined multi-notification batch has no
      // single `type` of its own to check there; this is the one place
      // that filter actually happens. Checked first, ahead of quiet
      // hours, since this is an unconditional per-recipient policy, not a
      // time-of-day gate — the in-app ops_notifications row for a
      // suppressed item was already inserted above, unaffected either way.
      if (isEmailSuppressedForDavid(to, row.data.type)) continue;
      if (suppressedLeaveEmails.has(to.toLowerCase())) continue;
      if (!opts.bypassQuietHours && isWithinQuietHours(teamOf(row.data.recipientId, row.data.recipientKind), now)) continue;
      if (!byEmail.has(to)) byEmail.set(to, []);
      byEmail.get(to).push(row.data);
    }
    for (const [to, notifs] of byEmail) {
      try { await maybeEmailNotification(to, notifs); }
      catch (e) {
        console.warn('[notifications] email send failed (non-fatal):', e.message);
        // Recorded, not just console.warn'd (2026-09-02) — a failed Resend
        // send used to be invisible anywhere in the app; this surfaces it
        // in Business Setup's error viewer the same way every other
        // endpoint failure already is. logError() itself never throws
        // (see lib/errorLog.js), so this stays exactly as non-fatal as the
        // console.warn it sits next to — never blocks or fails the sync.
        await logError({ endpoint: 'notifications:email', error: e, extra: { recipient: to, itemCount: notifs.length } });
      }
    }
  } else {
    // Surfaced (2026-09-02), not just silently dormant — a missing key in
    // the runtime env used to mean every notification's email half quietly
    // never fired, with nothing anywhere to show for it. logError() itself
    // never throws (see lib/errorLog.js), so this stays exactly as
    // non-fatal as the try/catch branch above it.
    await logError({ endpoint: 'notifications:email', error: 'SKIPPED — RESEND_API_KEY missing in runtime env' });
  }
}

async function maybeEmailNotification(to, notifs) {
  if (!to || !notifs.length) return;
  // bypassDavidSuppression on both calls below — insertNotifications()'s
  // own per-row filter (above, right where `byEmail` is built) already
  // vetted every notif reaching this function; sendResendEmail()'s own
  // 2026-09-28 centralized check would otherwise wrongly re-suppress a
  // combined multi-notification batch here, since a batch has no single
  // `type` of its own to check against the allowlist.
  if (notifs.length === 1) {
    const notif = notifs[0];
    // Role-aware default link (2026-11-30) — every row already carries
    // recipientKind ('admin'/'user', set at the point each notification type
    // builds its own row above) regardless of event type, so this needs no
    // extra roster lookup: an explicit notif.link (rare — most types leave
    // this '') still wins outright, falling back to the recipient's OWN
    // portal, never the old hardcoded '/user' default that sent every admin
    // to the employee portal.
    const html = buildEmailHtml({ name: notif.recipientName || '', title: notif.title, body: notif.body, link: notif.link || portalLinkForRole(notif.recipientKind) });
    await sendResendEmail({ to, subject: notif.title, html, bypassDavidSuppression: true });
    return;
  }
  // Combined email for 2+ notifications landing for the same recipient in
  // this one request — one line per item, each item's own title (and body,
  // if it has one) so nothing is lost versus the old one-email-per-item
  // shape, just coalesced into a single send. buildEmailHtml's body div
  // has white-space:pre-wrap (see lib/resendClient.js) specifically so
  // this newline-joined list actually renders as separate lines, not one
  // run-on line.
  const name = notifs[0].recipientName || '';
  const subject = `You have ${notifs.length} new updates`;
  const body = notifs.map(n => `• ${n.title}${n.body ? ' — ' + n.body : ''}`).join('\n');
  // Every notif in this batch is for the SAME recipient (that's how byEmail
  // got built above), so they share one recipientKind — safe to read off
  // the first.
  const html = buildEmailHtml({ name, title: subject, body, link: portalLinkForRole(notifs[0].recipientKind) });
  await sendResendEmail({ to, subject, html, bypassDavidSuppression: true });
}

async function upsertRows(supabase, table, rows, warnings, statusCol) {
  if (!rows.length) return 0;
  const payload = rows.map(r => {
    const row = { id: r.id, data: r };
    // Bug fix (2026-10-05): this denormalized column is only ever used as a
    // fast SQL pre-filter (`.eq('status','active')`) by every cron/digest
    // query that scans ops_clients — it must mirror the exact same literal
    // `status==='active'` equality every UI surface in this codebase already
    // uses, never the inverse `!=='inactive'`. The old ternary defaulted to
    // 'active' for ANYTHING not literally 'inactive' — silently collapsing a
    // real 'paused' client's status into 'active' at the DB-column level, so
    // a paused client's services could leak into a reminder/escalation email
    // that reads this column, even though every JS-side check already
    // correctly treated 'paused' as not-active. See DECISIONS.md.
    if (statusCol) row.status = r.status === 'active' ? 'active' : 'inactive';
    return row;
  });
  const { error } = await supabase.from(table).upsert(payload, { onConflict: 'id' });
  if (error) { warnings.push(`${table}: ${error.message}`); return 0; }
  return payload.length;
}

// feed is append-only at the DB level (trigger blocks UPDATE/DELETE) — only
// ever INSERT rows whose id doesn't already exist; ignore conflicts.
async function insertNewOnly(supabase, table, rows, warnings) {
  if (!rows.length) return 0;
  const payload = rows.map(r => ({ id: r.id, data: r }));
  const { error, count } = await supabase.from(table).upsert(payload, { onConflict: 'id', ignoreDuplicates: true, count: 'exact' });
  if (error) { warnings.push(`${table}: ${error.message}`); return 0; }
  return count ?? payload.length;
}

export default async function handler(req, res) {
  // Both caches below are documented as "per-request" but were never
  // actually reset anywhere — on a warm serverless instance (Vercel can and
  // does reuse one across multiple invocations) they'd silently keep
  // serving the FIRST request's notification settings/directory to every
  // later request on that same warm instance, e.g. an admin turning a
  // notification type off wouldn't take effect until a cold start happened
  // to occur. Found while adding the serviceUpdate type (Monday feature
  // pack #1) and testing it against a harness that — like a warm serverless
  // instance — reuses the same module across multiple simulated requests.
  _notifSettingsCache = undefined;
  _directoryCache = undefined;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  let session;
  try { session = await requireSession(req); }
  catch (err) { await logError({ endpoint: 'ops-sync', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });
  const tier = tierOf(session); // 'super' | 'manager' | 'member'
  const isAdmin = tier !== 'member';

  let supabase;
  try { supabase = getSupabaseAdmin(); }
  catch (err) { await logError({ endpoint: 'ops-sync', error: err, session }); return res.status(500).json({ error: err.message }); }

  // ── One-time password-hash cutover (Security & Cleanup #11) — Super
  // Admin/Owner only, same CLAUDE.md rule #6 dry-run + typed-confirmation +
  // fresh-reviewToken pattern as api/ops-backups.js's restore action. Every
  // write path in this file already hashes a password the moment it's set
  // (hashIncomingPasswords below, selfPasswordChange above), and every login
  // lazily upgrades its own row (api/ops-auth.js) — this action exists only
  // to reach the remainder: an account that hasn't logged in or changed its
  // password since scrypt hashing shipped (2026-07-25), whose stored value
  // is still legacy plaintext. Dispatched via a top-level `action` field,
  // same convention as ops-backups.js, never via `changes` — this isn't a
  // per-record sync write, it's a guarded administrative action.
  if (req.body?.action === 'password-cutover-dry-run' || req.body?.action === 'password-cutover-confirm') {
    if (tier !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });
    const CUTOVER_PHRASE = 'HASH ALL LEGACY PASSWORDS';

    // Reads live rows fresh — never a cached/passed-in list — so the
    // resulting reviewToken is always bound to what's actually in the
    // database at the moment it's computed, matching computeReviewToken's
    // "recompute fresh, refuse if it doesn't match" pattern in opsBackup.js.
    async function cutoverSnapshot() {
      const [{ data: userRows, error: uErr }, { data: adminRows, error: aErr }, { data: pwRow, error: pErr }] = await Promise.all([
        supabase.from('ops_users').select('id, data'),
        supabase.from('ops_admins').select('id, data'),
        supabase.from('ops_settings').select('data').eq('key', 'primaryAdminPw').maybeSingle(),
      ]);
      const firstErr = uErr || aErr || pErr;
      if (firstErr) throw new Error(firstErr.message);
      const legacyUsers = (userRows || []).filter(r => hasContent(r.data?.password) && !isHashed(r.data.password));
      const legacyAdmins = (adminRows || []).filter(r => hasContent(r.data?.password) && !isHashed(r.data.password));
      const primaryAdminLegacy = hasContent(pwRow?.data) && !isHashed(pwRow.data);
      const idList = [
        ...legacyUsers.map(r => `users:${r.id}`),
        ...legacyAdmins.map(r => `admins:${r.id}`),
        ...(primaryAdminLegacy ? ['primaryAdminPw'] : []),
      ].sort();
      return { legacyUsers, legacyAdmins, primaryAdminLegacy, idList };
    }
    function cutoverToken(idList) {
      const secret = process.env.SESSION_SECRET;
      if (!secret) throw new Error('SESSION_SECRET is not configured on the server.');
      return crypto.createHmac('sha256', secret).update(JSON.stringify(idList)).digest('base64url');
    }

    if (req.body.action === 'password-cutover-dry-run') {
      try {
        const snap = await cutoverSnapshot();
        return res.status(200).json({
          ok: true,
          reviewToken: cutoverToken(snap.idList),
          count: snap.idList.length,
          // Names only, for the confirmation screen — never a password or
          // hash value, hashed or not, leaves this endpoint in this action.
          accounts: [
            ...snap.legacyUsers.map(r => ({ table: 'users', id: r.id, name: r.data?.name || r.data?.email || r.id })),
            ...snap.legacyAdmins.map(r => ({ table: 'admins', id: r.id, name: r.data?.name || r.data?.email || r.id })),
            ...(snap.primaryAdminLegacy ? [{ table: 'settings', id: 'primaryAdminPw', name: 'Primary Admin' }] : []),
          ],
        });
      } catch (err) {
        await logError({ endpoint: 'ops-sync', error: err, session });
        return res.status(500).json({ error: err.message });
      }
    }

    // action === 'password-cutover-confirm'
    const { reviewToken, confirmPhrase } = req.body;
    if (!reviewToken || !confirmPhrase) return res.status(400).json({ error: '"reviewToken" and "confirmPhrase" are both required' });
    if (confirmPhrase !== CUTOVER_PHRASE) return res.status(400).json({ error: `Confirmation phrase must be exactly: ${CUTOVER_PHRASE}` });
    try {
      const snap = await cutoverSnapshot();
      // Re-derived from data read JUST NOW, then compared to the token the
      // browser is echoing back from its earlier dry run — if anything
      // changed in between (a new legacy account, someone logging in and
      // self-upgrading), the tokens won't match and this is refused rather
      // than acting on a stale review, exactly like ops-backups.js restore.
      if (cutoverToken(snap.idList) !== reviewToken) {
        return res.status(409).json({ error: 'Live data has changed since your dry run — please run the dry run again before confirming.' });
      }
      const cutoverWarnings = [];
      let usersHashed = 0, adminsHashed = 0, primaryAdminHashed = false;
      for (const r of snap.legacyUsers) {
        // Re-checked here, not just trusted from the snapshot above — an
        // account can self-upgrade via a normal login at any moment, and
        // hashing an already-hashed value would double-hash it and
        // permanently lock that person out. Same guard as every other
        // password-write path in this file (hashIncomingPasswords, etc).
        if (isHashed(r.data.password)) continue;
        const { error } = await supabase.from('ops_users').update({ data: { ...r.data, password: hashPassword(r.data.password) } }).eq('id', r.id);
        if (error) cutoverWarnings.push(`password-cutover: users/${r.id}: ${error.message}`); else usersHashed++;
      }
      for (const r of snap.legacyAdmins) {
        if (isHashed(r.data.password)) continue;
        const { error } = await supabase.from('ops_admins').update({ data: { ...r.data, password: hashPassword(r.data.password) } }).eq('id', r.id);
        if (error) cutoverWarnings.push(`password-cutover: admins/${r.id}: ${error.message}`); else adminsHashed++;
      }
      if (snap.primaryAdminLegacy) {
        const { data: freshPwRow } = await supabase.from('ops_settings').select('data').eq('key', 'primaryAdminPw').maybeSingle();
        if (freshPwRow && hasContent(freshPwRow.data) && !isHashed(freshPwRow.data)) {
          const { error } = await supabase.from('ops_settings').upsert({ key: 'primaryAdminPw', data: hashPassword(freshPwRow.data) }, { onConflict: 'key' });
          if (error) cutoverWarnings.push(`password-cutover: primaryAdminPw: ${error.message}`); else primaryAdminHashed = true;
        }
      }
      return res.status(200).json({ ok: true, usersHashed, adminsHashed, primaryAdminHashed, warnings: cutoverWarnings });
    } catch (err) {
      await logError({ endpoint: 'ops-sync', error: err, session });
      return res.status(500).json({ error: err.message });
    }
  }

  // ── "Email the Team" composer (2026-09-28, replaces the old "Email
  // everyone their work summary" one-click action, 2026-09-03) —
  // Super Admin/Owner only, same top-level `action` dispatch convention as
  // the password-cutover block above (a guarded administrative action,
  // never a per-record sync write). The admin now picks WHO gets it (a
  // client-supplied recipient list, resolved fresh against the live
  // directory below — never trusted for name/email, only for which ids
  // were checked) and WHAT it says (a template pre-fill or fully custom
  // text, edited client-side before this request is ever sent).
  //
  // Sent DIRECTLY via sendResendEmail() (bypassing insertNotifications())
  // for two reasons: (1) the ticket requires plain/minimal HTML
  // (buildPlainEmailHtml(), not the branded buildEmailHtml() every other
  // notification type uses) and a distinct from-address
  // (notifications@opshub.wlmsend.com) — insertNotifications()'s own
  // maybeEmailNotification() has no per-call override for either; (2) this
  // is a one-off, admin-reviewed broadcast, not an event-driven
  // notification tied to an in-app record — it has no natural
  // ops_notifications row of its own the way an assignment/time-off/etc.
  // event does, so no in-app bell entry is created for it either.
  //
  // David email overhaul (2026-09-25/28) still applies exactly as for
  // every other email path: `type` passed to sendResendEmail() below is
  // never on his 3-item allowlist (routine team reminders/summaries are
  // precisely what he asked to stop receiving), so if an admin selects him
  // as a recipient he's silently excluded from the actual email — every
  // other selected recipient is unaffected — surfaced back to the admin
  // via a `suppressedForDavid` count in the response rather than a
  // mysteriously-lower sentCount with no explanation.
  //
  // Quiet hours deliberately NOT applied here — same "deliberate,
  // on-demand admin action" precedent api/cron-backup.js's off-site email
  // and the Admin Controls "Send Test Email" diagnostic already establish
  // (CLAUDE.md's own "Digest timing" durable rule: quiet hours are for
  // automated/scheduled sends, not something a human just explicitly
  // clicked Send on after reviewing the exact text).
  if (req.body?.action === 'email-team-broadcast') {
    if (tier !== 'super') return res.status(403).json({ error: 'Super Admin/Owner only' });

    // Server-enforced cooldown (~3h, unchanged from the old action) — the
    // client's confirm() dialog is a UX nicety, not a guarantee; this is
    // the real guard against a spam-clicked repeat blast, checked and
    // stamped here regardless of what the client does. Renamed key
    // (lastTeamBroadcastEmailAt, was lastTeamSummaryEmailAt) since the old
    // action name is fully retired — a one-time, harmless cooldown reset
    // on deploy, not a data-shape concern (ops_settings is a plain
    // key-value store).
    const COOLDOWN_MS = 3 * 60 * 60 * 1000;
    const warnings = [];
    try {
      const { data: lastRow } = await supabase.from('ops_settings').select('data').eq('key', 'lastTeamBroadcastEmailAt').maybeSingle();
      const lastAt = lastRow?.data ? new Date(lastRow.data).getTime() : 0;
      const elapsed = Date.now() - lastAt;
      if (lastAt && elapsed < COOLDOWN_MS) {
        const waitMin = Math.ceil((COOLDOWN_MS - elapsed) / 60000);
        return res.status(429).json({ error: `A team email was already sent recently — please wait ${waitMin} more minute(s) before sending again.` });
      }

      const { recipients: reqRecipients, template, subject: reqSubject, body: reqBody } = req.body || {};
      if (!Array.isArray(reqRecipients) || !reqRecipients.length) {
        return res.status(400).json({ error: 'At least one recipient is required.' });
      }
      const VALID_TEMPLATES = new Set(['custom', 'overdueReminder', 'updateStatuses', 'checkOverdue', 'workSummary']);
      if (!VALID_TEMPLATES.has(template)) return res.status(400).json({ error: 'Invalid template.' });
      const subject = String(reqSubject || '').trim();
      const bodyText = String(reqBody || '').trim();
      // workSummary's own body is generated per-recipient below, never
      // from the client — only the other four need real subject/body text.
      if (template !== 'workSummary' && !subject && !bodyText) {
        return res.status(400).json({ error: 'Enter a subject or message.' });
      }

      const today = new Date().toISOString().slice(0, 10);
      const weekOutDate = new Date(); weekOutDate.setDate(weekOutDate.getDate() + 7);
      const weekOut = weekOutDate.toISOString().slice(0, 10);
      // Same semantics as api/cron-overdue-check.js's own isInactiveService/
      // isDoneThisCycle/isOverdue/taskIsOverdue — duplicated here rather than
      // imported (that file is a handler, not a shared library, and
      // importing back into this one would be a circular dependency; this
      // file already imports FROM it nowhere and is imported BY it), same
      // "kept in sync deliberately" convention this codebase already uses
      // between client.html and that same cron file.
      const isInactiveService = (s) => s.status === 'cancelled' || s.status === 'archived';
      const isDoneThisCycle = (s) => !!(s.lastDone && !(s.due && s.due < today));
      const isOverdueService = (s) => !isInactiveService(s) && !isDoneThisCycle(s) && !!s.due && s.due < today;
      const isDueSoonService = (s) => !isInactiveService(s) && !isDoneThisCycle(s) && !!s.due && s.due >= today && s.due <= weekOut;
      const isOverdueTask = (t) => !!t.dueDate && t.dueDate < today && t.status !== 'Done';
      const isDueSoonTask = (t) => !!t.dueDate && t.dueDate >= today && t.dueDate <= weekOut && t.status !== 'Done';
      const svcAssignedTo = (s, personId) => (Array.isArray(s.assigneeIds) && s.assigneeIds.length ? s.assigneeIds.includes(personId) : s.assigneeId === personId);

      const [{ data: userRows, error: uErr }, { data: adminRows, error: aErr }, { data: taskRows, error: tErr }, { data: clientRows, error: cErr }] = await Promise.all([
        supabase.from('ops_users').select('id, data'),
        supabase.from('ops_admins').select('id, data'),
        supabase.from('ops_tasks').select('id, data'),
        supabase.from('ops_clients').select('id, status, data').eq('status', 'active'),
      ]);
      const firstErr = uErr || aErr || tErr || cErr;
      if (firstErr) return res.status(500).json({ error: firstErr.message });

      const tasks = (taskRows || []).map(r => ({ id: r.id, ...r.data })).filter(t => !t.mergedIntoId);
      const services = [];
      (clientRows || []).forEach(row => {
        const client = row.data; if (!client) return;
        (client.services || []).forEach(s => { if (s?.id) services.push(s); });
        (client.locations || []).forEach(loc => (loc.services || []).forEach(s => { if (s?.id) services.push(s); }));
      });

      // Every active employee + admin, PLUS the primary-admin sentinel by
      // her literal id (same special case resolveReportRecipients()/
      // resolveReviewRecipients() already establish elsewhere in this file
      // — she has no real ops_admins row, but can genuinely have work
      // assigned to her like anyone else). This is the REAL, authoritative
      // directory the client's recipient selection is resolved against
      // below — a client-supplied id that isn't in here (a stale/removed
      // account) is silently skipped, never trusted for a name/email the
      // request body happened to also send.
      const people = [
        { id: 'primary-admin', kind: 'admin', name: 'Sarah Samy', email: 'ssamy@weblightmedia.com' },
        ...(userRows || []).filter(r => r.data?.status !== 'inactive').map(r => ({ id: r.id, kind: 'user', name: r.data?.name || '', email: r.data?.email || '' })),
        ...(adminRows || []).filter(r => r.data?.status !== 'inactive').map(r => ({ id: r.id, kind: 'admin', name: r.data?.name || '', email: r.data?.email || '' })),
      ];
      const peopleById = new Map(people.map(p => [p.id, p]));

      const resolvedPeople = [];
      let unresolvedCount = 0;
      for (const r of reqRecipients) {
        const person = peopleById.get(r?.id);
        if (!person || !person.email) { unresolvedCount++; continue; }
        resolvedPeople.push(person);
      }
      if (!resolvedPeople.length) return res.status(400).json({ error: 'None of the selected recipients could be resolved — try refreshing and selecting again.' });

      // Per-person tasks/services breakdown — reused for BOTH the
      // "Your work summary" template's own full breakdown body AND the
      // [X]% incomplete mail-merge token every other template's body may
      // contain (see below) — one computation, two uses, same numbers
      // either way.
      function personStats(person) {
        const tasksForPerson = tasks.filter(t => t.assigneeId === person.id);
        const tasksAssigned = tasksForPerson.length;
        const tasksDone = tasksForPerson.filter(t => t.status === 'Done').length;
        const tasksNotStarted = tasksForPerson.filter(t => t.status === 'Not started').length;
        const tasksInProgress = tasksForPerson.filter(t => t.status === 'In progress').length;
        const servicesForPerson = services.filter(s => svcAssignedTo(s, person.id));
        const servicesAssigned = servicesForPerson.length;
        const servicesDone = servicesForPerson.filter(s => s.workStatus === 'done').length;
        const totalAssigned = tasksAssigned + servicesAssigned;
        const pctDone = totalAssigned ? Math.round((tasksDone + servicesDone) / totalAssigned * 100) : 0;
        const overdueItems = [
          ...tasksForPerson.filter(isOverdueTask).map(t => t.subject || 'Untitled task'),
          ...servicesForPerson.filter(isOverdueService).map(s => s.name || 'Untitled service'),
        ];
        const dueSoonItems = [
          ...tasksForPerson.filter(isDueSoonTask).map(t => `${t.subject || 'Untitled task'} — due ${t.dueDate}`),
          ...servicesForPerson.filter(isDueSoonService).map(s => `${s.name || 'Untitled service'} — due ${s.due}`),
        ];
        const DUE_SOON_LIMIT = 5;
        const dueSoonLines = dueSoonItems.slice(0, DUE_SOON_LIMIT).map(x => `• ${x}`);
        if (dueSoonItems.length > DUE_SOON_LIMIT) dueSoonLines.push(`…and ${dueSoonItems.length - DUE_SOON_LIMIT} more`);
        const bodyLines = [
          `Tasks: ${tasksAssigned} assigned · ${tasksDone} done · ${tasksNotStarted} not started · ${tasksInProgress} in progress (${pctDone}% done)`,
          `Services: ${servicesAssigned} assigned · ${servicesDone} done`,
          '',
          `Overdue: ${overdueItems.length}`,
        ];
        if (dueSoonLines.length) bodyLines.push('', 'Due this week:', ...dueSoonLines);
        return { totalAssigned, pctDone, bodyLines };
      }

      const FROM = 'WebLight Ops Hub <notifications@opshub.wlmsend.com>';
      const REPLY_TO = 'ssamy@weblightmedia.com';
      let sentCount = 0;
      let suppressedForDavidCount = 0;
      let emptyPlateSkippedCount = 0;
      for (const person of resolvedPeople) {
        let title, emailBody;
        if (template === 'workSummary') {
          const stats = personStats(person);
          // Same "genuinely empty plate -> no email" rule the old
          // auto-broadcast always applied — the admin picked this person
          // via "Select all" (or individually) without knowing in advance
          // whether they have anything assigned; an empty breakdown isn't
          // useful content to actually send.
          if (!stats.totalAssigned) { emptyPlateSkippedCount++; continue; }
          title = subject || "Here's your work summary";
          emailBody = stats.bodyLines.join('\n');
        } else {
          title = subject || '(no subject)';
          // [X] mail-merge token (2026-09-28) — the "Overdue work reminder"
          // template's own default text includes "[X]% incomplete",
          // resolved per-recipient here from the SAME personStats() used
          // for the work-summary template. Generic, not template-specific:
          // any template's (possibly hand-edited) body may contain the
          // literal token and gets it substituted the same way, including
          // a fully Custom message. A person with nothing assigned reads
          // as 0% incomplete (vacuously true), not skipped — unlike
          // workSummary, the admin explicitly chose this recipient for a
          // broadcast message, so their own empty plate is never a reason
          // to silently drop them from an admin-curated send.
          let pctIncomplete = null;
          if (bodyText.includes('[X]')) {
            const stats = personStats(person);
            // Zero assigned -> 0% incomplete (nothing to be behind on), NOT
            // 100 — personStats()'s own pctDone is 0 for this case only to
            // avoid a NaN from dividing by zero, not because "0 done out of
            // 0" means "fully incomplete"; that inversion would read as
            // clearly wrong ("100% incomplete" for someone with no work at
            // all) if it ever landed in a real sent email.
            pctIncomplete = stats.totalAssigned ? (100 - stats.pctDone) : 0;
          }
          emailBody = pctIncomplete === null ? bodyText : bodyText.split('[X]').join(String(pctIncomplete));
        }

        try {
          const html = buildPlainEmailHtml({ body: emailBody, link: portalLinkForRole(person.kind) });
          const result = await sendResendEmail({ to: person.email, subject: title, html, type: 'teamBroadcast', from: FROM, replyTo: REPLY_TO });
          if (result?.suppressed) suppressedForDavidCount++;
          else sentCount++;
        } catch (err) {
          await logError({ endpoint: 'ops-sync:email-team-broadcast', error: err, session, extra: { recipient: person.email } });
          warnings.push(`email-team-broadcast (${person.email}): ${err.message}`);
        }
      }

      const { error: stampErr } = await supabase.from('ops_settings').upsert({ key: 'lastTeamBroadcastEmailAt', data: new Date().toISOString() }, { onConflict: 'key' });
      if (stampErr) warnings.push(`lastTeamBroadcastEmailAt: ${stampErr.message}`);

      return res.status(200).json({ ok: true, sentCount, suppressedForDavidCount, unresolvedCount, emptyPlateSkippedCount, warnings });
    } catch (err) {
      await logError({ endpoint: 'ops-sync', error: err, session });
      return res.status(500).json({ error: err.message });
    }
  }

  const { changes, tombstones, restoreUserIds } = req.body || {};
  const warnings = []; // genuine per-row write failures ONLY — logged as an error every time
  // Informational/expected fallbacks — a notification correctly went out via
  // a fallback path (e.g. Super Admin instead of an unresolved manager), or
  // correctly went nowhere because no valid recipient exists yet. The write
  // this notification was attached to still succeeded; nothing failed. Rides
  // in the response JSON same as warnings, but never triggers logError — see
  // the PR that added this split for why a normal, expected event (e.g. a
  // member with no managerId submitting for review) was being logged as an
  // ops_error_log write-warning identically to a real failure.
  const notices = [];
  const rejected = []; // clear, explicit rejections (member out-of-scope client edits) — always surfaced
  const applied = {};
  // TEMP (2026-12-22, see clientCreditsAssmaa()'s own comment): true once
  // this request drops a stale client write — tells the caller's own tab
  // to reload, so nobody has to hunt down which browser is stale by hand.
  let assmaaStaleWriteDetected = false;
  // Stale-write guard (2026-12-22, see the clients block's own comment
  // below): {id: updated_at} for every client actually written this
  // request, admin or member branch. Echoed back in the response so the
  // calling tab can patch its own local _srvUpdatedAt stamp immediately —
  // without waiting for the subsequent pull every push already triggers
  // — closing the window where that SAME tab's very next debounced push
  // (edited again before the pull round-trips) would otherwise compare
  // against its own now-outdated base and be wrongly rejected as stale.
  const clientVersions = {};

  try {
    const c = changes || {};

    // ── self password change: allowed for EVERY role, but strictly scoped to
    // the caller's OWN row and ONLY the password/mustChangePassword fields —
    // this is the one carve-out into the otherwise restricted users/admins
    // tables, so anyone can change their own login without gaining any other
    // write access to that table. ──
    if (c.selfPasswordChange && typeof c.selfPasswordChange === 'object' && hasContent(c.selfPasswordChange.password)) {
      if (session.id === 'primary-admin') {
        // The primary admin has no ops_users/ops_admins row at all — her
        // password lives in ops_settings.primaryAdminPw (see
        // api/ops-auth.js). Her Business Setup "Change Admin Password"
        // screen used to verify her current password against a plaintext
        // copy mirrored into her own browser's localStorage, which breaks
        // once this value is a hash — so this is the one selfPasswordChange
        // case that ALSO verifies the current password server-side (same
        // hash-or-plaintext check login uses) before accepting a new one.
        const { data: pwRow } = await supabase.from('ops_settings').select('data').eq('key', 'primaryAdminPw').maybeSingle();
        const stored = pwRow && pwRow.data;
        const submittedCurrent = c.selfPasswordChange.currentPassword;
        const currentOk = hasContent(submittedCurrent) && hasContent(stored) &&
          (isHashed(stored) ? verifyPassword(submittedCurrent, stored) : stored === submittedCurrent);
        if (!currentOk) {
          warnings.push('selfPasswordChange: current password is incorrect');
        } else {
          const { error } = await supabase.from('ops_settings')
            .upsert({ key: 'primaryAdminPw', data: hashPassword(c.selfPasswordChange.password) }, { onConflict: 'key' });
          // A changed password invalidates every existing session for this
          // account, including the one making this very request — the next
          // request with this token re-logs in with the new credentials,
          // same as any other password-change kill-switch.
          if (!error) await supabase.from('ops_settings').upsert({ key: 'primaryAdminSessionsRevokedAt', data: new Date().toISOString() }, { onConflict: 'key' });
          if (error) warnings.push(`selfPasswordChange: ${error.message}`); else applied.selfPasswordChange = 1;
        }
      } else {
        // Table choice keys off whether this account HAS an employee profile
        // (session.employeeId), not off tier/isAdmin — a dual-role account's
        // canonical password lives on its ops_users row (session.id === that
        // row's id, see api/ops-auth.js), so isAdmin alone would look up the
        // wrong table/id for anyone who's both a worker and a manager.
        const table = session.employeeId ? 'ops_users' : 'ops_admins';
        const { data: cur } = await supabase.from(table).select('data').eq('id', session.id).maybeSingle();
        if (cur && cur.data) {
          const merged = { ...cur.data, password: hashPassword(c.selfPasswordChange.password), sessionsRevokedAt: new Date().toISOString() };
          if ('mustChangePassword' in c.selfPasswordChange) merged.mustChangePassword = !!c.selfPasswordChange.mustChangePassword;
          const { error } = await supabase.from(table).update({ data: merged }).eq('id', session.id);
          if (error) warnings.push(`selfPasswordChange: ${error.message}`); else applied.selfPasswordChange = 1;
        } else {
          warnings.push('selfPasswordChange: own record not found');
        }
        // A dual-role session's mustChangePassword is true if EITHER linked row
        // says so (see api/ops-auth.js — this is what lets "Grant manager role"
        // force a password change on first Manager-mode entry without ever
        // writing to ops_users). The write above only clears it on the table
        // that just changed (ops_users) — without also clearing it on the
        // linked ops_admins row, the OR would keep forcing this same screen on
        // every future login forever, not just the first one.
        if (session.employeeId && session.adminId && 'mustChangePassword' in c.selfPasswordChange && !c.selfPasswordChange.mustChangePassword) {
          const { data: curAdmin } = await supabase.from('ops_admins').select('data').eq('id', session.adminId).maybeSingle();
          if (curAdmin && curAdmin.data && curAdmin.data.mustChangePassword) {
            await supabase.from('ops_admins').update({ data: { ...curAdmin.data, mustChangePassword: false } }).eq('id', session.adminId);
          }
        }
      }
    }

    // ── onboarding tour/tips flags: allowed for EVERY role, strictly scoped
    // to the caller's own key — same-user-only enforcement is simply that
    // the key is always derived from session.id (verified token), never
    // taken from the request body. Stored in the existing ops_settings
    // table under a per-user key (not a new table, not a field on a
    // users/admins row) so it works uniformly even for the primary-admin
    // sentinel, which has no ops_users/ops_admins row to attach a field to.
    // Whole-blob replace is fine here — it's a tiny, single-owner value with
    // no concurrent-editor scenario, and the client only sends it on an
    // explicit dismiss/finish/skip/replay action, never on load (CLAUDE.md
    // rule #2 — no load-time mutation).
    if (c.tourFlags && typeof c.tourFlags === 'object') {
      const key = 'tourFlags_' + session.id;
      const { error } = await supabase.from('ops_settings').upsert({ key, data: c.tourFlags }, { onConflict: 'key' });
      if (error) warnings.push(`tourFlags: ${error.message}`); else applied.tourFlags = 1;
    }

    // ── team-activity notification prefs: same self-scoped-key carve-out as
    // tourFlags above, admin-only (only admins manage a team), keyed by the
    // caller's own ADMIN identity — session.adminId for a dual-role account,
    // falling back to session.id (which IS the admin id for a plain admin
    // session), or the literal 'primary-admin' sentinel for Sarah. This is
    // what resolveNotifyRecipients() reads (via getDirectory) to decide
    // whether THIS admin wants assigned/done/comment/overdue team events. ──
    if (isAdmin && c.teamNotifPrefs && typeof c.teamNotifPrefs === 'object') {
      const key = 'teamNotifPrefs_' + (session.adminId || session.id);
      const { error } = await supabase.from('ops_settings').upsert({ key, data: c.teamNotifPrefs }, { onConflict: 'key' });
      if (error) warnings.push(`teamNotifPrefs: ${error.message}`); else applied.teamNotifPrefs = 1;
    }

    // ── weekly backup-download reminder state (2026-09-13) — same
    // self-scoped-key carve-out as tourFlags/teamNotifPrefs above, Super
    // Admin/Owner only (the only tier that ever sees the reminder banner in
    // the first place — see api/ops-state.js's own comment on this same
    // field), keyed by the caller's own ADMIN identity exactly like
    // teamNotifPrefs (session.adminId for a dual-role account, falling back
    // to session.id — which is the literal 'primary-admin' sentinel for
    // Sarah, who has no ops_admins row for a field to live on otherwise).
    // Two independent timestamps, either one silencing the reminder for a
    // week: lastBackupDownloadAt (stamped by downloadBackup() itself, no
    // separate action) and lastBackupReminderDismissedAt (stamped only when
    // the admin explicitly dismisses the banner without downloading).
    if (tier === 'super' && c.backupReminder && typeof c.backupReminder === 'object') {
      const key = 'backupReminder_' + (session.adminId || session.id);
      const data = {
        lastBackupDownloadAt: c.backupReminder.lastBackupDownloadAt || null,
        lastBackupReminderDismissedAt: c.backupReminder.lastBackupReminderDismissedAt || null,
      };
      const { error } = await supabase.from('ops_settings').upsert({ key, data }, { onConflict: 'key' });
      if (error) warnings.push(`backupReminder: ${error.message}`); else applied.backupReminder = 1;
    }

    // ── session kill-switch: Super Admin/CEO only. Two scopes:
    //   'account' — sign a specific user and/or admin out everywhere, by id.
    //   'all'     — emergency: sign every account out everywhere, including
    //               the caller's own current session. Rule #6 (destructive/
    //               high-blast-radius operations need a typed confirmation
    //               checked server-side, not just gated in the UI) applies
    //               to 'all' specifically — the client-side double-confirm
    //               is not trusted alone; the exact phrase is re-checked here. ──
    if (c.sessionRevocation && typeof c.sessionRevocation === 'object') {
      if (tier !== 'super') {
        warnings.push('sessionRevocation: dropped — Super Admin/CEO only');
      } else {
        const { scope, userId, adminId, confirmPhrase } = c.sessionRevocation;
        const now = new Date().toISOString();
        if (scope === 'account') {
          let n = 0;
          if (hasContent(userId)) {
            const { data: cur } = await supabase.from('ops_users').select('data').eq('id', userId).maybeSingle();
            if (cur?.data) {
              const { error } = await supabase.from('ops_users').update({ data: { ...cur.data, sessionsRevokedAt: now } }).eq('id', userId);
              if (error) warnings.push(`sessionRevocation: ${error.message}`); else n++;
            }
          }
          if (hasContent(adminId)) {
            const { data: cur } = await supabase.from('ops_admins').select('data').eq('id', adminId).maybeSingle();
            if (cur?.data) {
              const { error } = await supabase.from('ops_admins').update({ data: { ...cur.data, sessionsRevokedAt: now } }).eq('id', adminId);
              if (error) warnings.push(`sessionRevocation: ${error.message}`); else n++;
            }
          }
          if (!hasContent(userId) && !hasContent(adminId)) warnings.push('sessionRevocation: no userId/adminId specified');
          else applied.sessionRevocation = n;
        } else if (scope === 'all') {
          const REQUIRED_PHRASE = 'SIGN OUT ALL ACCOUNTS';
          if (confirmPhrase !== REQUIRED_PHRASE) {
            warnings.push(`sessionRevocation: confirmation phrase did not match — type exactly "${REQUIRED_PHRASE}"`);
          } else {
            const [{ data: allUsers }, { data: allAdmins }] = await Promise.all([
              supabase.from('ops_users').select('id, data'),
              supabase.from('ops_admins').select('id, data'),
            ]);
            let n = 0;
            for (const u of allUsers || []) {
              const { error } = await supabase.from('ops_users').update({ data: { ...u.data, sessionsRevokedAt: now } }).eq('id', u.id);
              if (!error) n++;
            }
            for (const a of allAdmins || []) {
              const { error } = await supabase.from('ops_admins').update({ data: { ...a.data, sessionsRevokedAt: now } }).eq('id', a.id);
              if (!error) n++;
            }
            const { error: settingsErr } = await supabase.from('ops_settings').upsert({ key: 'primaryAdminSessionsRevokedAt', data: now }, { onConflict: 'key' });
            if (!settingsErr) n++;
            applied.sessionRevocation = n;
          }
        } else {
          warnings.push('sessionRevocation: unknown scope — must be "account" or "all"');
        }
      }
    }

    // ── admin tables: silently drop (not error) a member's attempt at any of
    // these, so a stray field in a batched payload can't fail the whole sync.
    // (Unlike the member-client-write path below, a member simply has no
    // legitimate reason to ever send these, so there's no "reason" to surface.) ──
    for (const key of Object.keys(c)) {
      if (!isAdmin && ADMIN_TABLES.has(key) && Array.isArray(c[key]) && c[key].length) {
        warnings.push(`${key}: dropped — restricted table, caller role is member`);
      }
    }

    // Service Catalog: any admin tier may edit (unlike the rest of `settings`,
    // which stays Super Admin/CEO exclusive below) — members can only suggest
    // (see catalogSuggestions further down), never write the catalog directly.
    if (isAdmin && c.settings && typeof c.settings === 'object' && 'serviceCatalog' in c.settings) {
      const { error } = await supabase.from('ops_settings').upsert({ key: 'serviceCatalog', data: c.settings.serviceCatalog }, { onConflict: 'key' });
      if (error) warnings.push(`settings.serviceCatalog: ${error.message}`);
      else applied.serviceCatalog = 1;
    }

    if (isAdmin) {
      // users: view-only for every non-super admin — restriction project
      // (see CLAUDE.md): canEditUsers() is now defined as exactly
      // tier==='super' (lib/opsSession.js), so `!canEditUsers(session)` is
      // ALWAYS true for a manager-tier caller here — this used to only
      // hard-block the three specialized manager levels (creative/
      // production/account manager), leaving the plain 'admin' level able
      // to edit ops_users by omission; that gap is closed by canEditUsers()'s
      // own redefinition, not by changing this condition's shape. Payroll/
      // pay-rate fields stay Super Admin/CEO exclusive for the one caller
      // who CAN write users — stripped (not rejected) so an unrelated
      // title/role edit isn't blocked by a stale field.
      const usersIncoming = (c.users || []).filter(validUserOrAdmin);
      if (usersIncoming.length) {
        if (tier === 'manager' && !canEditUsers(session)) {
          warnings.push(`users: dropped — restricted manager level (${session.level}) cannot edit user accounts`);
        } else {
          const ids = usersIncoming.map(r => r.id);
          const { data: currentRows } = await supabase.from('ops_users').select('id, data').in('id', ids);
          const byId = new Map((currentRows || []).map(r => [r.id, r.data]));
          // Generic clobber protection runs FIRST, filling in any field
          // usersIncoming's own object omits entirely (see
          // preserveMissingFields's own comment) — every guard below then
          // runs on ITS output, unchanged in order, so each guard's own
          // stricter semantics (write-once for startDate, tier-based
          // payroll stripping/preservation, missing-password fallback)
          // still wins regardless of what the generic merge already filled
          // in. stampSessionRevocationOnPasswordChange reads incoming.password
          // presence to decide whether to stamp — unaffected either way,
          // since a real password change is always sent explicitly, never
          // introduced by this merge (only a genuinely missing key falls
          // back to cur's own already-hashed value).
          const merged = usersIncoming.map(u => preserveMissingFields(u, byId.get(u.id)));
          const stamped = merged.map(u => stampSessionRevocationOnPasswordChange(u, byId.get(u.id)));
          const toWrite = (tier === 'manager'
            ? stamped.map(u => stripPayrollFields(u, byId.get(u.id)))
            : stamped.map(u => preserveMissingPayrollFields(u, byId.get(u.id)))
          ).map(u => preserveMissingPasswordField(u, byId.get(u.id)))
           .map(u => preserveStartDateWriteOnce(u, byId.get(u.id)));
          applied.users = await upsertRows(supabase, 'ops_users', hashIncomingPasswords(toWrite), warnings);
        }
      }

      // admins/roadmap/org chart/business settings/payroll ledger: Super
      // Admin/CEO exclusive — dropped for manager tier, same as for members.
      if (tier === 'super') {
        const adminsIncoming = (c.admins || []).filter(validUserOrAdmin);
        let adminsToWrite = adminsIncoming;
        if (adminsIncoming.length) {
          // Same missing-password preservation as the users path above —
          // an ordinary admin edit (title, level, etc., no new password
          // typed) must never wipe the stored password/hash.
          const { data: currentAdminRows } = await supabase.from('ops_admins').select('id, data').in('id', adminsIncoming.map(r => r.id));
          const adminById = new Map((currentAdminRows || []).map(r => [r.id, r.data]));
          adminsToWrite = adminsIncoming
            .map(a => preserveMissingFields(a, adminById.get(a.id)))
            .map(a => stampSessionRevocationOnPasswordChange(a, adminById.get(a.id)))
            .map(a => preserveMissingPasswordField(a, adminById.get(a.id)));
        }
        applied.admins = await upsertRows(supabase, 'ops_admins', hashIncomingPasswords(adminsToWrite), warnings);
        // Same generic protection for roadmap/org-chart nodes/links —
        // fetched fresh here (never reusing a stale cache from earlier in
        // this request) since none of these three tables had any prior
        // current-row fetch at all before this fix.
        const roadmapIncoming = (c.roadmapTasks || []).filter(validGeneric);
        if (roadmapIncoming.length) {
          const { data: curRows } = await supabase.from('ops_roadmap_tasks').select('id, data').in('id', roadmapIncoming.map(r => r.id));
          const byId = new Map((curRows || []).map(r => [r.id, r.data]));
          applied.roadmapTasks = await upsertRows(supabase, 'ops_roadmap_tasks', roadmapIncoming.map(r => preserveMissingFields(r, byId.get(r.id))), warnings);
        } else {
          applied.roadmapTasks = 0;
        }
        const orgNodesIncoming = (c.orgNodes || []).filter(validGeneric);
        if (orgNodesIncoming.length) {
          const { data: curRows } = await supabase.from('ops_org_nodes').select('id, data').in('id', orgNodesIncoming.map(r => r.id));
          const byId = new Map((curRows || []).map(r => [r.id, r.data]));
          applied.orgNodes = await upsertRows(supabase, 'ops_org_nodes', orgNodesIncoming.map(r => preserveMissingFields(r, byId.get(r.id))), warnings);
        } else {
          applied.orgNodes = 0;
        }
        const orgLinksIncoming = (c.orgLinks || []).filter(validGeneric);
        if (orgLinksIncoming.length) {
          const { data: curRows } = await supabase.from('ops_org_links').select('id, data').in('id', orgLinksIncoming.map(r => r.id));
          const byId = new Map((curRows || []).map(r => [r.id, r.data]));
          applied.orgLinks = await upsertRows(supabase, 'ops_org_links', orgLinksIncoming.map(r => preserveMissingFields(r, byId.get(r.id))), warnings);
        } else {
          applied.orgLinks = 0;
        }
        // Org chart delete: soft-delete via `deleted_at`, same tier gate as
        // the upserts above — never a hard SQL DELETE. A node delete only
        // ever touches the node row and the specific link rows the client
        // says are connected to it (removedLinks in deleteOrgBubble()) —
        // there is no cascade computed server-side.
        if (tombstones && Array.isArray(tombstones.orgNodes) && tombstones.orgNodes.length) {
          const { error } = await supabase.from('ops_org_nodes')
            .update({ deleted_at: new Date().toISOString() })
            .in('id', tombstones.orgNodes);
          if (error) warnings.push(`deletedOrgNodeIds: ${error.message}`);
          else applied.deletedOrgNodeIds = tombstones.orgNodes.length;
        }
        if (tombstones && Array.isArray(tombstones.orgLinks) && tombstones.orgLinks.length) {
          const { error } = await supabase.from('ops_org_links')
            .update({ deleted_at: new Date().toISOString() })
            .in('id', tombstones.orgLinks);
          if (error) warnings.push(`deletedOrgLinkIds: ${error.message}`);
          else applied.deletedOrgLinkIds = tombstones.orgLinks.length;
        }
        if (Array.isArray(c.timeOffLedger) && c.timeOffLedger.length) {
          applied.timeOffLedger = await insertNewOnly(supabase, 'ops_time_off_ledger', c.timeOffLedger.filter(validGeneric), warnings);
        }
        // Payroll saved-week records: append-only, INSERT only, same
        // insertNewOnly() pattern as the time-off ledger above — a payroll
        // save can never overwrite/replace a prior week's record, only add
        // a new one (see the PAYROLL — MASTER PLAN, 2026-08-19, and commit
        // f8075e23's app-level fix this table structurally enforces at the
        // DB level too via ops_payroll_guard).
        if (Array.isArray(c.payroll) && c.payroll.length) {
          applied.payroll = await insertNewOnly(supabase, 'ops_payroll', c.payroll.filter(validGeneric), warnings);
        }
        // Commissions (Phase 1): mutable, upsertRows() like ops_tasks — NOT
        // insertNewOnly() like payroll/timeOffLedger above, since a
        // commission-month row is a live-edited line-item record (client
        // rows added/changed before payout), not an append-only audit log.
        // Super Admin/Owner exclusive, same tier gate as payroll/settings.
        if (Array.isArray(c.commissions) && c.commissions.length) {
          const shaped = c.commissions.filter(validCommissionRow);
          const validRows = shaped.filter(validCommissionPercent);
          shaped.filter(row => !validCommissionPercent(row)).forEach(row => {
            warnings.push(`commissions.${row.id}: dropped — commissionPercent must be exactly 5 or 10 (got ${JSON.stringify(row.commissionPercent)})`);
          });
          // Generic clobber protection, same as users/admins above — a
          // financial record, so this matters even more than most: fetched
          // fresh here (this table never had a current-row read before this
          // fix), merged BEFORE recomputeCommission() runs so the math
          // still recomputes from the real, non-reverted entries/percent.
          const { data: curCommRows } = await supabase.from('ops_commissions').select('id, data').in('id', validRows.map(r => r.id));
          const commById = new Map((curCommRows || []).map(r => [r.id, r.data]));
          const mergedRows = validRows.map(row => preserveMissingFields(row, commById.get(row.id)));
          applied.commissions = await upsertRows(supabase, 'ops_commissions', mergedRows.map(row => recomputeCommission(row, session)), warnings);
        }
        if (c.settings && typeof c.settings === 'object') {
          const otherKeys = Object.entries(c.settings).filter(([key]) => key !== 'serviceCatalog');
          for (const [key, value] of otherKeys) {
            const { error } = await supabase.from('ops_settings').upsert({ key, data: value }, { onConflict: 'key' });
            if (error) warnings.push(`settings.${key}: ${error.message}`);
          }
          if (otherKeys.length) applied.settings = otherKeys.length;
        }
      } else {
        for (const key of ['admins', 'roadmapTasks', 'orgNodes', 'orgLinks', 'timeOffLedger', 'payroll', 'settings', 'commissions']) {
          const hasOtherSettings = key === 'settings' && c.settings && Object.keys(c.settings).some(k => k !== 'serviceCatalog');
          if (key === 'settings' ? hasOtherSettings : Array.isArray(c[key]) && c[key].length) {
            warnings.push(`${key}: dropped — Super Admin/CEO only, caller is a manager-tier admin`);
          }
        }
      }

      // summaries/archive (tombstone+restore): team + client management —
      // both admin tiers.
      if (Array.isArray(c.summaries) && c.summaries.length) {
        let n = 0;
        for (const s of c.summaries) {
          if (!s || !s.clientId || !s.kind || !s.periodKey) { warnings.push('summaries: skipped row missing clientId/kind/periodKey'); continue; }
          const { data: existing } = await supabase.from('ops_summaries').select('data')
            .eq('client_id', s.clientId).eq('kind', s.kind).eq('period_key', s.periodKey).maybeSingle();
          const merged = {
            progress: 'progress' in s ? s.progress : existing?.data?.progress,
            notes: 'notes' in s ? s.notes : existing?.data?.notes,
          };
          const { error } = await supabase.from('ops_summaries')
            .upsert({ client_id: s.clientId, kind: s.kind, period_key: s.periodKey, data: merged }, { onConflict: 'client_id,kind,period_key' });
          if (error) warnings.push(`summaries(${s.clientId}/${s.kind}/${s.periodKey}): ${error.message}`);
          else n++;
        }
        applied.summaries = n;
      }
      if (tombstones && Array.isArray(tombstones.users) && tombstones.users.length) {
        const { error } = await supabase.from('ops_deleted_user_ids')
          .upsert(tombstones.users.map(id => ({ user_id: id })), { onConflict: 'user_id' });
        if (error) warnings.push(`deletedUserIds: ${error.message}`);
        else applied.deletedUserIds = tombstones.users.length;
      }
      if (Array.isArray(restoreUserIds) && restoreUserIds.length) {
        const { error } = await supabase.from('ops_deleted_user_ids').delete().in('user_id', restoreUserIds);
        if (error) warnings.push(`restoreUserIds: ${error.message}`);
        else applied.restoredUserIds = restoreUserIds.length;
      }
      // NOTE: admins are never hard-deleted, same as clients — active/inactive
      // only (fail-closed: there is no delete-admin code path at all here).
    }

    // ── clients: allowed for every role; members are restricted server-side
    // to their assigned items. A member's out-of-scope edit REJECTS THE WHOLE
    // CLIENT RECORD with a clear reason (see `rejected` in the response) —
    // never a silent partial merge (that check runs against the raw incoming
    // payload). What actually reaches storage, however, IS a merge —
    // preserveMissingClientFields() below fills in any field present on the
    // current DB row but genuinely absent from this write (a stale local
    // cache), so a resave from a device that predates an out-of-band field
    // (clientEmails, sitePlatform/hostingProvider, service platforms, etc.)
    // can never silently wipe it — see CLAUDE.md's 2026-08-21 field-
    // preservation entry for the incident this closes. ──
    if (Array.isArray(c.clients) && c.clients.length) {
      let incoming = c.clients.filter(validClient).filter(inc => {
        if (!clientCreditsAssmaa(inc)) return true;
        const reason = 'TEMP hotfix (2026-12-22): this tab is still crediting/assigning Assmaa from stale cached data — please reload';
        warnings.push(`clients(${inc.id}): dropped — ${reason}`);
        rejected.push({ table: 'clients', id: inc.id, reason });
        assmaaStaleWriteDetected = true;
        return false;
      });
      const ids = incoming.map(r => r.id);
      // Fetched for BOTH tiers now: the member-write check always needed it,
      // and firing an assignment notification needs the same "current vs
      // incoming, same request" comparison regardless of who's writing.
      const { data: currentRows, error: curErr } = await supabase.from('ops_clients').select('id, status, data, updated_at').in('id', ids);
      if (curErr) warnings.push(`clients: ${curErr.message}`);
      const byId = new Map((currentRows || []).map(r => [r.id, r]));

      // Reject stale client writes (2026-12-22): an older copy of a client
      // must never silently overwrite a newer one. api/ops-state.js stamps
      // every pulled client with `_srvUpdatedAt`, a round-trip of
      // ops_clients' own `updated_at` column (auto-bumped by the existing
      // `..._set_updated_at` BEFORE UPDATE trigger) — no new field on the
      // client, no new migration, it just travels back unchanged on the
      // next push since the whole object is sent as-is. Comparing it here,
      // against the SAME row already fetched into `byId` for this one
      // request, is exactly the "current vs incoming, same request" case
      // rule #2 allows — never a background reconciliation pass. Fails
      // OPEN (never blocks) when either side is missing: a brand-new
      // client (no `cur` to compare against), or a client this tab or the
      // incoming payload never carried a stamp for (an older build
      // predating this field) — consistent with every other staleness/
      // suppression guard already in this file. Every caller below
      // (admin AND member branches) shares this one filtered `incoming`.
      incoming = incoming.filter(inc => {
        const cur = byId.get(inc.id);
        const stale = cur && inc._srvUpdatedAt && cur.updated_at && inc._srvUpdatedAt !== cur.updated_at;
        if (stale) {
          const reason = 'this device\u2019s copy of this client is out of date — someone else saved changes to it first; reload to see the latest before editing again';
          warnings.push(`clients(${inc.id}): dropped — stale write (this device's base ${inc._srvUpdatedAt}, current ${cur.updated_at})`);
          rejected.push({ table: 'clients', id: inc.id, reason });
          return false;
        }
        if ('_srvUpdatedAt' in inc) delete inc._srvUpdatedAt; // metadata only — never persisted into the data jsonb column
        return true;
      });
      const notifSettings = await getNotificationSettings(supabase);
      const assignmentEvents = [];
      const serviceUpdateEvents = [];
      const doneEvents = [];
      const reviewEvents = [];

      if (isAdmin) {
        // preserveMissingClientFields runs only on what actually reaches
        // storage. Full stale-data fix (2026-12-22): notification events
        // used to be built from the RAW `incoming` payload, diffed against
        // `cur.data` — so if ANY storage-layer guard (a DB trigger, a
        // constraint, etc.) silently no-ops the write for a given row, a
        // notification still fires as if it had landed. Use `.select()` on
        // the upsert so `written` reflects what Postgres actually applied —
        // a BEFORE UPDATE trigger that returns NULL (cancels the write for
        // that row) means that row's id is simply absent from `written`,
        // per Postgres's own RETURNING semantics — and diff every collector
        // against THAT (falling back to `cur.data`, i.e. "nothing changed",
        // for a row the trigger silently blocked) instead of the raw `inc`.
        // A row that writes normally is unaffected: `written` equals `inc`.
        const toStore = incoming.map(inc => preserveMissingClientFields(inc, byId.get(inc.id)?.data));
        const payload = toStore.map(r => ({ id: r.id, data: r, status: r.status === 'active' ? 'active' : 'inactive' }));
        let written = [];
        if (payload.length) {
          const { data: writtenRows, error: upErr } = await supabase.from('ops_clients').upsert(payload, { onConflict: 'id' }).select('id, data, updated_at');
          if (upErr) { warnings.push(`clients: ${upErr.message}`); }
          else written = writtenRows || [];
        }
        applied.clients = written.length;
        written.forEach(r => { clientVersions[r.id] = r.updated_at; });
        const writtenById = new Map(written.map(r => [r.id, r.data]));
        for (const inc of incoming) {
          const cur = byId.get(inc.id);
          if (cur && !writtenById.has(inc.id)) warnings.push(`clients(${inc.id}): write silently blocked (e.g. by a DB guard) — no notification fired for it`);
        }
        if (notifSettings.assignment) {
          for (const inc of incoming) {
            const cur = byId.get(inc.id);
            if (!cur) continue; // brand-new client (e.g. a bulk import) — nothing to diff against
            const after = writtenById.get(inc.id) || cur.data;
            // assignedById attached here, not by the collector functions
            // themselves (services/legacy tasks/sub-items have no such
            // stored field at all) — the caller making THIS assignment
            // write, right now, is the only meaningful "who assigned it"
            // for the self-assign check fireAssignmentNotifications() does
            // (2026-09-03: assignment emails go to the assignee only, never
            // when they assigned it to themselves).
            assignmentEvents.push(...collectServiceAssignmentEvents(after, cur.data, after).map(ev => ({ ...ev, assignedById: session.id })));
            assignmentEvents.push(...collectTaskAssignmentEvents(after, cur.data, after).map(ev => ({ ...ev, assignedById: session.id })));
            assignmentEvents.push(...collectSubitemAssignmentEvents(after, cur.data, after).map(ev => ({ ...ev, assignedById: session.id })));
          }
        }
        if (notifSettings.serviceUpdate) {
          for (const inc of incoming) {
            const cur = byId.get(inc.id);
            if (!cur) continue;
            const after = writtenById.get(inc.id) || cur.data;
            serviceUpdateEvents.push(...collectServiceUpdateEvents(after, cur.data, after));
          }
        }
        if (notifSettings.done) {
          for (const inc of incoming) {
            const cur = byId.get(inc.id);
            if (!cur) continue;
            const after = writtenById.get(inc.id) || cur.data;
            doneEvents.push(...collectServiceDoneEvents(after, cur.data, after));
          }
        }
        if (notifSettings.submittedForReview) {
          for (const inc of incoming) {
            const cur = byId.get(inc.id);
            if (!cur) continue;
            const after = writtenById.get(inc.id) || cur.data;
            reviewEvents.push(...collectSubmittedForReviewEvents(after, cur.data, after));
          }
        }
      } else {
        let n = 0;
        for (const inc of incoming) {
          const cur = byId.get(inc.id);
          if (!cur) {
            rejected.push({ table: 'clients', id: inc.id, reason: 'members cannot create new clients' });
            continue;
          }
          // Clean copy first (2026-10-14 — see restrictClientWriteToOwnItems()'s
          // own comment): every item this member isn't assigned to is pinned to
          // the server's CURRENT value regardless of what their payload said,
          // so checkMemberClientWrite() below only ever judges this member's
          // OWN items — a stale/incomplete copy of someone ELSE's service can
          // no longer reject (or quietly drop) this member's legitimate edit.
          // Pin the client's own admin-only scalar fields the same way
          // (2026-11-05 — see pinMemberForbiddenClientFields()'s own comment):
          // a stale `logo`/`website`/etc. riding along on an unrelated write
          // (e.g. flushing the whole local cache just to mark a notification
          // read) must not reject that write either.
          const safeInc = pinMemberForbiddenClientFields(cur.data, restrictClientWriteToOwnItems(inc, cur.data, session.id, session.name));
          const check = checkMemberClientWrite(cur.data, safeInc, session.id, session.name);
          if (!check.allowed) {
            rejected.push({ table: 'clients', id: inc.id, reason: check.reason });
            continue;
          }
          // status is never part of the check above (members can't touch it),
          // but guard it here too — belt and suspenders against active/inactive drift.
          // checkMemberClientWrite() above ran against `safeInc` — the merge
          // only ever fills in fields already absent from it, which never
          // changes what that check saw.
          const toStore = preserveMissingClientFields(safeInc, cur.data);
          // Full stale-data fix (2026-12-22, see the admin branch's own
          // comment above): .select() confirms what was actually written —
          // a BEFORE UPDATE trigger that silently blocks this row (returns
          // NULL) means `writtenRow` comes back empty, and `after` below
          // falls back to `cur.data` (nothing changed), so no notification
          // fires for a write the DB itself refused.
          const { data: writtenRow, error: uErr } = await supabase.from('ops_clients').update({ data: { ...toStore, status: cur.status } }).eq('id', inc.id).select('data, updated_at');
          if (uErr) { warnings.push(`clients(${inc.id}): ${uErr.message}`); continue; }
          n++;
          if (writtenRow && writtenRow[0]) clientVersions[inc.id] = writtenRow[0].updated_at;
          const after = (writtenRow && writtenRow[0] && writtenRow[0].data) || (() => { warnings.push(`clients(${inc.id}): write silently blocked (e.g. by a DB guard) — no notification fired for it`); return cur.data; })();
          if (notifSettings.assignment) {
            // assignedById attached here, not by the collector functions
            // themselves (services/legacy tasks/sub-items have no such
            // stored field at all) — the caller making THIS assignment
            // write, right now, is the only meaningful "who assigned it"
            // for the self-assign check fireAssignmentNotifications() does
            // (2026-09-03: assignment emails go to the assignee only, never
            // when they assigned it to themselves).
            assignmentEvents.push(...collectServiceAssignmentEvents(after, cur.data, after).map(ev => ({ ...ev, assignedById: session.id })));
            assignmentEvents.push(...collectTaskAssignmentEvents(after, cur.data, after).map(ev => ({ ...ev, assignedById: session.id })));
            assignmentEvents.push(...collectSubitemAssignmentEvents(after, cur.data, after).map(ev => ({ ...ev, assignedById: session.id })));
          }
          if (notifSettings.serviceUpdate) {
            serviceUpdateEvents.push(...collectServiceUpdateEvents(after, cur.data, after));
          }
          if (notifSettings.done) {
            doneEvents.push(...collectServiceDoneEvents(after, cur.data, after));
          }
          if (notifSettings.submittedForReview) {
            reviewEvents.push(...collectSubmittedForReviewEvents(after, cur.data, after));
          }
        }
        applied.clients = n;
      }

      await fireAssignmentNotifications(supabase, assignmentEvents, warnings);
      await fireServiceUpdateNotifications(supabase, serviceUpdateEvents, warnings);
      await fireServiceDoneNotifications(supabase, doneEvents, warnings);
      await fireSubmittedForReviewNotifications(supabase, reviewEvents, warnings, notices);
    }

    // Durable task-delete tombstones (2026-10-20, "Deleted tasks must stay
    // deleted") — see computeTaskDeleteKey()'s own comment below and
    // supabase/migrations/20261020120000_ops_deleted_task_ids.sql for the
    // full incident/rationale. Applied right before the task-write block
    // below, since both the create path (skip a tombstoned/duplicate
    // insert) and the hard-delete path (write the tombstone) live there.
    //
    // ── Task Assignments (admin) / Daily Tasks (employee) — ops_tasks.
    // Admins have full CRUD on any task, including reassigning it to a
    // different employee. A member may create a brand-new task assigned to
    // themselves OR to a direct report — anyone whose configured manager
    // (users[].managerId, the same field index.html's assignment-escalation
    // notifications already read) is this caller. assigneeId/assignedById
    // are forced server-side regardless of what the client sent: assignedById
    // is always the caller, and assigneeId is the incoming value ONLY if
    // it's the caller or one of their own reports, silently falling back to
    // the caller otherwise (so "Add / import tasks" — including the
    // email-parser's owner-matching in api/process-transcript.js — can never
    // assign to someone outside that caller's own scope, individual
    // contributors included, since an individual's report set is empty and
    // this collapses back to exactly the old self-only behavior for them).
    // Updating an EXISTING task is unchanged: only if it's already assigned
    // to them, and even then only a small set of fields (status/notes/tags)
    // — everything else (assignee, client, category, type, priority, due
    // date, origin, source) is admin-only, the same
    // allow-list-of-untouchable-fields pattern checkMemberClientWrite
    // already uses for clients. A task's assignee actually changing
    // (including a brand-new task created WITH an assignee, since
    // assigneeChanged's prevId is '' for a task that didn't exist before)
    // fires an in-app + email notification via
    // fireOpsTaskAssignmentNotifications, unless the task is self-assigned
    // (assigning yourself something needs no notification). ──
    if (Array.isArray(c.tasks) && c.tasks.length) {
      const incoming = c.tasks.filter(validGeneric);
      const ids = incoming.map(t => t.id);
      const { data: currentTaskRows } = await supabase.from('ops_tasks').select('id, data').in('id', ids);
      const byId = new Map((currentTaskRows || []).map(r => [r.id, r.data]));
      // Durable tombstones + idempotent import (2026-10-20) — only ever
      // computed for incoming rows that are genuinely NEW (no `cur`) AND
      // carry an importBatchId (computeTaskDeleteKey() returns null for
      // anything else, by design — see its own comment). Two separate
      // checks share this one batched lookup: (a) tombstonedKeys — this
      // exact stable content was explicitly deleted before and must never
      // reappear; (b) existingKeys — this exact stable content ALREADY
      // exists live under a different id (a double-commit of the same
      // staged batch — an accidental double-click, or a retried push —
      // ticket requirement #4, "re-processing the same importBatchId must
      // not create duplicates"). Plain `select` + in-JS filtering (not a
      // `data->>importBatchId` PostgREST path filter) deliberately, so
      // this is exercised identically against the real Supabase client and
      // the fake in-memory one this codebase's own test suites use (rule
      // #11) — same scale as the full ops_users/ops_admins/ops_clients
      // reads already done elsewhere in this file.
      const newRows = incoming.filter(t => !byId.get(t.id));
      const newKeyedTasks = newRows.filter(t => t.importBatchId);
      let tombstonedKeys = new Set();
      let existingKeys = new Set();
      // Generic id-based tombstone check (2026-12-22, "Add quarterly cleanup
      // of Done tasks") — separate from the content-keyed check above:
      // catches an old, still-open browser tab pushing a stale dirty copy
      // of a task BY ITS ORIGINAL ID after that row was hard-deleted
      // server-side (by the quarterly cleanup below, or any other delete
      // path) — `cur` is null so this would otherwise look like a brand-new
      // task and get silently re-created. Checked for every genuinely-new
      // row, not just imported ones, since the id itself never changes on
      // a re-push the way a re-materialized import's id does.
      let tombstonedTaskIds = new Set();
      if (newRows.length) {
        const { data: idTombRows, error: idTombErr } = await supabase
          .from('ops_deleted_task_ids').select('task_id').in('task_id', newRows.map(t => t.id));
        if (idTombErr) warnings.push(`tasks id-tombstone check: ${idTombErr.message}`);
        tombstonedTaskIds = new Set((idTombRows || []).map(r => r.task_id));
      }
      if (newKeyedTasks.length) {
        const candidateKeys = newKeyedTasks.map(computeTaskDeleteKey).filter(Boolean);
        const [{ data: tombRows, error: tombCheckErr }, { data: allTaskRows, error: dupCheckErr }] = await Promise.all([
          supabase.from('ops_deleted_task_ids').select('delete_key').in('delete_key', candidateKeys),
          supabase.from('ops_tasks').select('data'),
        ]);
        if (tombCheckErr) warnings.push(`tasks tombstone check: ${tombCheckErr.message}`);
        if (dupCheckErr) warnings.push(`tasks duplicate-import check: ${dupCheckErr.message}`);
        tombstonedKeys = new Set((tombRows || []).map(r => r.delete_key));
        existingKeys = new Set((allTaskRows || []).map(r => computeTaskDeleteKey(r.data)).filter(Boolean));
      }
      const notifSettings = await getNotificationSettings(supabase);
      const taskAssignmentEvents = [];
      const reportEvents = [];
      const reportDismissedEvents = [];
      const dueDateRequestEvents = [];
      const dueDateResolveEvents = [];
      // Every session.id check below (here and in the "not your task"
      // check further down) already uses this caller's CANONICAL employee
      // id for a dual-role admin/manager account, not their separate
      // ops_admins row id — api/ops-auth.js always sets session.id to the
      // ops_users row's id for anyone who has a linked employee identity,
      // regardless of admin tier (Sherine, creative_manager, is the first
      // real account built this way). Investigated as part of fixing task
      // parsing for her (2026-08-25): no change was needed here, since
      // this was already correct by construction — the actual bug was in
      // api/process-transcript.js's roster (the same person appeared
      // twice, under two different ids) and self-assign fallback (skipped
      // entirely for any non-'member' tier, including a dual-role
      // manager's own genuinely name-less daily-task rows).
      //
      // Computed once per request, fresh from the live directory — never
      // trusted from the client. null for an admin caller (unrestricted).
      // Fetched unconditionally now (2026-09-04) — assigneeName resolution
      // below needs the full roster on every write, not just the
      // member-scope check that used to be the only consumer.
      const { users: directoryUsers, admins: directoryAdmins } = await getDirectory(supabase);
      let creatableAssigneeIds = null;
      if (!isAdmin) {
        const reportIds = directoryUsers.filter(u => u.managerId === session.id).map(u => u.id);
        creatableAssigneeIds = new Set([session.id, ...reportIds]);
      }
      let n = 0;
      for (const inc of incoming) {
        const cur = byId.get(inc.id);
        let row;
        if (!cur) {
          // Id-tombstoned skip (2026-12-22) — checked before anything else:
          // this exact row id was hard-deleted and recorded in
          // ops_deleted_task_ids, so an old browser's stale push of it
          // (now looking like a brand-new row since the server has none)
          // is silently dropped, not re-created.
          if (tombstonedTaskIds.has(inc.id)) {
            warnings.push(`tasks(${inc.id}): skipped — this task id was previously deleted and will not be re-created`);
            continue;
          }
          // Tombstoned-or-duplicate skip (2026-10-20) — checked FIRST,
          // before anything else about this incoming row is even looked
          // at. `deleteKey` is null for anything without an importBatchId
          // (see computeTaskDeleteKey()'s own comment), so this is a
          // complete no-op for the overwhelming majority of task writes
          // (plain one-off manual tasks and every ordinary UPDATE, which
          // never reaches this `!cur` branch at all).
          const deleteKey = inc.importBatchId ? computeTaskDeleteKey(inc) : null;
          if (deleteKey && tombstonedKeys.has(deleteKey)) {
            warnings.push(`tasks(${inc.id}): skipped — this exact task was previously deleted (tombstoned: ${deleteKey})`);
            continue;
          }
          if (deleteKey && existingKeys.has(deleteKey)) {
            warnings.push(`tasks(${inc.id}): skipped — this exact task already exists under a different id (duplicate import: ${deleteKey})`);
            continue;
          }
          // assignedDate must never be blank on a stored task (this
          // feature's own requirement) — the parser already fills it for
          // every parsed task, but a manually-created task (either portal's
          // "New Task"/self-add path) needs the same guarantee, so it's
          // forced here too rather than trusted from the client.
          // dueDateLocked always starts false at creation — a task's due
          // date isn't "locked" until an admin later CHANGES it once (see
          // the isAdmin update branch below); a client-sent true here is
          // never honored.
          const assignedDate = inc.assignedDate || todayIsoUtc();
          if (isAdmin) {
            const assigneeName = resolveAssigneeName(inc.assigneeId, inc.assigneeName, { users: directoryUsers, admins: directoryAdmins });
            row = { ...inc, assigneeName, assignedById: inc.assignedById || session.id, assignedDate, dueDateLocked: false };
          } else {
            const assigneeId = creatableAssigneeIds.has(inc.assigneeId) ? inc.assigneeId : session.id;
            // Self-assigned = auto-daily (2026-09-02): a member putting a
            // task on their OWN plate always lands due today — never
            // long-term — so it always shows up in today's My Tasks/
            // Roadmap bucket, enforced here rather than trusted from the
            // client. Deliberately scoped to true self-assign only
            // (assigneeId === the caller) — this same branch also handles
            // a manager-tier member (e.g. Sherine) creating a task for a
            // direct report (creatableAssigneeIds includes reports too,
            // see the comment above), which is managing someone ELSE's
            // work, not "my own plate" — that case keeps whatever dueDate
            // was actually submitted, unaffected by this change.
            // Weekend-clamped (2026-09-02): if today itself is a Sat/Sun
            // (e.g. a member opens the app over the weekend), the
            // auto-daily due date still never lands on that weekend day —
            // clampToWeekday() snaps it to the adjacent weekday.
            const dueDate = assigneeId === session.id ? clampToWeekday(todayIsoUtc()) : inc.dueDate;
            const assigneeName = resolveAssigneeName(assigneeId, inc.assigneeName, { users: directoryUsers, admins: directoryAdmins });
            row = { ...inc, assigneeId, assigneeName, assignedById: session.id, origin: 'self', assignedDate, dueDateLocked: false, dueDate };
          }
          // selfAssignedAt (2026-09-08) — a genuine self-assign, defined
          // identically to every other "self-assigned" check already in
          // this codebase (assignedById===assigneeId, not a tier/session
          // proxy — see the 2026-09-02 self-assigned-badge feature), gets a
          // server-stamped creation timestamp the caller never controls:
          // `inc.selfAssignedAt` is never read here, only `new Date()` at
          // the moment this request is actually processed. Applies to
          // BOTH branches above — an admin who happens to assign a new
          // task to themselves is just as much a genuine self-assign as a
          // member's own "add to my own plate" path, and this check runs
          // once, after both branches have already resolved their own
          // final assigneeId/assignedById, rather than duplicating the
          // condition inside each one. Immutable after creation — see the
          // isAdmin UPDATE branch below, which only ever reads
          // cur.selfAssignedAt, mirroring assignedDate's own convention;
          // never retroactively stamped if a task merely BECOMES self-
          // assigned later via a reassignment, since this field means "the
          // real creation moment," not "currently self-assigned."
          if (row.assignedById && row.assignedById === row.assigneeId) {
            row.selfAssignedAt = new Date().toISOString();
          }
          // Recurring (2026-09-08) — sanitized the same way as an existing
          // task's update path (see sanitizeRecurringField()'s own comment);
          // a brand-new task can already arrive with `recurring` set (e.g.
          // the "Make recurring" UI applied before the very first save), so
          // this must not skip validation just because there's no `cur` yet.
          row.recurring = sanitizeRecurringField(row.recurring, row.dueDate);
          // Report fields never trusted from `inc` on CREATION (2026-09-25)
          // — #419's two guards (required reason, admin-origin-only) both
          // live in the UPDATE branches below, gated on `!cur.reportedMisassigned`,
          // so neither one ever runs for a brand-new row: the `row = {
          // ...inc, ... }` spreads just above passed reportedMisassigned/
          // reportedMisassignedReason/By/ByName/At through completely
          // unvalidated, and nothing here ever stamped the metadata either
          // (that only happens in the update branch's own stamping block).
          // A report can only ever be filed against an EXISTING admin-
          // assigned task via the update path — creation must never accept
          // a pre-flagged report, whatever `inc` happens to carry — so
          // these are unconditionally forced here, for both the admin and
          // member insert sub-cases above, regardless of what the client
          // sent. No legitimate UI flow ever intends to create a
          // pre-flagged task, so this needs no client-side change.
          row.reportedMisassigned = false;
          row.reportedMisassignedBy = null;
          row.reportedMisassignedByName = null;
          row.reportedMisassignedAt = null;
          row.reportedMisassignedReason = null;
          // lastAssignedAt (2026-10-12, "N new assigned" fix) — a brand-new
          // task is, by definition, newly assigned to whoever its assigneeId
          // resolved to above. Server-stamped here (never trusted from
          // `inc`) so BOTH portals can define "new" as "lastAssignedAt is
          // after my own lastViewedTasksAt" — see the matching stamp in the
          // admin UPDATE branch below (a genuine reassignment) and
          // markTasksViewed's own comment further down for the other half
          // of this fix. Replaces user.html's old `wl_dt_seen_ids` — a
          // local-only, opened-the-detail-panel-only list that stayed
          // "unseen" forever for any task worked via inline controls,
          // which is what actually produced the reported "94 new of ~101"
          // inflation (DB evidence: no per-task seen field, no per-user
          // last-viewed timestamp existed before this).
          row.lastAssignedAt = new Date().toISOString();
          const { error } = await supabase.from('ops_tasks').insert({ id: inc.id, data: row });
          if (error) { warnings.push(`tasks(${inc.id}): ${error.message}`); continue; }
          // Record this row's own key immediately (2026-10-20) — closes the
          // intra-request gap `existingKeys` alone wouldn't catch: a single
          // batch that itself contains 2+ rows for the same stable key
          // (e.g. a client-side bug staging the same clone twice) would
          // otherwise insert both, since neither was in the pre-loop
          // snapshot. The SECOND one in the SAME loop now correctly matches
          // this just-added key and is skipped by the existingKeys check
          // above, same as a duplicate from an earlier request.
          if (deleteKey) existingKeys.add(deleteKey);
        } else if (isAdmin) {
          // assignedById never gets blanked by a falsy incoming value — a
          // client that hasn't pulled back the server-assigned value yet
          // (e.g. a second quick edit within the same 30s poll window)
          // would otherwise silently overwrite it with null on every save.
          //
          // assignedDate is fully immutable once a task exists — this ONLY
          // ever reads cur.assignedDate, never inc.assignedDate, so not
          // even an admin hitting this endpoint directly can change it
          // after creation (the brand-new-row branch above is the only
          // place it's ever chosen).
          //
          // dueDate may be changed by an admin exactly ONCE: the first time
          // an admin's incoming dueDate actually differs from what's
          // stored, it locks (dueDateLocked=true) and every subsequent
          // incoming value is ignored, keeping that date forever after —
          // an accidental resave that leaves dueDate unchanged never locks it.
          //
          // Due-date-change-request APPROVAL overrides that lock (2026-10-06
          // fix) — the whole point of an approval is to apply a new date
          // even on an already-locked task, and the old code here silently
          // kept cur.dueDate while the resolve-detection block below, seeing
          // no actual change, reported the approval back to the employee as
          // a DECLINE (reproduced live on task task_1788791312066_8xjn3q5).
          // Detected the same way every other resolution in this file is
          // detected — not trusted from a client flag: a pending request
          // existed on `cur` and this write explicitly clears it
          // (`'dueDateChangeRequest' in inc && !inc.dueDateChangeRequest`,
          // exactly what _taResolveDueDateRequest() sends for BOTH approve
          // and decline), combined with whether the incoming dueDate itself
          // actually differs from cur's — that's what distinguishes the
          // two: approve sends the clamped proposed date, decline sends the
          // unchanged existing date. A genuine decline therefore still
          // leaves dueDate and the lock completely untouched, same as
          // before this fix.
          const resolvingDueDateRequest = !!cur.dueDateChangeRequest && ('dueDateChangeRequest' in inc) && !inc.dueDateChangeRequest;
          const incomingDueDate = typeof inc.dueDate === 'string' ? inc.dueDate : (cur.dueDate || '');
          const dueDateApprovedOverride = resolvingDueDateRequest && incomingDueDate !== (cur.dueDate || '');
          const dueDateLocked = !!cur.dueDateLocked;
          const dueDate = (dueDateLocked && !dueDateApprovedOverride) ? cur.dueDate : incomingDueDate;
          const dueDateJustLocked = !dueDateLocked && dueDate !== (cur.dueDate || '');
          // assigneeName resolved fresh whenever a reassignment (or a
          // resave with a stale/blank cached name) leaves it missing —
          // see resolveAssigneeName()'s own comment for why this is a
          // fallback fill, not a forced overwrite of an already-correct
          // client-sent name.
          const assigneeName = resolveAssigneeName(inc.assigneeId, inc.assigneeName, { users: directoryUsers, admins: directoryAdmins });
          row = {
            ...inc,
            assigneeName,
            assignedById: inc.assignedById || cur.assignedById || null,
            assignedDate: cur.assignedDate || todayIsoUtc(),
            dueDate,
            dueDateLocked: dueDateLocked || dueDateJustLocked,
            // Immutable after creation, same convention as assignedDate
            // right above — only ever reads cur, never inc, so not even an
            // admin hitting this endpoint directly can set/change/backdate
            // it after the fact. Stays null/undefined for a task that
            // wasn't self-assigned at creation, even if it's since been
            // reassigned to be assigneeId===assignedById by coincidence —
            // see the insert-path comment above for why this is
            // deliberately never retroactive.
            selfAssignedAt: cur.selfAssignedAt || null,
            // Report fields — same cur-fallback discipline as every field
            // above, mirroring the member branch's own identical fallback
            // further below. Without this, an admin resaving a task from a
            // stale local cache (one that predates an employee's report,
            // or that has the boolean but not yet the metadata) silently
            // wiped an active report with no error, no rejection, and
            // nothing in ops_error_log — the actual bug this block fixes.
            // The dismiss-detection block right after this still correctly
            // overrides these back to null on a genuine true→false
            // transition; it runs after `row` is built, so this fallback
            // never fights it.
            reportedMisassigned: typeof inc.reportedMisassigned === 'boolean' ? inc.reportedMisassigned : (cur.reportedMisassigned || false),
            reportedMisassignedBy: inc.reportedMisassignedBy || cur.reportedMisassignedBy || null,
            reportedMisassignedByName: inc.reportedMisassignedByName || cur.reportedMisassignedByName || null,
            reportedMisassignedAt: inc.reportedMisassignedAt || cur.reportedMisassignedAt || null,
            reportedMisassignedReason: inc.reportedMisassignedReason || cur.reportedMisassignedReason || null,
            // dueDateChangeRequest — same clobber class as the report
            // fields just above (found in the #395 audit): a stale admin
            // resave whose cached inc simply lacks this key (predates a
            // member's pending request) used to silently drop the pending
            // request AND fire a false "declined" notification to the
            // requester via the transition-detection block right below,
            // since `!row.dueDateChangeRequest` reads true for `undefined`
            // just as readily as for a genuine resolution. Fixed with key
            // PRESENCE, not truthiness — mirrors preserveMissingClientFields'
            // convention (a key entirely ABSENT falls back to cur; a key
            // PRESENT, even as an explicit null, always wins) rather than
            // the boolean-typeof check used for reportedMisassigned above,
            // because the legitimate clear path (_taResolveDueDateRequest())
            // always sends an explicit `null`, never omits the key — so
            // "present, value null" must still mean "resolve it," exactly
            // as before this fix.
            dueDateChangeRequest: ('dueDateChangeRequest' in inc) ? inc.dueDateChangeRequest : (cur.dueDateChangeRequest || null),
          };
          // Due-date-change request resolution (2026-09-03) — detected, not
          // trusted from a client-sent flag: a pending request existed on
          // `cur` and is now absent from `row` (the client clears it to
          // resolve one, whether approving or declining — an unrelated edit
          // that never touches this field leaves it exactly as `cur` had
          // it, so this block never fires for those). Approved vs declined
          // is the actual dueDate outcome above, not a separate signal the
          // client could get out of sync with: `dueDateApprovedOverride`
          // covers the already-locked case (2026-10-06 fix — the override
          // above is precisely "the date actually changed despite the
          // lock"), `dueDateJustLocked` covers a request resolved on a task
          // whose dueDate had never been admin-touched before (the lock
          // wasn't engaged yet, so the generic first-time-lock path already
          // reflects the real change correctly, same as before this fix);
          // exactly one of the two can be true for a given resolution, and
          // both read false — correctly — on a genuine decline. "Any admin
          // may resolve any pending request" (manager/super-admin only,
          // i.e. isAdmin generally) — this feature does not scope
          // resolution to specifically the routed approver, matching this
          // codebase's existing convention that admin capability over
          // ops_tasks is uniform across every admin tier, never
          // per-record-scoped to one specific person.
          if (cur.dueDateChangeRequest && !row.dueDateChangeRequest) {
            dueDateResolveEvents.push({
              taskId: inc.id, subject: row.subject,
              requestedBy: cur.dueDateChangeRequest.requestedBy,
              proposedDate: cur.dueDateChangeRequest.proposedDate,
              approved: dueDateApprovedOverride || dueDateJustLocked,
              clientId: row.clientId || null,
            });
          }
          // Reported/dismiss + reassign (2026-09-04) — detected the same
          // way the due-date-request resolution above is: cur had the flag
          // set, the incoming write clears it. reportedMisassignedAt/
          // ByName/By are cleared authoritatively HERE, server-side,
          // regardless of what the client sent for them — mirrors the
          // member branch's own "stamp the metadata on the TRUE
          // transition" convention (below), just for the reverse
          // transition, so a client that forgot to null them out locally
          // can never leave stale reporter metadata sitting on a task
          // that's no longer flagged. "Reassign" vs "Dismiss / keep
          // assigned" is distinguished by whether assigneeId actually
          // changed in this same write — a reassignment already gets its
          // own real notification via fireOpsTaskAssignmentNotifications
          // below (the new assignee), so only a same-assignee dismiss
          // fires the (optional, per this feature's own spec) "your report
          // was reviewed and the task was kept as-is" notice to the
          // original reporter.
          if (cur.reportedMisassigned && row.reportedMisassigned === false) {
            if (row.assigneeId === cur.assigneeId) {
              // dismissReason (2026-09-11) — an OPTIONAL note the admin can
              // attach to a plain "Keep assigned" dismissal, from a new
              // transient `inc.dismissReason` the client sends ONLY for
              // this one write. Never persisted on the task itself — read
              // once here for the reporter's own "your report was revoked"
              // notification, then stripped from `row` below (delete, not
              // just left null) so it can never linger in ops_tasks.data.
              const dismissReason = String(inc.dismissReason || '').trim().slice(0, 500);
              reportDismissedEvents.push({
                taskId: inc.id, subject: row.subject,
                reportedBy: cur.reportedMisassignedBy, clientId: row.clientId || null,
                dismissedByName: session.name, dismissReason,
              });
            }
            row = { ...row, reportedMisassignedAt: null, reportedMisassignedByName: null, reportedMisassignedBy: null, reportedMisassignedReason: null };
            delete row.dismissReason;
          }
          // lastAssignedAt (2026-10-12, "N new assigned" fix) — server-
          // stamped on a genuine reassignment (the SAME assigneeChanged()
          // check that already gates fireOpsTaskAssignmentNotifications()
          // below, recomputed here since `row` isn't finalized yet at that
          // point) so it can never be spoofed/skewed by a client clock, and
          // preserved from `cur` on any resave that doesn't actually touch
          // the assignee — see the insert branch above for the fuller
          // rationale.
          row.lastAssignedAt = assigneeChanged(cur, row) ? new Date().toISOString() : (cur.lastAssignedAt || null);
          // Recurring regeneration (2026-09-08) — see finalizeRecurring()'s
          // own comment. Applied last, after every other admin-side field
          // resolution above, so a regenerated row still carries whatever
          // this same write correctly changed (assignee, notes, etc.) —
          // only status/dueDate/recurring/completedAt are overridden, and
          // only on the actual Done transition.
          row = finalizeRecurring(cur, row);
          const { error } = await supabase.from('ops_tasks').update({ data: row }).eq('id', inc.id);
          if (error) { warnings.push(`tasks(${inc.id}): ${error.message}`); continue; }
        } else {
          if (cur.assigneeId !== session.id) {
            rejected.push({ table: 'tasks', id: inc.id, reason: 'not your task' });
            continue;
          }
          // Pin-not-reject (2026-10-15 — see pinMemberForbiddenTaskFields()'s
          // own comment above for why): every TASK_KEYS_MEMBER_MAY_NOT_TOUCH
          // field is forced to the server's current value right here,
          // BEFORE any of the checks/merges below ever look at the payload
          // — a member's write can no longer be rejected just because one
          // of these fields was merely stale in their local cache. Every
          // `inc.*` reference from here down is `safeInc.*` instead, so
          // nothing downstream can accidentally see the member's original,
          // un-pinned value for a protected field.
          const safeInc = pinMemberForbiddenTaskFields(cur, inc);
          // Required reason (2026-09-11) — a genuine transition into
          // reportedMisassigned must always carry one of the two allowed
          // values; user.html's own reason modal already blocks submission
          // without one, this is the real server-side guard behind it (see
          // REPORT_REASONS' own comment). A resave that leaves
          // reportedMisassigned already true (or doesn't touch it at all)
          // is unaffected — this only gates the actual transition.
          if (safeInc.reportedMisassigned === true && !cur.reportedMisassigned && !REPORT_REASONS.includes(safeInc.reportedMisassignedReason)) {
            rejected.push({ table: 'tasks', id: inc.id, reason: 'a task report requires a valid reportedMisassignedReason' });
            continue;
          }
          // Admin-origin-only (2026-09-21 fix) — a genuine transition into
          // reportedMisassigned is now actually rejected, not just silently
          // accepted with no metadata, when cur.origin !== 'admin'. This
          // used to be a comment-only claim: the metadata-stamping block
          // further below already checked cur.origin === 'admin' before
          // filling reportedMisassignedBy/ByName/At and firing the report
          // notification, but nothing stopped `row.reportedMisassigned`
          // itself from becoming true on a self-added task in the meantime
          // — producing exactly the observed bug (reportedMisassigned:true
          // with reporter metadata permanently null, since the stamping
          // block never got a chance to run). openReportTaskModal()'s own
          // client-side gate (user.html) was never the real protection;
          // this is.
          if (safeInc.reportedMisassigned === true && !cur.reportedMisassigned && cur.origin !== 'admin') {
            rejected.push({ table: 'tasks', id: inc.id, reason: 'reports can only be filed on an admin-assigned task' });
            continue;
          }
          // "Report task" (2026-09-01) — who reported it is always taken
          // from the caller's own session, never trusted from the client,
          // matching reviewedBy/reviewedByName's convention elsewhere in
          // this file. reportedMisassigned* falls back to cur when the
          // incoming payload omits it (the same "never let an absent value
          // blank a real value" convention assignedById/clientEmails/etc.
          // already use elsewhere in this file) — a stale local copy
          // resaving an unrelated field (e.g. status) right after a report
          // action, before the next pull has echoed reportedMisassignedBy/
          // At back down to this client, must not wipe them. Only fires on
          // the actual transition into reportedMisassigned (never a resave
          // that leaves it set) — the admin-origin-only guard just above
          // is what now actually stops a self-added task from reaching
          // this at all, not just the UI.
          row = {
            ...safeInc,
            reportedMisassigned: typeof safeInc.reportedMisassigned === 'boolean' ? safeInc.reportedMisassigned : (cur.reportedMisassigned || false),
            reportedMisassignedBy: safeInc.reportedMisassignedBy || cur.reportedMisassignedBy || null,
            reportedMisassignedByName: safeInc.reportedMisassignedByName || cur.reportedMisassignedByName || null,
            reportedMisassignedAt: safeInc.reportedMisassignedAt || cur.reportedMisassignedAt || null,
            // reportedMisassignedReason (2026-09-11) — same "never let an
            // absent field blank a real value" fallback as the three
            // fields right above; the required-reason guard above already
            // ensures this is one of REPORT_REASONS whenever it's actually
            // the transition into a report.
            reportedMisassignedReason: safeInc.reportedMisassignedReason || cur.reportedMisassignedReason || null,
            // Due-date-change request (Item C, 2026-09-03) — a member can
            // only ever CREATE one, never clear/edit it (there's no self-
            // cancel here, out of this feature's stated scope); an
            // incoming clear/edit attempt is silently ignored, always
            // falling back to whatever cur already had. Resolving a
            // pending request (approve/decline) only ever happens on the
            // isAdmin branch above.
            dueDateChangeRequest: cur.dueDateChangeRequest || null,
          };
          // cur.origin === 'admin' is now redundant with the hard rejection
          // above (a non-admin-origin transition never reaches here at
          // all) — kept as defense-in-depth rather than removed, so this
          // block still can't stamp metadata for an origin it doesn't
          // recognize even if the guard above is ever changed.
          if (row.reportedMisassigned && !cur.reportedMisassigned && cur.origin === 'admin') {
            row = { ...row, reportedMisassignedBy: session.id, reportedMisassignedByName: session.name, reportedMisassignedAt: new Date().toISOString() };
            reportEvents.push({
              taskId: inc.id, subject: row.subject, assignedById: cur.assignedById || null,
              clientId: row.clientId || null, reportedByName: session.name,
              reason: row.reportedMisassignedReason || '',
            });
          }
          // Only fires on the actual transition into a pending request
          // (never a resave that leaves one already set, and never when
          // one is already pending — one request at a time). requestedBy/
          // requestedByName/requestedAt are always taken from the caller's
          // own session, never trusted from the client, same convention
          // reportedMisassigned* above already established.
          if (!cur.dueDateChangeRequest && inc.dueDateChangeRequest && hasContent(inc.dueDateChangeRequest.proposedDate)) {
            const proposedDate = String(inc.dueDateChangeRequest.proposedDate);
            const reason = String(inc.dueDateChangeRequest.reason || '').slice(0, 500);
            row = {
              ...row,
              dueDateChangeRequest: { proposedDate, reason, requestedBy: session.id, requestedByName: session.name, requestedAt: new Date().toISOString() },
            };
            dueDateRequestEvents.push({
              taskId: inc.id, subject: row.subject, proposedDate, reason,
              requestedBy: session.id, requestedByName: session.name, clientId: row.clientId || null,
            });
          }
          // lastAssignedAt (2026-10-12, "N new assigned" fix) — a member can
          // never change their own assigneeId via this path (it's in
          // TASK_KEYS_MEMBER_MAY_NOT_TOUCH, pinned to cur's value above
          // before reaching here — see pinMemberForbiddenTaskFields()), so
          // this always just preserves cur's value — included for symmetry
          // with the admin branch's own stamp above, not because this
          // branch can actually trigger a reassignment.
          row.lastAssignedAt = assigneeChanged(cur, row) ? new Date().toISOString() : (cur.lastAssignedAt || null);
          // Recurring regeneration (2026-09-08) — see finalizeRecurring()'s
          // own comment; identical to the admin branch above, applied last
          // so it can only ever override status/dueDate/recurring/
          // completedAt, never anything else this write already resolved.
          row = finalizeRecurring(cur, row);
          const { error } = await supabase.from('ops_tasks').update({ data: row }).eq('id', inc.id);
          if (error) { warnings.push(`tasks(${inc.id}): ${error.message}`); continue; }
        }
        n++;
        // row.assigneeId!==session.id was the old proxy for "not a self-
        // assign" here — removed (2026-09-03): the real, literal
        // self-assign definition (assignedById===assigneeId) is now
        // enforced inside fireOpsTaskAssignmentNotifications() itself, from
        // row.assignedById passed through below, so this gate only needs
        // to decide whether an assignment actually happened at all.
        if (notifSettings.assignment && row.assigneeId && assigneeChanged(cur, row)) {
          taskAssignmentEvents.push({
            taskId: inc.id, subject: row.subject, assigneeId: row.assigneeId, assignedById: row.assignedById || null,
            clientId: row.clientId || null, clientName: row.clientName || '', dueDate: row.dueDate || '',
          });
        }
      }
      applied.tasks = n;
      await fireOpsTaskAssignmentNotifications(supabase, taskAssignmentEvents, warnings);
      await fireTaskReportedNotifications(supabase, reportEvents, warnings);
      await fireTaskReportDismissedNotification(supabase, reportDismissedEvents, warnings);
      await fireDueDateChangeRequestedNotification(supabase, dueDateRequestEvents, warnings);
      await fireDueDateChangeResolvedNotification(supabase, dueDateResolveEvents, warnings);
    }

    // ── Task hard delete — genuine hard SQL DELETE. ops_tasks has no
    // deleted_at column and no append-only guard trigger (unlike
    // ops_org_nodes/ops_org_links's soft-tombstone convention above, or
    // ops_feed/ops_time_off_ledger's insert-only guard) — a plain
    // document-model table, so this really does remove the row, per this
    // feature's own "normal per-record delete" instruction. A member may
    // delete only a task THEY created (assignedById===session.id) — never
    // just because it's assigned to them — which can never be spoofed by
    // the client, since assignedById is always server-forced to the
    // caller at insert time (see the tasks-write block above). Admin/
    // super may delete any task id, unconditionally. (2026-08-21: briefly
    // broadened to also allow assigneeId===session.id for the general-
    // purpose Delete button/inline delete, then narrowed back to
    // assignedById-only per explicit instruction — self-created only.)
    if (Array.isArray(tombstones?.taskIds) && tombstones.taskIds.length) {
      const idsToDelete = [...new Set(tombstones.taskIds.filter(id => typeof id === 'string' && id))];
      if (idsToDelete.length) {
        // Fetched unconditionally now (2026-10-20) — was previously only
        // fetched for a non-admin caller's own authorization check; an
        // admin delete skipped this fetch entirely. Now needed either way
        // so every genuinely-deleted row's content is available to compute
        // its stable delete_key (computeTaskDeleteKey()) AFTER the delete
        // succeeds — see the durable-tombstone write below. Fails OPEN for
        // the delete ITSELF: an admin's delete must never start depending
        // on this fetch succeeding (it never did before this change) — a
        // fetch failure only means tombstoning is best-effort-skipped this
        // round (an empty `rows` below simply tombstones nothing), never
        // that the actual deletion is blocked.
        const { data: rows, error: fetchErr } = await supabase.from('ops_tasks').select('id, data').in('id', idsToDelete);
        if (fetchErr) warnings.push(`taskIds delete fetch: ${fetchErr.message}`);
        let deletableIds = idsToDelete;
        if (!isAdmin) {
          if (fetchErr) {
            deletableIds = [];
          } else {
            deletableIds = (rows || [])
              .filter(r => r.data?.assignedById === session.id)
              .map(r => r.id);
            idsToDelete
              .filter(id => !deletableIds.includes(id))
              .forEach(id => rejected.push({ table: 'tasks', id, reason: 'not your task' }));
          }
        }
        if (deletableIds.length) {
          const { error } = await supabase.from('ops_tasks').delete().in('id', deletableIds);
          if (error) {
            warnings.push(`taskIds delete: ${error.message}`);
          } else {
            applied.deletedTaskIds = deletableIds.length;
            // Durable tombstones (2026-10-20, "Deleted tasks must stay
            // deleted") — written AFTER the delete actually succeeds, so a
            // failed delete never produces an orphaned tombstone for a row
            // that's still live. Scoped to deletableIds (the rows ACTUALLY
            // removed above), using each row's own pre-delete content
            // (fetched above) to compute its stable key —
            // computeTaskDeleteKey() returns null for a plain task with no
            // importBatchId, so .filter(Boolean) silently skips those (no
            // tombstone needed; see that function's own comment on why).
            // upsert + ignoreDuplicates (ON CONFLICT DO NOTHING on
            // delete_key) makes re-deleting the same stable content a
            // harmless no-op rather than a unique-constraint error.
            const deletableSet = new Set(deletableIds);
            const tombRows = (rows || [])
              .filter(r => deletableSet.has(r.id))
              .map(r => ({ delete_key: computeTaskDeleteKey(r.data), task_id: r.id, deleted_by: session.id }))
              .filter(t => t.delete_key);
            if (tombRows.length) {
              const { error: tombErr } = await supabase.from('ops_deleted_task_ids')
                .upsert(tombRows, { onConflict: 'delete_key', ignoreDuplicates: true });
              if (tombErr) warnings.push(`ops_deleted_task_ids tombstone: ${tombErr.message}`);
            }
            // Clean up any notification pointing at a now-deleted task
            // (2026-09-02) — taskAssignment/taskReported are the only two
            // types whose context carries a real ops_tasks id (see
            // _routeAdminNotifClick()'s own comment on this file's other
            // notification types, whose context.taskId — when present at
            // all — is a completely different, legacy id). Scoped to just
            // deletableIds, the tasks ACTUALLY removed above, never the
            // full requested list (which can include ids a non-admin
            // caller wasn't authorized to delete and are still real rows).
            // Best-effort: a failure here is logged as a warning but never
            // turns the task deletion itself into a failure — the task is
            // already gone either way.
            const { error: notifErr } = await supabase.from('ops_notifications').delete().in('data->context->>taskId', deletableIds);
            if (notifErr) warnings.push(`orphaned notifications cleanup: ${notifErr.message}`);
          }
        }
      }
    }

    applied.goals = await upsertRows(supabase, 'ops_goals', (c.goals || []).filter(validGeneric), warnings);
    if (Array.isArray(c.messages) && c.messages.length) {
      const incomingMsgs = c.messages.filter(validGeneric);
      // Same "current vs incoming, same request" comparison as clients above —
      // a message id not already in ops_messages is a brand-new message, and
      // firing happens right here, not from any later scan.
      const { data: existingMsgRows } = await supabase.from('ops_messages').select('id').in('id', incomingMsgs.map(m => m.id));
      const existingIds = new Set((existingMsgRows || []).map(r => r.id));
      applied.messages = await upsertRows(supabase, 'ops_messages', incomingMsgs, warnings);
      const notifSettings = await getNotificationSettings(supabase);
      if (notifSettings.message) {
        for (const m of incomingMsgs) {
          if (!existingIds.has(m.id)) await fireMessageNotification(supabase, m, warnings, notices);
        }
      }
    }
    if (Array.isArray(c.feed) && c.feed.length) {
      applied.feed = await insertNewOnly(supabase, 'ops_feed', c.feed.filter(validGeneric), warnings);
    }

    // ── time off requests: team management for SUPER ADMIN/OWNER ONLY
    // (approve/deny included) — restriction project (see CLAUDE.md): a
    // manager-tier admin used to get the same unrestricted team-management
    // access here as super, which let a non-super admin approve/deny anyone
    // else's request via a crafted call even with the nav item hidden. A
    // manager-tier admin now falls through to the EXACT SAME branch a plain
    // member already uses below — own-request-only, matched by userName
    // (the field the app actually writes, see user.html's
    // submitTimeOffRequest() and index.html's submitAdminMyTimeOffRequest()),
    // status locked once decided. This is intentionally the identical code
    // path for both roles — a manager-tier admin has no more write
    // authority over their OWN request than a plain member does over
    // theirs. `userId` (2026-09-17) is always server-stamped from the
    // caller's own session at creation, never trusted from the client (the
    // client still only ever sends userName; there's no client-side change
    // needed for this) — this is what makes fireTimeOffNotification()'s
    // by-id requester resolution above actually work for an admin
    // submitter, who has no ops_users row for a name-string match to ever
    // find. ──
    if (Array.isArray(c.timeOffRequests) && c.timeOffRequests.length) {
      const incoming = c.timeOffRequests.filter(validGeneric);
      const ids = incoming.map(r => r.id);
      const { data: currentRows } = await supabase.from('ops_time_off_requests').select('id, data').in('id', ids);
      const byId = new Map((currentRows || []).map(r => [r.id, r.data]));
      const myNameLower = String(session.name || '').toLowerCase();
      const notifSettings = await getNotificationSettings(supabase);
      let n = 0;
      for (const inc of incoming) {
        const cur = byId.get(inc.id);
        if (tier === 'super') {
          // Fires exactly once, at the moment status actually transitions to a
          // decision — never on the initial pending-request creation, and
          // never re-fired if an admin re-saves the same already-decided
          // status. Computed off the raw `inc.status` rather than the
          // merged row below — status is always sent explicitly by the
          // real approve/deny UI (reviewTimeOff() in index.html, never
          // omitted), so this can't disagree with the merged row's own
          // status either way.
          const isNewDecision = cur && cur.status !== inc.status && (inc.status === 'approved' || inc.status === 'denied');
          // Generic clobber protection first (same rationale as users/
          // admins/commissions above — this raw upsert previously had NO
          // merge at all, so a stale client resave could blank an
          // out-of-band field it doesn't know about), THEN the server-
          // authoritative identity overrides on top of ITS output — per
          // this file's own established "field-specific guards run AFTER
          // preserveMissingFields, on its output, so their own overrides
          // still win" convention (see that function's own comment).
          let row = preserveMissingFields(inc, cur);
          row = {
            ...row,
            // userId is immutable once a row exists — always cur's stored
            // value verbatim (even if that's genuinely absent, e.g. a
            // legacy pre-2026-09-17 request that predates this field —
            // must NEVER be silently backfilled with the APPROVING admin's
            // own id, which would misattribute the request to whoever
            // happens to review it). Only defaults to the caller's own
            // session id when there's truly no existing row at all (supers
            // have no "My Time Off" submission UI today — every real new
            // row is created through the non-super branch below — but
            // this keeps the guarantee unconditional regardless of entry
            // path).
            userId: cur ? cur.userId : session.id,
            // reviewedBy/approvedBy are always server-stamped from the
            // real session identity on the actual decision transition,
            // never trusted from the client (index.html's reviewTimeOff()
            // used to hardcode reviewedBy to the literal string 'Admin',
            // and approvedBy was never set by anyone, anywhere) — an
            // unrelated resave (e.g. adding an admin note after the fact)
            // leaves both fields exactly as already stored.
            ...(isNewDecision ? { reviewedBy: session.name, approvedBy: session.id } : {}),
          };
          const { error } = await supabase.from('ops_time_off_requests').upsert({ id: inc.id, data: row }, { onConflict: 'id' });
          if (error) { warnings.push(`timeOffRequests(${inc.id}): ${error.message}`); continue; }
          n++;
          if (isNewDecision && notifSettings.timeOff) await fireTimeOffNotification(supabase, row, warnings, notices);
          continue;
        }
        if (!cur) {
          if (String(inc.userName || '').toLowerCase() !== myNameLower) {
            rejected.push({ table: 'timeOffRequests', id: inc.id, reason: 'members can only create their own request' });
            continue;
          }
          const row = { ...inc, userId: session.id, status: 'pending', approvedBy: null, reviewedAt: null };
          const { error } = await supabase.from('ops_time_off_requests').insert({ id: inc.id, data: row });
          if (error) { warnings.push(`timeOffRequests(${inc.id}): ${error.message}`); }
          else {
            n++;
            // Submission notify (2026-09-17) — always both super admins,
            // for every submitter (employee or admin), no manager routing.
            // See resolveTimeOffSubmittedRecipients()'s own comment.
            if (notifSettings.timeOff) await fireTimeOffSubmittedNotification(supabase, row, warnings);
          }
        } else {
          if (String(cur.userName || '').toLowerCase() !== myNameLower) {
            rejected.push({ table: 'timeOffRequests', id: inc.id, reason: "not this member's request" });
            continue;
          }
          const row = { ...inc, userId: cur.userId, status: cur.status, approvedBy: cur.approvedBy, reviewedAt: cur.reviewedAt }; // status/identity locked to admin
          const { error } = await supabase.from('ops_time_off_requests').update({ data: row }).eq('id', inc.id);
          if (error) warnings.push(`timeOffRequests(${inc.id}): ${error.message}`); else n++;
        }
      }
      applied.timeOffRequests = n;
    }

    // ── catalog suggestions: any role (including members) may propose a new
    // service or an edit to an existing one — identity/status are always
    // server-forced, never trusted from the body. Only admins may act on an
    // EXISTING suggestion (approve/reject/edit); a member touching one that
    // already exists is rejected outright, same "no silent partial merge"
    // rule as checkMemberClientWrite(). Approving a suggestion does not, by
    // itself, change the live catalog — the admin's browser sends the updated
    // serviceCatalog (via settings, above) in the same request that marks the
    // suggestion approved. ──
    if (Array.isArray(c.catalogSuggestions) && c.catalogSuggestions.length) {
      const incoming = c.catalogSuggestions.filter(validGeneric);
      const ids = incoming.map(r => r.id);
      const { data: currentRows } = await supabase.from('ops_catalog_suggestions').select('id, data').in('id', ids);
      const byId = new Map((currentRows || []).map(r => [r.id, r.data]));
      let n = 0;
      for (const inc of incoming) {
        const cur = byId.get(inc.id);
        if (!cur) {
          const row = {
            ...inc,
            status: 'pending',
            submittedBy: session.id,
            submittedByName: session.name,
            reviewedBy: null, reviewedByName: null, reviewedAt: null,
          };
          const { error } = await supabase.from('ops_catalog_suggestions').insert({ id: inc.id, data: row });
          if (error) warnings.push(`catalogSuggestions(${inc.id}): ${error.message}`); else n++;
          continue;
        }
        if (!isAdmin) {
          rejected.push({ table: 'catalogSuggestions', id: inc.id, reason: 'members cannot edit an existing suggestion — only submit new ones' });
          continue;
        }
        // Generic clobber protection before the reviewedBy/ByName/At
        // override — same rationale as the tables above: an admin
        // reviewing this suggestion from a stale local cache must not
        // silently blank submittedBy/name/bundle/freq just because they
        // happen to be missing from that admin's copy.
        const row = { ...preserveMissingFields(inc, cur), reviewedBy: session.id, reviewedByName: session.name, reviewedAt: new Date().toISOString() };
        const { error } = await supabase.from('ops_catalog_suggestions').update({ data: row }).eq('id', inc.id);
        if (error) warnings.push(`catalogSuggestions(${inc.id}): ${error.message}`); else n++;
      }
      applied.catalogSuggestions = n;
    }

    // ── sales funnel: gated on the caller's resolved Sales Funnel LEVEL
    // (viewer/editor/owner — see funnelLevelOf() above), NOT on admin/member
    // tier — a member like a sales/account manager can be granted this same
    // as an admin. Viewer is read-only: Editor+ may write prospect changes
    // (this includes "Archive," which is nothing more than a normal write
    // with archived:true — there is no separate delete/archive endpoint,
    // and no code path here ever removes a row). Anyone Editor+ has full
    // control over every entry (per Sarah — everyone shares one pipeline,
    // no per-row ownership restriction), but identity is always
    // server-forced: createdBy/createdByName/createdAt are stamped once on
    // insert and never overwritten again; updatedBy/updatedByName/
    // updatedAt refresh on every write. ──
    const funnelDir = await getDirectory(supabase);
    const funnelCallerOwnRow = session.role === 'admin'
      ? funnelDir.admins.find(a => a.id === session.id)
      : funnelDir.users.find(u => u.id === session.id);
    const callerFunnelLevel = tier === 'super' ? 'owner' : funnelLevelOf(funnelCallerOwnRow);

    if (Array.isArray(c.salesFunnel) && c.salesFunnel.length) {
      if (callerFunnelLevel !== 'editor' && callerFunnelLevel !== 'owner') {
        warnings.push(callerFunnelLevel === 'viewer'
          ? 'salesFunnel: dropped — viewer-level access is read-only'
          : 'salesFunnel: dropped — caller does not have Sales Funnel access');
      } else {
        const incoming = c.salesFunnel.filter(validGeneric);
        const ids = incoming.map(r => r.id);
        const { data: currentRows } = await supabase.from('ops_sales_funnel').select('id, data').in('id', ids);
        const byId = new Map((currentRows || []).map(r => [r.id, r.data]));
        const now = new Date().toISOString();
        let n = 0;
        for (const inc of incoming) {
          const cur = byId.get(inc.id);
          if (!cur) {
            const row = {
              ...inc,
              archived: false,
              createdBy: session.id, createdByName: session.name, createdAt: now,
              updatedBy: session.id, updatedByName: session.name, updatedAt: now,
            };
            const { error } = await supabase.from('ops_sales_funnel').insert({ id: inc.id, data: row });
            if (error) warnings.push(`salesFunnel(${inc.id}): ${error.message}`); else n++;
            continue;
          }
          const row = {
            ...cur, ...inc,
            createdBy: cur.createdBy, createdByName: cur.createdByName, createdAt: cur.createdAt,
            updatedBy: session.id, updatedByName: session.name, updatedAt: now,
          };
          const { error } = await supabase.from('ops_sales_funnel').update({ data: row }).eq('id', inc.id);
          if (error) warnings.push(`salesFunnel(${inc.id}): ${error.message}`); else n++;
        }
        applied.salesFunnel = n;
      }
    }

    // ── sales funnel grants: only Owner+ (tier 'super', or an explicit
    // funnelLevel of 'owner' — Sarah AND any Owner-level person, per spec)
    // may change someone ELSE's Sales Funnel level. Deliberately a separate
    // top-level key, not routed through changes.users/changes.admins —
    // those two tables are hard-gated to tier==='super' only (see the
    // ADMIN_TABLES/tier==='super' checks above), which would block a
    // non-super Owner-level grantee outright. This path touches ONLY the
    // salesFunnelLevel key on the target's row — nothing else about that
    // person's record can be changed through it. Refuses a target whose own
    // stored level is already super/owner (funnelLevelOf() would resolve
    // them to 'owner' regardless of what's written anyway) — the concrete
    // enforcement behind "an Owner can never remove or downgrade Sarah,"
    // extended to every other Super Admin/Owner-level account the same way
    // (Sarah herself is the PRIMARY_ADMIN_EMAIL sentinel, not a real
    // ops_admins row, so she never appears in the grantable list at all). ──
    if (Array.isArray(c.salesFunnelGrants) && c.salesFunnelGrants.length) {
      if (callerFunnelLevel !== 'owner') {
        warnings.push('salesFunnelGrants: dropped — only a Sales Funnel Owner (or Super Admin) can change access levels');
      } else {
        const VALID_FUNNEL_LEVELS = new Set(['viewer', 'editor', 'owner']);
        let n = 0;
        for (const grant of (c.salesFunnelGrants || [])) {
          if (!grant || !hasContent(grant.id) || (grant.kind !== 'user' && grant.kind !== 'admin')) continue;
          if (grant.level !== null && !VALID_FUNNEL_LEVELS.has(grant.level)) {
            warnings.push(`salesFunnelGrants(${grant.id}): invalid level`);
            continue;
          }
          const table = grant.kind === 'admin' ? 'ops_admins' : 'ops_users';
          const { data: currentRows } = await supabase.from(table).select('id, data').eq('id', grant.id);
          const cur = currentRows?.[0]?.data;
          if (!cur) { warnings.push(`salesFunnelGrants(${grant.id}): not found`); continue; }
          if (grant.kind === 'admin' && FUNNEL_SUPER_LEVELS.has(cur.level)) {
            warnings.push(`salesFunnelGrants(${grant.id}): dropped — cannot change access for a Super Admin/Owner-level account`);
            continue;
          }
          const { error } = await supabase.from(table).update({ data: { ...cur, salesFunnelLevel: grant.level } }).eq('id', grant.id);
          if (error) warnings.push(`salesFunnelGrants(${grant.id}): ${error.message}`);
          else n++;
        }
        applied.salesFunnelGrants = n;
      }
    }

    // ── commission-eligibility grants: Super Admin/Owner exclusive — no
    // owner-carve-out like salesFunnelGrants above, since Commissions
    // management itself is tier==='super' only (see CLAUDE.md's
    // Commissions Phase 1 investigation, Q3). Deliberately a separate
    // top-level key, not routed through changes.users/changes.admins —
    // mirrors salesFunnelGrants' own reasoning (a dedicated single-field
    // path can't accidentally widen if those two tables' own gate is ever
    // loosened later) even though today both paths land on the identical
    // tier==='super' check. Touches ONLY the earnsCommission key on the
    // target's row — nothing else about that person's record changes.
    // NOTE ON THE "member-write disallow list" INSTRUCTION (investigation
    // Q4): there is no such list to add earnsCommission to. ops_users/
    // ops_admins writes are gated entirely by canEditUsers(session)
    // (lib/opsSession.js), now defined as exactly tier==='super' — a
    // member/manager caller has NO write path into either table at all
    // (their only exception is the separate, top-level selfPasswordChange
    // key above), so earnsCommission is already unreachable by a
    // lower-tier write the same way salesFunnelLevel already is. Flagged
    // here rather than inventing a disallow-list mechanism that doesn't
    // exist anywhere else in this file.
    if (Array.isArray(c.commissionGrants) && c.commissionGrants.length) {
      if (tier !== 'super') {
        warnings.push('commissionGrants: dropped — Super Admin/Owner only');
      } else {
        let n = 0;
        for (const grant of (c.commissionGrants || [])) {
          if (!grant || !hasContent(grant.id) || (grant.kind !== 'user' && grant.kind !== 'admin')) continue;
          const table = grant.kind === 'admin' ? 'ops_admins' : 'ops_users';
          const { data: currentRows } = await supabase.from(table).select('id, data').eq('id', grant.id);
          const cur = currentRows?.[0]?.data;
          if (!cur) { warnings.push(`commissionGrants(${grant.id}): not found`); continue; }
          const { error } = await supabase.from(table).update({ data: { ...cur, earnsCommission: !!grant.earnsCommission } }).eq('id', grant.id);
          if (error) warnings.push(`commissionGrants(${grant.id}): ${error.message}`);
          else n++;
        }
        applied.commissionGrants = n;
      }
    }

    // ── notifications: every role may mark their OWN notifications read —
    // the only field this path ever changes. Never a whole-list overwrite:
    // each row is fetched and updated by its own id, and any row that isn't
    // addressed to the caller is rejected outright rather than silently
    // applied or dropped. ──
    if (Array.isArray(c.notifications) && c.notifications.length) {
      const incoming = c.notifications.filter(validGeneric);
      const { data: currentRows } = await supabase.from('ops_notifications').select('id, data').in('id', incoming.map(r => r.id));
      const byId = new Map((currentRows || []).map(r => [r.id, r.data]));
      let n = 0;
      for (const inc of incoming) {
        const cur = byId.get(inc.id);
        if (!cur) { rejected.push({ table: 'notifications', id: inc.id, reason: 'not found' }); continue; }
        if (cur.recipientId !== session.id) { rejected.push({ table: 'notifications', id: inc.id, reason: 'not addressed to this caller' }); continue; }
        const { error } = await supabase.from('ops_notifications').update({ data: { ...cur, read: !!inc.read } }).eq('id', inc.id);
        if (error) warnings.push(`notifications(${inc.id}): ${error.message}`); else n++;
      }
      applied.notifications = n;
    }

    // ── "My Tasks" view-reset timestamp ("N new assigned" fix, 2026-10-12)
    // — same self-scoped-key carve-out as tourFlags above, so it works
    // uniformly for the primary-admin sentinel too (no ops_users/ops_admins
    // row to attach a field to). Sent as an explicit boolean flag, not a
    // timestamp — the client has no business supplying the value; this is
    // exactly WHY the old wl_dt_seen_ids approach (unbounded, local-only,
    // only ever appended to by opening a task's own detail panel) produced
    // the reported "94 new of ~101" inflation: nothing server-side anchored
    // "new" to an actual moment the person looked at their list. This one
    // value, read back as viewerLastViewedTasksAt in api/ops-state.js (see
    // there), redefines "new" as "assigned after I last opened My Tasks" —
    // reusing #425/#450's existing settings-key write path, so it can't be
    // reverted by a pull the way a plain local flag could. ──
    if (c.markTasksViewed === true) {
      const key = 'lastViewedTasksAt_' + session.id;
      const now = new Date().toISOString();
      const { error } = await supabase.from('ops_settings').upsert({ key, data: now }, { onConflict: 'key' });
      if (error) warnings.push(`markTasksViewed: ${error.message}`); else applied.lastViewedTasksAt = now;
    }

    // Every failed cloud write already lives in `warnings` (per-row, never
    // thrown) — record them here too, once per request, so they surface to
    // an admin instead of only ever showing up in a response nobody reads.
    // notices[] deliberately never reaches logError — those are expected,
    // already-successful fallback outcomes (see where notices is declared
    // above), not failures. A normal event (e.g. a member with no
    // managerId submitting for review) must not look identical to a real
    // per-row write failure in the error log.
    if (warnings.length) {
      await logError({ endpoint: 'ops-sync', error: `${warnings.length} write warning(s)`, session, extra: { warnings, notices, rejected } });
    }
    return res.status(200).json({ ok: true, applied, warnings, notices, rejected, forceReload: assmaaStaleWriteDetected, clientVersions });
  } catch (err) {
    await logError({ endpoint: 'ops-sync', error: err, session, extra: { warnings, notices, rejected } });
    return res.status(500).json({ error: err.message || 'Sync failed', warnings, notices, rejected });
  }
}
