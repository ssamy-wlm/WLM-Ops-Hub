// Shared Resend email sending + HTML template, used by both the on-demand
// assignment-email endpoint and the task-edit notification flusher.
import { getSupabaseAdmin } from './supabaseAdmin.js';
import { logError } from './errorLog.js';
import { portalLinkForRole } from './portalLink.js';
import { localPartsInTz } from './quietHours.js';
import { isUsHolidayDate } from './usHolidays.js';

// David email overhaul (2026-09-25) — David was getting every routine
// notification/reminder email this codebase sends (assignment, overdue/
// escalation, nags, daily digest, team-summaries, review routing,
// workAnniversary, etc.). He only needs the weekly team-completion report
// and the bi-monthly PTO report by email going forward (see
// api/cron-weekly-team-completion.js and api/cron-pto-report.js).
// Email-only — never touches an in-app ops_notifications row.
//
// 2026-11-25: 'timeOffSubmitted' REMOVED from the allowlist at the owner's
// (Sarah's) request — David no longer receives the per-request time-off
// SUBMISSION email (the "Time-off request submitted: <name>" notice). The
// only other recipient of that email is the primary admin (Sarah) herself,
// so she is now its sole email recipient. David's IN-APP bell notification
// for the same event is untouched (this suppression only ever gates the
// email half); and the decision-side 'timeOff' type was never on this list
// anyway.
//
// Centralized HERE (2026-09-28, moved from api/ops-sync.js), inside
// sendResendEmail() itself — the ONE low-level function every single
// Resend-sending code path in this codebase already goes through — after
// a real gap was found: api/cron-backup.js's off-site backup email sent
// directly via sendResendEmail() to every super/owner admin, David
// included, completely bypassing the check that only lived in
// insertNotifications()/api/send-assignment-email.js at the time. Living
// here instead means a FUTURE direct-send call site can't leak to David
// either, by construction — passing no `type` (and no
// `bypassDavidSuppression`) is the safe DEFAULT, not an opt-in a new
// caller could forget. api/ops-sync.js re-exports both names unchanged so
// its own existing importers (api/send-assignment-email.js,
// api/cron-weekly-team-completion.js, api/cron-pto-report.js) needed no
// import-path change.
export const DAVID_EMAIL = 'david@weblightmedia.com';
// 'backlinksReminder' added (2026-11-16) for the monthly backlinks-renewal
// reminder (api/cron-backlinks-reminder.js) — addressed to David BY DESIGN
// (he's the one who needs to act), so it must be exempt from this
// suppression list rather than silently swallowed the way every other
// non-allowlisted type already is for him.
// 'hydroPureReminder' (api/cron-hydropure-review-reminder.js) was briefly
// added here (2026-12-01) when that feature's original design named David
// Joslin as a recipient — then REMOVED again the next day (2026-12-02)
// once the ticket was revised to drop him entirely (he asked to be off
// this feature; its recipients are now Sarah Samy + Sherine Amin only).
// Deliberately not re-added: keeping an allowlist entry for a type David
// no longer receives at all would be dead surface area against his own
// email-diet guard, not a safety net for anything live.
// 'dailyTaskReminder' added (2026-12-24) — the morning "log your tasks"
// reminder now includes US-team admins (David by name), not just
// members; without this he'd be silently suppressed by this allowlist
// the moment he qualifies as a recipient.
const DAVID_EMAIL_ALLOWED_TYPES = new Set(['weeklyTeamCompletion', 'biMonthlyPtoReport', 'backlinksReminder', 'dailyTaskReminder']);
export function isEmailSuppressedForDavid(toEmail, type) {
  return String(toEmail || '').toLowerCase() === DAVID_EMAIL && !DAVID_EMAIL_ALLOWED_TYPES.has(type);
}

