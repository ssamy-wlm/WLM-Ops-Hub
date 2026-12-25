// Shared logic for the quarterly Done-task cleanup (2026-12-22), used by
// both the one-time manual dry-run/confirm endpoints and the recurring
// cron. Kept here, not duplicated, since both call it identically.
//
// Rule (per the ticket): delete only tasks with status 'Done' whose own
// date (completedAt, else createdAt, else dueDate — the first one present)
// falls before the start of the CURRENT quarter, in America/New_York. A
// task with none of the three dates is always kept (never guessed). A
// task that isn't 'Done' is never touched, regardless of its date.
import crypto from 'crypto';
import { getSupabaseAdmin } from './supabaseAdmin.js';
import { localPartsInTz } from './quietHours.js';

// Review-token signer for the manual dry-run -> confirm flow (rule #6:
// destructive operations need a token bound to the EXACT reviewed data,
// checked server-side). Its own small HMAC, not lib/opsSession.js's real
// login-session signer — same reasoning as lib/backlinksToken.js: this has
// nothing to do with being signed in, and a future change to session
// expiry must never silently change how long a review stays valid to
// confirm, or vice versa. Short-lived (1 hour) since this is reviewed and
// acted on in one sitting, not clicked from an email days later.
const REVIEW_TOKEN_MAX_AGE_MS = 60 * 60 * 1000;
function b64url(input) { return Buffer.from(input).toString('base64url'); }
export function signReviewToken(payload) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not configured on the server.');
  const body = JSON.stringify({ ...payload, iat: Date.now() });
  const sig = crypto.createHmac('sha256', secret).update(body).digest();
  return `${b64url(body)}.${b64url(sig)}`;
}
export function verifyReviewToken(token) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not configured on the server.');
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [bodyB64, sigB64] = token.split('.');
  let body, gotSig;
  try {
    body = Buffer.from(bodyB64, 'base64url').toString('utf8');
    gotSig = Buffer.from(sigB64, 'base64url');
  } catch { return null; }
  const expectedSig = crypto.createHmac('sha256', secret).update(body).digest();
  if (expectedSig.length !== gotSig.length || !crypto.timingSafeEqual(expectedSig, gotSig)) return null;
  let payload;
  try { payload = JSON.parse(body); } catch { return null; }
  if (!payload.iat || Date.now() - payload.iat > REVIEW_TOKEN_MAX_AGE_MS) return null;
  return payload; // { ids: [...], cutoff: ISOstring, iat }
}

export const TIMEZONE = 'America/New_York';
const PAGE_SIZE = 1000;

// Gates the recurring cron (2026-12-22): per the explicit instruction that
// "nothing may be deleted until I approve," the automatic quarterly run
// must not delete anything — not even a brand-new backlog it would
// otherwise be entitled to — until a human has actually gone through the
// manual dry-run -> typed-confirmation-phrase flow at least once. Written
// by api/quarterly-cleanup-confirm.js on its first real (non-zero) delete;
// checked by api/cron-quarterly-task-cleanup.js before it ever touches a
// row. One-way: once set, it stays set — this is a one-time "a human has
// used this feature for real" flag, not a per-quarter re-approval gate.
export const FIRST_RUN_APPROVED_SETTINGS_KEY = 'quarterlyTaskCleanupFirstRunApprovedAt';

