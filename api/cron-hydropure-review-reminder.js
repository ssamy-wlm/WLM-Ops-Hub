// Vercel Cron: a monthly nudge to Sarah Samy + Sherine Amin to email Hydro
// Pure requesting that month's review-requests list — this has been
// slipping because no one owns the follow-up. Sherine owns the task
// start-to-finish (she sends the actual client email herself); this
// reminder is nudge-only — the app never emails Hydro Pure (the client)
// directly, and never will as part of this feature.
//
// Auth: same CRON_SECRET Bearer-token pattern every other cron endpoint in
// this app already uses (see cron-overdue-check.js's own header comment).
//
// Revision (2026-12-02), supersedes the original 2026-12-01 design —
// recipients, date, and weekend handling all changed:
// - David Joslin REMOVED entirely (he asked to be off this — doesn't want
//   the email volume). Recipients are now Sarah Samy + Sherine Amin ONLY.
// - Date moved from the 1st to the 10th of the month.
// - New weekend adjustment: a 10th that falls on Saturday sends the day
//   BEFORE (the 9th); a 10th that falls on Sunday sends the day AFTER
//   (the 11th) — nearest weekday, never the original backlinks-reminder
//   cron's "always move forward" rule, since that one only ever has a
//   weekend-1st to deal with (nothing earlier in the same month to move
//   to), while the 10th has weekdays on both sides.
//
// Schedule: Vercel cron can't express "the 10th, weekend-shifted" directly,
// so this now runs DAILY (vercel.json: "0 12 * * *", 12:00 UTC, ~7-8am
// America/New_York depending on DST) and the handler itself computes,
// in REAL America/New_York local time (via lib/quietHours.js's
// localPartsInTz() — the same real-IANA-timezone-database technique
// api/cron-pto-report.js already established; CLAUDE.md's own DST-drift
// lesson is exactly why this isn't raw UTC date math), whether today is
// this month's correct send day — a fast no-op on every other day.
// computeSendDay(year, month) (exported for direct testing) is pure
// calendar arithmetic (which weekday a given YYYY-MM-10 falls on doesn't
// depend on timezone, only "what is today's real local date" does — same
// reasoning cron-backlinks-reminder.js's own scheduledReminderDay() already
// documents for its own, differently-shaped adjustment).
//
// Idempotency: one ops_settings row per NY-local calendar month
// (`hydroPureReminderSent:<YYYY-MM>`) — carried over unchanged from the
// original design, now load-bearing in a new way: with a DAILY schedule,
// this is what stops the reminder from sending more than once in the same
// month even though the handler runs every single day. A repeat
// invocation the same month (a platform retry, a redeploy, or simply
// "ran again tomorrow") finds the row and no-ops.
//
// Recipients, resolved by identity (CLAUDE.md rule #7 — never a hardcoded
// email where avoidable): Sherine Amin, via ops_users id 'sherine' first,
// an exact/unique name fallback second (same discipline as every other
// identity resolver in this codebase, e.g. api/ops-sync.js's
// getApprovedLeaveIdSet name-fallback) — an unresolved recipient is
// skipped with a logged warning, never fatal to the other one. Sarah Samy
// is NOT resolved via any roster lookup — she is the primary-admin
// sentinel (session id 'primary-admin'), confirmed throughout this
// codebase (api/ops-sync.js) to have no row in ops_admins at all; she is
// addressed via the same fixed SARAH_EMAIL constant
// api/cron-backlinks-reminder.js already uses for exactly this reason.
//
// David's removal also undoes the one-line lib/resendClient.js change the
// original design needed: DAVID_EMAIL_ALLOWED_TYPES no longer lists
// 'hydroPureReminder' — with David no longer a recipient at all, keeping
// that allowlist entry would be pure dead surface area against his own
// email-diet guard, not a safety net for anything live.
//
// Hydro Pure active-client gate (confirmed with the user, not assumed):
// the client is looked up by name (case-insensitive) in ops_clients; if
// found and its status is anything other than 'active', the whole
// reminder is skipped for the month (logged, not an error) — the nudge
// stops automatically if the account is ever deactivated. Fails OPEN
// (still sends, with a logged warning) if the client can't be found at
// all, is ambiguous (2+ matches, never guessed which is the real one), or
// the lookup itself errors — the gate's only job is to SUPPRESS a
// reminder for a confirmed-inactive client; it must never be able to
// silently stop a legitimate reminder because of an unrelated read
// problem.
//
// Role-aware portal link (PR #520, lib/portalLink.js): each recipient's
// email is built and sent SEPARATELY (one email per recipient), each with
// its own portalLinkForRole() call for that recipient's real role — Sarah
// (admin) gets `/admin`, Sherine (a member) gets `/user`.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { logError } from '../lib/errorLog.js';
import { sendResendEmail, buildEmailHtml } from '../lib/resendClient.js';
import { portalLinkForRole } from '../lib/portalLink.js';
import { localPartsInTz } from '../lib/quietHours.js';