// Inactive-user email suppression (2026-10-15) — a deactivated employee
// still receiving Ops Hub emails (overdue nags, digests, assignment
// emails) wastes the monthly Resend quota on someone who no longer works
// here. One guard, here, at the same choke point as the David suppression
// above, so every Resend-sending path in this codebase is covered at once.
//
// isEmailSuppressedForInactiveUser() is a pure predicate over an already-
// loaded `Map<emailLower, {status, team}>` (same testable-pure-function
// shape as isEmailSuppressedForDavid()) — an address with no entry in the
// map (inbound replies, backup recipients, client/external addresses) or
// whose entry's status is anything other than literal 'inactive' is never
// suppressed; only a roster member whose OWN status is 'inactive' is.
//
// `team` was added to each map entry (2026-12-24) for
// isEmailSuppressedForUsHoliday() below, which needs the same roster
// read — the map's value changed from a bare status string to
// `{status, team}`; this function's own contract (what it suppresses) is
// unchanged.
export function isEmailSuppressedForInactiveUser(toEmail, rosterMap) {
  return rosterMap?.get(String(toEmail || '').toLowerCase())?.status === 'inactive';
}

// US-holiday email suppression (2026-12-24) — no notification email goes
// to anyone whose OWN roster `team` is literally 'US' on a US paid
// holiday (today in real America/New_York local time), per the owner's
// explicit instruction: "including assignments, digests, nags and
// reports." Enforced HERE, at the same one choke point as the David/
// inactive-user guards above, so a future direct-send call site can't
// leak either. In-app notifications (the ops_notifications row insert in
// insertNotifications()) are completely unaffected — this only ever gates
// the email half, exactly like every other suppression in this file.
// Egypt (or any non-'US' team, including an unset one) is never matched,
// so it's unaffected by construction.
//
// Uses the SAME holiday list api/cron-overdue-check.js's own suppression
// checks use (lib/usHolidays.js, moved there 2026-12-24 for exactly this
// reason — one shared list, not a second hand-copy that could drift).
// `now` is an optional, additive param (defaults to the real current
// time) purely so this is deterministically unit-testable without mocking
// the global Date constructor.
export function isEmailSuppressedForUsHoliday(toEmail, rosterMap, now = new Date()) {
  const entry = rosterMap?.get(String(toEmail || '').toLowerCase());
  if (!entry || entry.team !== 'US') return false;
  const ny = localPartsInTz(now, 'America/New_York');
  const dateStr = `${ny.year}-${String(ny.month).padStart(2, '0')}-${String(ny.day).padStart(2, '0')}`;
  return !!isUsHolidayDate(dateStr);
}

// getRosterMap() does the actual ops_users/ops_admins read behind both
// predicates above. "Once per invocation," per the ticket, is approximated
// with a short TTL cache rather than the explicit "reset at the top of
// the handler" scheme api/ops-sync.js's own _directoryCache/
// _notifSettingsCache use (see that file's own comment on the real bug
// that pattern caused when the reset was forgotten) — sendResendEmail()
// has no single handler entry point of its own to reset from, since it's
// called from many different api/*.js files, so a fixed reset call isn't
// available here. A short TTL instead amortizes the read across every
// send inside one cron/request loop (e.g. the daily task reminder or the
// overdue self-nag, which can call this dozens of times in one
// invocation) while still naturally expiring BETWEEN invocations — every
// cron in this codebase runs minutes to hours apart, far longer than the
// TTL, so a warm serverless instance can never serve meaningfully stale
// status data the way the directory-cache bug did.
const ROSTER_STATUS_CACHE_TTL_MS = 30000;
let _rosterStatusCache = null; // { loadedAt, map }