// Paginates past PostgREST's 1,000-row cap (same technique api/ops-state.js
// already established for ops_tasks — see that file's own header comment
// for the production incident this avoids) — this table can realistically
// exceed 1,000 rows, so an unbounded .select() would silently miss some.
export async function fetchAllTasks(supabase) {
  const out = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase.from('ops_tasks').select('id, data').order('id').range(offset, offset + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return out;
}

// Which NY-local quarter a given year/1-based-month falls in, and that
// quarter's own start date (in NY-local calendar terms).
function quarterStartMonth(month) { return Math.floor((month - 1) / 3) * 3 + 1; }
export function quarterKey(year, month) { return `${year}-Q${Math.floor((month - 1) / 3) + 1}`; }

// The start of the quarter containing `now`, as a real Date at NY-local
// midnight that day — the cutoff: any resolved task date strictly before
// this is cleaned up (per the ticket, "dated before the start of the
// current quarter").
export function currentQuarterStart(now = new Date()) {
  const { year, month } = localPartsInTz(now, TIMEZONE);
  const startMonth = quarterStartMonth(month);
  // NY-local midnight on the 1st, expressed as a UTC instant: America/
  // New_York is always behind UTC, so UTC midnight on that same calendar
  // date is already past NY midnight — safe as a cutoff instant (a task
  // dated exactly on the cutoff day, however it's timestamped, still
  // correctly compares as "not before" this boundary).
  return { date: new Date(Date.UTC(year, startMonth - 1, 1)), key: quarterKey(year, startMonth), year, month: startMonth };
}

// The cutoff the RECURRING CRON actually deletes against (2026-12-25, per
// the owner's explicit revision): protect the current quarter AND the
// previous one, not just the current one — on Jan 1 this deletes only
// Done tasks dated before Oct 1, not before Jan 1. Steps currentQuarterStart
// back one quarter (3 months); keeps currentQuarterStart's own `key` (the
// CURRENT quarter) so the per-quarter idempotency settings row is still
// named by when the run happened, unchanged from before this revision.
// The manual dry-run/confirm tools are NOT affected — they still default
// to currentQuarterStart() (today, that's already Oct 1 2026) and accept
// an explicit ?cutoff= override, exactly as before.
export function cronCutoff(now = new Date()) {
  const cur = currentQuarterStart(now);
  let month = cur.month - 3;
  let year = cur.year;
  if (month < 1) { month += 12; year -= 1; }
  return { date: new Date(Date.UTC(year, month - 1, 1)), key: cur.key, year, month };
}

// Task date = completedAt, else createdAt, else dueDate — first one that
// parses to a valid date wins; a task with none (or none parseable) is
// never eligible (`null`, always kept).
export function taskCleanupDate(task) {
  for (const field of ['completedAt', 'createdAt', 'dueDate']) {
    const v = task?.[field];
    if (!v) continue;
    const d = new Date(v);
    if (!isNaN(d.getTime())) return d;
  }
  return null;
}

// True only for a task that is Done AND has a resolvable date strictly
// before `cutoff`. Never true for a non-Done task or a dateless one.
export function isEligibleForCleanup(task, cutoff) {
  if (task?.status !== 'Done') return false;
  const d = taskCleanupDate(task);
  if (!d) return false;
  return d.getTime() < cutoff.getTime();
}

export function filterEligible(rows, cutoff) {
  return rows.filter(r => isEligibleForCleanup(r.data, cutoff)).map(r => ({ id: r.id, ...r.data }));
}

const CSV_COLUMNS = ['id', 'subject', 'status', 'assigneeName', 'clientName', 'completedAt', 'createdAt', 'dueDate'];
function csvCell(v) { return `"${String(v == null ? '' : v).replace(/"/g, '""')}"`; }
export function buildCsv(tasks) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const t of tasks) lines.push(CSV_COLUMNS.map(c => csvCell(t[c])).join(','));
  return lines.join('\r\n');
}

// Live-loads every eligible task for `cutoff` (default: the current
// quarter's own start) — the one function both the manual dry-run/CSV
// endpoints and the cron call, so they can never disagree about what
// "eligible" means.
export async function loadEligibleTasks(cutoff) {
  const supabase = getSupabaseAdmin();
  const rows = await fetchAllTasks(supabase);
  return filterEligible(rows, cutoff);
}

// Hard-deletes exactly `ids`, after re-checking each one is STILL eligible
// right now (still Done, still dated before `cutoff`) — guards against a
// task being un-done or edited in the gap between review and confirm. Also
// writes an id-keyed tombstone to ops_deleted_task_ids for every row
// actually removed (reused by api/ops-sync.js's own task-write "!cur"
// branch, see that file's 2026-12-22 comment) so an old, still-open
// browser tab's stale dirty copy of one of these tasks can never silently
// re-create it, and cleans up any notification pointing at it (same
// best-effort pattern api/ops-sync.js's own task-delete path already
// uses). Shared by the manual confirm endpoint and the cron — the one
// place that actually deletes anything for this feature.
// A large quarterly backlog (600+ ids) could otherwise build one `.in()`
// query wide enough to be its own risk (payload size, a slow single query)
// — every step below (select, delete, tombstone, notification cleanup) is
// chunked at BATCH_SIZE ids per request instead of one call for the whole
// set.
const BATCH_SIZE = 100;
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export async function deleteEligibleTasksById(ids, cutoff, deletedBy) {
  const supabase = getSupabaseAdmin();
  if (!ids.length) return { deletedIds: [], skippedIds: [] };

  const rows = [];
  for (const batch of chunk(ids, BATCH_SIZE)) {
    const { data, error } = await supabase.from('ops_tasks').select('id, data').in('id', batch);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
  }
  const stillEligible = rows.filter(r => isEligibleForCleanup(r.data, cutoff));
  const skippedIds = ids.filter(id => !stillEligible.some(r => r.id === id));
  if (!stillEligible.length) return { deletedIds: [], skippedIds };
  const deletableIds = stillEligible.map(r => r.id);

  for (const batch of chunk(deletableIds, BATCH_SIZE)) {
    const { error } = await supabase.from('ops_tasks').delete().in('id', batch);
    if (error) throw new Error(error.message);
  }

  const tombRows = stillEligible.map(r => ({ delete_key: `id:${r.id}`, task_id: r.id, deleted_by: deletedBy }));
  for (const batch of chunk(tombRows, BATCH_SIZE)) {
    const { error } = await supabase.from('ops_deleted_task_ids').upsert(batch, { onConflict: 'delete_key', ignoreDuplicates: true });
    if (error) throw new Error(`delete succeeded but tombstoning failed: ${error.message}`);
  }

  for (const batch of chunk(deletableIds, BATCH_SIZE)) {
    await supabase.from('ops_notifications').delete().in('data->context->>taskId', batch);
  }

  return { deletedIds: deletableIds, skippedIds };
}