const SARAH_EMAIL = 'ssamy@weblightmedia.com';
const HYDRO_PURE_CLIENT_NAME = 'Hydro Pure';
const TIMEZONE = 'America/New_York';

// Sherine is the only roster-resolved target now — David removed per the
// revision. Kept as a one-item list (not inlined) so resolveTarget()'s
// id-first/name-fallback/ambiguous-never-guessed shape stays identical to
// how it would need to work for any future additional recipient.
const TARGETS = [
  { label: 'Sherine Amin', id: 'sherine', name: 'sherine amin' },
];

function isActiveClient(c) { return c?.status === 'active'; }

function monthKeyOf(year, month) { return `${year}-${String(month).padStart(2, '0')}`; }

// Which day of the month this reminder should send on, given the NY-local
// calendar year/month — exported for direct testing. Pure calendar math:
// a calendar date's weekday doesn't depend on timezone (only "what is
// today's real local date" does, which is why the caller supplies
// NY-local year/month in the first place, via localPartsInTz()) — same
// reasoning cron-backlinks-reminder.js's own scheduledReminderDay()
// already documents. The 10th moves to the NEAREST weekday on either
// side: Saturday -> the 9th (Friday, earlier), Sunday -> the 11th
// (Monday, later) — unlike that other cron's "always forward" rule,
// which only ever needs to handle a weekend 1st (nothing earlier in the
// same month to move to).
export function computeSendDay(year, month) {
  const dow = new Date(Date.UTC(year, month - 1, 10)).getUTCDay(); // 0=Sun..6=Sat
  if (dow === 6) return 9;  // Saturday the 10th -> Friday the 9th
  if (dow === 0) return 11; // Sunday the 10th -> Monday the 11th
  return 10;
}

async function loadDirectory(supabase) {
  const [{ data: usersData, error: usersErr }, { data: adminsData, error: adminsErr }] = await Promise.all([
    supabase.from('ops_users').select('id, data'),
    supabase.from('ops_admins').select('id, data'),
  ]);
  if (usersErr) throw new Error(usersErr.message);
  if (adminsErr) throw new Error(adminsErr.message);
  return {
    users: (usersData || []).map(r => ({ id: r.id, kind: 'user', ...r.data })),
    admins: (adminsData || []).map(r => ({ id: r.id, kind: 'admin', ...r.data })),
  };
}

// Resolves one TARGETS entry against the live directory — id match first
// (in either table), falling back to an exact, case-insensitive, UNIQUE
// full-name match across both tables combined; an ambiguous name (2+
// matches) is never guessed at, same discipline as every other identity
// resolver in this codebase (e.g. api/ops-sync.js's getApprovedLeaveIdSet
// name-fallback). Returns {id, name, email, kind} or null.
export function resolveTarget(directory, target, warnings) {
  const all = [...directory.admins, ...directory.users];
  const byId = all.find(p => p.id === target.id);
  if (byId) return byId;

  const nameLower = target.name.toLowerCase();
  const byName = all.filter(p => (p.name || '').trim().toLowerCase() === nameLower);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    warnings.push(`hydroPureReminder: "${target.label}" name "${target.name}" matched ${byName.length} roster rows — ambiguous, skipped`);
    return null;
  }
  warnings.push(`hydroPureReminder: could not resolve recipient "${target.label}" (id "${target.id}" not found, name "${target.name}" not found)`);
  return null;
}