async function getRosterMap() {
  if (_rosterStatusCache && (Date.now() - _rosterStatusCache.loadedAt) < ROSTER_STATUS_CACHE_TTL_MS) {
    return _rosterStatusCache.map;
  }
  const map = new Map();
  try {
    const supabase = getSupabaseAdmin();
    const [{ data: userRows, error: uErr }, { data: adminRows, error: aErr }] = await Promise.all([
      supabase.from('ops_users').select('data'),
      supabase.from('ops_admins').select('data'),
    ]);
    if (uErr) throw uErr;
    if (aErr) throw aErr;
    // Matched on lowercased email, per the ticket — the only identifier a
    // `to` address can be compared against; an inactive/US-team person
    // with no email on file simply never matches, which is fine (nothing
    // could have been sent to them in the first place).
    [...(userRows || []), ...(adminRows || [])].forEach(r => {
      const email = String(r.data?.email || '').toLowerCase();
      if (email) map.set(email, { status: r.data?.status, team: r.data?.team });
    });
    _rosterStatusCache = { loadedAt: Date.now(), map };
  } catch (err) {
    // Fail OPEN. This is the single choke point every Resend-sending path
    // in the codebase goes through — a broken roster read must never
    // silently stop every outbound email in the entire app. An unreadable
    // roster this round just means nobody gets suppressed (same effective
    // outcome as "address matches no roster member" below), never that
    // sending itself breaks.
    await logError({ endpoint: 'sendResendEmail:rosterStatusCheck', error: err });
  }
  return map;
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// `buttons` (2026-11-17, backlinks-reminder email fix) — optional array of
// `{label, href, background?}`, additive and backward-compatible: every
// existing caller omits it and gets byte-identical output to before (the
// single default "Open Ops Hub" anchor driven by `link`). When provided,
// it replaces that single anchor with one real styled button-link per
// entry — for a reminder with more than one possible response (e.g. the
// backlinks-renewal "✅ I renewed it" / "❌ Not done yet" pair), so the
// actions are real branded buttons, not bare URL text pasted into the
// body.
export function buildEmailHtml({ name, title, body, link, buttons }) {
  const greeting = name ? `Hi ${escHtml(name)},` : 'Hi,';
  const safeBody = body ? escHtml(body) : '';
  const safeTitle = escHtml(title);
  // escHtml here (not URL-encoding) because this value lands inside an HTML
  // attribute (href="..."), so the injection risk is breaking out of the
  // quoted attribute with a literal " or < — not a URL-syntax concern.
  const actionsHtml = (buttons && buttons.length)
    ? buttons.map(b => `<a href="${escHtml(b.href)}" style="display:inline-block;margin:0 10px 10px 0;padding:11px 22px;background:${escHtml(b.background || '#2D6BB6')};color:#fff;border-radius:8px;text-decoration:none;font-weight:700;font-size:13px;">${escHtml(b.label)}</a>`).join('')
    : `<a href="${escHtml(link || portalLinkForRole())}" style="display:inline-block;padding:11px 22px;background:#2D6BB6;color:#fff;border-radius:8px;text-decoration:none;font-weight:700;font-size:13px;">Open Ops Hub</a>`;
  return `
  <div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:480px;margin:0 auto;padding:28px 24px;color:#1a1a1a;border:1px solid #eee;border-radius:12px;">
    <div style="font-size:13px;font-weight:800;letter-spacing:.08em;color:#2D6BB6;text-transform:uppercase;margin-bottom:18px;">WebLight Ops Hub</div>
    <p style="margin:0 0 6px;font-size:14px;color:#444;">${greeting}</p>
    <p style="margin:0 0 14px;font-size:17px;font-weight:800;color:#1a1a1a;">${safeTitle}</p>
    ${safeBody ? `<div style="margin:0 0 20px;font-size:14px;color:#555;line-height:1.6;white-space:pre-wrap;">${safeBody}</div>` : ''}
    <div>${actionsHtml}</div>
    <p style="margin-top:28px;font-size:11px;color:#aaa;">You're receiving this because you have work assigned in the WebLight Media Ops Hub.</p>
  </div>`;
}

// buildPlainEmailHtml (2026-09-28, "Email the Team" composer) — a
// deliberately minimal alternative to buildEmailHtml() above. That
// template's colored uppercase brand header + big blue CTA button reads
// as marketing/promotional to Gmail's classifier — fine for an automated
// system notification, but the ticket explicitly wants a manually-
// composed team-wide email to land in the Primary inbox, not Promotions,
// so this drops every stylistic signal that pushes that classification:
// no color block, no button (a plain-colored inline link instead), no
// branding line, no decorative border/radius. Body text is escaped then
// newline-to-<br> converted (not white-space:pre-wrap on a <div>, since a
// bare <br>-joined paragraph is closer to what a genuinely plain email
// client would render, reinforcing the same "not a marketing template"
// signal).
export function buildPlainEmailHtml({ body, link }) {
  const safeBody = escHtml(body || '').replace(/\n/g, '<br>');
  const safeLink = escHtml(link || portalLinkForRole());
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#222;">${safeBody}<br><br><a href="${safeLink}" style="color:#2D6BB6;">Open Ops Hub</a></div>`;
}

// attachments (2026-09-13, off-site backup email) — optional, additive only.
// Resend's real API field is `attachments: [{filename, content, type}]`,
// content a base64 string, type a MIME type — passed straight through
// unchanged when the caller provides it; omitted from the outgoing body
// entirely when it isn't, so every pre-existing caller (task/service/
// time-off/message notifications via insertNotifications(), the daily
// digests, inbound-email confirmation replies, send-assignment-email.js)
// sends the exact same request body as before this was added.

// Bounded retry-with-backoff on a 429 (2026-09-20) — added HERE, at the one
// shared low-level function every Resend-sending code path in this codebase
// already goes through, rather than in any single caller, so a burst
// hitting Resend's per-second rate limit is retried the same way regardless
// of which feature triggered it (assignment emails, the batched
// notification pipeline, daily digests, inbound-email confirmations, the
// off-site backup copy). A burst of assignment emails firing near-
// simultaneously (api/send-assignment-email.js, one request per recipient,
// with no cross-request coordination between concurrent serverless
// invocations) is the trigger that actually hit this in production — see
// that endpoint's own comment for the real, identified source
// (index.html's _checkServiceAlerts() looping over every assigned user +
// their manager for every newly-due service in one pass, each firing its
// own independent fetch()).
//
// Only ever retries a 429 specifically — any other failure (a genuinely
// invalid request, an auth error, a 5xx) still fails on the first attempt,
// exactly as before this change, since retrying those would just waste
// time without ever succeeding. Honors Resend's own `Retry-After` response
// header when present (the authoritative signal for how long to actually
// wait); falls back to a fixed exponential schedule (500ms, 1.5s, 3s) when
// it's absent — this codebase has no live access to Resend's dashboard to
// confirm the exact documented per-second limit (CLAUDE.md rule #11), so
// this deliberately doesn't hardcode a specific rate to pace against;
// honoring the server's own Retry-After is the more robust signal
// regardless of what that limit actually is. Capped at 3 attempts total
// (1 initial + 2 retries) and a combined worst-case wait well under a
// typical serverless function's execution timeout.
const RESEND_MAX_ATTEMPTS = 3;
const RESEND_RETRY_BACKOFF_MS = [500, 1500, 3000];

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function retryDelayMs(response, attemptIndex) {
  const retryAfterHeader = response?.headers?.get?.('retry-after');
  const retryAfterSeconds = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) return retryAfterSeconds * 1000;
  return RESEND_RETRY_BACKOFF_MS[attemptIndex] ?? RESEND_RETRY_BACKOFF_MS[RESEND_RETRY_BACKOFF_MS.length - 1];
}

