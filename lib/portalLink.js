// Role-aware "Open Ops Hub" portal link (2026-11-30) — every notification
// email's button used to be built from `process.env.APP_URL` directly (or a
// hardcoded fallback matching its production value), which in production is
// set to the EMPLOYEE portal's own URL
// (https://opshub.weblightmedia.com/user) — see lib/resendClient.js's old
// default and api/cron-overdue-check.js's old hardcoded fallback, both of
// which carried this same `/user` path regardless of who the email was
// actually going to. An admin recipient (David) clicking the button landed
// on the employee portal and couldn't use the hub.
//
// Fixed at the root, not by guessing at a different hardcoded string: strip
// whatever path `APP_URL` happens to carry (same technique
// api/cron-backlinks-reminder.js's own `siteRoot()` already established, for
// the same root cause, on its own unrelated confirm-link 404 — see that
// file's 2026-11-17 comment) and re-attach the path for the RECIPIENT's own
// role, never the env var's own configured path. This makes every portal
// link correct independent of what `APP_URL` is literally set to.
const PORTAL_PATH_BY_ROLE = {
  admin: '/admin',
  super: '/admin',
  manager: '/admin',
  member: '/user',
  user: '/user',
  client: '/client',
};

export function portalOrigin() {
  const raw = process.env.APP_URL || 'https://opshub.weblightmedia.com';
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'https://opshub.weblightmedia.com';
  }
}

// Falls back to the safe '/user' path for an unrecognized or missing role
// (never '/admin') — a role this helper doesn't recognize must never
// silently grant a link into the admin shell.
export function portalPathForRole(role) {
  return PORTAL_PATH_BY_ROLE[role] || '/user';
}

export function portalLinkForRole(role) {
  return portalOrigin() + portalPathForRole(role);
}