// Looks up Hydro Pure by name (case-insensitive exact match, no wildcard —
// `.ilike()` with no '%' is a plain case-insensitive equals). Returns
// {status: 'active'|'inactive'|'ambiguous'|'not_found'|'error', warning?}.
async function hydroPureGateStatus(supabase, warnings) {
  try {
    const { data, error } = await supabase
      .from('ops_clients')
      .select('id, data')
      .ilike('data->>name', HYDRO_PURE_CLIENT_NAME);
    if (error) {
      warnings.push(`hydroPureReminder: Hydro Pure client lookup failed (${error.message}) — sending anyway (fail-open)`);
      return 'error';
    }
    const rows = data || [];
    if (rows.length === 0) {
      warnings.push(`hydroPureReminder: no client named "${HYDRO_PURE_CLIENT_NAME}" found — sending anyway (fail-open, gate not verifiable)`);
      return 'not_found';
    }
    if (rows.length > 1) {
      warnings.push(`hydroPureReminder: ${rows.length} clients matched "${HYDRO_PURE_CLIENT_NAME}" — ambiguous, sending anyway (fail-open)`);
      return 'ambiguous';
    }
    return isActiveClient(rows[0].data) ? 'active' : 'inactive';
  } catch (err) {
    warnings.push(`hydroPureReminder: Hydro Pure client lookup threw (${err.message}) — sending anyway (fail-open)`);
    return 'error';
  }
}

const SUBJECT = 'Monthly reminder — email Hydro Pure for the review-requests list';
const BODY = "It's the 10th — time to email Hydro Pure for this month's review-requests list. Sherine owns this one start to finish; please send the request and see it through until the list is in. Flagging because it's slipped the past few months.";

async function sendReminderTo(person) {
  const html = buildEmailHtml({
    name: (person.name || '').split(' ')[0] || person.name,
    title: SUBJECT,
    body: BODY,
    link: portalLinkForRole(person.kind),
  });
  await sendResendEmail({ to: person.email, subject: SUBJECT, html, type: 'hydroPureReminder' });
}

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  const header = req.headers.authorization || '';
  if (!secret || header !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  let supabase;
  try { supabase = getSupabaseAdmin(); }
  catch (err) { await logError({ endpoint: 'cron-hydropure-review-reminder', error: err }); return res.status(500).json({ error: err.message }); }

  const ny = localPartsInTz(new Date(), TIMEZONE);
  const sendDay = computeSendDay(ny.year, ny.month);
  if (ny.day !== sendDay) {
    return res.status(200).json({ ok: true, acted: false, reason: `not the scheduled send day for ${monthKeyOf(ny.year, ny.month)} (day ${sendDay})` });
  }

  const monthKey = monthKeyOf(ny.year, ny.month);
  const settingsKey = `hydroPureReminderSent:${monthKey}`;
  const warnings = [];

  try {
    const { data: row, error: readErr } = await supabase.from('ops_settings').select('data').eq('key', settingsKey).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (row?.data) {
      return res.status(200).json({ ok: true, acted: false, reason: `already sent for ${monthKey}` });
    }

    const gate = await hydroPureGateStatus(supabase, warnings);
    if (gate === 'inactive') {
      const state = { sentAt: null, skipped: true, reason: 'Hydro Pure is not an active client', month: monthKey };
      const { error: writeErr } = await supabase.from('ops_settings').upsert({ key: settingsKey, data: state }, { onConflict: 'key' });
      if (writeErr) throw new Error(writeErr.message);
      return res.status(200).json({ ok: true, acted: false, reason: 'Hydro Pure is not an active client — reminder skipped', month: monthKey });
    }

    const directory = await loadDirectory(supabase);
    const sarah = { id: 'primary-admin', kind: 'admin', name: 'Sarah Samy', email: SARAH_EMAIL };
    const resolved = [sarah, ...TARGETS.map(t => resolveTarget(directory, t, warnings)).filter(Boolean)];

    const sentTo = [];
    for (const person of resolved) {
      if (!person.email) { warnings.push(`hydroPureReminder: resolved "${person.name}" (${person.id}) has no email on file — skipped`); continue; }
      try {
        await sendReminderTo(person);
        sentTo.push(person.email);
      } catch (err) {
        await logError({ endpoint: 'cron-hydropure-review-reminder', error: err, extra: { to: person.email } });
        warnings.push(`hydroPureReminder: send to ${person.email} failed (${err.message})`);
      }
    }

    const state = { sentAt: new Date().toISOString(), skipped: false, recipients: sentTo, warnings, month: monthKey, clientGate: gate };
    const { error: writeErr } = await supabase.from('ops_settings').upsert({ key: settingsKey, data: state }, { onConflict: 'key' });
    if (writeErr) throw new Error(writeErr.message);

    return res.status(200).json({ ok: true, acted: true, sent: sentTo, warnings, month: monthKey });
  } catch (err) {
    await logError({ endpoint: 'cron-hydropure-review-reminder', error: err });
    return res.status(500).json({ ok: false, error: err.message });
  }
}