// `type` — the notification/email "kind" (e.g. 'timeOffSubmitted',
// 'backup', 'assignment') — is what isEmailSuppressedForDavid() above
// checks against his 3-item allowlist; a caller with no real "type"
// concept (nothing here previously had one) should still pass a short,
// descriptive string for exactly this reason, not omit it, since omitting
// it is indistinguishable from "an unnamed/unknown type" and gets suppressed
// for David the same as any other non-allowlisted type — the safe
// default. `bypassDavidSuppression` is the explicit, reviewed escape
// hatch for the two classes of call that must NOT be suppressed even
// though they don't carry one of the 3 allowlisted types: (1) a caller
// that already ran this exact check itself upstream (insertNotifications()'s
// own per-row filter before ever batching into a single send;
// api/send-assignment-email.js's own recipientId-scoped pre-check) — this
// avoids a mismatched second check seeing a combined-batch email with no
// single `type` of its own and wrongly re-suppressing something the
// caller already vetted; (2) a genuinely deliberate exception —
// api/inbound-email.js's confirmation reply, a direct reply to whatever
// David HIMSELF just emailed in, not a passive notification reaching him.
// `from`/`replyTo` overrides (2026-09-28, "Email the Team" composer) —
// optional; every existing caller omits them and keeps the exact same
// env-driven defaults as before. Added for api/ops-sync.js's
// 'email-team-broadcast' action, which the ticket explicitly requires to
// send from `notifications@opshub.wlmsend.com` (a distinct, recognizable
// sender identity for a manually-composed team-wide email, vs. the
// generic default every automated notification already sends from) —
// still reply-to Sarah either way, same as the default.
// `headers` (2026-11-16, monthly backlinks-renewal reminder) — optional
// custom email headers (e.g. `X-Priority`/`Importance` for the urgent
// backlinks reminder), passed straight through to Resend's own `headers`
// request field unchanged; omitted entirely (same request body as before)
// when not provided, so every existing caller is unaffected.
// `bypassUsHolidaySuppression` (2026-12-24) — the explicit, reviewed
// escape hatch for the call sites the owner named as exempt from
// isEmailSuppressedForUsHoliday() below: api/cron-backup.js's off-site
// backup email (disaster-recovery safety net, not a routine
// notification — same reasoning David's own allowlist already carves
// this out for), api/send-welcome-email.js's two invitation emails
// (a brand-new account/credentials hand-off, not a passive notification),
// and api/inbound-email.js's sendConfirmation() reply (a direct reply to
// whatever the sender themselves just emailed in, not a passive
// notification reaching them — added 2026-12-24 after being flagged in
// this PR's own first version rather than silently left suppressed).
// Every other caller gets the suppression by default — the safe default,
// same philosophy as `bypassDavidSuppression` — so a future direct-send
// call site can't leak to a US-team recipient on a US holiday either,
// by construction.
// `now` (2026-12-24) — optional, additive, defaults to the real current
// time; passed through to isEmailSuppressedForUsHoliday() purely so this
// is deterministically unit-testable without mocking the global Date
// constructor.
export async function sendResendEmail({ to, subject, html, attachments, type, bypassDavidSuppression, bypassUsHolidaySuppression, from: fromOverride, replyTo: replyToOverride, headers, now = new Date() }) {
  if (!bypassDavidSuppression && isEmailSuppressedForDavid(to, type)) return { suppressed: true };
  const rosterMap = await getRosterMap();
  if (isEmailSuppressedForInactiveUser(to, rosterMap)) return { suppressed: true };
  if (!bypassUsHolidaySuppression && isEmailSuppressedForUsHoliday(to, rosterMap, now)) return { suppressed: true };
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY is not configured on the server.');
  const from = fromOverride || process.env.RESEND_FROM_EMAIL || 'WebLight Ops Hub <onboarding@resend.dev>';
  const replyTo = replyToOverride || process.env.RESEND_REPLY_TO || 'ssamy@weblightmedia.com';
  const body = { from, to: [to], reply_to: replyTo, subject, html };
  if (attachments && attachments.length) body.attachments = attachments;
  if (headers && Object.keys(headers).length) body.headers = headers;

  let lastData, lastStatus;
  for (let attempt = 0; attempt < RESEND_MAX_ATTEMPTS; attempt++) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.ok) return await r.json().catch(() => ({}));

    lastStatus = r.status;
    lastData = await r.json().catch(() => ({}));
    // Only a 429 (rate limit) is ever worth retrying — anything else is a
    // real failure that retrying can't fix, so it fails immediately on the
    // first attempt, same as before this change.
    if (r.status !== 429 || attempt === RESEND_MAX_ATTEMPTS - 1) break;
    await sleep(retryDelayMs(r, attempt));
  }
  throw new Error(lastData?.message || `Resend API error (${lastStatus})`);
}
