// Vercel Cron: a monthly nudge to the three people responsible for
// emailing Hydro Pure to request that month's review-requests list — this
// has been slipping because no one owns the follow-up, so the fix is a
// standing automatic reminder, not a process change.
//
// Auth: same CRON_SECRET Bearer-token pattern every other cron endpoint in
// this app already uses (see cron-overdue-check.js's own header comment).
//
// Schedule: unlike cron-backlinks-reminder.js's hourly-poll-plus-in-
// handler-gate pattern (needed there for its own 3-day repeat/escalation
// logic), this is a single, direct vercel.json cron entry
// ("0 12 1 * *" — 12:00 UTC on the 1st, ~7-8am America/New_York depending
// on DST) with no further in-handler time gating — there is nothing here
// that needs to run on any OTHER day of the month, so there is no
// utcHour/schedule lockstep risk to manage (CLAUDE.md's "Cron / utcHour
// lockstep" lesson doesn't apply: this handler has no extra hour/day gate
// of its own to drift out of sync with vercel.json).
//
// Idempotency: one ops_settings row per calendar month
// (`hydroPureReminderSent:<YYYY-MM>`, UTC month of the firing date — this
// cron only ever fires once a month by its own schedule, so there's no
// cross-month ambiguity to resolve the way the DST-sensitive crons have).
// A repeat invocation the same month (a platform retry, a redeploy) finds
// the row already present and no-ops, never sending a second round of
// reminders for the same month.
//
// Recipients (CLAUDE.md rule #7 — confirmed with the user rather than
// guessed): David Joslin, Sarah Samy (the primary-admin sentinel — see
// below), and Sherine Amin ("Shireen" in the original request, confirmed
// to mean Sherine Amin). Each is resolved by identity against the live
// roster (id first, an exact/unique name fallback second) so this stays
// correct if an address changes — never a hardcoded email. An
// unresolved target is skipped with a warning, never fatal to the other
// two (per the ticket's own instruction).
//
// Sarah is NOT resolved via a roster lookup — she is the primary-admin
// sentinel (session id 'primary-admin'), confirmed throughout this
// codebase (api/ops-sync.js) to have no row in ops_admins at all; she is
// addressed via the same fixed SARAH_EMAIL constant
// api/cron-backlinks-reminder.js already uses for exactly this reason.
//
// David Joslin IS the same person as lib/resendClient.js's DAVID_EMAIL
// (the CEO) — his real ops_admins row would otherwise be silently
// suppressed by the David-email allowlist (see that file's own
// 2026-09-25/09-28 history) unless this feature's own type
// ('hydroPureReminder') is added to DAVID_EMAIL_ALLOWED_TYPES, which it
// has been, in the same change as this file.
//
// Hydro Pure active-client gate (confirmed with the user, not assumed —
// the ticket's own "optional, confirm" suggestion): the client is looked
// up by name (case-insensitive) in ops_clients; if found and its status
// is anything other than 'active', the whole reminder is skipped for the
// month (logged, not an error) — the nudge stops automatically if the
// account is ever deactivated. Fails OPEN (still sends, with a logged
// warning) if the client can't be found at all, is ambiguous (2+ matches,
// never guessed which is the real one), or the lookup itself errors — the
// gate's only job is to SUPPRESS a reminder for a confirmed-inactive
// client; it must never be able to silently stop a legitimate reminder
// because of an unrelated read problem.
//
// Role-aware portal link (PR #520, lib/portalLink.js): each recipient's
// email is built and sent SEPARATELY (one email per recipient, per the
// ticket's own explicit choice), each with its own `portalLinkForRole()`
// call for that recipient's real role — an admin's button opens `/admin`,
// a member's opens `/user`.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { logError } from '../lib/errorLog.js';
import { sendResendEmail, buildEmailHtml } from '../lib/resendClient.js';
import { portalLinkForRole } from '../lib/portalLink.js';

const SARAH_EMAIL = 'ssamy@weblightmedia.com';
const HYDRO_PURE_CLIENT_NAME = 'Hydro Pure';

// Each target is resolved id-first, then by an exact/unique name match —
// never a hardcoded email (CLAUDE.md rule #7) — across BOTH ops_admins and
// ops_users, since either could in principle hold a given id/name; `kind`
// on a match is derived from which table it was actually found in, not
// assumed from this list.
const TARGETS = [
  { label: 'David Joslin', id: 'adm_david_joslin', name: 'david joslin' },
  { label: 'Sherine Amin', id: 'sherine', name: 'sherine amin' },
];

function isActiveClient(c) { return c?.status === 'active'; }

function monthKeyOf(year, month) { return `${year}-${String(month).padStart(2, '0')}`; }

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
const BODY = "It's the start of the month — please email Hydro Pure to request this month's review-requests list. This drives the review-request work and has been slipping, so let's get it out early.";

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

  const now = new Date();
  const monthKey = monthKeyOf(now.getUTCFullYear(), now.getUTCMonth() + 1);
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
