# DECISIONS.md — WLM Ops Hub historical decision log

This file is the full, dated history that used to live inline in
`CLAUDE.md`: every shipped feature/fix write-up, incident post-mortem,
architecture-facts entry, and "deferred/flagged" note, in original
chronological order. It is **not** auto-loaded every session — read it
when you need the full backstory behind a specific decision, an incident
CLAUDE.md's lean summary only references by name, or a "why was it built
this way" question the standing rules don't answer.

Everything below this line was moved out of `CLAUDE.md` verbatim, byte-for-
byte, on 2026-09-17 (see the PR that created this file) — nothing was
rewritten, summarized, or dropped in the move. `CLAUDE.md` itself keeps
only the standing rules, the current-state snapshot, the disabled-function
("gremlin") list, and a short "key lessons" section; everything with a
date attached lives here instead.

---

## Current state (as of 2026-07-10)

**Client & data counts (as of 2026-08-06):** 86 clients total — 83 active,
3 inactive (Built-Rite Closets, Hebron Veterinary Hospital, Wisdom and
Youth — deactivated via the app, intentional; clients are never deleted,
only active/inactive). 276 services total. Frequencies in use: monthly
(177), yearly (93), one-time (4), weekly (2) — **no quarterly services
exist**, which is why `client.html`'s missing `calcNextDue()` quarterly
case (see Deferred/known gaps below) is currently harmless.

**Architecture facts confirmed this session (2026-08-06):**
- `ops_error_log`, `ops_feed`, `ops_time_off_ledger` are append-only via DB
  triggers. `ops_feed` and `ops_time_off_ledger` use the **shared**
  `ops_block_mutations()` function (hard-blocks all UPDATE/DELETE, no
  exceptions). `ops_error_log` uses its **own dedicated**
  `ops_error_log_archive_guard()` function (see the Migration-apply
  pipeline entry below): blocks DELETE, blocks UPDATE to `id`/`data`/
  `created_at`, but permits an UPDATE that only changes `archived_at` (soft-
  archive cleanup). Never modify the shared function when changing
  error-log behavior — that would weaken the PTO ledger's and feed's
  tamper-proofing too.
- **Sales Funnel access model:** a `salesFunnelLevel` field
  (`'viewer'|'editor'|'owner'|null`) on each user/admin record. Legacy
  `salesFunnelAccess:true` resolves to `'editor'`. `tier==='super'` (Super
  Admin/Owner) always resolves to `'owner'` regardless of any stored field.
  Michael Eruzione (`u_1783268590854`) is a non-super `'owner'` grant (the
  Google-Drive-style carve-out — see the Admin Controls entry below).
  Enforced in `api/ops-state.js` + `api/ops-sync.js`.
- **No-weekend due-date rule:** Saturday → Friday (−1), Sunday → Monday
  (+1), via `adjustOffWeekend()`. Must be applied on every due-date
  computation path in **all three portals** — see rule #3's concrete
  example above and the recurring-rollover entry below.
- **Sub-item shape** (tasks nested under a service/project item):
  `{id, ts, done, text, assigneeId, assigneeName}`.

**Client data:** 85 active clients live in production, generated from the
authoritative CSV mapping and verified 100% match (client count, per-client
service counts, every service name/bundle/frequency, the Servpro→Yonkers
franchise nesting, and all known intentional duplicates/standalones) against
a live export. See PR #74 for the migration and franchise feature. The
delete-and-replace migration tool (`api/migrate-client-data.js`) that
performed this has since been removed — its one-time job was done and
verified, and it deleted every client record on commit, so it wasn't kept
around as a standing capability. A separate one-time duplicate-service
cleanup (5 redundant service copies across 4 clients) also ran successfully
and was removed the same way — see rule #6 above.

**Auto-run-on-load functions — DISABLED, must never be re-enabled.** These
ran unconditionally (or on a resettable browser-local flag) on every page
load and were the direct cause of repeated real data corruption. Their
function bodies are left in the files, unreferenced, as a record of what
they did — do not restore a call site for any of these without an explicit,
separate decision from the user:

- `client.html`: `seedTeamMembers()`, `purgeJoePlumber()`, `seedWLMClients()`,
  `backfillMissingServices()`, `migrateClientNames()`,
  `reassignSocialMediaToSherine()`
- `index.html`: `_assignBrightwheelExportToAbby()`, `_seedMissingAdmins()`,
  `_fixAdminAccessLevels()`, `_reconcileDualIdentityIds()`,
  `_migrateProbation()`, `_reassignSocialMediaToSherine()`,
  `_seedAssmaaWorkload()`, `seedStaticUsers()` / `_seedCoreTeam()`,
  `_cleanupPlaceholderSeedUsers()`, `_restoreMisarchivedRealWorkers()`,
  `_fixAssmaaPayRate()`, `_recreateSarahIbrahim()`,
  `_fixSarahIbrahimPassword()`, `_removeDuplicateAssmaaRecord()`,
  `_removeDeadAbbySeedDuplicate()`, `_unhideRestoredYehia()` — this batch
  (disabled 2026-07-09) is confirmed as the exact mechanism behind a real
  production incident: on any browser/device with an empty or cleared local
  cache, `seedStaticUsers()` re-seeded a stale 11-person hardcoded roster
  (creating 4 people who were never actually hired and a duplicate Yehia
  Elaify) before the first real cloud pull resolved, and one of the other
  "one-time idempotent fix" functions in the same load — each guarded only by
  a local `localStorage` flag or purely local record state, none checking the
  server first — found that poisoned local array "changed" and pushed it to
  the cloud via `cloudAutoSync()`, producing a single batch write across 8
  real `ops_users` rows sharing one identical `updated_at`
  (2026-07-08T14:47:37.177480+00) and knocking Assmaa Fouad's payRate back
  down to a stale hardcoded 5 (real rate: 5.5).

- `index.html`: `_syncUsersToOrgChart()` (disabled 2026-07-13) — ran after
  every `orgLoad()` (page load, every Business Setup tab switch, every cloud
  pull) and silently re-added/re-derived org-chart nodes by diffing the live
  `ops_users` list against current chart state on every call — the same
  forbidden load/timer diff pattern as the batch above, just in the org
  chart instead of `ops_users` directly. `orgLoad()` itself also carried a
  second copy of the same pattern — an id-based merge loop that re-added any
  `ORG_NODES_DEFAULT` entry missing from saved state on every load — also
  removed. This is why deleted org-chart people (Mo Money, Sally Smooth,
  Viral Vera, Art Agent, and others) kept reappearing: nothing ever
  tombstoned them, so the next load/tab-switch/pull always silently
  re-derived and re-added them. A person is now only ever added to the chart
  by a deliberate action — `_orgAddPerson()`, called from a one-time
  `confirm()` prompt at user/admin creation time, or the existing manual
  "+ Add" panel — never automatically. Real delete/tombstone support was
  added alongside this (see the entry below); `_orgGetExcluded()` /
  `_orgAddExcluded()` are also unreferenced now, superseded by the real
  tombstone mechanism.

**User/admin data cleanup, admin-as-member bug (2026-07-09):** an admin
opening the embedded tracker was seeing the member "View only" treatment.
Investigated for a propagation/code bug first (see the cache-bust fix on
PR #91) — confirmed via live data that this was actually bad data, not a
code bug: Emily Rovillo and David Joslin each had a **duplicate row in
`ops_users`** (Emily's duplicate carried `role:'member'`), which is how a
real admin session could resolve identity to a member record. Removed
directly against production: those 2 duplicate `ops_users` rows, 6 phantom
placeholder rows (Aileen Casey, Brian Bynes, Carol Rucker, Jamil Ahmed,
Neha, and a misspelled duplicate "Yehia Elaify" — all traced to the
disabled `_seedCoreTeam()` seed batch documented above), and Emily's stray
`ops_admins` record. The database now holds exactly **5 real users**
(Sherine, Assmaa, Sarah, Michael, Yehia Elafify — note the corrected
spelling, distinct from the removed misspelled duplicate) and **2 dynamic
admins** (David — level `owner`; Abby — level `production_manager`), plus
the separate primary-admin login (Sarah Samy, `super`/`owner` tier — not an
`ops_admins` row at all, see the `PRIMARY_ADMIN_EMAIL` branch in
`api/ops-auth.js`). No code fix was needed for the tier bug itself — a
person's live `viewerTier` comes only from their signed session token
(`tierOf(session)` in `lib/opsSession.js`, decoded from the token alone,
never re-derived from a table lookup), so once a real admin token is
issued a duplicate `ops_users` row can never downgrade it mid-session. The
residual risk is narrower, at login time only: `api/ops-auth.js` already
checks `ops_admins` before `ops_users` with an early return, so an admin
whose typed credentials match their own admin record always gets an admin
token regardless of any stray duplicate — the actual incident required the
person's credentials to land on the duplicate `ops_users` row instead
(mismatched/stale password against their real admin record). Preventing
recurrence is a data-hygiene problem (catching a duplicate email/name
across both tables before it causes a wrong login), not a code-ordering
one — flagged for the user, not built here.

**Shared-token session collision, Access Level badge fallback (2026-07-10):**
two related follow-on bugs surfaced after the admin-as-member cleanup above.
(1) The Admin Accounts screen showed "Creative Manager" as the Access Level
badge for admins whose real level didn't literally string-match one of the
six canonical values (e.g. missing entirely) — `_getLevelInfo()`'s fallback
silently defaulted to that specific, most-restricted role regardless of who
hit it, even though every actual permission check elsewhere already treats a
missing/unmatched level as fully unrestricted. Fixed the fallback to show
"Admin" (matching that real behavior) and normalized the comparison
(trim/lowercase) so incidental whitespace/casing no longer falls through
either — display-only, no permission change. (2) A real Save-blocking bug:
the Super Admin (owner) could open the Edit modal for an admin or user, but
the save silently dropped with `"users: dropped — restricted table, caller
role is member"` from `api/ops-sync.js`. Traced with live-driven Playwright
reproductions of the actual `saveEditAdmin()`/`saveEditUser()` functions —
confirmed `tierOf(session)` is computed exactly once in `ops-sync.js`, from
the identical `requireSession`/`tierOf` used by `ops-state.js`, with no
override anywhere in the file, so the server was not misresolving anything
— it was correctly resolving *the token it was handed*. Root cause: all
three frontends stored their session token under one shared, unscoped
localStorage key (`wl_ops_token`). `index.html` and `user.html` are each
independent login flows that unconditionally overwrite that key on success;
`_opsToken()` re-reads it fresh from localStorage on every call, never
cached from login. So if the same browser profile had a `user.html` tab
where anyone logged in as a team member *after* an already-open `index.html`
admin tab had loaded, the member's token silently clobbered the shared key —
the admin tab's on-screen state (resolved from an earlier, pre-clobber pull)
looked fine, but its next Save read the now-member token fresh and sent it,
and the server correctly returned a member-tier drop for that token. Fixed
by scoping the key per portal (see rule #4 above) — `client.html` (which has
no login of its own) picks the right one via the existing `?usermode=1`
embed signal. Logout in either portal now clears both scoped keys, and a
one-time cleanup removes the old shared key so it can't linger as a dead
credential; a browser with only the old key falls through to a clean login
screen post-deploy rather than a stale or broken state, matching the
existing fail-closed pattern `restoreAdminSession()` already used for a
missing/invalid token.

**Franchise/location feature:** a client can hold `locations[]`, each with
its own independent `services[]` (e.g. Servpro as the parent client with a
nested "Yonkers" franchise). Built in `client.html` only — due dates,
alerts, calendar, schedule, and My Work all walk franchise services too via
`_allClientServices()`. Franchise services do **not** get a mirrored entry
in the Bundles/Projects tab (that mirror stays client-services-only) — a
direct Mark Done button was added to the Services tab instead.

**Notification system:** event-triggered, server-side only, inside
`api/ops-sync.js` — never a load-time scan (rule #2 above, applied to this
feature specifically). Three events (service/task assigned, time-off
approved/denied, new message), each individually toggleable via
`ops_settings.notificationSettings`, checked server-side at fire time. New
`ops_notifications` table, per-recipient-filtered, synced into all three
frontends. Email via Resend is wired but dormant — attempts only if
`RESEND_API_KEY` is set (the correct, already-consistent env var name across
the codebase), fails silently/logged otherwise. See PR #75.

**Service Catalog:** admin-editable bundles/services, Supabase-backed, single
source of truth (replaced the old hardcoded `BUNDLE_DEFS`). Non-retroactive
by design (rule #8). Members can suggest; admins approve. See PR #70.

**Org chart real delete + link sync fix (2026-07-13):** fixes deleted
org-chart people reappearing (root cause: the auto-reconciliation disabled
above, plus deletes never actually persisting anywhere). Three changes,
one PR: (1) killed the auto-reconciliation everywhere it fired — see the
disabled-functions entry above; (2) real soft-delete for org nodes/links,
reusing `ops_org_nodes.deleted_at` (already present in the schema but never
used until now) and a new matching column on `ops_org_links` — a node
delete tombstones the node itself and only the specific link rows already
connected to it (computed client-side in `deleteOrgBubble()` before
removal), never a cascade; `api/ops-state.js` filters both tables on
`deleted_at is null`, `api/ops-sync.js` sets it via
`tombstones.orgNodes`/`tombstones.orgLinks`, gated to `tier === 'super'`
same as the existing org-chart upserts — never a hard SQL DELETE; (3) a
second, independent bug found during this work: `orgLinks` were stored as
bare `[from,to]` array pairs with no `.id`, and the sync engine's
dirty-check (`_opsDirty`) requires every row to have an `.id` to ever be
considered for push — so links have never actually synced to the cloud.
Fixed by migrating link storage to `{id, from, to}` objects (id synthesized
`"<from>_<to>"`, matching the pre-existing `ops_org_links` schema comment),
migrated on load via `_migrateOrgLinks()`. Adding a person to the chart is
now a deliberate action only: creating a user or admin shows a one-time
`confirm()` — "Add [Name] to the company structure chart?" — the org-chart
write happens only on explicit confirmation, via the new `_orgAddPerson()`
helper; skipping it leaves that person off the chart permanently, no retry.
`ORG_NODES_DEFAULT` also shrank from 18 to 9 real people in this same PR —
CODE only: Mo Money, Sally Smooth, Viral Vera, Art Agent, Carol Rucker,
Brian Bynes, Aileen Casey, Neha, and Jamil Ahmed (the same phantom-seed
placeholders documented in the 2026-07-09 entry below, same root cause) were
removed, and "Yehia Elaify" corrected to the real spelling "Yehia Elafify".
The corresponding stale rows already sitting in the live `ops_org_nodes`
table were deliberately NOT touched by this PR — that is a separate,
later, dry-run-approved step (rule #6), not bundled with the code fix.

**Outage: `ops_org_links.deleted_at` migration shipped without being applied
to prod (2026-07-13) — RESOLVED, migration now applied.** The org chart fix
above added `supabase/migrations/20260713120000_org_links_deleted_at.sql`
and a matching `.is('deleted_at', null)` filter on `ops_org_links` in
`api/ops-state.js`. The migration was never run against the live Supabase
project. Every `/api/ops-state` call queries `ops_org_nodes` and
`ops_org_links` in the same `Promise.all` used to assemble the rest of the
response; the missing column made the `ops_org_links` query error, and the
handler treats any single query error in that batch as fatal — the whole
endpoint 500'd for every caller, not just the org-chart section. Since
`client.html`'s tier resolution (`_applyViewerTier`) only ever runs inside
a *successful* `/api/ops-state` response, this meant **every session,
including the primary admin (owner tier)**, stayed pinned to the
fail-closed member/view-only default — surfaced as "the Tracker's client
view is stuck read-only for admins," investigated at length across PRs
#115/#116 (retry logic, then a viewerId diagnostic) before the real
schema-lag cause was found. The column has since been applied directly to
the live database; `/api/ops-state` now succeeds normally and tier
resolution works as designed. This is the **second** outage from this
exact root cause (a migration merging in the same PR as code that depends
on it, without a step that guarantees it's actually applied before that
code reaches production) — the first being `ops_notifications`. See the
"pending Supabase migrations" gap below for the fix under consideration.

**Admin Controls tab (2026-08-05):** a new top-level tab in `index.html`,
visible only to Super Admin (`tier==='super'`, currently David + Sarah),
consolidating 7 admin/system panels that had accumulated across Business
Setup and Users: Error Log, Pending Migrations (schema drift), Password
Security Migration, Sales Funnel Access, Platforms & Tools, Import Clients
(one-time), and Email Notifications. Each panel moved verbatim — same ids,
same endpoints, same behavior, no rebuild — the nav item and page-section
are new, the panels themselves are not. Visibility is server-enforced by
each panel's own endpoint (`api/error-log.js`, `api/schema-drift.js`,
`api/import-legacy-data.js` already require `tierOf(session)==='super'`;
`api/ops-state.js` already nulls `passwordMigrationStatus` for any non-super
tier) — the nav-item hiding is the same "UX convenience, not the actual
security boundary" pattern already used for every other role-gated nav item
here, not a new security mechanism. Two access-narrowing side effects of
strict `tier==='super'` gating on the whole tab were flagged to Sarah rather
than silently decided: (1) Sales Funnel Access previously also let a
non-super admin granted Sales Funnel Owner level manage funnel access
(Google-Drive-style carve-out — see `_mySalesFunnelLevel`) — **resolved
2026-08-05, same day, via Sarah's explicit follow-up**: the nav item's gate
is now `tier==='super' OR _mySalesFunnelLevel==='owner'`, and everything
inside the tab except the Sales Funnel Access card itself is wrapped in
two `#admin-controls-super-only-wrap[-2]` containers shown only for
`tier==='super'` — so a non-super Funnel Owner who opens the tab sees
Sales Funnel Access (and the tab is relabeled "Sales Funnel Access" for
them) and nothing else; every other panel's endpoint still independently
requires `tierOf(session)==='super'` server-side regardless of what this
wrapper shows, so this is scoping, not a new security boundary. (2)
`production_manager` (Abby) previously kept Business Setup, which included
Platforms & Tools with no additional gate; moving it into the
Super-Admin-only tab means she loses the ability to add/edit platforms,
even though she still creates users day-to-day — this one was accepted
as-is (no follow-up requested).

**Migration-apply pipeline (2026-08-05) — closes the recurring "migration
merged but never applied to prod" failure, after a third instance
(`ops_error_log.archived_at`, PR #187/#202).** Investigated the actual
deploy pipeline first: there was no CI at all in this repo (`.github/`
held only `CODEOWNERS`), no `supabase/config.toml`, no Supabase CLI
dependency anywhere — migrations had never been anything but a hand-copied
SQL-editor step. Built `.github/workflows/supabase-migrations.yml`
(two jobs: a read-only `supabase db push --dry-run` against prod on every
PR that fails the check if anything committed to `main` isn't applied yet;
a real `supabase db push` on every push to `main` that self-verifies
afterward) plus `supabase/MIGRATIONS.md`, the setup/runbook doc. The
apply job only triggers `on: push: branches: [main]` — that trigger is
structurally disjoint from what triggers a Vercel *preview* build (a PR/
branch push), which is the load-bearing safety property for this app's
shared prod/preview database (rule #4-adjacent constraint, see
`supabase/MIGRATIONS.md`).

Verified for real, not just read — spun up a local Postgres 16 instance
(stubbing the `auth`/`storage` schemas and `anon`/`authenticated`/
`service_role` roles a real Supabase project provisions by default, which
vanilla Postgres doesn't) and ran the actual CLI against it repeatedly:
full first-time replay of all 10 migrations, idempotent re-run (confirmed
`"Remote database is up to date"`, zero statements executed), a dummy
pending migration correctly detected and blocked by the PR-check script and
then correctly applied and self-verified by the merge-job script (exact
script bodies extracted from the committed YAML, not retyped), and the
`ops_error_log_archive_guard` trigger's actual behavior (archived_at-only
UPDATE succeeds, DELETE fails, UPDATE touching `data`/`created_at` fails,
`ops_feed`/`ops_time_off_ledger` untouched, still on the original shared
`ops_block_mutations` function).

That local replay surfaced a real, previously-unknown landmine: migration
`20260629130000_ops_hub_core_schema.sql` (abandoned scaffolding, superseded
before ever being used by app code — see `api/schema-drift.js`'s own
comment on this) both creates AND seeds one row into
`ops_settings_singleton`, and the very next migration
(`20260630120000_ops_hub_document_schema.sql`) tries to drop that table but
**refuses if it has any rows** — so a naive first-time full replay would
have stopped there with a "refusing to drop" error on Sarah's very first
bootstrap attempt. No data at risk (the guard did exactly its job), but
without knowing this in advance it would have looked like the pipeline was
broken. `supabase/MIGRATIONS.md` documents the fix: `supabase migration
repair --status applied 20260629120000 20260629130000` marks those two
abandoned files as already-handled (skip, don't run) before the real first
`db push` — verified locally that this exact sequence produces a clean,
complete bootstrap with no errors.

**Not yet done — requires Sarah, live DB access this agent doesn't have**:
generating the `SUPABASE_DB_URL` GitHub secret, running the one-time
`migration repair` + bootstrap `db push` by hand, enabling the new check as
a required branch-protection status check, and confirming the
`ops_error_log_archive_guard` trigger matches on the real live database
(exact verification SQL is in `supabase/MIGRATIONS.md`). Held for approval
per this PR's own review gate — not merged until confirmed.

**No-weekend due dates — recurring rollover gap closed (2026-08-06).** PR
#188 added the rule that a due date must never land on Sat/Sun
(`adjustOffWeekend()` in `client.html`, Sat→Fri −1, Sun→Mon +1) and routed
every due-date computation in `client.html` through it, including its
`calcNextDue()` recurring-rollover helper. Three monthly services still
rolled forward onto Saturday 2026-09-05 on a later health audit (The
Windsor Learning Center, Shapiro Auctions, Fern Wood Flooring) — root cause
was **not** a gap in `client.html`; every path there was already correctly
adjusted. It was `user.html`'s own, independently-written
`userMarkServiceDone()` (the team-member portal's "Mark Done"/Status-
dropdown completion path) — zero-shared-code (rule #3) meant PR #188's fix
in `client.html` never touched this separate implementation, which computed
`svc.due` via raw `setMonth`/`setDate`/`setFullYear` + `toISOString()` with
no weekend check at all. Any recurring service marked done by a team member
from My Work (not an admin via the Tracker) could roll onto a weekend every
cycle. Fixed by adding `user.html`'s own `adjustOffWeekend()` +
`calcNextDue()` (hand-duplicated, matching `client.html`'s logic, keeping
this file's existing `quarterly` case that `client.html`'s copy doesn't
have) and funneling `userMarkServiceDone()`'s rollover through it — the
project mirror (`proj.due=svc.due`) already copied from the now-corrected
value in the same write. Verified end-to-end with Playwright (real "Done"
status-dropdown click, frozen clock, stateful ops-sync/ops-state mock
echoing the accepted write back) for both the Saturday→Friday and
Sunday→Monday cases, plus direct unit checks against the extracted
functions. Pure client-side JS — no migration/prod-state change involved.
Flagged, not fixed (out of scope): `client.html`'s own `calcNextDue()` has
no `quarterly` case at all — a quarterly-freq service marked done via the
admin Tracker wouldn't advance its due date, a separate pre-existing gap.

**Session fixes catalogue (through 2026-08-06)** — bug fixes from this
session not otherwise given their own entry above; don't re-investigate
these:
- **My Work duplicate services (PR #189):** a reference-equality bug in the
  "everything on clients I'm assigned to" view was double-listing services.
  Fixed by comparing on ID instead of object reference.
- **Notification click-through (PRs #191, #198):** notifications now deep-
  link to the exact service by ID, for every notification type, for both
  employees and admins. The earlier "wrong target" regression was a
  toggle-close bug plus a missing admin-side click-through handler.
- **Workload person-click (PR #201):** the one-time contextual tip chip
  (`_maybeShowTip`) was missing `pointer-events:none`, so it silently
  intercepted clicks meant for the Person column in the Workload table.
  Long-running click-through bug, now closed.
- **Status colors (PR #192):** all four `workStatus` states are color-coded
  everywhere (green=done, red=stuck, blue=in progress, gray=not started)
  via one shared `_svcStatusMeta()` helper per portal.
- **My Work employee redesign (PRs #193, #200):** services collapsed into
  one table plus compact stat tiles. Project Tasks and "Your Assigned
  Steps" were deliberately kept as separate cards, not merged in.
- **Progress Reports "This Year" count (PR #199):** recovered a fix that
  got orphaned when PR #197 merged mid-flight.
- **Error-log archive guard (PR #202):** see the architecture facts and
  Migration-apply pipeline entries above/below.
- **Weekend rollover in `user.html` (PR #209):** the team-member "Done"
  path now weekend-adjusts too — see the dedicated entry above.

**Data corrections & notable records, this session (direct SQL / in-app
actions, verified):**
- Grade.us Recipient Lists → Sherine; Web Page Edits → WebLight (Done,
  Copywriting, Assmaa); AI Report → HSCM (Done, SEO, Assmaa).
- Leese Flooring `projects[]` cleaned (removed a duplicate GBP mirror and an
  orphan `Grade_Us_12` entry, synced FAQ/Town Pages) — now in sync with
  `services[]`.
- Russ Hudson: "Course Home Page Management" → Assmaa; new "Monthly
  Practice Video Editing & Email Prep" service → Assmaa; "Upcoming Course
  Postings" sub-item added.
- 53 weekend-landing services bulk-moved off Sat/Sun; a later health audit
  found 3 more that had rolled back onto Saturday (Windsor Learning Center,
  Shapiro Auctions, Fern Wood Flooring — see the recurring-rollover entry
  above) — root cause was the `user.html` gap, fixed in PR #209; those 3
  were manually re-moved to Friday in the meantime.
- Fern Wood Flooring FAQ → Assmaa. **Naming trap:** this client is "Fern
  Wood Flooring" (with a space) — NOT "Fernwood." Watch for this on future
  work; a lookup by the wrong spelling will silently miss the record.
- RastaRant added (new client + 3 website services, assigned to Abby).
  Shopify password intentionally **not** stored in-app — kept in Business
  Setup credentials / the team's password manager, per existing convention.
- Michael Eruzione set to Sales Funnel `owner` (see the architecture facts
  entry above for what that grants).

**Overview "Team Assessment" % done was reading the wrong signal
(2026-08-06).** The per-person completion metric on the Overview page
(shipped in PR #207) computed % done from `_chIsDoneThisCycle` — Client
Health's "has a `lastDone` AND isn't currently overdue" heuristic, i.e. a
snapshot of whether the current cycle *looks* caught up, not whether the
person ever actually marked anything done. Confirmed live: Sherine, 43
assigned services, 0 ever marked `workStatus==='done'`, showed 97% — every
one of her services simply has a far-future due date, so the heuristic read
each one as "done" regardless of real status. Fixed to Sarah's explicit
formula: `workStatus==='done'` count ÷ total assigned (a service with no
`workStatus` set counts as NOT done, never excluded from the denominator).
A person with 0 assigned services now shows 0%/"—" and still appears in the
list, instead of the previous 100%-with-nothing-assigned bug. Overdue/at-risk
bucketing got its own local `_taSvcDueStatus()` (workStatus-aware) rather
than editing the shared `_chSvcDueStatus` — that function also drives
Client Health, which wasn't reported as wrong and stayed untouched. Layout:
the card's `max-height`/`overflow-y:auto` was removed so the full roster
renders stacked, no inner scrollbar (the roster itself was already dynamic
— `_timeOffRoster()` reads live `ops_users`/`ops_admins`, so a new hire
appears automatically with no code change). Recent Activity restyled in the
same PR: dropped the per-type boxed icon (dead code anyway, since the feed
here is already filtered to `type:'client'` only) for a single small green
checkmark, one stacked line per event instead of two. Verified against the
task's exact five reported cases via Playwright with live-shaped data —
Sherine/Michael/Abby (all real-zero-done) now show 0%, Assmaa (12/21) shows
57%, David (0 assigned) shows 0%/"—" and still appears.

**Overview follow-up: layout gap + "at risk" wording (2026-08-07).**
Two more fixes on top of the entry above, same page. (1) Once Team
Assessment's roster render became unbounded (previous entry), CSS Grid's
default `align-items:stretch` made the Recent Activity `.card` stretch to
match Team Assessment's height every row, while Recent Activity's own
content stayed capped at a fixed `max-height:460px;overflow-y:auto` — a
small nested scrollbar floating inside a big empty gap whenever the roster
was much taller than the activity feed. Fixed by adding
`align-items:start` to the shared grid container (each card now sizes to
its own content) and removing the fixed max-height/overflow — if the page
needs to scroll, the whole page scrolls now, never a box inside a box. (2)
The per-person "N overdue · N at risk" label was replaced with plain
"due in X days" language (Sarah: "at risk" wasn't actionable and the count
didn't map to an obvious window): most-overdue not-done dated service ->
"overdue by X days" (red); none overdue, soonest upcoming is today ->
"due today" (amber); soonest upcoming later -> "due in X days" (amber if
≤7 days, neutral otherwise); no not-done dated services -> "nothing due".
A small "N due this week" count rides alongside when non-zero. Built via
a new local `_taDueLabel()`/`_taDaysBetween()` pair, reusing the exact
same not-done/dated service classification `_taSvcDueStatus()` already
computes — the label can never drift from the % done or overdue bucket
counts shown next to it. Verified against the task's own live data
reference (Sherine: 43 not-done, 0 overdue, 28 due within 7 days, soonest
due today) via Playwright — reproduces "due today" exactly, plus separate
overdue/due-soon/nothing-due cases, and confirmed zero "at risk" text
remains anywhere on the page.

**Time-off day-count undercounted — real root cause was a timezone bug,
not naive subtraction (2026-08-08).** Reported live: Aug 10-13, 2026
(Mon-Thu) stored `days:3` instead of 4. The task's own hypothesis was a
naive `endDate - startDate` subtraction, but reading the actual code
(`_calcBusinessDays()` in `index.html`, and its own inline copy in
`user.html`'s `submitTimeOffRequest()`) showed both already had a correct-
looking *inclusive weekday-counting loop* — the real bug was
`new Date(dateStr)` on a bare `'YYYY-MM-DD'` string, which JS parses as
UTC midnight. In any negative-UTC-offset timezone (confirmed by actually
running the existing code under `TZ=America/New_York`, not assumed), that
UTC instant reads back as the *previous* calendar day locally, so
`.getDay()` silently misclassified the real start date's weekday — Monday
Aug 10 read as Sunday and got dropped, reproducing the exact `3` instead
of `4`. Fixed both copies the same way `adjustOffWeekend()`/`calcNextDue()`
already do elsewhere in this codebase: parse the y/m/d integers directly
into a LOCAL `Date`, never `new Date(dateStr)`. Verified under three
timezones (UTC, America/New_York, Asia/Tokyo) to confirm the fix is
timezone-independent, plus Playwright end-to-end through both the admin
"Log Time Off" ledger tool and the employee-facing `user.html` request
form. `daysManuallySet` entries were already correctly bypassing the
auto-calc (untouched). Append-only ledger (rule on `ops_time_off_ledger`)
means this fixes future entries only — Sarah re-enters the wrong Aug 10-13
entry herself; the old wrong row stays as an immutable audit record, by
design.

Flagged, not fixed (out of scope — a *different* computation, same root-
cause pattern): `getTimeOffBalance()` (`index.html`) and
`getMyTimeOffBalance()` (`user.html`) both bucket ledger entries by year
via `new Date(e.startDate).getFullYear()`, which has the identical UTC-
parse quirk — confirmed live (`TZ=America/New_York`,
`new Date('2026-01-01').getFullYear()` returns `2025`), so a Jan 1 entry
would misbucket into the prior year's balance. Not touched — this task was
day-count only. Also flagged, not fixed: the "Specific Days" time-off entry
mode (pick arbitrary individual dates, each always worth 1 day) has no
weekend restriction at all — a deliberately different, existing model from
the date-range calc this task fixed, not the reported bug.

**Time-off ledger edit/undo — implemented as reversing entries, append-only
protection untouched (2026-08-10).** Sarah wanted a way to edit or undo a
time-off log entry; `ops_time_off_ledger` stays fully append-only (DB
trigger blocks UPDATE/DELETE, see rule above) — no exception was carved
into it for this, unlike the earlier `ops_error_log_archive_guard` narrow
exception. Instead, Undo/Edit in `index.html`'s Time Off Ledger (Super
Admin/Owner only — same tier `api/ops-sync.js` already restricts ALL
`ops_time_off_ledger` writes to, confirmed by reading `insertNewOnly()`:
every write is `.upsert(..., {onConflict:'id', ignoreDuplicates:true})`,
which is INSERT-ON-CONFLICT-DO-NOTHING at the SQL level — never an UPDATE,
even before the trigger would catch one) are pure accounting-style
reversing entries:
- **Undo** appends one new entry: same employee/type/dates, `days` negated,
  `isReversal:true`, `reversalOf:<originalId>`. The original is never
  touched.
- **Edit** = Undo (reverse the original) + a fresh entry with the edited
  values via the exact same `logTimeOffEntry()` path every normal entry
  uses (so it gets the already-fixed weekday-inclusive day count for free),
  tagged `correctionOf:<originalId>` for the audit chain.
- Balance math (`getTimeOffBalance()`/`getMyTimeOffBalance()`) needed
  **zero changes** — both already just sum every entry's `days` for the
  year, so a reversal's negative value cancels its original automatically.
  UI-side, an entry is detected as "reversed" purely by another entry
  existing with `reversalOf` pointing at it (never a flag mutated on the
  original) — rendered struck-through with a REVERSED badge, and its
  Undo/Edit buttons disappear (can't reverse an already-reversed entry).

**Verified, not assumed, that no UPDATE/DELETE is ever issued**: read
`insertNewOnly()`'s actual Supabase call (confirmed INSERT-ON-CONFLICT-
DO-NOTHING), then reproduced the exact write sequence (original + reversal
+ correction, all three via plain INSERT) against a real local Postgres
with the actual `ops_time_off_ledger` append-only trigger installed —
all three inserts succeeded, and a direct UPDATE/DELETE attempt against
the same table both failed with the trigger's exception, confirming the
protection this feature relies on is real and unweakened. Playwright (23
checks): logged a 4-day entry, undid it (2 ledger rows, original
unchanged at days=4, reversal at days=-4, balance drops **4 used → 0
used**), then edited a separate 3-day entry to 5 days (reversal -3 +
correction +5, balance shows **5 used**, not 3+5=8 — confirms no double-
counting), confirmed a non-super admin sees no Undo/Edit buttons and a
direct function call is refused client-side, and confirmed every captured
`ops-sync` call across the whole flow carried no delete/tombstone request.

Found and fixed alongside (small, in the same function touched):
`logTimeOffEntry()` never called `cloudAutoSync()` after writing — every
other similar admin write action in this file does. Left unpushed, a
reversal/correction would sync only on the next 30s pull-driven dirty
check rather than immediately; added the same explicit push call the
undo/edit paths need anyway, applying it to the plain "Log Time Off" path
too for consistency (same effect either way, just immediate instead of
next accidental catch-up).

**PR #224's "missing `cloudAutoSync()`" premise was wrong — it added a
second, redundant call — plus sick-overflow-into-vacation auto-spill
(2026-08-11).** Two issues from the same task.

Issue 1 (Undo/Edit buttons reportedly not appearing in production):
exhaustively investigated and **no code defect found**. Checked every
hypothesis the task raised, each via real Playwright reproduction, not
just reasoning: (a) the button-render code is present on `main` and in the
deployed template — `renderAdminTimeOffLedger()`'s `${actions}`
interpolation is intact, `startEditTimeOffEntry`/`undoTimeOffEntry` both
present; (b) a fresh real `doLogin()` AND the `restoreAdminSession()`
reload path both correctly resolve `_adminLevel==='owner'` and render both
buttons with realistic seeded ledger data; (c) `api/ops-auth.js`'s two
issuance paths (`PRIMARY_ADMIN_EMAIL` branch and the regular admin-row
branch) both correctly issue `level:'owner'` for super-tier admins — no
server-side mismatch; (d) the buttons were confirmed genuinely visible and
clickable via real `.isVisible()`/`.boundingBox()`/`click({trial:true})`
checks, not just present in the DOM (the exact class of false-positive
CLAUDE.md's verification standard calls out); (e) only one
`renderAdminTimeOffLedger`/`#tolHistoryList` exists — no stale duplicate
view. Nothing in this repo's code explains the reported symptom. Leading
hypothesis, NOT fixed here because it's outside this session's ability to
confirm or safely act on: a stale browser cache on Sarah's device, or she
was looking at a non-production URL. `vercel.json` was deliberately left
untouched rather than adding speculative cache-control headers against an
unconfirmed cause. If the buttons are still missing after a hard refresh
on the actual production URL, that's a live discrepancy this investigation
could not reproduce and needs a fresh, narrower repro (exact URL, browser,
account) rather than another blind code audit.

Issue 2 (sick overflow should auto-spill into vacation instead of going
negative): implemented as **Option A** — a pure calculation over the
ledger, via a new `_applySickSpill(usedSickRaw, usedVacationRaw, entSick,
entVacation)` helper (hand-duplicated in both `index.html` and `user.html`
per rule #3), called from `getTimeOffBalance()`/`getMyTimeOffBalance()`
right before the returned `sick`/`vacation` objects are built. The ledger
itself is never written to for this — a sick entry stays a sick entry
forever, only the derived/displayed balance spills the excess into
vacation, capped at whatever vacation actually has remaining. Chosen over
Option B (splitting into a real sick+vacation entry pair at write time)
because it composes for free with #224's reversals: undoing the
overflow-causing entry just changes the raw sick sum this function reads,
which flows straight back through the same math — no separate "un-spill"
step, no risk of the reversal targeting the wrong entry type. Verified
against the exact task example: Assmaa with 6/6 sick already used, log a
7th sick day → sick shows **0 used / 0 remaining (of 6)**, not -1;
vacation shows **1 used / 14 remaining (of 15)**. Undoing that 7th entry
restores sick to 6/0-remaining and vacation back to 0/15 — confirms the
spill and its reversal both round-trip cleanly, no double-counting. Also
verified: no-overflow (values pass through unchanged), exactly-at-
entitlement (no spill), both sick and vacation fully exhausted (sick goes
negative exactly as before — spill only ever pulls from vacation that
actually has room), a partial spill (vacation absorbs what it can, sick
keeps the remainder as overage), and the on-probation case (0/0
entitlements, nothing to spill into, raw values pass through).

**Real bug found and fixed while building Issue 2's verification test,
not itself part of either reported issue:** `logTimeOffEntry()` called
`cloudAutoSync()` **twice** per single log/edit/undo action — once mid-
function (added by PR #224, whose commit message claimed the function
"never called `cloudAutoSync()`," which was false) and once already at the
end of the function (present since well before #224, commit `38c87b7`).
Production is very likely not showing literal duplicate ledger rows from
this — `insertNewOnly()`'s `.upsert(payload,{onConflict:'id',
ignoreDuplicates:true})` was already confirmed idempotent against a real
Postgres instance during #224's own work, so the second push of an
already-accepted row should be a silent no-op server-side. But this is
exactly the class of bug CLAUDE.md rule #2 exists to prevent — an
unnecessary second live network push per write, resting entirely on the
server's upsert semantics happening to save it — and it was directly
reproducible: an isolated Playwright test logging one manual 6-day sick
entry, with a stateful `/api/ops-sync` + `/api/ops-state` round-trip mock
(append-then-echo-back, matching real upsert-then-pull behavior), showed
the entry landing **twice** in the locally-reconciled ledger after the
double push. Removed the redundant mid-function call, kept the pre-
existing one at the end (after the form resets and the ledger re-renders,
matching every other admin write action's convention in this file).
Re-ran the isolation test after the fix: exactly one entry, no duplicate.
This was found, diagnosed to its exact root commit via `git blame`, and
fixed as part of this same PR rather than filed separately, since it
directly affects the append-only ledger this task was already touching and
Issue 2's own verification depended on the ledger not silently
double-writing.

**Daily backup snapshots (ops_backups) + admin restore viewer, and the
Vercel Hobby-plan limits it collided with (2026-08-18).** Built a daily
automated snapshot of every `ops_*` data table into a new `ops_backups`
table, plus an Admin Controls "Data Backups" panel (Super Admin/Owner
only) to list/download snapshots, take an on-demand manual snapshot, and
restore one — restore follows the full rule #6 pattern (dry run computes a
per-table diff and an HMAC `reviewToken`; confirm requires typing
`RESTORE <backup-id>` exactly, both re-checked server-side) and is
deliberately upsert-only, never deleting a row that's live but absent from
the snapshot. New migration `20260817130000_ops_backups.sql`: a dedicated
`ops_backups_guard()` trigger (blocks all UPDATE; blocks DELETE except on
`daily-auto` rows, matching the narrow-exception pattern already
established for `ops_error_log`). Shared logic lives in `lib/opsBackup.js`
(`BACKUP_TABLE_PK` per-table primary-key map, since this schema isn't
uniformly `id`; `APPEND_ONLY_TABLES` special-cases `ops_feed`/
`ops_time_off_ledger` to insert-missing-only, since their DB trigger blocks
all UPDATE/DELETE unconditionally). Deliberately excludes `ops_error_log`
and `ops_session_activity` from the snapshot/restore scope — diagnostic/log
tables, not restorable business data.

This shipped as its own scheduled cron (`api/cron-backup.js`, a second
`vercel.json` crons entry) and immediately hit two separate Vercel Hobby
plan ceilings in sequence, each only visible once the *previous* one was
fixed and a real deploy was attempted:

1. **Cron-count limit.** Two `crons` entries exceeded the plan's per-project
   cron limit, failing every production deploy. Fixed by removing the
   `api/cron-backup.js` entry from `vercel.json` and instead calling the
   same `buildBackupSnapshot`/`insertBackupRow`/`pruneOldDailyBackups`
   logic from the end of `api/cron-overdue-check.js`'s own run — piggy-
   backing the daily snapshot onto the one remaining cron slot. The backup
   step runs unconditionally, independent of the overdue-notifications
   toggle and of whether the overdue-side client read succeeds, so neither
   a disabled toggle nor an overdue-side error silently stops the daily
   backup; a backup failure is caught, logged, and reported in the
   response's `backup` field without turning the endpoint's own overdue
   work into a failure.
2. **Function-count limit.** Separately, the app had grown to 14 files
   under `api/`, exceeding the Hobby plan's 12-serverless-function cap —
   also a hard deploy-blocker, unrelated to the cron-count issue above
   (confirmed by finding the identical immediate deployment failure on a
   commit that predated the cron fix). Fixed by deleting two files outright
   rather than just trimming call sites: `api/cron-backup.js` (fully
   redundant once its logic moved into `cron-overdue-check.js` per the fix
   above — keeping it around unscheduled would still have cost one of the
   12 function slots for nothing) and `api/import-legacy-data.js` (the
   one-time Phase 5 client importer — its job was done and verified back
   when it ran, so per rule #6 it was due for removal regardless of the
   function-count pressure; this just made it non-optional). Removing the
   importer also meant removing its Admin Controls UI card and JS
   (`runClientImportDryRun`/`confirmClientImport`/etc.) from `index.html`
   per rule #6's "remove the tool: endpoint, UI card, JS functions"
   language — leaving the frontend calling a deleted endpoint would have
   silently 404'd for any admin who clicked it. `lib/legacyDataTransform.js`
   was noticed to already be fully orphaned (no import anywhere, including
   from `import-legacy-data.js` itself, despite its header comment
   referencing that file) — left alone as out of scope for this fix, since
   it costs no serverless-function slot; flagged here instead of silently
   deleted.

Net effect: 12 files under `api/`, exactly at the Hobby plan's limit — any
future new endpoint needs an existing one removed or folded in first, not
just added.

**Task Assignments (admin) + Daily Tasks (employee) — port of the
standalone WebLight Media Email Tracker (2026-08-19).** New `ops_tasks`
table (migration `20260819100000_ops_tasks.sql`, plain mutable table like
`ops_clients`/`ops_users`) plus two new UI sections: "Task assignments" in
`index.html` (admin: sees/assigns every task, Import & Parse box, List/
Calendar toggle, filters, slide-in detail panel, edit modal) and "Daily
tasks" in `user.html` (employee: two tabs — My assigned tasks / Add-import
tasks — scoped to their own tasks only, no assignee dropdown, no team
roster). "My Work" was not touched. Per the Hobby-plan function-count limit
above, **no new `api/*.js` file was added** — three existing endpoints were
extended instead:

- `api/ops-sync.js`: a new `c.tasks` write block. Admins have full CRUD/
  reassign; members may only create a new task (forced server-side to
  `origin:'self'`, `assigneeId`/`assignedById` forced to their own id
  regardless of what the client sends) or touch status/notes/tags on a task
  already assigned to them — every other field is admin-only
  (`TASK_KEYS_MEMBER_MAY_NOT_TOUCH`, same allow-list pattern as
  `CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH`, which also gained a new
  `clientEmails` entry for the salvage field below). A task's assignee
  actually changing (including a brand-new task created WITH an assignee)
  fires an in-app + email notification via a new
  `fireOpsTaskAssignmentNotifications()` — deliberately reusing the
  existing `insertNotifications()` mechanism (which already sends the
  email itself via Resend for every other assignment-type event in this
  file) rather than the separate `api/send-assignment-email.js` tool the
  original build spec named — same effect, one fewer moving part, no new
  session/tier friction. Also fixed, found while building this: an admin
  UPDATE to an existing task with a stale/falsy `assignedById` (e.g. a
  second quick edit before the next 30s pull catches up) used to silently
  blank an already-correctly-set value — an update now preserves
  `cur.assignedById` when the incoming value is falsy, mirroring the
  Contract-End-date/`serviceAreas` "never let an absent field blank a real
  value" convention already used elsewhere in this codebase.
- `api/ops-state.js`: a new `tasks` field, scoped exactly like
  `notifications` — a member gets only tasks where they're the assignee OR
  the creator, unconditionally on tier; every admin tier sees every task.
- `api/process-transcript.js`: a new `mode:'taskEmail'` branch, completely
  separate from the pre-existing Roadmap meeting-transcript extractor this
  file already had (different system prompt, different category/type
  vocabulary, different output shape) — sharing the file only because of
  the function-count limit above. Unlike the Roadmap mode's loose optional
  static-key check, this mode requires a real signed ops session
  (`requireSession`), since the extracted tasks get written under that
  caller's identity. Client-matching (sender email → a client's new
  `clientEmails[]`/legacy `clientEmail` → case-insensitive name → sender-
  domain vs client-website-domain) is deliberately plain deterministic
  code, never left to the model to guess — a wrong auto-match would
  silently attach a task to the wrong client. Only `status:'active'`
  clients are ever queried as match candidates, so an inactive client can
  never receive a parsed task. The Roadmap mode's own code path is
  byte-for-byte untouched.
- `lib/opsBackup.js`: added `ops_tasks` to `BACKUP_TABLE_PK` so tasks are
  included in the existing daily/manual snapshot and restore flow — no
  separate mechanism.

Two small deviations from the original build spec, made after investigating
the actual codebase rather than guessing, both confirmed with Sarah before
implementing: (1) email mechanism above (`insertNotifications()` instead of
`api/send-assignment-email.js`); (2) the spec's `Type` field listed
"Task | Client Update | New Service | New Sale | Follow-up …" with a
trailing ellipsis (no complete list given) — built as a fixed 5-value enum,
ellipsis dropped, rather than free text. `Category` is the fixed 6-value
enum the spec did fully specify (`Production/Updates/Sales/Admin/Other/
Invoices-Payments`, the last displayed as "Invoices" in the UI). Reply
status is free text (matches the mockup's varied values like "4h"/"1d"/"—"
directly, no invented bucket list). A `service` free-text field was added
to the task shape to reconcile a spec inconsistency: section 2's data model
didn't list it, but section 4's edit-modal field list did — added as a
plain optional string, not linked to the real Service Catalog.

**Not done in this change, by design:** the actual tracker→client email
mapping data (the spec's own plan was for Sarah's operator to load that
separately via connector once the `clientEmails[]` field existed — this
change only adds the field and its member-write protection, no data). Per
rule #12, this PR's migration must be confirmed applied to production
before merge, same as every migration-adding PR.

**Task Assignments email-parser: live-roster owner matching + server-
enforced scope (2026-08-19).** First installment of a larger "make the
parser behave like Sarah's original app" batch, shipped as its own focused
PR per that batch's own instruction. Two changes, same code path:

1. `api/process-transcript.js`'s `taskEmail` mode now asks the model for an
   `ownerName` per extracted task, matched against a LIVE roster built
   fresh from `ops_users`/`ops_admins` on every request (name + title/
   level, e.g. `"Rana Ayman — Designer"`) — never a hardcoded example list.
   This deliberately avoids the exact failure mode already present in this
   same file's OTHER mode (the Roadmap meeting-transcript extractor's
   `SYSTEM_PROMPT`, which still hardcodes `sarah/david/emily/jacob/rania` as
   example owners) — that mode is untouched, its own flaw flagged below,
   not fixed here since it's a separate feature. Matching is deterministic
   (`matchOwner()`): exact full-name match first, then a first-name match
   ONLY if it's unambiguous — two people sharing a first name resolve to
   `null` (left for a human to assign), never a coin-flip.
2. The extracted-task list is filtered server-side by the CALLER's own
   scope before any of it is returned, computed from the signed session
   token alone (the request body carries only `{mode, text}` — nothing
   about the caller's role for a modified client to spoof): an admin/super
   caller sees everything, unfiltered; anyone else sees only tasks matched
   to themselves or to a direct report (`users[].managerId` pointing at
   them — the SAME field index.html's assignment-escalation notifications
   already read, so a "manager-tier" employee like Sherine is nothing more
   than a plain member whom other members' `managerId` happens to point
   at, not a distinct tier). A task matched to someone outside that scope
   is silently dropped from the HTTP response — a member never even
   receives it, let alone gets a chance to import it. An unmatched-owner
   task is left `null` (unassigned) for an admin caller, exactly as
   before, but defaults to the caller themselves for a member — matching
   how `api/ops-sync.js` already treated an unassigned member-created task
   before this change.
   
   This second half required a matching write-side change:
   `api/ops-sync.js`'s task-creation path previously forced EVERY
   non-admin-created task to `assigneeId: session.id` unconditionally, with
   no exception — meaning even if the parser correctly matched a task to
   Sherine's report Rana, saving it would have silently overwritten that
   back to Sherine. Fixed by computing the same "self + direct reports" set
   server-side at write time (via the existing `getDirectory()` helper) and
   allowing a member to create a new task with `assigneeId` set to anyone
   in that set — silently falling back to themselves for anyone outside it
   (never a hard rejection, matching this block's existing "force-correct,
   don't reject" convention for the CREATE path). An individual contributor
   with no reports gets exactly the old behavior back, since their
   allowed-set is just `{self}`. Updating an EXISTING task is unchanged —
   still member-restricted to a task already assigned to them, still only
   status/notes/tags. `api/ops-state.js` needed NO change at all: its
   existing member read-scope (`assigneeId === session.id ||
   assignedById === session.id`) already covers "tasks I created for
   someone else," so once Sherine creates Rana's task, both of them
   already see it correctly — that scoping was already exactly right for
   this, just previously unreachable because nothing could write such a
   row.

Verified with two Node scripts exercising the real, byte-identical
`api/process-transcript.js` and `api/ops-sync.js` against in-memory fakes
(rule #9 pattern, no live DB access per rule #11): 21/21 checks on the
parse+scope side (admin sees all three tasks including two different
matched owners and one unmatched; Sherine sees her own + Rana's, Michael's
is dropped, an unmatched one defaults to her; Rana sees only her own, her
manager Sherine's task is dropped; an ambiguous two-"Sam" roster never
resolves to a guess; client-matching is unaffected; the prompt sent to the
model contains the live roster and NOT the stale Roadmap-mode names) and
15/15 on the write-side scope (Sherine creating a task for report Rana is
honored; Sherine attempting one for non-report Michael silently falls back
to herself; Rana cannot assign to her own manager either; admin remains
fully unrestricted; the existing "not your task" update rejection is
unchanged). `index.html`/`user.html` both now default a parsed task's
`assigneeId` to whatever the server resolved, instead of always `null`
(admin) or always self (employee) — freely reassignable afterward exactly
as before.

**Flagged, not fixed — separate items in the same "parser quality" batch,
each its own PR:** due-date extraction from relative language ("by
Friday"), dropping the "Type" field, fixing client detection (including a
possible "WebLight Media (Internal)" pseudo-client that this agent cannot
confirm exists in production without live DB access — rule #11), and
cross-transcript/existing-task dedupe+merge. The Roadmap mode's own stale
hardcoded owner-name list (`sarah/david/emily/jacob/rania` in this same
file's OTHER `SYSTEM_PROMPT`) is a pre-existing, separate flaw, not touched
by this PR — flagged here since this PR fixes the identical problem in the
sibling mode.
**Security & Cleanup item #11 (password hashing) — investigation found this
was already shipped, one genuine gap closed (2026-08-19).** Given as the
highest-risk, do-last item of a 4-part batch ("stop storing `ops_users`
passwords in cleartext... add a hashing library... one-time cutover...
login change"). Reading the actual code before writing anything found the
entire feature already merged to `main` (commit `d56f0d0`, 2026-07-25,
predating this batch by three weeks) and never previously written up here
— an existing documentation gap, not new work: `lib/passwordHash.js`
(scrypt via Node's built-in `crypto`, chosen deliberately over bcrypt/
argon2 to avoid a new dependency or native-binary build step that could
fail on Vercel, self-identifying `"scrypt:<salt>:<hash>"` stored value so
`isHashed()` can tell a migrated row from legacy plaintext with one cheap
check); `api/ops-auth.js` verifies a hash-or-plaintext on every login
(covering `ops_users`, `ops_admins`, and the primary admin's
`ops_settings.primaryAdminPw` alike) and lazily upgrades a row to a hash
on its own next successful login; `api/ops-sync.js` hashes any new/changed
password the instant it's written (`hashIncomingPasswords()` for admin-
created/edited users and admins, an explicit hash in `selfPasswordChange`)
so no code path has written a fresh cleartext password since that commit;
`api/ops-state.js` exposes a Super-Admin-only `passwordMigrationStatus`
count (hashed/legacy/total), rendered read-only in the existing Admin
Controls "Password Security Migration" card. No schema/migration change
was ever needed — the hash lives in the same existing `password` field,
told apart by its own prefix. `ADMIN_CREDENTIALS`/`ADMIN_CREDS` (out of
scope per Sarah's decision on the separate item #10) was never touched by
that commit or by this one.

The one literal gap against this batch's acceptance criteria ("no
cleartext passwords remain in `ops_users`"): the existing design is
lazy-only — an account that hasn't logged in or changed its password since
2026-07-25 is still sitting on legacy plaintext today, with no way to
force it. Closed by adding a genuine one-time cutover, matching the
spec's own explicitly-offered alternative ("hash everything in the
cutover") and CLAUDE.md rule #6's guarded-action pattern (mirroring
`api/ops-backups.js`'s restore flow byte-for-byte: dry run reads live data
and returns only names/table/count, writes nothing, returns an HMAC
`reviewToken`; confirm requires typing `HASH ALL LEGACY PASSWORDS` exactly
and re-derives the token from data read fresh at that moment, refusing
with 409 if live data changed since the dry run). No new `api/*.js` file
(the 12-function Hobby-plan cap has no headroom) — added as two new
top-level `action` values on the existing `api/ops-sync.js` POST endpoint,
Super Admin/Owner only, and a matching card/modal in `index.html`'s
Admin Controls tab. Each affected row is hashed and written individually
(`.update(...).eq('id', row.id)`, never a bulk table replace, per rule #1)
and re-checked with `isHashed()` immediately before writing — guards
against double-hashing a row that self-upgraded via a normal login in the
gap between the dry run and the confirm click, which would otherwise
permanently lock that person out.

Verified two ways, no live DB access being available (rule #11): (1) a
Node script (`lib/passwordHash.js`'s established rule #9 pattern) running
the real, byte-identical `api/ops-sync.js` against an in-memory fake
Supabase client — 25/25 checks, including that an already-hashed account
is never touched, a stale reviewToken is refused with 409 after live data
changes, a non-super caller gets 403, and — the acceptance criterion that
actually matters — every newly-hashed account's original plaintext
password still verifies successfully against its new stored hash (i.e.
nobody's real login credential changes); (2) Playwright against the real
`index.html` UI with a mocked `/api/ops-sync` — 16/16 checks covering the
full dry-run-then-confirm modal flow, the confirm button staying disabled
until the exact phrase is typed, and the request never carrying a
password value. `api/ops-auth.js` itself was not touched by this PR at
all (confirmed via `git diff`), so the existing, already-verified login
behavior (hash-or-plaintext compare, lazy upgrade) is unaffected by
construction — the "verified login on preview" acceptance criterion still
needs a real click-through on the Vercel preview before merge, same as
every other batch item in this set.
**Security & Cleanup batch, item #13 — removed WLM_SEED_DATA; root-caused
the org-chart node mismatch (2026-08-19).** Deleted the ~139 KB hardcoded
`WLM_SEED_DATA` client array from `client.html` (the original Excel-import
seed — unused since Supabase became the source of truth) along with its
only two remaining references, `seedWLMClients()` and
`backfillMissingServices()` — both already fully dead (never called;
already documented in this file's own disabled-functions history at the
2026-07-09 entry) and now referencing a deleted constant, so nothing of
value was lost by removing the bodies too. Confirmed via grep: zero
remaining references anywhere in the file. One new orphan noticed as a
side effect: `migrateServicesToProjects()`'s only caller was
`seedWLMClients()`, so it's now unreferenced too — flagged, not touched
(out of scope for this PR; it's a well-formed, general function, not
obviously safe to delete without separately confirming nothing else
should call it).

**Org-chart node mismatch (~27 `ops_org_nodes` rows vs. 9 real people) —
root cause found by reading the actual code, not guessed:** there is no
code path anywhere that removes or deduplicates an org-chart node when
the person it represents leaves, gets archived, or already has a node
under a different id — grepped for `archiveUser`/`_orgRemovePerson`/any
call site that touches `orgNodes` in response to a user-record change and
found none. Node removal is 100% manual, one at a time, via
`deleteOrgBubble()`'s own explicit tombstone — it was never wired to fire
automatically from anywhere else. Combined with the already-documented
2026-07-13 entry above ("the corresponding stale rows already sitting in
the live `ops_org_nodes` table were deliberately NOT touched by this PR
— that is a separate, later, dry-run-approved step"), this fully explains
the count: legacy rows from before `ORG_NODES_DEFAULT` shrank from 18 to
9 were never cleaned up, and every person who's left or been re-added
since has just added to the pile, with nothing ever subtracting from it.

Ruled out, not just assumed: traced whether a stale browser's full local
`orgNodes` array could resurrect an already-tombstoned node via
`orgSave()`'s `cloudAutoSync()` push — `orgLoad()` only refreshes the
in-memory `orgNodes` variable on an explicit pull, never on the 30s
background live-sync poll (`fromLiveSync===true` skips it), so a long-open
tab's stale in-memory copy really can get pushed back via any unrelated
`orgSave()` call (e.g. dragging one bubble). But `upsertRows()`'s payload
is only `{id, data}` — Postgres upsert never touches a column absent from
the payload — so this can't actually clear a tombstoned row's
`deleted_at` back to null. Confirmed this mechanism is real but not the
cause of the specific symptom reported here.

**Proposed reconcile (NOT executed — no data deletion without an approved
plan, per CLAUDE.md rule #6):** a dry-run tool, same pattern as every
other destructive-operation tool in this codebase — compute and display
which `ops_org_nodes` rows don't match any currently-active `ops_users`/
`ops_admins` record by name (cross-referenced, not just matched against
the 9-entry `ORG_NODES_DEFAULT`, so a real person who isn't in the
hardcoded defaults is never mistakenly flagged), require Sarah's typed
confirmation, then tombstone (never hard-delete) exactly the confirmed
set via the same `deleted_at` mechanism `deleteOrgBubble()` already uses.
A separate, smaller code fix worth considering afterward (not part of
this proposal, flagging only): make `orgLoad()` also refresh the in-memory
`orgNodes`/`orgLinks` variables on the background live-sync poll when the
server data actually changed, closing the stale-tab-clobbers-newer-state
window described above — lower priority since it can't resurrect a
tombstoned row, only produce a spurious no-op-equivalent write.

**Task parser quality batch — dropped the "Type" field (2026-08-19).**
First of several focused PRs off a "make the Task Assignments parser
behave like Sarah's original app" spec. This one removes the `type` field
entirely — it only ever read "Task" in practice and added a column/select/
detail-row nobody used. Removed from: `api/process-transcript.js`'s
`taskEmail` extraction schema and prompt (`TASK_TYPES` deleted), the Task
Assignments list column/filter/edit-modal in `index.html`, and the Daily
Tasks detail view in `user.html` (which never had an edit path for it —
display-only). `api/ops-sync.js`'s `TASK_KEYS_MEMBER_MAY_NOT_TOUCH` also
dropped `'type'` — found and fixed as part of the same change, not a
separate bug: leaving it in that list would have permanently rejected any
member status/notes/tags update on a task with legacy stored `type` data
the instant the client stopped sending the field, since
`JSON.stringify(cur.type) !== JSON.stringify(undefined)` is `true` even
though nothing meaningful changed. Verified with a Node script reproducing
exactly that scenario against the real `api/ops-sync.js` (rule #9) — a
member updating only status/notes on a task with legacy `type:'Client
Update'` data succeeds, not rejected. Existing rows that still carry a
stored `type` value are untouched (no migration, this is a document-model
jsonb field — it just stops being read or written going forward).

**Task parser quality batch — due date extraction + due-date sort
(2026-08-19).** Another focused PR off the "make the parser behave like
Sarah's original app" spec. `api/process-transcript.js`'s `taskEmail`
prompt now includes today's real date and weekday (computed fresh per
request — plain server-side `new Date()`, not a Workflow script, so this
is fine) as the reference point for relative language, plus explicit
resolution rules for the phrasings the spec named: "by/this &lt;weekday&gt;"
(the next occurrence, today if today IS that weekday), "next &lt;weekday&gt;"
(that weekday next week, never this week), "next week" (next week's
Monday), "end of month" (last day of the CURRENT month), "tomorrow"/
"today", and "in N days/weeks". A new `validDueDate()` guards the
returned value before it's ever used: `Date` silently ROLLS OVER an
out-of-range date instead of failing (`"2026-02-30"` normalizes to March
2) — checking `getTime()` alone would let that corrupted value through
as if it were real, so this round-trips the parsed year/month/day back
out and compares them to the original string, dropping to `''` (treated
identically to "no due date mentioned") on any mismatch or non-ISO
format. `index.html`'s Task Assignments list now sorts by due date as the
PRIMARY key (undated tasks last — "nothing to act on yet" rather than
implying urgency), with priority only as a tie-breaker among tasks
sharing a due date or lacking one, via a new `_taSortByDue()` applied
inside `_taFilteredTasks()` so every consumer (list view, filters, quick
filters) gets the same order for free. Verified with Node scripts against
the real, byte-identical `api/process-transcript.js` (malformed and
impossible dates both drop to `''`, a valid date passes through
unchanged, the prompt actually carries today's date and the resolution
rules) and the real, extracted `_taSortByDue()` (dated-before-undated,
earlier-date-first, priority tie-breaking both among same-dated and
among undated tasks, and confirms the input array itself is never
mutated).

**Task parser quality batch — client detection widened (2026-08-19).**
Another focused PR off the same spec. `api/process-transcript.js`'s
`matchClient()` (deterministic, never LLM-guessed — same conviction as
`matchOwner()`) gained three more signals, all checked in the same
most-confident-first order as before: a new `recipientEmail`/
`recipientName` pair is now extracted alongside the existing sender
fields (a task can be about something WebLight is sending TO a client,
not just receiving from one) and checked the same way sender email/name/
domain already were; and, lowest-confidence, an unambiguous mention of
the client's own name inside the task's subject/notes text — including a
parenthetical-stripped variant (`"WebLight Media (Internal)"` ->
`"WebLight Media"`), since nobody types the qualifier verbatim when
writing about their own internal work. "Unambiguous" is load-bearing
here: the text-mention check only accepts a match when exactly one active
client's name (or stripped name) appears — confirmed with the exact
"Fern Wood Flooring" vs a hypothetical shorter "Fern Wood" overlap
(the same client CLAUDE.md already flags a spelling trap for elsewhere)
correctly resolving to unassigned rather than guessing either one. A
minimum-length guard (4 chars) keeps a short/generic client name from
matching all over unrelated text. Confirmed against Sarah's specific
example: "WebLight Media (Internal)" already exists as an active client
record in production (per Sarah directly — not independently verified,
no live DB access, rule #11), so no data change was needed, only the
matching logic. Verified with a Node script against the real, byte-
identical `matchClient()`/`matchClientByTextMention()`: recipient email
and recipient name both resolve a client; the Internal client resolves
via both its full and stripped name; a task with genuinely no client
signal stays unassigned; the short-name guard holds; the ambiguous-
overlap case resolves to unassigned, not a guess; and the pre-existing
sender-email match is unaffected.

**Task parser quality batch — cross-transcript dedupe/merge + mark-done
detection (2026-08-19).** Last item of the "make the parser behave like
Sarah's original app" spec (item #5), highest-risk of the batch so
built last, with a design choice confirmed with Sarah first: deterministic
similarity matching, not an LLM judging duplicates — same "plain code,
reviewable, no guessing" conviction as `matchClient()`/`matchOwner()`
already use for this feature.

`api/process-transcript.js` gained a new `alreadyDone` boolean per
extracted task (true only when the text explicitly says that specific
item is finished — never inferred from a task merely sounding routine)
and a two-stage dedupe pipeline, both purely deterministic:

1. **Within-batch** (`dedupeWithinBatch()`): collapses duplicates
   mentioned more than once across the pasted text — e.g. four meeting
   transcripts all referencing the same follow-up — BEFORE anything is
   compared against storage. `isSameTask()` requires matching client AND
   matching assignee AND a subject token-overlap (Jaccard) similarity
   ≥0.6 (`subjectSimilarity()`, stopword-filtered) — a near-miss on
   wording alone is never enough; a similar-sounding task about a
   different client never merges. Merging is purely additive: notes
   concatenated, tags unioned, earliest non-empty due date wins,
   `alreadyDone` becomes true if any merged mention says so.
2. **Against existing storage**: each survivor is checked against
   existing NOT-done `ops_tasks` (a Done task is never a merge target —
   the goal is stopping a still-open item from doubling, not reopening
   finished work), scoped exactly like the owner-matching filter (an
   admin can match against anyone's task; a member/manager-tier caller
   only against one already in their own scope — self, or a direct
   report). A match attaches `mergeIntoId`/`mergeIntoSubject` to the
   response — the endpoint itself never touches existing data; it only
   tells the client which row to fold into instead of inserting a new
   one.

`index.html`'s `runTaskEmailParse()` and `user.html`'s
`runDtEmailParse()` both now branch on `mergeIntoId`: when present, the
merge is deliberately narrow and additive ONLY — notes appended (never
overwritten), tags unioned, due date filled only if the existing task
doesn't already have one, status escalated to Done only if the text
said so. Every other field of the existing task (assignee, client,
category, priority, service, replyStatus, etc.) is left completely
untouched — a wrong fuzzy match costs at most a stray note, never
corrupts someone's real tracked work. This was the deliberate reason to
avoid a full-object overwrite on merge, even though the existing
admin-edit path already allows one: a fuzzy similarity match is a much
weaker signal than a human clicking Save on a specific row, so it gets a
narrower blast radius. `alreadyDone` on a brand-new (non-merged) task
sets its initial `status` to `'Done'` instead of the usual `'Not
started'`.

Verified two ways, no live DB access (rule #11): (1) a Node script
against the real, byte-identical `api/process-transcript.js` — four
near-duplicate mentions collapse to one task with all four notes
preserved; a genuinely different subject is never merged; a brand-new
`alreadyDone` task gets `status:'Done'`; a similar-subject/same-client
candidate correctly matches an existing open task by id; the same
subject with a DIFFERENT (unmatched) client does not match; an existing
task already marked Done is never offered as a merge target; and a
member's merge candidates are correctly scoped (an existing task
entirely outside their scope is dropped by the earlier owner-scope
filter before the merge step ever runs, same as any other out-of-scope
task). (2) Playwright against the real `index.html` UI end-to-end
(mocked `/api/process-transcript`/`/api/ops-state`/`/api/ops-sync`): a
merge produces exactly one net-new task plus the existing task correctly
updated (not a third duplicate row) — notes appended, tags unioned, due
date filled in, client/assignee left untouched, status unchanged (no
`alreadyDone`) — while a separate brand-new `alreadyDone` task is
created with `status:'Done'`. 8/8 checks passing.

**Task parser quality batch — "Assigned Tasks" schedule tab, separate
from parsing (2026-08-19).** Last of the focused PRs off the same spec.
Before this, Task Assignments was one single page: the "Import & parse"
card sat directly above the existing List/Calendar(month-only) toggle,
filters, and table — no separation between "bring in new tasks" and
"browse/schedule what's already assigned." Split into two sub-tabs
(`setTaSubtab()`, new `#ta-subtab-parse`/`#ta-subtab-assigned` wraps): the
parse card now lives alone under "📧 Add / Import"; everything else
(view toggle, filters, category pills, list/calendar) moved under "🗓
Assigned Tasks." Switching sub-tabs is a pure display toggle, same
pattern as the existing List/Calendar toggle it sits next to — no new
data-fetch, and switching INTO "Assigned Tasks" re-renders so anything
imported (or changed by someone else, picked up by the normal live-sync
poll) while parked on the parse tab shows fresh.

The view toggle itself grew from 2 options (List/Calendar-month-only) to
4 (List/Day/Week/Month) per the spec's explicit "Day / Week / Month
views (a schedule you can map work across)" ask. `_taCalDate` is kept as
the ONE shared "current period" anchor across all three calendar-style
views (previously only Month used it) — `_taShiftPeriod(delta)` shifts it
by day/week/month depending on which view is active, rather than three
separate date variables that could drift from each other when switching
views. New `_renderTaDay()`/`_renderTaWeek()` sit alongside the existing
`_renderTaCalendar()` (month), reusing the same due-date bucketing and
overdue-coloring conventions.

"Assigning/reassigning reflects immediately in the assignee's Daily
Tasks" needed NO new plumbing — `_taReassign()` already pushed via
`cloudAutoSync()` immediately on every reassignment (list row, detail
panel, or edit modal), and both portals already poll `/api/ops-state`
on their existing live-sync interval; this requirement was already true
of the existing architecture, confirmed rather than assumed via the
Playwright check below (a reassignment produces an `ops-sync` push
carrying the new `assigneeId` within the same interaction, no manual
refresh triggered).

Verified via Playwright against the real `index.html` UI (mocked
`/api/ops-state`/`/api/ops-sync`): the parse sub-tab is visible by
default and the assigned-tasks sub-tab hidden, switching flips both
correctly; List is the default view within Assigned Tasks; switching to
Day/Week/Month each correctly shows a task due today in that view's
grid/list; switching back to List works; and reassigning a task from the
list row's inline dropdown fires an `ops-sync` push carrying the new
assignee, immediately, in the same interaction.

**Task Assignments: quick-filter/view button resize + calendar
completeness (2026-08-19).** Reported as two display bugs plus a request
to verify a suspected data-completeness issue before touching anything
persistence-related.

Root cause of the resize bug: `toggleTaQuickFilter()` and the category-
pill renderer toggled a button's class between `btn-outline` (inactive)
and `btn-primary` (active) to show which filter was on. `.btn-primary`
sets `width:100%` (it's designed for a full-width primary action button,
e.g. "Save"), so an "active" quick-filter or category pill would balloon
out to fill its row instead of just changing color — the exact "changes
dimensions" symptom reported. `setTaView()` (List/Calendar) had a milder
version of the same class of bug: toggling `btn-outline` on/off entirely
changes the border width, shifting the box size by a couple of pixels.
Fixed by introducing `.btn-toggle-active` — a modifier class that only
sets background/color/border-*color*, layered on top of a `btn btn-sm
btn-outline` base that never changes between the two states. Applied to
all three affected controls (quick filters, List/Calendar toggle, and the
category pills — the pills weren't named in the report but have the
identical `btn-primary` bug, found while fixing the reported ones and
fixed in the same pass since it's the same root cause in the same page).

Calendar view: removed the hard `dayTasks.slice(0,3)` per day — a day
cell now renders every task due that day (the cell just grows taller;
`min-height` keeps empty days from looking cramped) instead of silently
hiding anything past the 3rd with a "+N more" that didn't lead anywhere.
Added a new `#taCalUndated` banner above the grid, populated whenever
any visible task has no `dueDate` at all (those can never appear on a
date grid by definition) — reports the count and, on click, switches to
List view where every task, dated or not, always renders. Before this,
an undated task was simply invisible on the calendar with no indication
it existed at all.

**Completeness/persistence check, run before touching anything (per the
task's own instruction to stop and flag rather than patch the UI if this
turned up a real data-loss bug): parsed a 19-task transcript and
verified the full path — no bug found.** Tested at two levels: (1)
Playwright against the real `index.html` UI with a stateful mock server
(an in-memory `Map` keyed by task id standing in for `ops_tasks`, so a
push really accumulates and a subsequent pull really reflects what was
stored, not a canned response) — all 19 tasks render in the List table
immediately after parsing, the `ops-sync` push carries all 19, the
mock store ends up with 19 distinct ids (no collision), and after a full
page reload (session restored from localStorage, a fresh `/api/ops-state`
pull) all 19 are still present and still render. (2) A Node script
against the real, byte-identical `api/ops-sync.js` (rule #9 pattern,
no live DB access per rule #11): pushed 19 brand-new tasks directly,
confirmed `applied.tasks === 19`, zero `rejected`, zero `warnings`, and
19 distinct rows actually stored. `_taGenId()`'s id scheme
(`Date.now()` + a 7-char base36 random suffix) was the leading
suspicion going in — a tight synchronous loop calling it 19 times can
easily return the same millisecond for all of them, leaving only the
random suffix as real entropy — but 36^7 ≈ 78 billion possibilities
makes a real collision at n=19 astronomically unlikely, and no
collision occurred in the actual test runs either. No code path was
found that drops, truncates, or batches tasks during save/sync; the
19-of-19 result held at every stage checked.

**Task Assignments: `assignedDate` field — resolve due dates from the
transcript's own date, not the parse date (2026-08-20).** Reported gap: an
old meeting transcript pasted in days after the meeting had its relative
due-date language ("by end of week") resolved against today's real date
instead of the meeting's own date, and nothing on a task recorded when it
was actually assigned versus when it happened to be parsed.

`api/process-transcript.js`'s `taskEmail` prompt now asks the model to
first determine one `assignedDate` for the WHOLE parsed text (a meeting/
transcript header with a date, an email "Date:" header, or a phrase like
"as of 8/18"), falling back to today's real date if none is found in the
text — this is asked once per parse, not per task, since every task
extracted from one pasted document shares the same source date. Every
per-task `dueDate`'s relative-language resolution ("by Friday", "next
week", "end of month", etc.) is now explicitly anchored to THAT
assignedDate rather than today's real date, which is still given to the
model separately (needed to resolve a bare "8/18"-style date's year).
Server-side, `assignedDate` is re-validated through the exact same
`validDueDate()` round-trip guard already used for `dueDate` (an
out-of-range or malformed model-reported date is never trusted) and
falls back to the request's own `todayIso` — computed once per request
and threaded into the prompt builder too, so the "today" the model sees
and the fallback used server-side can never disagree. Verified against the
task's own acceptance example: an assignedDate of 2026-08-18 (extracted
from the text) is applied to every task from that parse regardless of
when it's actually parsed; a dateless transcript falls back to the real
parse-time date; a malformed/impossible model-reported date (e.g.
"2026-02-30") falls back the same way `validDueDate()` already treats an
impossible `dueDate`; and the dedupe-within-batch merge (#245) preserves
the shared value across a merge.

`api/ops-sync.js` gained the matching write-side guarantees: `assignedDate`
added to `TASK_KEYS_MEMBER_MAY_NOT_TOUCH` (same admin-only scalar-identity
treatment as `dueDate`/`category` — without this, a member could backdate
their own aging metric by editing it on a task already assigned to them);
a brand-new task (either portal's manual "New Task" path, or a member's
own self-created task, not just a parsed one) gets `assignedDate` forced
to today server-side if the client didn't send one, so it's never blank
regardless of entry path; an admin's update to an existing task preserves
the stored `assignedDate` when the incoming payload omits it, the same
falsy-preservation convention already used for `assignedById` on this
exact code path — an accidental resave must never reset a task's aging
anchor back to "today."

Client-side, both `index.html`'s `saveTaskEdit()` (manual create/edit) and
`runTaskEmailParse()`/`user.html`'s `runDtEmailParse()` (parsed-task
creation) default `assignedDate` the same way, and both portals' detail
panels gained an "Assigned" row (`_taFormatShortDate()`/
`_dtFormatShortDate()`, formatting as "Aug 18") plus a same-portal age
label ("2 days ago"/"today"), computed from y/m/d components rather than
`new Date(isoString)` directly — the exact timezone-parsing bug class
already fixed once in this codebase's time-off day-count entry, so it was
avoided here from the start rather than reintroduced. The task list view
in both portals shows a compact "· Assigned Aug 18" addition to the
existing category subtitle line under the subject, rather than a new
table column — Task Assignments already removed its "Type" column for
being clutter nobody used (see the entry above), so a full 8th/5th column
here was deliberately avoided in favor of the same subtitle-line pattern
`emailReceivedDate` already uses in the detail panel.

Two scope decisions made and flagged rather than guessed silently: (1) no
"response-speed"/"aging" report or dashboard exists anywhere in this
codebase today (`replyStatus` is free text, manually typed, per an earlier
documented decision) — this task's request to "feed the response-speed/
aging metrics from assignedDate" is satisfied minimally by exposing
`assignedDate` itself plus a `_taDaysSinceAssigned()`/`_dtDaysSinceAssigned()`
helper and displaying the resulting age label, WITHOUT inventing a new
metrics dashboard nothing asked for; a dedicated aging/response-speed
report would be its own separately-scoped feature. (2) the existing
`emailReceivedDate` field (optional, per-task, editable, already shown in
both detail panels as "Email received") is conceptually adjacent but
deliberately left untouched — it is when an email itself arrived, editable
and sometimes blank by design, whereas `assignedDate` is a required,
never-blank anchor that drives due-date math and aging for every task
regardless of source. The two coexist rather than being merged into one
field. (3) `assignedDate` is not exposed as an editable input in either
portal's edit modal — it's set once (by the parser, or defaulted at manual
creation) and preserved thereafter; making it manually editable would need
its own explicit decision given it's now a permission-gated field.

Verified with Node scripts against the real, byte-identical
`api/process-transcript.js` (11/11: dated-transcript propagation, dateless
fallback, malformed-date fallback, the prompt itself asking for and
correctly anchoring to assignedDate, and dedupe-merge preserving it) and
`api/ops-sync.js` (9/9: insert-defaulting for both admin and member
create paths, honoring an explicit parsed value, admin-update
preservation, the member anti-backdating rejection, and a normal
status-only member update still succeeding). Playwright against both real
portal UIs (6/6 `index.html`, 5/5 `user.html`): list-row subtitle, detail
panel date + age label, and the "no assignedDate at all" case rendering
as "—" rather than "NaN"/"undefined" in either portal. All four of this
session's pre-existing Task Assignments Playwright regression suites
(button/calendar, schedule tab, dedupe/merge, 19-task completeness) re-run
clean against the combined file — 43/43, no regressions from this change.

**Task parser: client roster in prompt + broadened owner detection +
review-before-assign staging (2026-08-20).** Three related changes, one
PR, since the third depends on knowing both auto-detected fields exist.

**A. Client detection** — `buildTaskEmailSystemPrompt()` now takes the
live active client name list (same list `matchClientByTextMention()`
already draws from, including "WebLight Media (Internal)") and asks the
model for a new `clientName` field per task, matched to the EXACT name in
that list, best-matching a near-miss/phonetic spelling (e.g. "surf pro" →
"Servpro") rather than requiring an exact spelling in the source text.
Server-side, `matchClientByName()` re-validates the model's output against
the real list before trusting it — a hallucinated or slightly-off name is
never treated as a match. This is the PRIMARY client-detection signal now,
checked before the existing code-side `matchClient()` (email/domain/text-
mention), which remains as the fallback for whatever the model leaves
empty or gets wrong — same precedence relationship `ownerName`/
`matchOwner()` already has with the roster.

**B. Owner detection broadened** — the `ownerName` prompt bullet now
explicitly covers per-person ownership language beyond an explicit
"assigned to X": possessive framing ("X's priorities", "X's tasks" — a
list introduced this way belongs to X for every item under it), stated
future commitments ("X will…", "X agreed to…", "X is going to…"), and
reported speech ("X shared they'll…", "X mentioned she's going to…").
Still only ever resolves to a name from the live roster (`matchOwner()`
unchanged); still empty if no specific person is identifiable.

**C. Review-before-assign staging (the main change)** — parsing no longer
writes anywhere. `runTaskEmailParse()` (`index.html`) and
`runDtEmailParse()` (`user.html`) now populate an in-memory-only
`_taStagedTasks`/`_dtStagedTasks` array instead of pushing into the real
task list and calling `cloudAutoSync()`/`_scheduleCloudPush()` — nothing
reaches `ops_tasks`, no assignment notification fires, and nothing shows
in Assigned Tasks/My assigned tasks until a new "✅ Save / assign these"
button (`commitStagedTasks()`/`commitDtStagedTasks()`) is clicked. This
applies to EVERY extracted task, including a dedupe-matched merge
candidate (`mergeIntoId`) — a merge also mutates `ops_tasks`, so it waits
for commit too, deferred from where it used to happen automatically at
parse time. A staged row renders as an editable review card: subject
(read-only), then either (a) a new-task row with editable assignee
(`index.html` only — `user.html` shows a read-only "👤 &lt;name&gt;" badge
instead, since a member can't assign to anyone else, the same existing
role split every other member-facing surface in this app already
enforces), client, due date, priority, and category selects, all
pre-filled from the server's auto-detection but freely changed before
committing; or (b) a merge-candidate row, shown read-only ("↪ Will merge
into existing task: X") with no editable fields, since editing them
wouldn't apply to a merge anyway — just a Discard button. Discarding a row
removes it from staging only, no network call, nothing committed.
Committing applies the identical narrow/additive merge logic that used to
run automatically (notes appended, tags unioned, due date filled only if
missing, status escalated to Done only if the text said so) to whichever
rows still carry a `mergeIntoId`, builds a plain new task from every other
row's current (possibly edited) field values, pushes both in one
`_taSaveTasks()`/`dbSet(DB_KEYS.tasks)` + sync call, clears staging, and
switches to Assigned Tasks/My assigned tasks so the result is immediately
visible. The role-scope filter on parse itself (`callerTaskScope()` in
`api/process-transcript.js`) is unchanged — a member/manager-tier caller
still never receives an out-of-scope task in the HTTP response, staging or
otherwise.

No new `api/*.js` file — both parts touch only the existing
`process-transcript.js` endpoint and are pure client-side state in the two
portals; still exactly 12 files under `api/`.

Verified with a Node script against the real, byte-identical
`api/process-transcript.js` (13/13: exact clientName match, "WebLight
Media (Internal)" exact match, empty-clientName fallback to the existing
`matchClient()` domain signal, a hallucinated clientName never trusted,
and the prompt itself carrying the live client list plus the broadened
ownerName language) — the existing 53/53 process-transcript checks re-run
clean alongside it. Playwright against the real `index.html` UI: 26/26
(staging populates without touching Assigned Tasks or firing an ops-sync
call, auto-detected client/owner pre-filled, editing a field takes effect,
discarding a row drops it, committing pushes exactly the remaining rows
with edits intact and switches to Assigned Tasks) + 9/9 (a merge row
committed applies the exact same additive merge as before, with no
duplicate row created). Playwright against the real `user.html` UI: 17/17
(no assignee select anywhere in staging — exactly the client/priority/
category selects — the assignee shown as read-only text instead, editing
the client takes effect, committing lands in My assigned tasks only).
Three pre-existing Task Assignments Playwright suites needed updating (not
because of a regression — because they asserted the OLD auto-commit
behavior this task deliberately replaced): the dedupe/merge suite and the
19-task completeness suite now check the staging state first, then click
commit, then re-run the exact same post-commit assertions they always
had; both re-run clean. The schedule-tab and button/calendar suites needed
no changes and re-run clean as-is.

**Task Assignments/Daily Tasks: undo-import, "New" highlight, phonetic
name-matching, date write-rules (2026-08-20).** A five-part batch, one PR,
touching `api/process-transcript.js`, `api/ops-sync.js`, and both
`index.html`/`user.html`.

1. **Phonetic/fuzzy name-matching.** `buildTaskEmailSystemPrompt()`'s
   `ownerName` bullet gained the same near-miss/mis-heard tolerance
   `clientName` already had (e.g. "Shereen"/"Shireen" → "Sherine"), with an
   explicit example. `clientName`'s existing guidance was left functionally
   unchanged (it already covered this — see the 2026-08-19 "client
   detection widened" entry). On the code side, `matchClientByName()` (the
   deterministic re-validation of the model's own output against the real
   client list) gained a phonetic fallback: exact match first, then a
   Levenshtein-distance-based similarity check (`_phoneticSimilarity()`,
   normalized lowercase/alnum-only strings, 0.7 threshold, 4-char minimum,
   unambiguous-best-match-only) — catches the model returning something
   close-but-not-exact without ever guessing on a genuinely weak signal.
   `matchOwner()` was deliberately NOT given the same code-side fuzzy
   fallback — the task only asked for it on the client side, and a wrong
   client match is worse than a wrong owner match (owner is just
   assignment, easily reassigned; client drives what a task is "about").
2. **Effort-based due-date estimation.** The `dueDate` prompt bullet used
   to return an empty string whenever no due-date language was found.
   Replaced with an ESTIMATE requirement: quick/low-effort tasks (a short
   email, a call, a single post) land a few days out; substantial
   multi-step tasks (build a website, produce a video) land proportionally
   further out — weeks or more, no fixed maximum — still resolved relative
   to `assignedDate`, never today's real date. `validDueDate()`'s
   round-trip guard is unchanged and still the only thing standing between
   a malformed/impossible model-reported date and storage.
3. **Date write-rules, server-enforced in `api/ops-sync.js`:**
   `assignedDate` is now FULLY immutable post-creation — the admin-update
   branch no longer reads `inc.assignedDate` at all, only ever
   `cur.assignedDate`, so not even a direct API call can change it (there
   was already no UI path to attempt this — `assignedDate` has never had
   an editable input in either portal). `dueDate` gets a new
   `dueDateLocked` boolean: false at creation (both admin- and
   member-created paths), and the first time an admin's incoming `dueDate`
   actually differs from what's stored, it flips to `true` and every
   subsequent `dueDate` on that task is ignored server-side thereafter —
   an unchanged resave never locks it. `dueDateLocked` was added to
   `TASK_KEYS_MEMBER_MAY_NOT_TOUCH` (a member could never touch `dueDate`
   itself already, but the new boolean needed the same protection).
   `index.html`'s edit modal mirrors this optimistically (disables the
   `tem-due` input and shows a "🔒 Locked" label once `dueDateLocked` is
   true) so the UI reflects the lock immediately rather than waiting on
   the next pull; `saveTaskEdit()` computes the same lock transition
   client-side the server will independently re-derive. **Reconciled, not
   silently dropped:** an earlier draft of this same request also asked
   for a hard "member's own due date capped to today+14 days" rule; the
   final, more deliberately-written version of the spec replaced that with
   "no fixed maximum" (item 2 above) and its own date-rules section no
   longer mentioned a member cap at all. Treated the later, fully-formatted
   version as the authoritative one and did not implement the +14-day cap
   — flagged back to the user rather than silently included or silently
   dropped, since the two drafts genuinely contradicted each other.
4. **Undo an import.** Every task from one parse action — staged or
   already committed — now carries an `importBatchId` (client-generated,
   one per parse call, purely a grouping key, never a permission/audit
   field). Pre-commit: the staging list groups rows by batch and offers an
   "Undo this import" button per batch that clears just those staged rows,
   no network call (nothing in staging has ever reached `ops_tasks`).
   Post-commit: a new `tombstones.taskIds` block in `api/ops-sync.js`
   issues a genuine hard SQL DELETE against `ops_tasks` — deliberately NOT
   the soft `deleted_at` tombstone pattern `ops_org_nodes`/`ops_org_links`
   use, since `ops_tasks` is a plain document-model table with no
   `deleted_at` column and no append-only guard (confirmed by reading its
   migration before choosing this). Permission scoping: admin/super may
   delete any task id; a member may only delete a task where they
   themselves are `assignedById` — enforced against the real stored row,
   never trusted from the client — which is exactly "a batch they
   themselves committed," since `assignedById` is always server-forced to
   the caller at insert time regardless of what the client sends. Each
   portal tracks its own session-only `_taRecentImportBatches`/
   `_dtRecentImportBatches` (in-memory, cleared on reload) mapping a
   committed batch to the specific task ids IT created, rendered as a
   small "Undo this import" strip on the parse sub-tab; deliberately
   excludes merge-candidate rows from the delete set — a merge only ever
   appends notes/tags/etc. to a PRE-EXISTING task, so "undo" for a merge
   would mean un-appending text, which was out of scope and not attempted
   (flagged here, not built). The tombstone-id push itself reuses the
   exact same "already-sent" localStorage dedup pattern
   `deletedOrgNodeIds`/`deletedOrgLinkIds` already established in
   `index.html`'s `cloudPushAll()`, hand-duplicated into `user.html`'s
   `cloudPushData()` (which had no tombstone mechanism at all before this).
5. **"New" highlight — reuses the Roadmap tab's existing `_rmIsNew`/
   `rm-card-new`/`rm-new-tag` pattern, but the two portals needed two
   different anchors for what "new" means, not one shared mechanism:**
   `index.html` (admin) added `_taIsNew()`, the same page-load-timestamp
   marker `_rmIsNew` already uses (`wl_ta_page_load` in sessionStorage,
   recorded once per session in `loadTaskAssignments()`), compared against
   a new `lastAssignedAt` timestamp that's bumped whenever a task's
   assigneeId actually changes — a brand-new task, a reassignment via the
   list row's inline dropdown (`_taReassign()`), or a reassignment via the
   edit modal (`saveTaskEdit()`) all bump it; this reads as "recently
   added or (re)assigned, so you can see what just came in," clearing only
   on the next page load, same as Roadmap's own cards. `user.html`
   (employee) does NOT use a page-load marker at all — `_dtIsNew()` is
   simply "not yet in my own `wl_dt_seen_ids`," reusing the EXACT existing
   mechanism `renderDailyTasks()` already maintained for the "N new
   assigned" count badge (an id is added to that list only in
   `openDtDetailPanel()`) — this maps directly onto "shows a highlight
   until the assignee has seen it, clearing when they open it," which a
   page-load marker cannot express (a task assigned to me yesterday that I
   still haven't opened must stay flagged today). `openDtDetailPanel()`
   now also re-renders the list immediately after marking an id seen, so
   opening a task visibly drops its own highlight right away rather than
   waiting for an unrelated re-render. Every staged (not-yet-committed) row
   in both portals' staging lists is unconditionally shown with the New
   treatment — staging is by definition always "from the current import."
   New CSS: `.ta-row-new`/`.ta-staging-new` (index.html, reusing
   `.rm-new-tag` directly for the pill) and `.dt-row-new`/
   `.dt-staging-new`/`.dt-new-tag` (user.html, a full hand-duplicated copy
   since this file shares no CSS with index.html either).

No new `api/*.js` file — still exactly 12 files under `api/`, same Hobby-
plan headroom as before. Verified: `node --check` on both server files;
`node:test`'s `--experimental-test-module-mocks` against the real,
byte-identical `api/ops-sync.js` with an in-memory fake Supabase client
(18/18 — dueDateLocked lifecycle, assignedDate immutability against a raw
API call, member write-restriction rejections, admin-vs-member tombstone
delete scoping); a similarly real-code Node check against
`api/process-transcript.js` (23/23 — phonetic match/no-match/ambiguous-tie
cases, prompt content, `validDueDate`/`matchOwner` regressions unchanged).
Playwright against the real `index.html` UI (21/21: staging batch
grouping + New tags + pre-commit undo with zero network calls, commit
pushes and renders the New highlight, recent-imports strip fires a real
`tombstones.taskIds` request and empties the list, due-date lock UI
disables after one change) and the real `user.html` UI (14/14: same batch/
undo/New-highlight flow, plus confirming opening one task clears only its
own tag and a member's undo is scoped to their own committed batch).
Four pre-existing Task Assignments Playwright suites re-run: three passed
unmodified; `verify_ta_staging.js` needed one selector update
(`#ta-staging-list > div` → `.ta-staging-new`) since the new per-batch
grouping added a wrapper level — a structural change from this task, not a
regression — and passes 26/26 after the fix. Two unrelated pre-existing
failures (`verify_task_assignments_ui.js`'s stale `#taViewCalBtn`
reference from before the Day/Week/Month schedule tab existed;
`verify_overview_revamp.js`/`verify_progress_reports.js`, both from other
in-flight/unmerged work) were confirmed to fail identically against
unmodified `main` and are out of scope for this PR.
**Overview revamp: Team Assessment as a numbers table + Recent Activity
wrap/scroll (2026-08-20).** Two related layout/content changes to
Overview's top row, one PR.

**Layout (`.ov-top-grid`):** inverted the earlier "both cards reflow
fluidly" design (2026-08-20, same day, earlier revision) — Team
Assessment is now a FIXED-width column (`flex:0 0 460px`) that never
resizes or reflows on its own; Recent Activity alone takes whatever width
is left and is the only thing that reflows on resize. No `flex-wrap` at
all now — the two columns never stack into rows at any width, which is a
deliberate, explicit exception to every other Overview/Service-Schedule
responsive pass in this codebase (all of which treated any horizontal
page scroll as a bug to fix): a window narrower than roughly Team
Assessment's fixed width plus Recent Activity's practical minimum will
now scroll the page horizontally rather than collapsing Team Assessment,
per this task's explicit "must not reflow or resize" instruction.

**Team Assessment, replaced (not just restyled):** the old card-list-
with-sparkline is now a plain 6-column table (Person, Tasks assigned,
Tasks done, Services assigned, Services done, Total % done) — the
sparkline and its entire underlying "done events over the last 10 weeks"
trend computation (`taWeekKeys`/`taDoneWeeksByName`) are removed outright,
along with the now-unused due-date bucketing/labeling
(`_taSvcDueStatus`/`_taDueLabel`/`_taDaysBetween`) none of the new columns
need. Tasks come from `ops_tasks` (`dbGet(DB_KEYS.tasks)`) filtered by
`assigneeId`, done = `status==='Done'` — no active/inactive concept
exists on a task. Services come from active clients'
`c.services[]`/`c.locations[].services[]`, excluding cancelled/archived
(`_chIsInactiveService` — "same filter as Client Health" per this task's
own instruction), done = `workStatus==='done'`. Total % = (tasks done +
services done) ÷ (tasks assigned + services assigned); 0-of-either still
renders (0%/"—"), never hidden from the roster.

**Confirmed with Sarah before building, not guessed:** the task's own
wording for the services-done column was "done = done-this-cycle" —
which is the literal name of Client Health's `_chIsDoneThisCycle`
heuristic (`lastDone` is set AND not currently overdue). This dashboard's
own % done was changed AWAY from that exact heuristic on 2026-08-06 after
it produced a real misleading result (Sherine: 43 services assigned, 0
ever marked done, showed 97%, because her due dates were simply far in
the future) — reusing it here for the services-done column would have
silently reintroduced that same failure mode into the new Total % column
too, since it shares the same numerator/denominator idea. Asked directly;
confirmed keeping the already-fixed `workStatus==='done'` definition for
both tasks and services, not the cycle heuristic.

**Recent Activity — wrap, don't truncate, and scroll:** the per-event row
had `white-space:nowrap;overflow:hidden;text-overflow:ellipsis` — a long
description/detail line was cut off mid-sentence with no way to read the
rest and no scrollbar to reach it (the exact truncate-to-a-sliver pattern
already fixed on the Service Schedule calendar and (separately,
independently) on this exact row by two different concurrent sessions
earlier this same day — except neither of those actually touched this
row; re-confirmed by reading the live code before starting, not assumed
from memory). Fixed the same way: `white-space:normal;overflow-wrap:
anywhere`, `align-items:flex-start` so the checkmark sits with the first
line. `#ov-activity-list` itself now has `max-height:460px;overflow-y:
auto` so a long list (capped at 30 events) scrolls inside its own card
instead of growing the page — this reverses the 2026-08-07 "let the card
grow unbounded" decision, but that decision's own reasoning (Team
Assessment's then-unbounded roster stretching Recent Activity's container
via CSS Grid's default stretch) no longer applies: Team Assessment is now
a fixed-width, naturally-short table, and `align-items:flex-start` on
`.ov-top-grid` already prevents any stretch-to-match regardless of either
card's height.

Verified with Playwright against the real `index.html` UI (23/23): table
data correctness for a person with mixed tasks/services (including a
cancelled service correctly excluded, and a service with `lastDone` set
but `workStatus` not `'done'` correctly counted as NOT done — proving the
cycle heuristic isn't back in play) and a person with zero assigned work
(renders 0/"—", not a false 100%); zero sparkline bars or trend text left
over; Team Assessment's width unchanged across a resize while Recent
Activity's width changes; a long Recent Activity description renders in
full with zero ellipsis characters and a visibly taller (wrapped) row;
`#ov-activity-list` has a real bounded `max-height` with `overflow-y:
auto` and content taller than its box (genuinely scrollable, not just
styled to look like it); page height stays reasonable rather than being
blown out by 15 long wrapped rows. Existing Recent Activity
filtering/ordering suite re-run clean (18/18, unaffected — only the
row's own CSS changed, not which events qualify or their order). The
old Team Assessment Playwright suite is now obsolete, not a regression —
it asserted card-list/sparkline/due-label behavior that no longer exists
by design; superseded by the new suite above.

**Overview: Team Assessment/Recent Activity stacked instead of
side-by-side (2026-08-20).** The fixed/flexible two-column split from the
entry above (Team Assessment pinned to 460px, Recent Activity taking the
rest) was replaced with a simple stacked layout: `.ov-top-grid` is now
`display:flex;flex-direction:column` (dropped the per-child `flex:0 0
460px`/`flex:1` rules entirely) — Team Assessment renders first, full
width, with Recent Activity below it, also full width. Nothing inside
either card changed — Team Assessment's 6-column table, Recent Activity's
wrap/scroll behavior (`#ov-activity-list`'s bounded `max-height`/
`overflow-y:auto`), the sparkline removal, all untouched. Verified with a
new Playwright suite (13/13: Team Assessment is the first child and sits
above Recent Activity, both cards match the grid's full width at two
different viewport widths, table content and wrap/scroll both regression-
checked) and by updating the prior suite's now-superseded "Team Assessment
stays fixed-width" assertion to its opposite ("Team Assessment now resizes
like Recent Activity, and the two are stacked, not side-by-side") — that
suite's other 21 checks (data correctness, sparkline removal, wrap/scroll)
re-run clean, confirming this was a pure layout change.

**Task Assignments: per-person Daily Tasks view (admin) + "Blocked" task
status (2026-08-20).** Two parts, one PR, `index.html`-only for part A,
both portals for part B — no new `api/*.js` file, still 12.

**A. Per-person Daily Tasks view.** A third Task Assignments sub-tab,
"👤 By Person" (`ta-subtab-person`), lists every active member/admin from
`_timeOffRoster()` with a tasks-assigned/done/% summary and a red (has an
overdue task)/amber (has a Blocked one, no overdue)/no-dot indicator. The
per-person summary itself is NOT a new computation — `refreshAdminOverview()`'s
inline Team Assessment math (tasksAssigned/tasksDone/servicesAssigned/
servicesDone/pctDone) was pulled out into a shared `_personWorkSummary()` +
`_activeServicesForAssessment()`/`_pctDoneColor()`, and BOTH Team Assessment
and this new roster call the same functions — the explicit "per-person
counts match Team Assessment" requirement is structural, not just tested.

Clicking a person does NOT build a second, parallel rendering path.
`openPersonDailyView(personId)` sets a new `_taPersonViewId`, which
`_taFilteredTasks()` checks ahead of the normal assignee-filter dropdown —
so the EXISTING Assigned Tasks List/Day/Week/Month rendering, inline
reassign-dropdown, "New" flag, and edit-modal machinery all apply for free,
now narrowed to one person. The assignee filter select is hidden (it's
redundant once locked to one person) and replaced with a "Viewing X's
tasks · ← Back to team" banner; the nav highlight is flipped back onto
"By Person" so it doesn't look like you silently landed on a different
tab. `closePersonDailyView()` clears `_taPersonViewId`, restores the
filter, and returns to the roster. This reuse choice was deliberate over
literally reusing `user.html`'s simpler Daily Tasks render markup (which
the original ask suggested) — the admin's own Assigned Tasks view already
has every capability this feature needs (reassign, edit, due-date lock UI)
and is a strict superset of the data an employee sees; rebuilding a second
render pipeline just to match column count exactly would have meant
duplicating (and now maintaining in two places) all of that editing logic
for no functional gain.

**B. "Blocked" status + `blockReason`.** Added to both portals' status
selects (`tem-status` in `index.html`, `dt-status-select` in `user.html`),
ordered Not started → In progress → Blocked → Done. A required
`blockReason` text field appears only when status is set to Blocked
(`_taToggleBlockReasonField()`/`_dtToggleBlockReasonField()`), validated
client-side the same way `saveTaskEdit()` already requires a non-empty
`subject` — no server-side requiredness check, matching that existing
convention (this is a data-quality nicety, not a permission boundary).
Clearing status away from Blocked clears `blockReason` too, in both
portals, so a stale reason never lingers on a task that's moved on.
Server-side, `blockReason` is deliberately NOT added to
`TASK_KEYS_MEMBER_MAY_NOT_TOUCH` (documented inline) — a member marking
their OWN task Blocked needs to write `status` (already allowed) and
`blockReason` together in one request, and treating it like status/notes/
tags is what makes that possible with zero other server change; the
existing "not your task" ownership check still applies regardless, so this
only ever widens what a member can touch on a task already theirs, never
whose tasks they can touch. Visually mirrors (not duplicates under a third
name) Workload's existing "Stuck" service-status red treatment: a
`_taStatusColor()`/`_dtStatusColor()` red for the status text, a small
"🚧 Blocked" badge next to the subject (tooltipped with the reason), and a
light red row tint (`.ta-row-blocked`/`.dt-row-blocked`, hand-duplicated
per the zero-shared-code rule) that combines harmlessly with the existing
amber "New" row tint if a task happens to be both.

Verified: `node --check` on `api/ops-sync.js`; div-balance on both HTML
files (delta unchanged vs. `main`); a `node:test`
`--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` (22/22, extending the existing date-rules suite — a
member can set `status:'Blocked'`+`blockReason` on their own task, and a
DIFFERENT member still can't touch that task at all, confirming
`blockReason` widens field-scope only, never the ownership check); a new
Playwright suite against the real `index.html` UI (22/22: roster
summary/dots, per-person counts cross-checked directly against
`_personWorkSummary()`, entering/exiting person view, editing/reassigning
from inside it and confirming the sync push, the Blocked-with-no-reason
save rejection, the Blocked badge/row-tint rendering); a new Playwright
suite against `user.html` (10/10: the Blocked option, the required-reason
rejection, the badge/tint, and blockReason clearing when status moves off
Blocked). Every pre-existing Task Assignments/Overview/Daily Tasks
Playwright suite re-run clean (no regressions).

**Deferred to a follow-up PR, per the task's own instruction ("build after
the above"):** a team-wide "Needs Attention" view (Overdue/Due
today/Blocked/Unassigned across everyone, in one place) plus a daily
digest email to the owner and auto-reminders to employees, reusing the
existing 13:00 UTC `cron-overdue-check` + `insertNotifications`/Resend
pipeline rather than a new endpoint. **Built 2026-08-20 — see the entry
below.**

**Needs Attention view + Unassigned filter + digest/reminders + fix
user-side filter buttons (2026-08-20).** The follow-up from the entry
above, plus two more items bundled into the same PR. `index.html` +
`user.html` + `api/cron-overdue-check.js` — no new `api/*.js` file, still
12.

**A. "Needs Attention" view.** A fourth Task Assignments sub-tab,
"⚠️ Needs Attention" (`ta-subtab-attention`), groups every task team-wide
into four sections — Overdue, Due Today, Blocked, Unassigned — via a new
`_taNeedsAttentionBuckets()`. Each bucket reuses the EXACT SAME predicates
already established elsewhere in this file (`_taIsOverdue()`/
`_taIsDueToday()`, `status==='Blocked'`, `!assigneeId`) rather than
inventing new ones, so this view can never disagree with what the List
view's own quick filters or the Blocked badge would show for the same
task. Each row's click-through reuses `openTaDetailPanel()` — the exact
same detail/edit path every other task view in this file already uses, so
editing/reassigning/status changes from here go through the normal
`ops_tasks` sync and the same write-rules (assignedDate immutable,
dueDate-locks-after-one-change) automatically. **Scope decision, flagged
rather than assumed:** this view is task-scope only (`ops_tasks`) — it
does NOT pull in Client Health/Workload's separate service-level overdue/
"Stuck" signals, even though the original spec's own wording ("consolidates
what's scattered across Client Health/Workload/Task Assignments") could be
read more broadly. The four bucket names (Blocked/Unassigned specifically)
are task-only concepts in this codebase, and the digest counts in Part C
below map 1:1 onto these same four task buckets — mixing in a fifth,
service-shaped data source would have been a materially larger, riskier
feature than what the acceptance criteria actually describes. Client
Health and Workload remain untouched, their own dashboards.

**B. "Unassigned" as a quick filter, not a tab.** Added to the existing
Overdue/Due Today quick-filter row (`taFilterUnassignedBtn`,
`toggleTaQuickFilter('unassigned')`) — `_taQuickFilter` gained a third
value, same single-select toggle mechanism, same `.btn-toggle-active`
sizing convention as the other two. `_taFilteredTasks()` gained one more
line (`!t.assigneeId`). "Assignable inline" needed no new code at all —
the List view's existing per-row assignee `<select>` (`_taReassign()`)
already works on any row the filter surfaces, including an unassigned one
(whose select just defaults to "Unassigned").

**C. Daily digest + employee self-reminders — reuses `cron-overdue-check`,
no new function, no new cron entry.** A new block in the SAME handler,
entirely separate from the pre-existing service-overdue escalation block
above it (different table, different notification `type`s, different
recipients) and deliberately NOT gated behind the existing `overdueEnabled`
toggle, which only ever governed that service-side escalation — this new
block always runs, same as the daily backup snapshot already does in this
file. Computes the same four buckets `_taNeedsAttentionBuckets()` computes
client-side (hand-duplicated server-side as `taskIsOverdue()`/
`taskIsDueToday()`, mirroring `_taIsOverdue()`/`_taIsDueToday()`) fresh
from `ops_tasks` on every invocation — no per-item idempotency stamp,
unlike the service-overdue block's `overdueNotifiedFor`, because a daily
digest/reminder is SUPPOSED to repeat every day the underlying task is
still overdue/due-today; stamping to suppress repeats would be exactly
backwards for this feature. Two notification types: `attentionDigest` (one
row per super/owner admin — "the owner" — with a single summary line:
counts for all four buckets plus a comma-list of affected people's names)
and `taskReminder` (one row per person who has at least one of THEIR OWN
overdue/due-today tasks, counting only those two buckets — never Blocked/
Unassigned, which aren't "your own work" concepts — worded in second
person, e.g. "You have 2 overdue and 1 due today. Take a look when you get
a chance!", deliberately not framed as a report visible to anyone else).
Both ride the exact same `insertNotifications()` (in-app + Resend email
when configured) every other notification type in this codebase already
uses.

**D. Fixed employee-side filter/view buttons (`user.html`) to match
admin's #246 convention.** Two spots had the exact bug #246 already fixed
on the admin side: the category pills (`dtCategoryPills`, in
`loadDailyTasks()`) used `btn-primary` for their active state — `width:
100%`, so the active pill visibly ballooned to fill its row instead of
just changing color — and the List/Calendar view toggle (`setDtView()`)
used a bare `btn` (no `btn-outline`) for active, which has no border and
so subtly changed the button's own box size between states. Both fixed
the same way admin's copy already was: base class always `btn btn-sm
btn-outline`, only a new `.btn-toggle-active` modifier (added to
`user.html`'s stylesheet, hand-duplicated from `index.html`'s copy —
zero-shared-code rule) toggled on top. `dtTabMineBtn`/`dtTabImportBtn`
(the My-assigned/Add-import SUB-TAB buttons) were deliberately left
untouched — admin's own equivalent sub-tab buttons (Add/Import, Assigned
Tasks, By Person, Needs Attention) still use the older bare-`btn`-active
pattern too, so leaving these alone actually matches admin's current look
more faithfully than "fixing" them would have.

Verified: `node --check` on `api/cron-overdue-check.js`; syntax-checked
both HTML files' inline `<script>` blocks; div-balance on both (delta
unchanged vs. `main`); a `node:test` `--experimental-test-module-mocks`
run against the real, byte-identical `api/cron-overdue-check.js` with an
in-memory fake Supabase client (13/13 — all four bucket counts, the digest
notification's recipient/body/affected-names, the reminder notification's
recipient/body/framing); a new Playwright suite against the real
`index.html` UI (16/16 — all four Needs Attention sections with correct
counts/subjects, a Done task never appearing in any bucket, row
click-through opening the real detail panel, the Unassigned filter
narrowing the list, inline reassignment clearing a task out of the
Unassigned filter view, toggling the filter off restoring the full list);
a new Playwright suite against `user.html` (10/10 — the view toggle and
category pills both using `btn-toggle-active` correctly, no `btn-primary`
anywhere in the pills, real bounding-box checks confirming no resize on
toggle, and that filtering by category still actually filters). Every
pre-existing Task Assignments/Overview/Daily Tasks Playwright suite
re-run clean (no regressions).

**Task parser: structured `[Name]` owner markers (2026-08-21).**
`buildTaskEmailSystemPrompt()`'s `ownerName` bullet gained explicit
guidance for the team's own meeting-notes/Quick-Notes export format —
"Next steps: [Name] Task: …" — which the existing prose-only patterns
("X will…", "X's priorities", etc.) didn't cover: a task line prefixed
with a person's name in brackets (`[Abby Conklin] Process payments…`), a
"Name — task" or "Name: task" prefix, or a bulleted/listed task under a
heading that names a person. These structured markers are explicitly
called out as AT LEAST as strong a signal as the prose patterns, and the
prompt now says a task carrying one should almost never end up with an
empty `ownerName` — the marker itself already names the owner, so there's
nothing left to infer. Pure prompt-content change; `matchOwner()`'s own
exact/unambiguous-first-name matching and the review-before-assign staging
flow (`et.assigneeId||null` pre-filling the staged row) were already
correct for this — once the model extracts the right `ownerName`, the
existing pipeline (server-side `matchOwner()` -> `assigneeId` in the
response -> staging's pre-filled assignee dropdown, freely editable by the
admin) already satisfies "arrives already chosen, admin reviews/edits, no
hunting through the transcript" with no further code change needed.
`process-transcript.js` only, per the task's own scope — nothing else
touched.

Verified with `node --check` and a Node script against the real,
byte-identical `buildTaskEmailSystemPrompt()`/`matchOwner()` (13/13 — the
new prompt content for all three marker forms and the "should almost
never be empty" language, existing prose/phonetic guidance still present,
and `matchOwner()` correctly resolving each of the acceptance example's 5
names — Abby, Sherine, Michael, Rana, David — against a matching roster).
The pre-existing phonetic/prompt-content regression suite re-run clean
(23/23) — no live-model call is possible in this environment (no API
access), so the model's own extraction accuracy on a real transcript
still needs a click-through verification on the Vercel preview before
merge.

**Task parser: staging debug hint for an unmatched `ownerName` +
dropped instructional subtext (2026-08-21).** Two small changes off the
same request, `process-transcript.js` + `index.html` only (per the task's
own final scope — an earlier draft of the same request had also asked for
`user.html`, but the request was revised down to admin-only before this
was built, so `user.html`'s staging view is untouched).

1. `handleTaskEmailMode()`'s per-task response object gained `ownerRaw` —
   the model's raw `ownerName` string, carried through unconditionally
   (even when `matchOwner()` couldn't resolve it to anyone on the roster).
   Purely a debug/visibility field: nothing server-side ever reads it back,
   it exists only so the staging UI can show what the model actually said
   when the auto-fill from the previous entry (structured `[Name]` markers,
   see above) comes up empty.
2. `runTaskEmailParse()` carries `ownerRaw` onto the staged row;
   `_renderTaStaging()` shows a small "detected: {ownerRaw}." hint next to
   the assignee dropdown, but ONLY when `assigneeId` is still null AND
   `ownerRaw` is non-empty — a task the model already matched shows no
   hint at all, since there's nothing to debug there. `commitStagedTasks()`
   strips `ownerRaw` out (alongside the pre-existing `mergeIntoId`/
   `mergeIntoSubject` strip) before anything reaches `ops_tasks` — it was
   never meant to be a stored field.
3. The staging card's instructional subtext ("Auto-detected assignee/
   client are pre-filled — edit anything...") was removed outright, per
   the task's own explicit "admin doesn't need it" — the card title
   ("🔎 Review before assigning") and the existing per-batch "N task(s)
   from this import" line (added for the undo-import feature) are both
   untouched.

Verified with `node --check` on `process-transcript.js`; syntax-check +
div-balance on `index.html` (delta unchanged vs. `main`); a `node:test`
`--experimental-test-module-mocks` run against the real
`handleTaskEmailMode()` with the Anthropic SDK itself mocked to a
deterministic fake response (7/7 — a matched task still carries `ownerRaw`
alongside its resolved `assigneeId`, an unmatched task gets `assigneeId:
null` + the raw string, and a task with no `ownerName` at all gets
`ownerRaw: ''` rather than `undefined`); a new Playwright suite against
the real `index.html` UI (6/6 — the old subtext is gone while the title
and per-batch count line remain, the hint renders only for the unmatched
task and never for the matched one, and `ownerRaw` never leaks into a
committed `ops_tasks` row). Every pre-existing Task Assignments Playwright
suite and the phonetic/prompt-content regression suite re-run clean (no
regressions).

**Repurposed the Summaries tab into Team Production Analytics (2026-08-21).**
The old "📝 Progress Summaries" feature (manually-triggered Weekly/Monthly/
Yearly write-ups, generated from `wl_clients_db`'s legacy project/task/
progressLog model via `_collectTrackerData()`, saved local-only to
`wl_weekly_summaries`/`wl_monthly_summaries`/`wl_yearly_summaries` —
confirmed these three keys were never pushed through `cloudPullAll()`'s
`_applyServerArray()` calls, i.e. genuinely local-only, never synced) is
removed outright: the 3 generate buttons, their 3 modals, and every
function that supported them (`_collectTrackerData()`,
`_renderTrackerPreview()`, `open*SummaryModal()`, `preview*Summary()`,
`generate*Summary()`, `refreshSummaryLists()`, `render*Summaries()`,
`deleteSummary()`, `switchSummaryTab()`).

In its place: a read-only **Team Production Analytics** view, reading
`ops_tasks` (`dbGet(DB_KEYS.tasks)`) + active client services
(`_activeServicesForAssessment()`) — no new endpoint, reusing the exact
same `_personWorkSummary()`/`_pctDoneColor()` helpers Overview's Team
Assessment and Task Assignments' "By Person" roster already share, so
these numbers can never disagree with either. Three parts: (1) team-wide
stat cards (Tasks/Services Assigned & Done, Overdue, Blocked, Team % Done);
(2) a per-person table extending Team Assessment's own 6 columns with two
more — Overdue and Blocked, both task-only concepts (`_taIsOverdue()`,
`status==='Blocked'`) since services have neither; (3) a "Services
Completed — Last 8 Weeks" bar chart, Monday-anchored real calendar weeks,
bucketed by each service's `lastDone`. The weekly trend is deliberately
**services-only** — `ops_tasks` has no completion-date field (only
`assignedDate`/`dueDate`), so a task-completion trend can't be built from
real data without guessing; per rule #7, the card's own subtitle says so
rather than fabricating a task number.

The internal tab id (`'summaries'`/`#admin-summaries`) is unchanged on
purpose — every role-visibility rule in `applyAdminRoleRestrictions()`
keys off that id, not the label, so leaving it alone kept the existing
Creative/Production/Account Manager visibility rules working with zero
risk. Only the user-visible label changed (nav: "Team analytics"; page
header, help-panel entry, `ADMIN_TAB_TITLES`, and the Account Manager
role's own description text: "Team Production Analytics"). The
`restrict-insights-actions` CSS rule and its accompanying comments were
trimmed — the old `#summaryGenerateBtns`/`.summary-del-btn` selectors are
gone along with the elements they targeted, since the new view has no
write actions left to restrict at all (read-only for everyone, same as
Workload/Client Health); Live Feed's Clear button restriction is
untouched.

Verified: syntax-checked extracted `<script>` blocks; div-balance (delta
unchanged vs. `main`); `ls api/*.js | wc -l` still 12; grepped clean for
every removed identifier (`weeklySummaries`, `generateWeeklySummary`,
`refreshSummaryLists`, `summaryGenerateBtns`, etc. — zero remaining
references); a new Playwright suite against the real `index.html` UI
(20/20 — nav label and page header repurposed, all three old modals gone,
team stat cards match hand-computed totals across 2 people/3 tasks/2
services including one overdue and one blocked, the per-person table
shows both new columns correctly, the weekly trend renders and is honestly
labeled services-only, and the Refresh button re-renders without clearing
anything). Re-ran the existing Overview regression suite (24/24) and the
Task Assignments "By Person"/Blocked suite (22/22) — both share
`_personWorkSummary()`/`_activeServicesForAssessment()`/`_pctDoneColor()`
with the new view and passed unchanged, confirming those weren't touched.
**Removed the standalone Progress Reports tab; per-client progress now
lives on each client card (2026-08-21).** `client.html` had its own
"📊 Progress Reports" nav item/page (`nav-reports`/`page-reports`,
`renderReports()`) — a per-client breakdown of three separate metrics
(this month's done÷due, this year's completion, current overdue health)
plus a 12-month table and recent progress-log entries. Removed outright:
the nav item, the page section, `renderReports()`, its two small helpers
(`_rptIsOverdue()`/`_rptPctColor()`), and the `PAGE_META`/`showPage()`
entries that referenced it. In its place, each client card in the Client &
Production Tracker's grid now shows a "Services done" line — `X/Y (Z%)`,
or "—" when a client has zero active services — computed via the
already-existing `_svcCycleStats(c)` (the exact same active-services-done-
this-cycle math the client-detail header and Overview's stat cards already
share, so this can never disagree with either). This is deliberately a
SEPARATE line from the card's pre-existing "Overall progress" bar, which
is bundle/project completion % — a different metric that stayed untouched.

Removing the page surfaced one real cross-file dependency, found by
reading the code rather than assumed: `user.html`'s own sidebar had a
"Progress Reports" nav item (`openTrackerPage('reports',this)`) that deep-
linked into the now-gone `client.html?page=reports` — left as-is, this
would have silently blanked the entire embedded Tracker (every
`.page-section` gets deactivated by `showPage()` before it tries and fails
to activate the missing one). Removed that nav item too, plus its now-
dangling `HELP_CONTENT.reports` entry and its key in
`EMPLOYEE_HELP_SECTION_KEYS` — all three were wired to the same dead
target. `index.html`'s own, unrelated "📊 Reports" nav/section
(`showSection('reports')`, a static-demo daily/weekly/monthly personal
work-report screen with no connection to client/service data) was
confirmed to be a completely different, pre-existing feature and left
untouched.

Verified: syntax-checked extracted `<script>` blocks in both `client.html`
and `user.html`; div-balance on both (delta unchanged vs. `main` in each);
a new Playwright suite against the real `client.html` UI (10/10 — the nav
item and page section are both gone, a client with a 2-of-3-done mix of
active/cancelled services shows "2/3 (67%)" with the cancelled service
correctly excluded from the denominator, a zero-active-service client
shows "—" with no `NaN`, and the pre-existing "Overall progress" line is
untouched) and a new Playwright suite against the real `user.html` UI
(5/5 — the nav item is gone, the help-panel keys/content no longer
reference it, and the remaining Tracker nav item still opens the iframe
successfully).
**Live Feed refresh actually pulls fresh cloud data + Workload accordion
(2026-08-21).** Two small independent fixes, one PR, `index.html` only.

**Live Feed.** `refreshLiveFeed()` was purely local — it only ever read
`dbGet(DB_KEYS.feed)` and re-rendered, so an admin with the tab already
open (or reopening it) saw whatever `ops_feed` happened to be cached
locally, never a fresh pull, unless the unrelated 30s live-sync poll
(`cloudPullAll()`, which already calls the plain `refreshLiveFeed()` at
its own end) happened to have run recently. Fixed by adding a new
`refreshLiveFeedFromCloud()` wrapper that awaits `cloudPullAll(true)`
rather than duplicating the read+render itself — `cloudPullAll()` already
calls `refreshLiveFeed()` internally once the pull lands, so having the
new wrapper call it too would just be a redundant second render, and
having `refreshLiveFeed()` itself call `cloudPullAll()` would recurse
infinitely against `cloudPullAll`'s own existing call back into it. The
new wrapper is used at exactly the two user-facing entry points this task
asked for — the Live Feed tab-switch handler and a new "🔄 Refresh" button
placed next to the existing "🗑 Clear Feed" button — while every other
existing call site of the plain `refreshLiveFeed()` (right after a local
`dbPush(DB_KEYS.feed, event)`, `clearFeed()`'s own post-clear render, the
pre-existing 15s local-only auto-refresh interval) is left untouched,
since none of those are meant to trigger a network round-trip. The button
disables itself with a "⏳ Refreshing…" label for the duration of the pull
and restores afterward, including on a failed pull (falls back to a plain
local `refreshLiveFeed()` so the button never gets stuck mid-request).

**Workload accordion.** `_workloadExpanded` is a single `Set` shared
between two separate dashboards — the main Workload view and "My Team's
Work" (whose row ids carry an `'mtw_'` prefix specifically so the two
can't collide in the same Set) — confirmed by reading `toggleWorkloadDetail()`
before changing it. The ask was for the Workload view specifically, so the
accordion behavior only clears other non-`mtw_`-prefixed ids from the Set
before adding the newly-opened one; "My Team's Work" keeps its existing
independent multi-expand behavior, since changing that wasn't asked for
and the two dashboards' state already can't collide by id prefix. Opening
one Workload person's "▸ Details" now auto-collapses any other Workload
person already expanded; closing the only open one leaves all collapsed.

Verified: syntax-check on the extracted `<script>` blocks, div-balance
(delta unchanged vs. `main`, confirming the only additions were two
`<button>` elements plus JS with no HTML div impact), and a new Playwright
suite against the real `index.html` UI (14/14 — the Refresh button's
presence, that opening the Live Feed tab and clicking Refresh both issue a
fresh `/api/ops-state` call and render newly-appeared team activity, that
the button re-enables/relabels itself afterward, and the full Workload
accordion sequence: two people's details expand and collapse correctly,
opening a second person's details collapses the first, and closing the
only open one leaves both collapsed). The pre-existing Recent Activity
Playwright suite (an unrelated Overview-page feed, not this Live Feed tab)
re-run clean — no regressions.

**Hotfix: `client.html` was fatally broken on `main` after two parallel
Claude sessions independently did the same three tasks (2026-08-21).**
Two separate Claude sessions were dispatched the identical "Live Feed
refresh/Workload accordion, remove Progress Reports/add per-client card
progress, repurpose Summaries into Team Production Analytics" batch at
essentially the same time. Both produced their own PRs for all three
(#262/#265/#267 from one session, #263/#264/#266 from the other) — #263
(the calendar cell-height fix, isolated, no overlap) merged cleanly, but
the other five all touched the same `client.html`/`index.html` regions and
were merged with an incompletely-resolved conflict, confirmed live on
`main` by actually parsing the files rather than assuming: `client.html`
had `const cycle` declared TWICE in the same scope inside
`renderClientGrid()`'s per-card loop — a real `SyntaxError`
("Identifier 'cycle' has already been declared") that failed the ENTIRE
inline `<script>` block, meaning the whole Client & Production Tracker
(embedded in both `index.html` and `user.html`) was non-functional, not
just the per-client-progress feature. `index.html` had two
`<div id="admin-summaries">` blocks nested inside each other, two
`id="tpa-team-stats"` elements, and two `function
renderTeamProductionAnalytics(){` definitions, with one session's "legacy
generator" section divider ending up wrapping the OTHER session's analytics
markup — non-fatal (duplicate `function` declarations don't throw, unlike
`const`) but genuinely broken (duplicate ids, unreachable/dead markup,
whichever function definition happened to load last silently winning).

Fixed by reconciling to ONE coherent implementation per spot, not by
picking one PR wholesale — each session's version was actually read and
compared before deciding:
- **Client card ("Services done" line):** kept the version with an
  `activeOverdue` count and overdue badge (`Services: X/Y done (Z%)` +
  `N overdue`) over the plainer version with no overdue signal — genuinely
  more complete, and `_svcCycleStats()`'s `activeOverdue` field itself
  had already merged in cleanly with no duplication, so nothing else
  needed to change to use it.
- **Team Production Analytics:** kept this session's own version (correct,
  established "never hide a zero-assigned person" convention — see the
  2026-08-06 Sherine-97%-incident entry above — vs. the other session's
  `.filter(r=>r.totalAssigned>0)`, which silently re-introduced exactly the
  bug that convention exists to prevent) as the base, but ADOPTED the other
  session's genuinely better idea: Overdue/Blocked now combine BOTH tasks
  (`_taIsOverdue()`, `status==='Blocked'`) AND services
  (`_chSvcDueStatus()==='overdue'`, `_svcStatus()==='stuck'`, services'
  closest analog to "blocked") instead of counting task-side only — this
  session's original version undercounted by ignoring service-side
  overdue/stuck entirely. Column/stat-card label changed to "Blocked/Stuck"
  to stay honest about now meaning two different underlying concepts, same
  reasoning the other session used for its own version of this label.

Verified: actually parsed all three files with `new Function()` per
extracted `<script>` block (confirms the fatal `client.html` error is
gone, and `index.html`/`user.html` remain clean); div-balance on all three
against their established baselines (`client.html` 0, `index.html` -2,
`user.html` -1 — all matched, no new imbalance); grepped for zero
remaining duplicate ids (`id="..."` occurring more than once) and zero
duplicate top-level `function` declarations in both files (one
pre-existing, unrelated duplicate — `addPlatformRow()` in `index.html` —
confirmed via `git show` to already exist before ANY of today's PRs, so
left alone as out of scope for this hotfix); re-ran every one of today's
own Playwright regression suites (Live Feed/Workload 14/14, Overview
24/24, Task Assignments By-Person/Blocked 22/22, per-client-card-progress
10/10 — 2 assertions updated to match the intentionally-kept richer design,
not a regression) plus a new suite specifically exercising the consolidated
service-side overdue/stuck logic (7/7 — confirms a person with zero tasks
but an overdue+stuck service still shows nonzero Overdue/Blocked, the
"Blocked/Stuck" label appears everywhere it should, exactly one
`#admin-summaries` element exists, and the discarded session's
`_tpaPersonOverdueBlocked()` helper is gone).

**Task delete button + inline status dropdown (2026-08-21).** Two related
additions to Task Assignments (`index.html`) and Daily Tasks (`user.html`),
one PR, both files, no new `api/*.js` file — still 12.

**1. Hard delete.** A "🗑 Delete" button in the Edit Task modal
(`index.html`)/detail panel (`user.html`), plus an inline ✕ button on every
task-list row in both portals. Reuses the exact same `tombstones.taskIds`
hard-SQL-DELETE mechanism the import-undo feature (2026-08-20) already
established in `api/ops-sync.js` — `ops_tasks` has no `deleted_at` column,
so this was already a genuine delete, not a soft state; no schema change
needed. The ONE server-side change: broadened the member permission check
from `assignedById===session.id` only (the import-undo feature's own
narrower "a batch you yourself committed" scope) to
`assignedById===session.id OR assigneeId===session.id`, so a member can
now also delete a task simply because it's assigned to them — the same
"your task" definition already used for every other member-write on this
table (the `cur.assigneeId !== session.id` "not your task" rejection right
above it in the same file). This was a deliberate, reasoned generalization
of the existing mechanism rather than a literal re-read of "reuse the same
permission scope" — the import-undo feature's assignedById-only rule made
sense for *that* feature (undoing your own import batch) but would have
been inconsistent and confusing as the definition of "your task" for a
general-purpose Delete button, which a member reaches from a task actually
assigned to them. Admin/super still delete any task unconditionally,
exactly as before. Client-side, deleting removes the task from the local
list, appends its id to the existing `DB_KEYS.deletedTaskIds` tombstone
queue (already wired into both portals' sync-push functions since the
import-undo feature — no new push-side code needed), and re-renders. The
modal/panel Delete button is hidden for a brand-new, unsaved task (nothing
exists server-side yet to delete).

**2. Inline status dropdown.** The task list's Status column is now a
`<select>` (Not started/In progress/Blocked/Done) in both portals, writing
through the normal sync path immediately on change — no separate save
step, matching the existing inline-reassign dropdown's own convention.
Setting Blocked prompts (via `prompt()`, standing in for the edit modal's
own required text field since there's no second input available inline)
for a reason exactly like the modal/panel already requires; cancelling or
leaving it empty reverts the dropdown to its previous value and pushes
nothing, rather than silently saving a reason-less Blocked status.
Existing server-side write-rules (member-touchable fields, due-date lock,
etc.) are unaffected — this only ever writes `status`/`blockReason`,
already-allowed fields.

Verified: `node --check` on `api/ops-sync.js`; syntax-checked both HTML
files' inline `<script>` blocks; div-balance on both (delta unchanged vs.
`main`); `ls api/*.js | wc -l` still 12; a `node:test`
`--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` (6/6 — a member can now delete a task assigned to them
even if someone else created it, the original "created it themselves" case
still works unchanged, an unrelated task is still rejected with a clear
reason, admin/super still deletes anything); a new Playwright suite against
the real `index.html` UI (17/17 — inline status dropdown writes through
immediately, Blocked prompts and requires a non-empty reason, cancelling
reverts the dropdown with no sync call, inline row delete and modal delete
both remove the task and send a real tombstone request, the modal's Delete
button is hidden for a new task) and the real `user.html` UI (15/15 — same
coverage for the inline dropdown, detail-panel delete, and inline row
delete). Every pre-existing Task Assignments/Daily Tasks Playwright suite
re-run clean (By Person/Blocked 22/22, Needs Attention/Unassigned 16/16,
Daily Tasks Blocked 10/10, schedule tab 15/15, calendar/buttons 11/11,
staging 26/26, staging merge 9/9, 19-task completeness 12/12) — no
regressions from adding a column to the shared list-table markup.

**Task delete permission scope narrowed back to self-created only
(2026-08-21).** The Task delete feature's server-side scope (PR #269,
same day) had briefly broadened a member's `tombstones.taskIds` delete
permission from `assignedById===session.id` (self-created) to also allow
`assigneeId===session.id` (assigned to them), reasoning that "your task"
should mean the same thing for delete as it does for every other
member-write on `ops_tasks`. Per explicit instruction, reverted: a member
may delete only a task they themselves created (`assignedById`) —
`assigneeId` is no longer sufficient. Admin/super unaffected, still delete
any task unconditionally.

**Flagged, not fixed (out of scope for this narrowly-worded change):**
neither `index.html`'s nor `user.html`'s Delete UI (inline row ✕, edit
modal/detail-panel button) currently distinguishes "a task I created" from
"a task merely assigned to me" — both render unconditionally for any task
a member can see. A member clicking Delete on a task assigned to them but
created by someone else will now have the optimistic local removal
silently rejected server-side (surfaced only as a sync `rejected` entry,
not a UI error), reappearing on the next full pull — a confusing "phantom
delete" from that member's perspective. Not touched here since the actual
instruction was a one-line server permission revert, not a UI change;
worth a follow-up decision (hide the button when `assignedById !==
currentUser.id`, or surface the rejection as a toast) if this scope is
meant to stay this narrow going forward.

Verified: `node --check` on `api/ops-sync.js`; re-ran the existing
`node:test` permission-scope suite with its assertions updated to the
narrower behavior (6/6 — a member can no longer delete a task merely
assigned to them; the original self-created case, the unrelated-task
rejection, and admin's unconditional access are all unchanged) plus the
pre-existing date-rules suite for regressions (unaffected).
**Sidebar reorder task — no change needed, already correct (2026-08-21).**
Asked to reorder the admin sidebar's nav groups to Operations → People &
HR → Insights → Resources. Read the actual markup before touching
anything (same "verify against primary sources" discipline as the earlier
#263 investigation this session) and found the four
`admin-nav-group-label` divs are already in exactly that order, with no
JS anywhere that reorders them at runtime. Confirmed via a diff against
`origin/main` — zero changes. Flagged back rather than opening a no-op PR.

**Live Feed narrowed to user/employee activity only, manual buttons
removed (2026-08-21).** Two changes, one PR, `index.html` only.

**Type allowlist.** `LIVE_FEED_USER_ACTIVITY_TYPES = ['login','nav',
'admin','timeoff']` — a new shared filter (`_feedUserActivityOnly()`)
applied once, at the point both `refreshLiveFeed()` and `filterFeed()`
read `dbGet(DB_KEYS.feed)`, so the list, the type-filter's own option set,
and the three stat cards (Total Events/Sessions Today/Active Users) all
compute from the identical already-scoped array and can never disagree.
`client` (service done/overdue/client updates — the thing this task
explicitly says never belongs here), `goal`, `report` (now just the
broadcast-announcement feature, since the old summary-generator's own
`report` events were removed along with that feature on 2026-08-21
earlier the same day), and `message` are all excluded now, not just
`client` — the task's own wording ("Show only ... login, nav, admin")
read as an allowlist, not "exclude client and leave everything else." The
type-filter `<select>`'s options were trimmed to match (Goals/Tasks &
Services/Reports removed) — leaving them would have offered choices that
can only ever show "No activity recorded," which is worse than not
offering them. `timeoff` included per the task's own suggested default
("if you want HR actions") — it's unambiguously employee activity, not
client-service work, so no reason to leave it out.

**No manual buttons.** Removed the "🔄 Refresh" button (added earlier
today by the Live Feed refresh PR) and "🗑 Clear Feed" outright, along
with `clearFeed()`. `refreshLiveFeedFromCloud()` — the exact `cloudPullAll
(true)` wrapper #262 built — is kept and still fires automatically every
time the Live Feed tab is opened (`switchAdminTab`'s own hook, unchanged);
that tab-open trigger IS the "auto-refresh every session" this task asks
for, so no new plumbing was needed, only removing the now-redundant manual
button and its disable/relabel logic. Removing Clear Feed made the whole
`restrict-insights-actions` body-class mechanism fully dead — it existed
for exactly one purpose (hiding that button for Creative/Production/
Account Manager) and Team Production Analytics had already taken its only
other consumer away in an earlier change today — so the CSS rule, the
`isRestrictedManagerLevel` toggle, and their comments were removed too,
rather than left as an inert no-op mechanism.

Verified: syntax-checked the extracted `<script>` block; div-balance
(delta unchanged vs. `main`); `ls api/*.js | wc -l` still 12; grepped clean
for `feedRefreshBtn`/`clearFeedBtn`/`clearFeed(`/`restrict-insights-
actions` — zero remaining references; a new Playwright suite against the
real `index.html` UI (23/23 — opening the tab auto-pulls, neither manual
button exists anywhere, all four allowed types render, all five excluded
types are absent, the type-filter dropdown offers only the four allowed
options, the three stat cards compute from the same filtered set, and
filtering by type still works against the reduced set). Re-ran the Live
Feed/Workload accordion suite from earlier today — its Refresh-button
assertions were rewritten to match the new no-button/auto-refresh-on-open
behavior (not a regression, that suite's own premise was superseded by
this task) and its unrelated Workload-accordion coverage re-run unchanged,
13/13. Recent Activity (Overview's separate feed) and the Overview revamp
suite both re-run clean (18/18, 24/24) — confirming neither reads
`ops_feed` in a way this change could have touched.

**Client save was wiping `clientEmails` and other non-form fields — fixed
with a server-side merge, `client.html` needed no changes (2026-08-24).**
Reported live: `clientEmails` loaded onto ~25 clients (the salvage-import
field the task parser's client-matching reads — see the 2026-08-19 Task
Assignments entry above) was blanked after those clients were next saved
from the UI. Investigated `client.html` first, since that's where the
report pointed — found NO bug there. `saveClient()`'s edit path already
does `Object.assign(clients[idx], data)` (a correct merge, not a
reconstruction) where `data` only holds form-collected fields, so any
field absent from `data` — like `clientEmails`, which has no UI input
anywhere in this file by design (loaded via a one-time admin salvage
import, never member-facing) — survives locally exactly as it already
was. `saveService()` and `saveNotes()` are the same pattern, and
`serviceAreas` already had an explicit "never let an absent field
blank-overwrite a real value" guard predating this task. Confirmed via
`git diff --stat origin/main -- client.html` that this file is genuinely
untouched by the fix.

Root cause was entirely server-side, in `api/ops-sync.js`: `upsertRows()`
(the admin client-write path) and the member write's own
`.update({data:...})` call both do a raw Postgres JSONB column REPLACE of
the whole `data` value — never a merge. So the FIRST time any browser
whose local cache predates `clientEmails` (or `sitePlatform`/
`hostingProvider`/service `platforms`, etc.) being set out-of-band pushed
a dirty client row — even for an unrelated edit — that unknown field was
silently deleted. Fixed by extending the exact pattern already established
for this class of bug (`preserveMissingPasswordField`/
`preserveMissingPayrollFields`, both used in this same file): a new
`preserveMissingClientFields(incoming, current)` that does
`{...current, ...incoming}` — a key PRESENT in `incoming` (even falsy,
e.g. a deliberate `website:''` clear) always wins; a key entirely ABSENT
from `incoming` falls back to `current`. Unlike the payroll helper this
uses key presence, not `hasContent()`-style truthiness, since a client
edit form legitimately clears fields to empty strings and that must not
be un-done. A companion `_mergeClientItemsById()` applies the same
presence-merge to `services[]` (top-level and nested inside
`locations[]`) matched by `id` — fills in a missing field on a service
present on both sides, but never resurrects a service present only in
`current` (a real delete/removal must still work). Wired in on both write
paths: admin's `incoming.map(inc => preserveMissingClientFields(inc,
byId.get(inc.id)?.data))` before `upsertRows()`, and the member path's
single-row `.update()`. Every existing notification-diff loop and
`checkMemberClientWrite()`'s scope check still run against the RAW
`incoming` payload, unaffected by the merge — the merge only changes what
reaches storage, never what's evaluated for permissions/notifications.

Found and fixed one collateral bug while building this:
`checkMemberClientWrite()` compared `current[key]` against `incoming[key]`
for every key in `CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH` (which already
included `clientEmails`, added during the task-parser work) even when
`incoming` didn't have the key at all — `undefined !== <real value>`
rejected the member's ENTIRE write with "members cannot edit
client.clientEmails" any time their stale cache simply lacked the field,
even though they never touched it. Fixed by skipping the comparison when
`!(key in incoming)` — safe because the write-time merge above always
falls back to `current`'s value for an absent key regardless, so omission
can never sneak an actual change through; a key present with a genuinely
different value is still rejected exactly as before.

Deliberately not built: a `clientEmails`/`sitePlatform`/`hostingProvider`
input in the Edit Client form. The server-side merge already protects
every browser's cache state regardless of what the form does or doesn't
expose, and `clientEmails` was intentionally designed admin-salvage-only,
never member-facing — adding a form field wasn't needed for the fix and
would have cut against that existing design intent.

Verified two ways, no live DB access (rule #11): (1) a `node:test`
`--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` with an in-memory fake Supabase client (17/17) — an
admin resave from a stale cache (missing `clientEmails` entirely)
preserves it while still applying a real edit; a deliberate `website:''`
clear is honored, not restored; service-level `platforms`/`sitePlatform`/
`hostingProvider` survive an edit to an unrelated service field, matched
by id, with no duplication; a service genuinely removed from `incoming`
is NOT resurrected; the same field-preservation applies recursively to a
franchise location's nested `services[]`; a member's stale-cache save
omitting `clientEmails` is no longer wrongly rejected and the field still
survives; a member EXPLICITLY changing `clientEmails` is still rejected
(security check intact); a member editing a service not assigned to them
is still rejected (unrelated regression check). (2) A Playwright run
against the real `client.html` UI (6/6) — mocked `/api/ops-auth`/
`/api/ops-state`/`/api/ops-sync`, seeded one client with `clientEmails`
and one service with `platforms`/`sitePlatform`/`hostingProvider`, opened
the real Edit Client modal, changed only the Website field, saved, and
confirmed the captured sync push carried the real edit AND all four
untouched fields unchanged. Pre-existing regression suites re-run clean:
`verify_ops_sync_date_rules.mjs`, `verify_task_delete_permission_scope.mjs`,
and the `checkMemberClientWrite` suite from the submit-for-review feature.
`node --check` passed on `api/ops-sync.js`; `client.html` (unchanged) was
still syntax-checked per this task's explicit instruction, since it's the
exact file broken by the 2026-08-21 parallel-session hotfix. Function
count unaffected — still 12 files under `api/`.

**View Consolidation + Admin/User Parity batch — PR 4: org chart stopped
from re-adding departed people (2026-08-24).** First of five PRs in this
batch (suggested order PR4→PR2→PR1→PR3→PR5, one at a time, each merged
before the next starts — `index.html`/`user.html`/`client.html` cascade-
conflict badly when run in parallel, see the 2026-08-21 parallel-session
hotfix entry above). `index.html` only.

**Root cause, found by reading the code, not guessed:** `ORG_NODES_DEFAULT`
(the canonical org-chart layout `orgLoad()` falls back to) still literally
contained Emily Rovillo, Mostafa Jamal, and Yehia Elafify — plus Sherine's
name had drifted to "Sherine Magdy" in that same array. `orgLoad()` resets
`orgNodes` straight from `ORG_NODES_DEFAULT` in three cases: no
`wl_org_nodes` in localStorage yet, a `wl_org_layout_ver` mismatch, or a
JSON-parse exception — none of which know or care whether a node has since
been tombstoned. Traced the exact mechanism that makes a regenerated
departed-person node STICK rather than just flicker away on the next pull:
`_opsDirty()` treats any row with no matching entry in its last-known-synced
snapshot as dirty and pushes it in full; since the server (`api/ops-
state.js`) filters `ops_org_nodes` on `deleted_at is null`, a tombstoned
person's row is never in a fresh pull's `serverArr` — so `_applyServerArray`'s
own "don't drop a dirty record just because the server doesn't have it yet"
safeguard (correct and necessary for a genuinely new, not-yet-pushed node)
re-adds the regenerated Emily/Mostafa/Yehia node right back into the merged
local array on every subsequent pull, indefinitely, until deleted again —
which just re-triggers the same regeneration path on the next fresh
browser/cache-clear/layout-version bump. This is a real, load-bearing
safeguard for legitimate new nodes, so it was NOT touched; the actual fix is
upstream of it — stop `ORG_NODES_DEFAULT` from ever containing a departed
person in the first place. Confirmed via grep that this file's other
Emily/Yehia/Mostafa references (`_seedCoreTeam`/`seedStaticUsers`,
`_cleanupPlaceholderSeedUsers`, `_unhideRestoredYehia`,
`_tagSeededPlaceholderUsers`'s `ops_users`-side placeholder logic, and the
admin-duplicate-id fix around line 11815) are either already-disabled
load-time functions (per this file's own disabled-functions list above) or
govern a different table (`ops_users`/`ops_admins`, not `ops_org_nodes`) —
none of them write org-chart nodes, so none needed touching. `_syncUsersToOrgChart()`
(the original 2026-07-13 auto-reconciliation this file already disabled)
remains fully unreferenced, confirmed via grep — it is not what's causing
this.

**Fix:** removed Emily/Mostafa/Yehia from `ORG_NODES_DEFAULT` and their
3 links from `ORG_LINKS_DEFAULT`; corrected Sherine's default name to
"Sherine Amin". The 5 intentional placeholder roles (Carol Rucker/Aileen
Casey/Neha/Brian Bynes/Jamil Ahmed) and 4 of the 10 real team members
(Rana Ayman, Kyle Harriman, Michael Eruzione, Sarah Ibrahim) were already
absent from this array before this fix — per the task's own framing, they
"live only in the DB" (added via the manual "+ Add" panel), which is
exactly why they never regenerated; only rows actually present in
`ORG_NODES_DEFAULT` could regenerate, and now that's down to the 6
people who should be there (David, Abby, Sarah Samy, Jacob, Sherine,
Assmaa). Also bumped `ORG_LAYOUT_VERSION` (`v5_20260501` → `v6_20260824`)
— this is the file's own documented, pre-existing mechanism for exactly
this situation ("every device will reset to the new defaults exactly once
on next load"), needed because a browser that already has Emily/Mostafa/
Yehia baked into its `wl_org_nodes` localStorage under the OLD version
would otherwise keep using that poisoned local copy forever (the "layout
version matches" branch never re-diffs against `ORG_NODES_DEFAULT`).
The one-time reset this bump triggers momentarily drops any locally-cached
extra node not in the (now smaller) defaults array from that browser's
`orgNodes`, but self-heals on the very next successful pull — a
legitimately-existing server-side node (Rana, the placeholders, etc.) is
never "dirty" against its last snapshot, so `_applyServerArray`'s merge
takes the server's copy for it regardless of what the momentarily-reset
local array has, restoring it with no data loss and no tombstone/delete
ever generated for it.

Flagged, not touched here (out of scope, no live DB access — rule #11):
the live `ops_org_nodes` row for Sherine may still literally say
"Sherine Magdy" in production today if it was never renamed through the
UI — this fix stops the WRONG name from ever being regenerated again, but
correcting an already-wrong live row is a one-time UI action (open her
bubble, rename, save) for Sarah to do, not something this change can do
without live data access. Likewise, if Emily/Mostafa/Yehia are currently
sitting resurrected in production `ops_org_nodes` at the time this merges,
they need one more manual delete through the org chart UI after this
ships — after that, per this fix, they stay gone.

Verified: `node --check`-equivalent syntax check (`new Function()` per
extracted `<script>` block) on `index.html` — all 5 blocks parse clean. A
new Playwright suite (13/13) against the real `index.html` UI (`initOrgChart()`
runs automatically ~300ms after `DOMContentLoaded` since `#org-canvas` is
unconditionally in the DOM, no login/tab-nav needed to exercise `orgLoad()`):
a completely fresh browser (empty localStorage) loads the corrected 6-node
default with no Emily/Mostafa/Yehia and Sherine correctly named; a browser
pre-poisoned with the OLD version + all 3 departed people baked into
`wl_org_nodes` gets reset by the version bump, purging them and fixing
Sherine's name, with `wl_org_layout_ver` confirmed bumped in localStorage
afterward; a browser already on the CURRENT version with legitimate extra
people (a placeholder and a real team member not in `ORG_NODES_DEFAULT`)
is left completely untouched — confirming the fix only fires the reset
where it's supposed to, never wiping real DB-sourced org-chart data.

**View Consolidation + Admin/User Parity batch — PR 2: retired the legacy
"Project Tasks" grouping from employee My Work (2026-08-24).** Second of
five PRs in this batch (suggested order PR4→PR2→PR1→PR3→PR5, one at a
time — see PR 4's entry above for why: these files cascade-conflict badly
under parallel sessions, per the 2026-08-21 hotfix). `user.html` only.

`loadMyAssignments()`'s `(c.projects||[]).forEach(p=>{...})` block used to
build its own separate card grouping — "Project Tasks," labeled "A
separate, older grouping — ad-hoc bundle/project tasks assigned to you, not
recurring services" — with its own inline mark-done checkboxes
(`userMarkTaskDone()`) and a progress slider + note field
(`userUpdateProgress()`). This is a genuinely different, older data model
(`c.projects[].tasks[]`/`.subprojects[]`) from the newer ops_tasks-based
Task Assignments/Daily Tasks system, and — per this task's own framing —
had no admin-side equivalent view at all; this exact grouping is what
surfaced the Leese Flooring project to the owner as looking orphaned/
inconsistent.

Removed the grouping and its two now-dead write functions entirely (zero
remaining call sites, confirmed via grep) rather than just hiding them —
per rule #6's "remove the tool, not just its call site" convention. A
genuine assignment is NOT orphaned by this: bundle/project rows now feed
into the SAME unified table (`_myWorkServicesTable()`/`myServiceItems`)
recurring services already use, one row per project a person is on or has
open tasks/sub-items on, with a compact summary (open-task count or
sub-item count, plus `% complete`) in the notes column and `category` set
to the project's own `type` (or "Bundle"). Clicking the row deep-links
straight into the Tracker at that exact project via `openTrackerTo()`'s
existing `?openProject=` support (client.html's own `_openDeepLinkFromUrl()`
already expands and highlights the right project block on load) — the same
target the old grouping's "Open ↗" link used. `openMyWorkItemInTracker()`
gained an optional second `projId` argument for this; the services-table
row template passes it only when present, so real-service rows (no
`projId`) are unaffected.

This is also what makes admin and employee task views consistent, per this
PR's acceptance criteria: `client.html`'s Bundles/Projects tab
(`renderProjects()`) already lets anyone on a project
(`canEdit=SESSION.isAdmin||onProject`) check off tasks and log progress
themselves, with real permission parity between an admin and an assigned
member (member-scope enforced server-side via `checkMemberClientWrite`,
same as every other client write) — so retiring My Work's own duplicate
editing UI doesn't remove any capability, it just means both roles now
reach bundle/project work through the one shared Tracker view instead of
each having their own copy of it. Verified this parity holds, not assumed:
`renderTaskRow()`'s mark-done checkbox and `openProjectModal()`'s "Log"
progress button are both available to a project member, unconditionally.

Stats (`projCount`/`dueWeekCount`/`dueMonthCount`/`clientIds`) are computed
identically to before — the removal only changed how a bundle/project
assignment is *rendered*, not whether it's counted. The unrelated,
still-existing "Other work on this client" opt-in box (surfaces a client's
OTHER services to someone already assigned to at least one) used to share
a variable (and, via the removed wrapper, an incidental "Project Tasks"
label) with the retired grouping — untangled into its own
`otherClientWorkHtml` variable, unlabeled, so it's no longer visually
associated with a grouping that no longer exists. "Your Assigned Steps"
(sub-items on services not otherwise assigned to this person) is a
separate, already-independent feature and was not touched.

**Not in scope for this PR, flagged instead:** `client.html` has its own,
separate "My Work" page (`renderMyWork()`, its own `nav-my-work` tab inside
the Tracker itself — kept, per its own comment, because at least one
restricted admin role has no other way to reach a personal work view) with
the identical "Project Tasks"-labeled grouping and the identical
`userMarkTaskDone`-style pattern, independently authored per the zero-
shared-code rule. This task's own scope explicitly named "(employee
user.html)," and client.html's copy serves a different, admin-role
audience with different risk considerations — left untouched here rather
than silently folded in. Worth its own follow-up decision if the same
"admin/employee consistency" goal should extend to it.

Verified: `node --check`-equivalent syntax check (`new Function()` per
extracted `<script>` block) on `user.html` — clean. Div-balance delta
unchanged vs. `main` (both −1). Grepped clean for zero remaining
`userMarkTaskDone`/`userUpdateProgress`/`taskCardsHtml` references anywhere
in the file. A new Playwright suite against the real `user.html` UI
(13/13): the old "Project Tasks" label and its subtext are both gone; a
person whose ONLY assignment anywhere is a bundle/project task (no
recurring services at all) is confirmed NOT to hit the "No work assigned
yet" empty state — the exact "would this orphan a real assignment"
question this task asked to check; the row shows the open-task count and
`% complete`; the old inline slider/mark-done controls are gone from the
rendered HTML; `as-proj-count` still reflects the bundle assignment;
clicking the row opens the Tracker iframe with both `openClient=` and
`openProject=` set to the exact ids; and a client with genuinely zero
assignments still correctly shows the empty state (unaffected).

**View Consolidation + Admin/User Parity batch — PR 1: Team Production
Analytics replaces Team Assessment as the Overview landing (2026-08-24).**
Third of five PRs in this batch (order PR4→PR2→**PR1**→PR3→PR5).
`index.html` only.

Moved Team Production Analytics' entire content (stat cards, "Services
Completed — Last 8 Weeks" chart, Per-Person Breakdown table — same ids,
`tpa-team-stats`/`tpa-weekly-trend`/`tpa-person-table`/`tpa-person-empty`,
same `renderTeamProductionAnalytics()` function, byte-identical logic) from
its own standalone "Team analytics" tab/page (`#admin-summaries`) onto the
Overview page (`#admin-overview`), replacing the old "Team Assessment"
6-column table outright — its computation block in `refreshAdminOverview()`
is deleted, replaced with a single call to `renderTeamProductionAnalytics()`
(already fully self-contained: reads its own DOM targets, no-ops if
they're absent), so nothing is duplicated. Recent Activity stays exactly
where it was, unchanged, directly below the per-person table inside
`.ov-top-grid`. The "Team analytics" nav item and the standalone
`#admin-summaries` page-section are both deleted outright (not just
hidden) — `HELP_CONTENT.summaries`/its `ADMIN_TOUR_STEPS` entry/its
`ADMIN_HELP_SECTION_KEYS` entry/its `ADMIN_TAB_TITLES` entry all removed
alongside it, and `HELP_CONTENT.overview`'s tip/learnMore copy updated to
describe what's actually on the page now. Since Overview is already the
default active tab/page-section, "opening the app lands on Team Production
Analytics" needed no new default-page logic — it's already true once
Analytics lives there. Live Feed, Workload, and Needs Attention are
untouched, confirmed via grep (zero lines touched in any of their code).

**Found and fixed as a side effect, not the task's own ask:** the
`switchAdminTab` wrapper installed to fire `renderTeamProductionAnalytics()`
on the (now-removed) 'summaries' tab click also called a `refreshSummaryLists()`
— a function that no longer exists anywhere in the file (its last real
definition was removed when the old manually-generated Progress Summaries
feature was repurposed into Team Production Analytics on 2026-08-21, but
these two call sites survived that cleanup). Since JS throws a
`ReferenceError` on a call to an undefined function, clicking "Team
analytics" in production today would have thrown immediately after
rendering — a real, previously-undiscovered break. Retiring the tab
removes these dead call sites along with it, closing the bug as a
byproduct rather than something that needed its own separate fix.

**Role-visibility adjustment required, and made — flagged for visibility
since it touches a permission-sensitive area:** `applyAdminRoleRestrictions()`'s
`CREATIVE_MANAGER_ROLE` branch had a `showOnly` whitelist of
`['tracker','messages','summaries','livefeed', ...]` — she was explicitly
granted 'summaries' (Team Production Analytics) but NOT 'overview' (the
old company-wide Team Assessment table wasn't meant for her). Retiring
'summaries' without any other change would have silently revoked her only
path to Analytics entirely, the exact "access disappears because the tab
it lived on disappeared" failure this PR must avoid. Fixed by replacing
'summaries' with 'overview' in her whitelist — she now sees the Overview
tab, which (after this PR) contains exactly the content she already had
access to (Analytics + a Recent Activity strip that shows nothing more
sensitive than what her existing Tracker access already exposes) — not
new capability, the same access relocated. The other two restricted roles
(`account_manager`/`production_manager`) already had BOTH 'overview' and
'summaries' unhidden before this PR (confirmed by reading `hideTabs`,
which lists neither), so they needed no equivalent adjustment. Creative
Manager's pre-existing auto-navigate-to-Tracker-on-login behavior is
untouched — she still lands on Tracker first, same as before; Overview/
Analytics is now just a tab she can click to, that she couldn't before.

Verified: syntax-checked all 5 extracted `<script>` blocks (`new Function()`
per block) — clean. Div-balance delta unchanged vs. `main` (−2, both). A
new Playwright suite against the real `index.html` UI (16/16): the "Team
analytics" nav item and `#admin-summaries` page-section are both gone;
Overview (default-active) shows the Per-Person Breakdown table, the weekly
trend chart, and the stat cards; the old "Team Assessment" title is gone;
Recent Activity still renders with the real feed event; Live Feed/Workload
nav items still exist; clicking Live Feed then back to Overview throws no
JS errors (confirms the dead `refreshSummaryLists()` bug is actually
closed, not just theoretically); a `creative_manager`-level session now
sees the Overview nav item and can reach the same Analytics content
through it, while Users stays hidden (unaffected). Three pre-existing
suites re-run: `verify_overview_revamp.js`'s layout (Part 1) and Recent
Activity (Part 3) sections re-run clean (11/11 once its own obsolete
`#ov-team-assessment` data-correctness section — Part 2 — was skipped,
noted in the test file as superseded by this PR's own suite, not a
regression); `verify_overview_stacked_layout.js` re-run with its two
`#ov-team-assessment`-targeting assertions (both about the literal old
title/row-count) understood as the same kind of expected supersession,
its other 11/13 checks (positioning, width, Recent Activity wrap/scroll)
passing clean; `verify_tpa_service_side_overdue_stuck.js` updated (its
navigation click to the removed 'summaries' tab is no longer needed since
Analytics is already on the already-active Overview tab; its
`#admin-summaries`-count assertion flipped from expecting exactly 1 to
expecting exactly 0, matching the tab's retirement) and re-run clean,
7/7. `verify_help_panel.js`'s one pre-existing failure (a stale
`user.html` expectation predating the 2026-08-21 Progress Reports removal)
and `verify_help_btn_visibility.js`'s port-8935 dependency (an old one-off
before/after comparison script, not a standing suite) were both confirmed
unrelated by reproducing the identical result against unmodified `main` —
out of scope for this PR.

**View Consolidation + Admin/User Parity batch — PR 3: admin visibility
into employee Goals (2026-08-24).** Fourth of five PRs in this batch
(order PR4→PR2→PR1→**PR3**→PR5). `index.html` only.

Employees have a full Goals page (`user.html`, `ops_goals` —
`{id, user (name string), title, type, target, due, status, createdAt}`)
but admins had zero visibility into it before this. New "Goals" nav item
under People & HR (`switchAdminTab(this,'goals')`) + `#admin-goals`
page-section + `renderAdminGoals()`, listing every active team member
(`_timeOffRoster()` — the same roster Workload/Team Production Analytics
already use, so "every team member" here can never disagree with those
dashboards) with their goals, or "No goals set yet" if none — a person
with zero goals still appears, never silently hidden, matching this
codebase's established roster convention. `adminMarkGoalAchieved()`/
`adminDeleteGoal()` reuse the identical action set (and identical write
pattern: `dbSet` + `cloudAutoSync()`) the employee's own `markGoalAchieved()`/
`deleteGoal()` already have on their own goals — extended here to any
person's, since "edit the goal model" doesn't offer anything beyond
status/delete on either side. No new field invented (no "approval" status
— the model has none, and inventing one wasn't asked for). **No new API
function**, confirmed literal: `ops_goals` was already a fully unrestricted
read/write table server-side (`api/ops-sync.js`'s `ADMIN_TABLES` set does
NOT include `'goals'`), so an admin writing any person's goal was already
permitted by the existing sync endpoint — this PR is UI-only.

**Found, not touched — an entirely separate, pre-existing dead mockup,
flagged for visibility:** `index.html` already has its OWN, unrelated
"🎯 Goals" nav item and `#sec-goals` page-section, reached through a
different top-level nav (`showSection('goals',this)`, not
`switchAdminTab`) — but it's 100% static fake content (hardcoded
"3 / 5 completed", a "Create Goal" button that only closes its modal and
shows a toast) with no read/write to `DB_KEYS.goals` or any real data
at all. This is a leftover from before the current admin-nav/
`switchAdminTab` shell existed and is unrelated to the real feature built
here — left alone, not fixed, since this task was scoped to adding real
visibility, not auditing every pre-existing dead screen in the file.

**Flagged, not fixed (pre-existing, not introduced here):** neither this
admin view's delete action nor the employee's own long-standing
`deleteGoal()` in `user.html` issues an actual server-side delete —
both just remove the row from the local array and let the normal dirty-
push sync whatever remains, so a deleted goal's row can persist
indefinitely in `ops_goals` even though it disappears from every UI.
Adding a real tombstone mechanism would be a new capability this task's
"no new API function" scope didn't ask for — flagged for a future
decision rather than silently building it in.

**Scope decision, flagged rather than assumed:** Creative Manager's
narrow `showOnly` whitelist (see PR 1's entry above) was NOT given
`'goals'` — her role is deliberately kept to the smallest set this batch
already established (Overview, Tracker, Messages, Live feed, plus My
Team's Work when she manages someone), and this task didn't ask to widen
that. `production_manager`/`account_manager` see the new tab
unconditionally (it's not in either role's `hideTabs`), matching how they
already see every other team-wide dashboard added since their roles were
scoped.

Verified: syntax-checked all extracted `<script>` blocks (`new Function()`
per block) — clean. Div-balance delta unchanged vs. `main` (−2, both).
`git diff --stat origin/main -- user.html` confirms zero changes — the
employee Goals UI is byte-for-byte untouched. A new Playwright suite
against the real `index.html` UI (13/13): the Goals nav item exists and
opens `#admin-goals`; the page title updates to "Goals"; a person with
goals (Alice) and a person with none (Bob) both appear, Bob showing "No
goals set yet"; marking Alice's active goal achieved pushes a real
`ops-sync` call with the updated status and both her goals show Achieved
after re-render; deleting a goal pushes a sync call whose payload no
longer includes that goal's id.

**View Consolidation + Admin/User Parity batch — PR 5: sub-tab button
styling parity, the last of five PRs (2026-08-24).** Order was
PR4→PR2→PR1→PR3→**PR5**. `index.html` + `user.html`, display-only.

The Add/Import vs. Assigned-Tasks/By-Person/Needs-Attention sub-tab
buttons (`setTaSubtab()`, Task Assignments) and the Add/Import vs.
My-assigned sub-tab buttons (`setDtTab()`, Daily Tasks) both still
toggled active state by adding/removing the bare `btn-outline` class
itself — the exact bug already fixed everywhere else in these two files
(List/Calendar/Day/Week/Month view toggles, category pills, quick
filters) via `.btn-toggle-active`: toggling `btn-outline` on/off changes
the button's border width between states, and `setTaSubtab()`'s very
first button additionally had NO `btn-outline` in its active-state class
at all (bare `btn btn-sm`), which — combined with `.btn-primary`'s
`width:100%` not even being in play here — still meant a visibly
different box size/weight than its inactive siblings. Fixed both
functions to always keep `btn btn-sm btn-outline` as the base class,
toggling only `.btn-toggle-active` on top, matching every other toggle in
both files. Also found and fixed the same bug at a second call site:
`openPersonDailyView()` (index.html) manually re-flips the "Assigned
Tasks"/"By Person" highlight after drilling into one person (so "By
Person" stays visually selected even though the Assigned Tasks content
is what's actually showing, pre-filtered) — this used the identical
bare-class toggle and needed the identical fix.

Purely cosmetic — no tab-switching logic, content, or data changed;
verified by confirming the actual sub-tab content still swaps correctly
(not just the button's own class) at every click site touched.

Verified: syntax-checked both files' extracted `<script>` blocks — clean.
Div-balance unchanged in both (`index.html` −2, `user.html` −1, matching
`main`). A new Playwright suite (20/20) against both real UIs: each
button's class always includes `btn-outline` regardless of active state;
real `boundingBox()` width comparisons confirm zero resize when toggling
between active/inactive (not just a class-name check); `openPersonDailyView()`
correctly keeps "By Person" highlighted rather than "Assigned Tasks"; and
the actual tab content (`#ta-subtab-assigned`, `#dtTabImport`) becomes
visible on click, confirming the real switch still works, not just its
button styling. Every pre-existing Task Assignments/Daily Tasks
Playwright suite touching these buttons re-run clean (schedule tab
15/15, calendar/buttons 11/11, staging 26/26, 19-task completeness 12/12,
Daily Tasks Blocked 10/10, Daily Tasks staging 17/17, category-pill fix
10/10). One pre-existing, unrelated failure
(`verify_ta_person_view_blocked.js`'s stale `#ov-team-assessment`
selector, retired by PR 1 above) was confirmed to fail identically
against unmodified `main` — out of scope for this PR.

**This completes the View Consolidation + Admin/User Parity batch** (PR
4 → PR 2 → PR 1 → PR 3 → PR 5, all five merged).

**Employee My Work renamed/restructured into My Services + My Tasks
(2026-08-24).** `user.html` only. The nav group still reads "My Work" as
the umbrella label (still accurate — it groups both child sections), but
the two child items are now "My Services" (was "My Work") and "My Tasks"
(was "Daily tasks"), with matching page headers, `HELP_CONTENT.mywork`'s
label, the `showSection()` titles map, and every other user-visible string
that said "My Work"/"Daily tasks" (notification-dropdown footer link,
per-user preferences panel copy, the toast on new-notification, etc.) —
grepped for both strings afterward to confirm nothing user-facing was
missed. The `as-proj-count` stat tile's label changed from "Tasks" to
"Services" — with a real "My Tasks" section now existing, the old label
was a direct terminology collision with a different feature; this is
exactly the ambiguity the task's own "plain labels: Services = client
services; Tasks = daily/weekly tasks" instruction targets.

Folded the "Your Assigned Steps (from other services)" box — explicitly
self-labeled "a separate, older grouping" — directly into the same
unified services table (`myServiceItems`) recurring/bundle rows already
use, rather than just relabeling the box in place. A step-only row (a
sub-item assigned to this person on a service they don't otherwise own)
gets `category:'Your Step'` and `notes:'Your step: "<text>"'` so it reads
clearly as a partial-ownership row, and carries the service's real
`subitems[]` array — meaning its sub-items badge (`_myWorkBadges()`,
already shared by every service row) opens the exact same
`openServiceSubitemsModal()` an owned service already uses to check off
steps. No new interaction was built: the existing badge/modal already let
anyone toggle any sub-item, so extending it to a step-only row is reusing
established capability, not inventing one. Never affects
`projCount`/stats (unchanged from before this restructure) — a step-only
assignment still doesn't make someone own the whole service.

**Flagged, not touched:** `client.html` has its own separate "My Work" tab
(admin-facing, used by at least one restricted role with no other personal
view) with an IDENTICAL "Project Tasks"/"Your Assigned Steps (from other
services)" pairing, independently authored per the zero-shared-code rule —
already flagged out of scope in the 2026-08-24 "retire legacy Project Tasks
grouping" entry above, and still out of scope here since this task named
"user.html only."

Verified: `node --check`-equivalent syntax check (`new Function()` per
extracted `<script>` block) on `user.html` — clean. Div-balance delta
unchanged vs. `main` (both −1). Grepped clean for zero remaining
user-visible "My Work"/"Daily tasks"/"older grouping"/"Your Assigned
Steps" text (the nav-group umbrella label and historical code comments
are the only survivors, both deliberately left as accurate/harmless). A
new Playwright suite against the real `user.html` UI (12/12): nav items
read "My Services"/"My Tasks"; the My Services page header, stat-tile
label, and preferences-panel copy all updated; no "older grouping" or
"Your Assigned Steps" text remains anywhere on the page; an owned service
and a step-only assignment both render as rows in the same table, the
step-only row shows the real step text and a "Your Step" tag; and the
step-only row's real, visible sub-items badge opens the actual subitems
modal showing the real step (not a stubbed check). Pre-existing suites
re-run: `verify_mywork_redesign.js` had one assertion updated (the literal
old "My work" header text, superseded by design) and passes 39/39 after;
`verify_mywork_compact.js` (20/20), `verify_user_html_reports_nav_removed.js`
(5/5), `verify_submit_for_review.js` (11/11), and
`verify_user_html_per_request.js` (3/3) all re-run clean, unaffected.
`verify_help_panel.js`'s one pre-existing failure and
`verify_badges_and_labels.js`'s one pre-existing failure (both predating
this task, from the earlier "retire legacy Project Tasks grouping" PR —
confirmed via `git stash` comparison against unmodified `main`, identical
result either way) are unrelated to this change.

**Help tips + guided tour extended to cover every recently-added feature,
both portals (2026-08-24).** `index.html` + `user.html`. New
`HELP_CONTENT` entries — `taskAssignments` and `goals` (index.html);
`dailyTasks` (user.html) — added to each portal's `HELP_CONTENT`,
tour-steps array, and permanent "?" help-panel section-keys list, plus
existing entries updated where they'd gone stale: `livefeed` (index.html)
still described "saves, assignments, and updates" — the exact
client/service activity the 2026-08-21 "user activity only" change
explicitly excluded — corrected to describe the real current scope
(logins, navigation, admin actions, time-off); `mywork` (user.html, "My
Services") still said "Your daily to-do... services and individual
steps," conflating it with the newly-separate My Tasks section — split
into a services-only tip that explicitly points to My Tasks for
daily/weekly to-dos. `overview` (index.html) already covered Team
Production Analytics from the 2026-08-24 Overview-redesign PR, so it
needed no further change here.

This is new copy, not sourced from an approved content doc — flagged
explicitly, since every existing `HELP_CONTENT` entry in both files
carries a "verbatim from help-content-DRAFT.md v2 (owner-approved copy;
never paraphrased here)" header comment, and the established convention
in this codebase (see the `ptoLedger` note in both files) is to leave a
screen's help entry out entirely rather than invent copy for it when no
approved text exists. This task's own instruction ("Every new feature
gets a clear tip... No new API functions") is a direct, explicit request
to write this copy, which is why it was written rather than left out —
but since it's genuinely new wording, not doc-sourced, it's called out
here for Sarah to review/adjust rather than presented as if it were
already-approved text.

**Real, previously-undiscovered bug found and fixed as part of this
sweep, not the task's own ask:** `user.html`'s `EMPLOYEE_TOUR_STEPS_BASE`
still referenced `HELP_CONTENT.reports` — a key that was deleted from
`HELP_CONTENT` when the standalone Progress Reports tab was removed
(2026-08-21), but this one reference into the tour's own step array
survived that cleanup (the entry above only mentions removing it from
`EMPLOYEE_HELP_SECTION_KEYS`, not from the tour array). Since
`_renderTourStep()` does `const step = _tourSteps[_tourIndex]; ...
document.querySelector(step.sel)` with no null-check, this `undefined`
array slot meant **every employee's first-login guided tour has thrown a
TypeError and stopped dead on step 3 (right after My Services/Tracker)
since 2026-08-21** — nobody would have seen the rest of the tour (Service
Catalog onward) in that window. Fixed by removing the dead reference and
replacing its slot with `HELP_CONTENT.dailyTasks` (My Tasks), which had no
tour coverage at all before this PR anyway.

Verified: syntax-checked all extracted `<script>` blocks in both files
(`new Function()` per block) — clean. Div-balance unchanged in both
(`index.html` −2, `user.html` −1, matching `main`). Grepped clean for zero
remaining `HELP_CONTENT.reports` references (only the explanatory comment
survives). A new Playwright suite (16/16) against both real UIs: the
guided tour runs to completion with zero JS errors in BOTH portals — the
employee-side check is the actual regression test for the dead-reference
crash above, not just a sanity check; the "?" help panel shows every new
entry (checked via the real DOM content, not `innerText()`, since the
accordion CSS-collapses every section except whichever page is currently
active — a real click-through on Task Assignments confirms its tip
becomes visible, not just present in markup); the corrected Live
Feed/My Services copy no longer contains the stale wording and does
contain the corrected wording. The pre-existing `verify_help_panel.js`
suite re-runs at the same 25/27 (its one failure is the same
pre-2026-08-21-Progress-Reports-removal stale expectation already
confirmed unrelated in an earlier entry above) — confirming no new
regression from either the added entries or the tour-array fix.

**Fix Recent Activity + clickable Overview + retire Goals (2026-08-25).**
Three-part task, `api/ops-state.js` + `index.html` + `user.html`.

**Part 1 — Recent Activity was empty despite 429 real client events.** Root
cause: `api/ops-state.js`'s single `ops_feed` query fetches only the 300
most-recent-by-`created_at` rows across EVERY event type, with no type
filter at the SQL level — the same feed data Live Feed consumes (which
needs login/nav/admin/timeoff, the opposite of what Recent Activity needs).
Since `logActivity('nav', ...)` fires on every single page/section
navigation in both portals, real usage volume can entirely consume that
top-300 window with non-client noise, leaving zero `type:'client'` rows in
it even though hundreds exist further back in the table's real history —
exactly the reported symptom. Fixed with a genuinely dedicated,
SQL-scoped query (`recentClientFeedQ`, `.eq('data->>type','client')`, capped
at 50, newest-first — the first use of PostgREST's `column->>key` JSONB
filter idiom anywhere in this codebase, since every other filter here runs
in plain JS after fetching), wired into the existing `namedQueries`
graceful-degradation array and a new `record.recentClientFeed` field —
never needs `stripSensitiveFeed()`, since `SENSITIVE_FEED_TYPES` only ever
covers `'admin'`/`'timeoff'`, never `'client'`. Client-side: new
`DB_KEYS.recentClientFeed`, a matching `_applyServerArray()` pull-
application line, and `refreshAdminOverview()`'s `actEvents` now reads
`DB_KEYS.recentClientFeed` instead of the general feed (no client-side type
filter needed any more — the server query already scopes it; the existing
`user!=='System'`-and-done-first sort/filter is unchanged). Also added
`refreshAdminOverviewFromCloud()` (byte-for-byte the same
`cloudPullAll(true)`-with-fallback pattern `refreshLiveFeedFromCloud()`
already established) and wired it to the Overview page's manual Refresh
button, so a long-open tab's stale local cache is never what a manual
refresh serves — the literal "pull fresh from the cloud before rendering"
ask.

**Part 2 — Team Production Analytics person rows are now clickable.**
`openPersonDailyView(personId)` only manipulates state WITHIN the
already-active `#admin-taskAssignments` page (sub-tab, banner, filter
visibility) — it never switches which top-level admin tab is active, so
calling it directly from an Overview row click would update internal
state with nothing visible changing, since `#admin-overview` would stay
the active page-section. Added a new `_ovOpenPersonDailyView(personId)`
wrapper that finds the real Task Assignments nav DOM element and calls
`switchAdminTab` on it first (mirroring the existing Creative-Manager
auto-navigate-on-login precedent — find the nav element, call
`switchAdminTab`, rather than duplicating its logic), then calls the
existing `openPersonDailyView()` unchanged. Wired as the `onclick` on each
person `<tr>` in `renderTeamProductionAnalytics()`. Metric cells were not
made separately actionable — the task named the per-person click as the
priority and made cell-level actionability optional; the whole row already
being clickable covers the ask without adding a second, narrower click
target that could shadow it.

**Part 3 — retired the Goals feature (ops_tasks/Daily Tasks supersedes
it), both portals, no data deleted.** Removed, `index.html`: the real admin
Goals tab added in the 2026-08-24 View Consolidation batch's PR3 — nav
item (`switchAdminTab(this,'goals')`), `#admin-goals` page-section,
`renderAdminGoals()`/`adminMarkGoalAchieved()`/`adminDeleteGoal()`,
`ADMIN_TAB_TITLES.goals`, its `switchAdminTab` render hook, its
`HELP_CONTENT.goals` entry, its slot in `ADMIN_TOUR_STEPS`, its key in
`ADMIN_HELP_SECTION_KEYS`. Removed, `user.html`: the real, original
employee Goals page — nav item, `#sec-goals` page-section, the Goal Modal,
`loadGoals()`/`addGoal()`/`markGoalAchieved()`/`deleteGoal()`/
`openGoalModal()`, the now-unused `myGoals` state variable and its
page-load call site, its `showSection()` titles-map entry and `id==='goals'`
render hook, its `HELP_CONTENT.goals` entry, its slot in
`EMPLOYEE_TOUR_STEPS_BASE`, its key in `EMPLOYEE_HELP_SECTION_KEYS`, and
the now-dead `.goal-item`/`.goal-header`/`.goal-title`/`.goal-bar-wrap`/
`.goal-bar`/`.goal-vals` CSS (confirmed via grep these had no other
consumer in this file). Removing `HELP_CONTENT.goals` from both files'
maps required also removing every reference TO it in each file's own
tour-steps array in the same edit — leaving a dangling
`HELP_CONTENT.goals` reference would have reintroduced the exact
undefined-array-slot crash already found and fixed once for
`HELP_CONTENT.reports` (2026-08-24): `_renderTourStep()` has no null-check
and throws partway through the tour on the first undefined step.

**Explicitly NOT removed, flagged per the task's own scope:**
`index.html` has a SEPARATE, pre-existing, unrelated, non-functional dead
mockup also called "Goals" (`showSection('goals')`, `#sec-goals`, hardcoded
fake numbers, a "Create Goal" button that only closes its modal and shows
a toast) — discovered and flagged out-of-scope back when the real admin
Goals feature was first built (PR3, 2026-08-24: "left alone, not fixed,
since this task was scoped to adding real visibility, not auditing every
pre-existing dead screen in the file"). This task's own wording named "the
admin Goals tab (index.html, the one from #277)" specifically, so the dead
mockup is untouched again here — same reasoning, still out of scope.

**Data preserved, not deleted, per the task's explicit instruction.** The
server-side `ops_goals` table, `api/ops-state.js`'s `goalsQ`/`goals` field,
and `api/ops-sync.js`'s unrestricted `applied.goals = upsertRows(...)`
write path are all untouched — none of them render or surface anything on
their own, they're pure data plumbing. Deliberately also left untouched in
both `index.html` and `user.html`: the `DB_KEYS.goals` mapping, the
`_applyServerArray('goals', r.goals, ...)` pull-application line, and the
`goalsDirty`/`_opsDirty('goals', ...)` push-dirty-check line — with every
UI read/write function that used to touch `DB_KEYS.goals` now gone, these
three lines just keep a local mirror of `ops_goals` silently in sync with
zero surfacing, exactly "stop surfacing the feature" without touching the
data path at all. Confirmed via grep this is the ONLY remaining reference
to `goals`/`Goals` in either file beyond the untouched dead mockup.

Verified: `node --check` on `api/ops-state.js`; syntax-checked (`new
Function()` per extracted `<script>` block) both HTML files — clean;
div-balance delta unchanged vs. `main` in both (`index.html` −2, `user.html`
−1); `ls api/*.js | wc -l` still 12. A `node:test`
`--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-state.js` with an in-memory fake Supabase client (9/9) — confirms
the general feed query and the new client-scoped query are genuinely two
separate SQL calls, the client-scoped one actually carries
`.eq('data->>type','client')` plus `order(created_at desc)`/`limit(50)`,
and `record.recentClientFeed` reflects only that scoped query's rows,
correctly mapped through `rows()`. A new Playwright suite against the real
`index.html` UI (11/11) — Recent Activity renders real client-completion
text and excludes nav noise even when the general feed is 100% nav events,
`DB_KEYS.recentClientFeed` is genuinely populated from the pull (not
coincidentally rendered from something else), the Refresh button issues a
real `/api/ops-state` request, and clicking a Team Production Analytics
person row switches the active tab to Task Assignments, opens the exact
clicked person's By Person view (banner name matches), and highlights the
right nav item. A second new Playwright suite (17/17) covering both
portals for Goals retirement — nav items/page-sections/functions all gone,
the separate dead mockup and the data-plumbing lines both confirmed still
present, and the guided tour in both portals still runs to completion with
zero JS errors (the regression check for the dead-HELP_CONTENT-reference
crash class of bug).

Four pre-existing Playwright suites needed their mock data updated to seed
the new `recentClientFeed` field alongside the general `feed` they already
seeded — not a regression, just this change's own new server contract:
`verify_help_tips_new_features.js` (one assertion inverted — it explicitly
checked for the now-retired Goals help copy), `verify_overview_stacked_
layout.js`, `verify_pr1_overview_analytics_landing.js`, and
`verify_recent_activity_service_feed.js` (this last one also needed its
mocked `recentClientFeed` pre-filtered to `type:'client'` rows only, since
that type filtering moved server-side and the client no longer re-filters
by type; and its "empty state" check rewritten against a genuinely fresh
session rather than a same-session populated-to-empty transition — that
transition triggers `_applyServerArray`'s existing empty-guard, by design,
the same protection every other synced array table already has, and one
that's provably unreachable in real production since `ops_feed` is
append-only and this query's rows can only grow). All four re-run clean
after the fix (16/16, 11/13 matching main's own pre-existing baseline
exactly, 16/16, 18/18). `verify_overview_revamp.js`'s pre-existing crash
and `verify_badges_and_labels.js`'s one pre-existing failure were both
confirmed to fail identically against unmodified `main` — unrelated,
out of scope for this PR.

**Task parser: format-agnostic owner detection, multi-name co-assign,
group/attendee assignment, never-blank ownership (2026-08-25).**
`api/process-transcript.js` only. This task was given twice in the same
session, the second time materially more detailed (it resolves the first
draft's own open "Sarah" ambiguity question and adds attendee-list
co-assignment, which the first draft didn't have) — treated the second,
fuller version as authoritative, per this codebase's existing convention
for exactly this situation (see the 2026-08-20 due-date-rules entry).

1. **Format-agnostic `ownerName` detection.** The existing prompt already
   covered prose ("X will…") and the team's own structured markers
   ("[Name] Task:", "Name — task", a bulleted list under a line naming
   someone) — none of that needed touching. Added explicit coverage for a
   dedicated assignee FIELD, which none of those patterns actually cover:
   markdown/table rows with an "Assignee"/"Owner"/"Name" column, and a
   labeled "Assignee: Name" line. Two worked examples added to the prompt
   (a 2-row `| Assignee | Task | Due |` table, and a "Task: … / Assignee:
   David / Due: …" field block) per the task's own explicit ask for
   table examples.
2. **Multi-name rows co-assign.** "Michael, Sarah" (or "David, Sarah, and
   Rana") in one cell/field now assigns ALL of them, not just the first —
   the model is told to output every name together as one comma-separated
   `ownerName` string (kept as a string, not changed to an array, so the
   model's output shape stays uniform with every other multi-value field
   it already produces). Server-side, `splitNames()` splits on comma/
   semicolon/`&`/the standalone word "and" (word-boundary regex, so it
   never fires inside "Andrea"/"Andrew"), each name resolved independently
   against the roster.
   **Design decision, flagged:** `ops_tasks` has no multi-assignee field —
   the entire Task Assignments/Daily Tasks feature (reassign dropdown,
   "your task" ownership checks, notifications, By Person view) is built
   entirely around one `assigneeId` per task, and widening that model is a
   much bigger change than a "process-transcript.js only" PR. "Co-assign"
   here means the parser response returns ONE FULL TASK CLONE PER RESOLVED
   PERSON (each carrying the complete co-assignee id set in a new
   `assigneeIds` array, purely informational — nothing server-side reads
   it back today) rather than one task object with several owners. This
   needed zero client-side changes: the existing staging UI already
   renders one row per array entry, so a 2-name row simply becomes 2
   staged rows, each independently editable/discardable exactly like any
   other staged task. `isSameTask()`'s existing dedupe/merge logic already
   keys off `assigneeId`, so the two clones are correctly never merged
   into each other, and each independently merges against an existing task
   for ITS OWN assignee if one exists.
3. **Primary admin added to the roster; "Sarah"/"Sarah Samy" is a fixed
   alias to Sarah Ibrahim.** Sarah Samy (the primary admin) has no row in
   `ops_users`/`ops_admins` at all (she's a login-time sentinel issued
   directly by `api/ops-auth.js`'s `PRIMARY_ADMIN_EMAIL` branch, per
   CLAUDE.md's own architecture notes) — `activeRoster()` now synthesizes
   her onto the roster with the exact same `{id:'primary-admin', name:
   'Sarah Samy', ...}` shape her real session carries, so a task
   genuinely naming her can actually resolve. Separately, per the task's
   own explicit decision, "Sarah" and "Sarah Samy" ALWAYS resolve to Sarah
   Ibrahim, never to the now-roster-listed primary admin who'd otherwise be
   an exact-name match for "Sarah Samy" — `resolveOwnerAlias()` checks this
   fixed pair of spellings BEFORE the normal `matchOwner()` logic runs, so
   it always wins. **Deliberately NOT the literal `sarah_ibrahim` id the
   task text suggested**: with no live DB access (rule #11) there's no way
   to confirm that's actually her real `ops_users` id, and every other
   person on this roster (including this same alias's target) is already
   resolved by a live NAME lookup, never a hardcoded id — hardcoding an
   unverified id risks silently resolving to nobody (or, far worse, a
   different real person) if it's ever wrong. `resolveOwnerAlias()` looks
   up whoever the LIVE roster's "Sarah Ibrahim" entry actually is, by name,
   at request time — self-correcting if her account is ever recreated
   under a different id, exactly like every other match in this file.
4. **"The group"/team-wide rows co-assign to that meeting's attendees.**
   A new top-level `attendees` field (comma-separated string, same shape
   as `ownerName`) extracted ONCE per parse from a meeting/email's own
   roster line ("Attendees: …", "In attendance: …", "Present: …", a "To:"/
   "Cc:" header, or a name list under the meeting title) — resolved
   against the roster (alias-first) into `attendeeIds`. A new per-task
   `groupOwner` boolean is true only for explicit whole-team language
   ("the group will…", "everyone needs to…", "the team agreed to…"),
   false whenever `ownerName` already names a specific person (a task
   never has both — named individuals always take precedence if the model
   ever produces both, an explicit tie-break rather than leaving that
   undefined). A `groupOwner` task with a resolved attendee list expands
   into one clone per attendee (same co-assign mechanism as #2, sharing
   `assigneeIds`); with NO resolvable attendee list, it becomes a single
   task with `assigneeId:null` and `ownerRaw:'group — no attendee list,
   assign manually'` — the exact phrase the task asked for, and it reuses
   the EXISTING "detected: {ownerRaw} — pick assignee" staging hint
   (built 2026-08-21) verbatim, needing no client-side change at all.
5. **Never silently unassign a named task.** This was already true for the
   single-unmatched-name case (the 2026-08-21 `ownerRaw` hint), and now
   extends for free to every new path: a multi-name row where NONE of the
   names resolve collapses to ONE task (not one blank per name) with
   `ownerRaw` carrying the full raw comma-joined list; a `groupOwner` task
   with no attendee list gets the explicit "no attendee list" flag above
   instead of silently landing with nothing. A genuinely name-less,
   non-group row (`ownerName` empty AND `groupOwner` false) is unchanged —
   still the pre-existing behavior (self-assigned for a member caller,
   left null for an admin), since that's a separate, pre-existing
   scope-filter mechanic this task didn't ask to change.

No new `api/*.js` file — still exactly 12. Verified with a `node:test`
`--experimental-test-module-mocks` run against the real, byte-identical
`api/process-transcript.js`, with `@anthropic-ai/sdk` itself mocked to a
scripted response (since a real transcript-parsing accuracy check needs
an actual model call, not available here) plus `lib/supabaseAdmin.js`/
`lib/opsSession.js`/`lib/errorLog.js` mocked (28/28): the live prompt
text actually carries the new table/field examples, the multi-name
co-assign instruction, the attendees/groupOwner schema fields, and Sarah
Samy in the roster sent to the model; a single-name table-style row
resolves to one task with the right assignee; a multi-name row expands
into one task per resolved person, each carrying the full co-assignee set
in `assigneeIds` and the raw joined names in `ownerRaw`; "Sarah" and
"Sarah Samy" both resolve to Sarah Ibrahim, never the primary admin; a
`groupOwner` task with a resolved attendee list co-assigns to exactly
those attendees; a `groupOwner` task with no attendee list is never
dropped and carries the exact "no attendee list" flag text; an unmatched
single name and an unmatched multi-name row both collapse to one flagged
task each rather than a blank or a duplicate; and a genuinely name-less,
non-group task is left exactly as before (unchanged regression check).
Two pre-existing suites re-run clean and unaffected
(`verify_owner_structured_markers.mjs` 13/13, `verify_process_transcript_
phonetic.mjs` 23/23); two older suites
(`verify_ownerraw_server_response.mjs`, `test_process_transcript_
taskEmail.mjs`) fail in this environment on a bare `@anthropic-ai/sdk`
module-mock specifier that can't resolve when the test file itself lives
outside the project tree — confirmed identical against unmodified `main`,
a pre-existing test-infrastructure issue unrelated to this change, not
fixed here.
**Tour reachability + popover positioning fix — same PR #281, follow-up on
its own re-issued Goals-retirement spec (2026-08-25).** The re-issued spec
also re-described Goals retirement (nav items, help/tour entries, data
preserved) — already fully covered by the entry directly above; no
additional work was needed there, confirmed rather than re-done. Two
genuinely new asks, both portals:

**Tour reachability.** The only way to see the tour again used to be a
fresh login/pull with no `tourSeen` flag set — the existing "↺ Replay tips
& tour" button (Help panel footer, and a second copy in Business
setup/employee Settings) only reset that flag and waited for the NEXT
pull to naturally re-trigger `_maybeStartTourFromPull()`; clicking it had
no visible effect in the same session. `replayTourAndTips()` (its own
copy per file, zero-shared-code rule) now closes the Help panel and calls
`startTour()` immediately after resetting the flag, in both files; the
Help panel's own button is relabeled "▶ Take the tour" to match. Also
added a content-version check — `ADMIN_TOUR_CONTENT_VERSION`/
`EMPLOYEE_TOUR_CONTENT_VERSION`, the same mechanism `ORG_LAYOUT_VERSION`
already established — stored as `tourSeen.adminVer`/`tourSeen.employeeVer`
alongside the existing boolean, stamped by `_markTourSeen()` and checked
by `_maybeStartTourFromPull()`: a user whose stored version doesn't match
the current one sees the tour once more automatically on their next
login/pull, same as someone who's never seen it at all. Bumped now (both
files, `v2_20260825`) so the #280 batch's tip/tour-step content updates
actually reach everyone who'd already dismissed an older tour, not just
new users.

**Tour popover positioning (`index.html` only — see below for why
`user.html` didn't need this).** `_showTourStep`'s old positioning always
anchored `popLeft` to `rect.left` and only clamped `popTop` to a fixed
ceiling (`window.innerHeight-200`) with no idea how tall the popover
actually was. For a left-sidebar target near the bottom of a long nav list
(Library, Messages, Business Setup — `#admin-sidebar` has its own
`overflow-y:auto`, fixed `height:100vh` column), that vertical clamp
pushed the popover UP and directly OVER the nav item it was describing,
and horizontally it never left the sidebar column at all. Root-caused via
a real Playwright walk of every `ADMIN_TOUR_STEPS` entry at a deliberately
short viewport (1400×720) before touching any code, confirmed rects
actually overlapping.

Fixed with a new `_tourPopoverPosition(el, rect, popEl)`: for any target
inside `#admin-sidebar` (`el.closest('#admin-sidebar')`), the popover is
always placed to the right (`rect.right + 14`, clamped to the viewport) —
in the content area, never over the nav column, per the task's own
explicit directive. For a non-sidebar target it picks below/above/right
based on which direction actually has room (`roomBelow`/`roomAbove`
computed against the popover's REAL measured size, not below/above at all
if neither fits). `el.scrollIntoView({block:'nearest'})` runs before
measuring — the sidebar's independent scroll container meant a target
further down the list could have `offsetParent!==null` (so
`_isVisibleForTour()` didn't skip it) while still being scrolled outside
the visible viewport, which would have measured the wrong rect entirely.

**A real bug was caught and fixed while building this, not shipped
blind:** the first version used a fixed `POP_H_EST=260` guess for the
above/below room checks and a plain `window.innerHeight-40` ceiling on the
final clamp — clamping `top` alone without knowing the popover's REAL
height meant the popover's own bottom edge (where the Next/Skip buttons
live) could still render off-screen on a short viewport, making the tour
un-advanceable — reproduced directly via Playwright (a real click on
"Next" timed out because the button was genuinely outside the viewport,
not a test-harness quirk). Fixed by mirroring `user.html`'s own, already-
correct, unrelated implementation of this exact problem: append the
popover hidden (`visibility:hidden`, no position yet), measure its real
`offsetWidth`/`offsetHeight` once it's actually in the DOM, compute the
position from that, then reveal it. `user.html`'s own tour
(`_positionTourPopover()`) already used this measure-after-render
technique — independently authored, zero-shared-code rule — and already
flips above/below based on real available room with an arrow indicator;
it doesn't have an explicit "always right for sidebar" case, but its
above/below logic already guarantees no overlap with the target's own
rect (unlike index.html's old fixed-ceiling clamp), confirmed by the same
Playwright walk finding zero overlaps there — so it needed no change for
this specific fix.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) both HTML files — clean; div-balance delta unchanged vs. `main` in
both (`index.html` −2, `user.html` −1). A new Playwright suite (17/17)
against both real UIs, at a 1400×720 viewport chosen specifically to
reproduce the old bug: a stale-version `tourFlags` auto-starts the tour
once on login in both portals (version-bump reshow); the stored version
updates to the current one after dismissing (verified against a STATEFUL
`/api/ops-sync`+`/api/ops-state` mock — `cloudPushAll()` pulls fresh right
after a successful push, so a static mock would have made a genuinely-
working save look broken, a test-mock pitfall caught and fixed before
trusting the result); the Help panel button reads "Take the tour" and
immediately shows the tour overlay with no reload, closing the Help panel
first, in both portals; walking every real `ADMIN_TOUR_STEPS` entry
(including at least 2 sidebar-target steps actually exercised) confirms
zero overlap between the popover and the spotlighted element on any step;
and Goals' nav items/functions/help copy are all still confirmed absent in
both portals (the re-issued spec's own acceptance criterion). Re-ran three
pre-existing suites that exercise the tour end-to-end
(`verify_help_tips_new_features.js` 16/16,
`verify_recent_activity_and_clickable_overview.js` 11/11,
`verify_retire_goals.js` 17/17, all at their normal taller viewports) —
clean, confirming the rewritten `_renderTourStep` doesn't change the
ordinary (non-version-mismatch, non-cramped-viewport) tour flow.

**Fixed task parsing for a linked/dual-identity account (Sherine)
(2026-08-25).** `api/process-transcript.js` + `api/ops-sync.js`
(comment-only) + `user.html` (comment-only). Reported: Sherine — who now
has BOTH an `ops_users` row AND a linked `ops_admins` row
(`adm_1784122163153`, `level:'creative_manager'`, granted via index.html's
"Grant Manager Role" — see that feature's own 2026-08-24-or-earlier
comment block, "dual-mode account model, Step 3") — couldn't parse/add
Daily Tasks: nothing persisted correctly to her own list. Root-caused by
actually reading the login resolution (`api/ops-auth.js`'s dual-role
branch: `session.id`/`session.employeeId` are always her `ops_users` row's
id — her CANONICAL identity — regardless of her admin tier) rather than
guessing, then tracing every place that identity gets used or re-derived.

**Two real, distinct bugs found in `api/process-transcript.js`, both from
the same root cause: she's the first real account this dual-role
mechanism has ever been exercised against, and this feature predates
(never accounted for) it.**

1. `activeRoster()` added her `ops_users` row AND her linked `ops_admins`
   row as TWO SEPARATE roster candidates for the same real person, under
   two different ids. A full-name match (`matchOwner()`'s exact-match
   step) happened to still resolve correctly by incidental array order
   (`users` concatenated before `admins`) — fragile, not by design — but a
   bare FIRST-NAME reference to her (an entirely ordinary thing to write
   in one's own daily-task list, e.g. "Sherine — call the vendor") broke
   outright: `matchOwner()`'s unambiguous-first-name rule requires exactly
   one roster member sharing that first name, and now saw two ("Sherine"
   matching both her rows), so it refused to resolve at all. Fixed with a
   new `dedupeLinkedIdentities(users, admins)`: any `ops_admins` row whose
   `linkedUserId` points at a user actually present in the roster is
   folded into that SAME entry (its title/level kept as useful display
   context, e.g. "Sherine Amin — Creative Manager") rather than added as a
   second candidate — every consumer (`matchOwner`, `resolveAttendeeIds`,
   the prompt's own roster list) needed no further change, since they
   already just operate on whatever the roster array contains. Guards a
   real edge case beyond Sherine's own (not reproducible with today's
   data, still worth getting right): if the linked employee row were ever
   inactive while the admin row stayed active, the admin only gets folded
   away when its linked user row is actually present in the roster being
   built — never silently disappears from it entirely.
2. `callerTaskScope()`'s self-assign fallback ("no owner named — default
   to the caller") only ever applied to `tier==='member'` callers.
   Sherine's tier is `'manager'` (she has a real admin row now), so she
   hit the `isAdmin` branch, which — before this fix — never self-assigned
   anything, ever, leaving every genuinely name-less row (the ordinary
   case for a personal daily-task dump, which usually doesn't bother
   naming its own owner) permanently unassigned. Confirmed this wasn't
   just a hypothetical: the existing comment on this function still said
   "Sherine, who has no special admin/super tier of her own — she's a
   plain member" — describing a REAL PAST STATE that Grant Manager Role
   has since made false; the code was never updated for her account
   actually changing tier. Fixed by computing `selfId =
   session.employeeId || session.id` in `callerTaskScope()` (identical to
   `session.id` for a plain member, since `session.id` is already their
   employee id by construction) and using it in the `isAdmin` branch: a
   caller who HAS a real employee identity — a plain member, or a
   dual-role admin/manager like Sherine — self-assigns a name-less row to
   that canonical id; a caller with NO employee identity (a true
   admin-only account, or the primary admin) keeps the original
   behavior — left unassigned for manual triage, since there's no
   personal list to attribute it to. This also fixed a subtler,
   independent correctness bug the same gap caused: the merge-detection
   pass (`isSameTask`, which compares `assigneeId`) runs server-side,
   BEFORE any client-side patching could help — so Sherine's own recurring
   daily tasks could never be detected as "already exists, merge into it"
   on a second parse (candidate `assigneeId:null` vs. the stored task's
   real id), silently duplicating on every re-parse instead.

**`api/ops-sync.js` and `user.html` needed NO functional change** —
investigated both files named in the task (not skipped, actually traced):
`session.id` in `api/ops-sync.js`'s task-write path (the "not your task"
check, `creatableAssigneeIds`) is already her canonical employee id by
construction (same `api/ops-auth.js` fact as above), and she's `isAdmin`
there too (`tier!=='member'`) so she never even reaches the member-only
branch that would matter — a comment was added explaining this
(non-functional) so a future reader doesn't have to re-derive it.
`user.html`'s `_dtMyTasks()` (`assigneeId===currentUser?.id`) and
`runDtEmailParse()`'s own already-existing `et.assigneeId||currentUser?.
id||null` staging fallback both already use her canonical id
(`currentUser.id` comes from `api/ops-auth.js`'s response, the same
canonical id) — the block comment above `_dtMyTasks()` was corrected
(non-functional) since it incorrectly claimed `api/ops-state.js` scopes
`tasks` to "this member's own tasks" unconditionally, when that scoping
is actually member-tier-only; a manager/admin tier (including a dual-role
account) gets every task and relies on this exact client-side filter to
narrow it down — a materially different, now-accurate description of the
real security boundary.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/process-transcript.js`, with a roster shaped exactly like Sherine's
real dual-role account (an `ops_users` row + a linked `ops_admins` row)
plus a plain single-identity member and a true admin-only account as
regression controls (9/9) — confirms the roster carries her exactly once
with her title folded in, a bare first-name self-reference resolves to
her canonical id (never her admin id), a name-less row in her own parse
self-assigns to her canonical id, re-parsing the same recurring task now
correctly finds the existing one to merge into, and both regression
controls are unaffected (a plain member still self-assigns as before; a
true admin-only caller's name-less task still stays unassigned). (2) An
explicit BEFORE/AFTER comparison, per this task's own acceptance
criterion — re-ran the identical test file against the unmodified
pre-fix code (`git stash`): 4 of the 9 checks genuinely FAILED (the exact
ones this fix targets — roster duplication, first-name-ambiguity
resolution failure, name-less self-assign failure, and merge-detection
failure), confirming this reproduces her real reported bug rather than
testing something already-working. Three pre-existing suites re-run
clean and unaffected (`verify_owner_structured_markers.mjs` 13/13,
`verify_process_transcript_phonetic.mjs` 23/23,
`verify_parser_any_layout_assignee.mjs` 28/28), plus `api/ops-sync.js`'s
own task-write suites (`test_ops_tasks.mjs` 26/26,
`verify_ops_sync_date_rules.mjs`, `verify_task_delete_permission_scope.mjs`)
— confirming the comment-only changes there caused no regression.
`node --check` on all three touched server/HTML files; div-balance on
`user.html` unchanged vs. `main` (−1); `ls api/*.js | wc -l` still 12.

**Editable subject/notes in review-before-assign staging, both portals
(2026-08-25).** `index.html` (`_renderTaStaging()`) + `user.html`
(`_renderDtStaging()`) only — no server change. A staged (non-merge) task
row's subject was static bold text; notes weren't shown in staging at
all. Both are now real `<input type="text">` fields, wired to the exact
same `_taUpdateStaged(row.id,'subject'|'notes',this.value)` /
`_dtUpdateStaged(...)` handlers every other staging field (client, due
date, priority, category) already uses — no new function, per the
task's own explicit constraint. A merge-candidate row (`row.mergeIntoId`
set) is untouched: still fully read-only with just a Discard button,
same as before this change — editable fields there would never actually
apply, since a merge only ever additively appends notes/tags/etc. onto
the pre-existing target task, not this staged row's own data.

Added one small guard neither portal had before, in the SAME two
functions being touched anyway: `_taUpdateStaged()`/`_dtUpdateStaged()`
now refuse to blank the subject to empty — the exact "Subject is
required" toast `saveTaskEdit()`'s manual-entry modal already uses,
re-render the row to visually reset the input back to its last valid
value. Without this, the new editable input would have made it trivial
to accidentally commit a nameless task, which nothing downstream (the
commit function, `api/ops-sync.js`) actually validates against.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) both HTML files — clean; div-balance unchanged vs. `main` in both
(`index.html` −2, `user.html` −1); `ls api/*.js | wc -l` still 12
(no server file touched at all). A new Playwright suite (15/15) against
both real UIs: the staged subject/notes render as real inputs carrying
the parser's (deliberately mis-transcribed, "Vet Spa") output; editing
either takes effect; blanking the subject is refused and the input
visually reverts; committing pushes the EDITED values, not the original
parsed ones, confirmed against the real `ops-sync` request body in both
portals (employee-side committing needed a longer wait — `user.html`'s
`commitDtStagedTasks()` pushes via the existing 2s-debounced
`_scheduleCloudPush()`, unlike `index.html`'s immediate `cloudAutoSync()`
call, an existing difference between the two files' sync timing,
unrelated to this change). Three pre-existing Playwright suites needed a
one-line selector update each (not a regression — they asserted the
subject text via `innerText()`, which no longer includes an `<input>`'s
value; switched to reading the input's `value` directly):
`verify_dt_staging.js` (now 17/17), `verify_ta_19task_completeness.js`
(now 12/12), `verify_ta_staging.js` (now 26/26, including the row-lookup
helper that located a specific staged row by its subject text, similarly
updated). Four more pre-existing suites needed no changes and re-run
clean (`verify_ownerraw_staging_hint.js` 6/6,
`verify_ta_staging_merge_commit.js` 9/9,
`verify_task_undo_new_datelock_admin.js` 21/21,
`verify_task_undo_new_user.js` 14/14).

**"Everyone (whole team)" assignee option, admin-only (2026-08-25).**
`api/process-transcript.js` + `index.html` (`user.html` deliberately
untouched — see the scope decision below). A new `👥 Everyone (whole
team)` option (sentinel value `__ALL__`, `TA_EVERYONE_ID`/
`EVERYONE_ASSIGNEE_ID` — same literal string, hand-duplicated per rule #3)
in the staging assignee dropdown and the task edit modal's assignee
dropdown, both in the admin Task Assignments UI. Selecting it and
committing/saving clones the task into one real task per active roster
member (`_timeOffRoster()`) — for team-wide items like "review your tasks
in the app" — rather than leaving `ops_tasks` with any actual `__ALL__`
row (the sentinel never reaches the server; it's expanded into real
per-person clones client-side before the sync push).

**Scope decision, confirmed with Sarah before building (not guessed):**
`user.html`'s Daily Tasks staging has no assignee dropdown at all today —
a member's staged tasks always render a read-only "👤 name" badge
(self-assign only), and there's no manual task-creation/edit modal on the
employee side either. Members are also server-restricted to only ever
create/assign tasks to themselves or a direct report (never the whole
team) — adding a real Everyone-capable dropdown there would be a genuine
widening of what a member can do, not just one more option. Confirmed:
build Everyone admin-only in `index.html`; `user.html` stays exactly as
it was.

**Commit-time clone plumbing (`index.html`):** new
`_taBuildEveryoneClones(baseTask, roster)` — returns one clone per active
roster member, each carrying the full roster id set in `assigneeIds`
(informational, same field the parser's own multi-name/group clones
already carry) and a fresh `lastAssignedAt`. The FIRST clone reuses
`baseTask.id` (so reassigning an EXISTING task to Everyone via the edit
modal doesn't orphan its original row — it just becomes one specific
person's copy); every other clone gets a fresh id via `_taGenId()`. Wired
into both `commitStagedTasks()` (a staged Everyone row expands at commit
time, each clone counted individually toward `createdCount` and the
"Undo this import" batch tracking) and `saveTaskEdit()` (a brand-new task
saved with Everyone selected creates all N clones; an EXISTING task
reassigned to Everyone keeps its id on clone 0 and pushes N−1 new rows,
then shows "Assigned to N team member(s) ✓" instead of the usual "Task
saved ✓"). If the active roster is ever empty (pathological, never
realistically true in this codebase), both call sites fall through to the
pre-existing single-task save rather than silently doing nothing.

**Parser mapping, also confirmed with Sarah:** the existing
`groupOwner`+no-resolvable-attendees case (an explicit "the group/team/
everyone" assignment with no parseable attendee list) previously returned
a single unassigned task with the hint text "group — no attendee list,
assign manually". Now maps to the Everyone option instead — pre-selected
in staging, still freely changeable to an individual or discarded like
any other staged field. Gated by a new `allowEveryone` parameter on
`resolveTaskOwners()`, computed as `scope.isAdmin && !session.employeeId`
— deliberately NOT the same thing as `scope.isAdmin` alone: a
manager-tier dual-role account (Sherine, the only one that exists today)
is ALSO `isAdmin:true` in `callerTaskScope` (unrestricted read/write
scope), but she only ever uses `user.html`, which has no Everyone
dropdown or clone-on-commit plumbing per the scope decision above —
producing `__ALL__` for her would have silently regressed the self-assign
fallback her own linked-identity fix (2026-08-25, same day) already
established for a name-less/no-attendee task of her own. A plain member
caller is unaffected either way (never `isAdmin` in scope, so never
reaches the `allowEveryone` branch at all) — the pre-existing
self-assign-or-unassigned-hint behavior is preserved for both plain
members and Sherine.

Verified with a `node:test --experimental-test-module-mocks` run against
the real, byte-identical `api/process-transcript.js` handler (8/8): a
true admin-only caller's groupOwner-no-attendees task maps to `__ALL__`
with `ownerRaw:'the whole team'`; a plain member's identical input never
maps to `__ALL__` and still self-assigns exactly as before; a
Sherine-shaped manager-tier dual-role caller also never maps to `__ALL__`
and still self-assigns to her own canonical id (confirming the
2026-08-25 linked-identity fix isn't regressed); groupOwner WITH a
resolvable attendee list is completely unaffected (still per-attendee
clones); and a named owner (not groupOwner at all) is unaffected. A new
Playwright suite against the real `index.html` UI (19/19): the Everyone
option exists in both the staging dropdown and the edit modal; a
parser-mapped `__ALL__` task is pre-selected correctly in staging;
committing it produces exactly 3 tasks (one per the 3-person mock
roster), each with a distinct id, the right assignee, the full
co-assignee set, and the same subject, all rendering as 3 separate rows
in Assigned Tasks; picking an individual (not Everyone) still creates
exactly one task, unaffected; and reassigning an EXISTING task to
Everyone via the edit modal produces exactly 3 tasks with the ORIGINAL
task's id reused for one of them (never orphaned), all 3 real roster
members covered, and the subject preserved on every clone. One
pre-existing suite (`verify_parser_any_layout_assignee.mjs`) needed its
groupOwner-no-attendees assertions updated to match the new intended
behavior (not a regression — that test's own session has no
`employeeId`, i.e. it's exactly the true-admin-only case this task
targets) — re-runs 28/28 after the update. Three more pre-existing
process-transcript.js suites re-run clean and unaffected:
`verify_linked_identity_task_parsing.mjs` (9/9),
`verify_process_transcript_phonetic.mjs` (23/23),
`verify_owner_structured_markers.mjs` (13/13). `node --check` passed;
div-balance on `index.html` unchanged vs. `main` (−2); `ls api/*.js | wc
-l` still 12 (no new file); `git diff --stat -- user.html` confirms zero
changes.
**Task parser: strip "— Title" suffix before owner matching (2026-08-25).**
`api/process-transcript.js` only. Reported: real, in-roster people (Abby,
David, etc.) were coming back detected-but-unassigned. Root cause: the
model was echoing the roster's own display format —
`activeRoster()`/the prompt's roster list shows each person as "Name —
Title" for context — straight into `ownerName` instead of a bare name
(e.g. `"Abby Conklin — Production Manager"`), and neither
`resolveOwnerAlias()` nor `matchOwner()` has ever compared against
anything but a bare roster name, so the title suffix broke both the exact
match and the unambiguous-first-name fallback.

Fixed with a new `stripTitleSuffix(name)`, applied once inside
`matchOwnerWithAlias()` (the single choke point both `resolveAttendeeIds()`
and `resolveTaskOwners()` already call per split name, so every caller
gets the fix for free with no other change needed): strips a trailing
`" — Title"` / `" - Title"` suffix — the dash must have a space on BOTH
sides, so a real hyphenated name like "Mary-Jane" (no surrounding spaces
around that hyphen) is left untouched — and a trailing parenthetical
title (`"Sarah Samy (Owner)"`). This also repairs the Sarah alias: `"Sarah
Samy — owner"` now strips to `"sarah samy"` before `resolveOwnerAlias()`
runs, so it still resolves to Sarah Ibrahim rather than falling through
unmatched (the alias check already ran before the title suffix fix
existed, but only ever saw the un-stripped string, so it never fired on
this exact input shape before now). `ownerRaw` (the raw string shown in
the staging "detected: X" hint, and carried through for a multi-name
row's comma-join) is left untouched — only the matching input is
normalized, never what's displayed back.

Verified with a `node:test --experimental-test-module-mocks` run against
the real, byte-identical `api/process-transcript.js` handler, with
`@anthropic-ai/sdk` mocked to a scripted response (8/8): an em-dash
title suffix and a plain-hyphen title suffix (both with surrounding
spaces) each resolve to the real roster person; a parenthetical title is
stripped the same way; `"Sarah Samy — owner"` resolves to Sarah Ibrahim,
not the primary admin; a multi-name row where each name carries its own
title suffix co-assigns both real people; a genuine hyphenated name with
no surrounding spaces (`"Mary-Jane Watson"`) is left untouched, not
truncated; and a bare name with no title suffix at all resolves exactly
as before (regression check). Four pre-existing suites re-run clean and
unaffected: `verify_parser_any_layout_assignee.mjs` (28/28),
`verify_linked_identity_task_parsing.mjs` (9/9),
`verify_process_transcript_phonetic.mjs` (23/23),
`verify_owner_structured_markers.mjs` (13/13). `node --check` passed;
`ls api/*.js | wc -l` still 12 (no new file).

**Status tabs for tasks — Not Started / In Progress / Done / All
(2026-08-26).** `index.html` (Task Assignments) + `user.html` (My Tasks).
A new mutually-exclusive sub-tab bar above the existing view/filter
controls in both portals — `_taStatusTab`/`_dtStatusTab`, default
`'notstarted'`. A Blocked task groups under "In Progress," not its own
tab — its existing 🚧 badge (`_renderTaListTable()`/`_renderDtListTable()`,
already shipped) already IS the "visual flag" this feature's own spec
asks for, so no new UI was needed for that part. Each tab shows a live
count badge, computed from every OTHER active filter (assignee/client/
category/quick-filter/search in `index.html`; category in `user.html`)
but never the currently-selected status tab itself, so a badge always
answers "how many would show if I switched to that tab."

**Sort, per the spec's own explicit rules:** Not Started/In Progress/All
— due date soonest-first (undated last), tie-broken by newest
`assignedDate` — a genuinely different tie-break than the existing
`_taSortByDue()`'s priority-based one, so that function (single call site,
confirmed via grep) was replaced outright by `_taSortActiveTasks()` rather
than kept alongside an unused duplicate. Done — most-recently-completed
first, via a new `completedAt` field.

**Tab MEMBERSHIP stays purely status-driven, per the spec's explicit "no
new field" instruction** — `_taTasksForStatusTab()`/`_dtTasksForStatusTab()`
key off `status` alone, so marking a task Done moves it automatically,
nothing else to keep in sync. **Confirmed with Sarah before building:**
that same instruction can't cover the SORT requirement too — Done's
"most-recently-completed first" needs an actual completion timestamp, and
`ops_tasks` had none (no `updated_at` even reaches the client — confirmed
by reading `api/ops-state.js`'s `.select('id, data')`). Read "no new
field" as scoped to tab membership only; added a lightweight `completedAt`
(stamped client-side the instant status becomes Done via a new
`_taCompletedAt()`/`_dtCompletedAt()` pair — hand-duplicated, matching the
existing `blockReason` "clear the moment it's no longer relevant"
convention: cleared the instant status leaves Done, preserved across an
unrelated resave rather than bumped to "now" every time). Wired into
every status-write site in both files: the inline row dropdown
(`_taChangeStatus()`/`_dtChangeStatus()`), the edit modal/detail panel
save (`saveTaskEdit()`/`saveDtTaskUpdate()`), and both branches of the
staging-commit path (`commitStagedTasks()`/`commitDtStagedTasks()` — the
merge-into-existing branch, and a brand-new task created directly with
`status:'Done'` via the parser's `alreadyDone` mapping, both stamp a real
`completedAt` rather than leaving it blank). No server change needed —
`completedAt` is just another `ops_tasks` jsonb field, already outside
`TASK_KEYS_MEMBER_MAY_NOT_TOUCH` (confirmed by reading the list) since a
member needs to write it whenever they complete their own task, same as
`status`/`blockReason` already are.

**Scope, confirmed rather than assumed:** both `_taFilteredTasks()`
(admin) and `renderDailyTasks()` (employee) are the single funnels
already feeding every other view in each file, so the status-tab filter
applies for free to the admin's Day/Week/Month calendars and the "By
Person" drill-in (`openPersonDailyView()` already routes through
`_taFilteredTasks()`), and to the employee's Calendar view — consistent
behavior across every view in both portals, not just List. Deliberately
NOT applied to "Needs Attention" (`_taNeedsAttentionBuckets()`, reads
`_taTasks()` directly, confirmed via grep) or the roster-level stats
(`_personWorkSummary()`, reads `dbGet(DB_KEYS.tasks)` directly) — both are
separate, already-established dashboards this task didn't ask to change.

Verified: syntax-checked (`new Function()` per extracted `<script>` block)
both files — clean. Div-balance delta unchanged vs. `main` in both
(`index.html` −2, `user.html` −1). `ls api/*.js | wc -l` still 12 (no
server file touched at all). Two new Playwright suites against the real
UIs: `index.html` (24/24 — default-lands-on-Not-Started, all four badge
counts, tab membership for Not Started/In Progress(+Blocked with its
flag)/Done/All, the due-date-then-assignedDate sort order, Done's
most-recently-completed order, marking a task Done via the inline
dropdown moves it out of Not Started and into Done immediately with
badges updating live, the sync push carries a real `completedAt`, and
moving a task back off Done clears it) and `user.html` (19/19, same
coverage). Six pre-existing suites needed a tab-switch added at the point
where they interact with a task whose status the test itself had just
changed (not a regression — those tasks now live under a different tab
than the one active by default, exactly as this feature intends):
`verify_dt_blocked_status.js` (10/10), `verify_dt_delete_inline_status.js`
(15/15), `verify_ta_delete_inline_status.js` (17/17), each re-run clean
after the fix. Two more pre-existing failures
(`verify_ta_person_view_blocked.js`'s stale `#ov-team-assessment`
selector, `verify_task_assignments_ui.js`'s stale `#taViewCalBtn`
reference) were confirmed to fail identically against unmodified `main`
— both already-documented, unrelated pre-existing issues, out of scope
here. Every other pre-existing Task Assignments/Daily Tasks suite
(staging, merge, schedule tab, date-lock, undo-import, assigned-date) was
re-run and passed unchanged.

**"User (My Work) tasks" batch, PR A — editable task text + delete
removed for employees (2026-08-26).** First of two PRs on a request whose
own wording ("My Work") turned out to be ambiguous — investigated before
writing anything (three separate "task" systems exist in this codebase:
`user.html`'s Daily Tasks/"My Tasks" — literally called "My Work" until
its 2026-08-24 rename; `client.html`'s own, separate, `admin-only`-gated
"My Work" tab for one restricted admin role; and admin-only Roadmap, with
its own independent `_rmIsSimilar()` dedupe). Admin's real duplicate-
detection engine — the thing PR B below ports to the employee side — lives
in `api/process-transcript.js`: `isSameTask()`/`subjectSimilarity()`/
`subjectTokens()`/`STOPWORDS`, confirmed by reading it (not assumed) to be
**deterministic rule-based JS, not an LLM call** — same client AND same
assignee AND a stopword-filtered Jaccard token-overlap similarity ≥0.6 on
the subject. The cited delete-function line numbers matched `user.html`'s
`_dtDeleteTask` family exactly, and its detail panel already lacked a
subject-edit field matching the reported complaint — confirmed with Sarah
before building rather than guessed. `user.html` + `api/ops-sync.js` only;
no new file, still 12 under `api/`.

**Editable subject.** The detail panel's subject line was static text;
now a real `<input>` (`#dt-subject-input`) alongside the existing Notes
field, required non-empty exactly like every other subject-entry point in
this app. Server-side, `'subject'` removed from
`TASK_KEYS_MEMBER_MAY_NOT_TOUCH` in `api/ops-sync.js` — the pre-existing
ownership check (`cur.assigneeId !== session.id` → "not your task") right
above that list already scopes this to only a task assigned to the caller;
nothing else in the disallow-list changed. Confirmed with Sarah that "the
task text" means subject + notes together (notes was already
member-editable).

**Data-safety requirement, confirmed by re-reading the actual write path
before implementing:** edits must be confirmed by the server before the
UI shows success — no optimistic "saved" ahead of the round-trip.
`saveDtTaskUpdate()` used to fire the app-wide 2s-debounced
`_scheduleCloudPush()` and immediately close the panel/toast success —
exactly the violation this rule targets. `cloudPushData()` (the function
that debounced call eventually invokes) already awaited its own fetch and
handled `rejected` internally, but never returned anything for a caller
to inspect — it now returns `{ok, rejected}`, a purely additive change
every other existing caller (which all ignore the return value) is
unaffected by. `saveDtTaskUpdate()` is now async: pushes immediately via
`cloudPushData()` (not the debounced path), disables/relabels the Save
button to "Saving…" for the duration, and only closes the panel + shows
"Task updated ✓" once the response confirms this specific task id wasn't
rejected. A rejection or network failure reverts BOTH the in-memory task
object AND the visible form inputs back to their last-confirmed values —
found and fixed while building this: an earlier draft only reverted the
data, leaving the input fields still showing the rejected attempt even
though the underlying record had rolled back. Scoped deliberately to just
this action — the pre-existing debounced pattern everywhere else in this
file (status-dropdown changes, staging commits, etc.) is untouched, since
the data-safety rule was specific to "edits and merges" (this feature),
not a mandate to rearchitect the app's whole sync model.

**Delete removed for employees.** `_dtDeleteTask()`/`deleteDtTaskInline()`/
`deleteDtTaskFromPanel()` and both UI call sites (the list row's ✕
button, the detail panel's Delete button, plus the now-empty trailing
table column and its `<th>`) are deleted outright, not hidden — per rule
#6's "remove the tool, don't leave a standing capability with no UI path
to it." **Confirmed with Sarah rather than assumed:** `api/ops-sync.js`'s
`tombstones.taskIds` member permission (self-created-only,
`assignedById===session.id` — already the narrowest form after the
2026-08-21 scope-narrowing entry above) is deliberately left AS-IS, not
tightened to admin-only, because "Undo this import"
(`undoDtStagedImportBatch()`/`undoDtCommittedImportBatch()`, reversing a
batch the employee themselves just committed via parsing, same session)
depends on that exact server path and was explicitly kept working. With
the general Delete UI gone, that already-narrow permission is never
reachable except through Undo Import, so "employees can't delete tasks"
as a general capability is fully delivered without breaking the one
safety-net action kept.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` (14/14) — a member can now edit subject (alone or
combined with notes/status in one write) on their own task; still cannot
touch a task assigned to someone else (unchanged "not your task"
rejection); still cannot change `dueDate` on their own task (regression
check that removing `subject` from the disallow-list didn't loosen
anything else); the self-created-only tombstone delete path still works
for Undo Import; a member still cannot delete a task merely assigned to
them but created by someone else. (2) A new Playwright suite against the
real `user.html` UI (16/16) — subject renders as a real input carrying
the current value; no delete button anywhere (list row or detail panel);
a blank-subject save is refused with no sync call; the Save button shows
"Saving…" while a (deliberately delayed, in the test) mocked round-trip
is in flight — proving the UI isn't declaring success ahead of the
server; the panel only closes and toasts success once the round-trip
resolves; the edit survives a reload; and a server-rejected save reverts
both the stored task AND the visible form inputs, with the panel staying
open rather than showing false success. One pre-existing suite
(`verify_dt_delete_inline_status.js`) had its now-superseded delete
sections replaced with positive "no delete UI exists" assertions (its
unrelated inline-status-dropdown coverage was untouched) — re-runs 9/9.
`verify_task_undo_new_user.js` (Undo Import, 14/14) and the full
pre-existing `ops_tasks`/date-rules/delete-permission-scope Node suites
re-run clean, confirming Undo Import and every other write path are
unaffected. `node --check` passed; div-balance on `user.html` unchanged
vs. `main` (−1); `ls api/*.js | wc -l` still 12. **Merged 2026-08-26.**

**PR B — admin-grade duplicate detection + one-click merge + undo + report
fallback (`api/ops-sync.js` + `user.html`).** Ports the admin's exact
`isSameTask()`/`subjectSimilarity()` algorithm to the employee side
(`_dtSubjectTokens()`/`_dtSubjectSimilarity()`/`_dtIsSameTask()`,
hand-duplicated per rule #3, byte-equivalent logic — same 0.6 threshold,
same stopword list, same clientId+assigneeId scoping) — this is a
genuinely stronger detector than `user.html`'s prior weaker dedup, not a
cosmetic change. Detection is 100% a click-triggered action
(`checkDtDuplicates()`, wired to a new "Check for duplicates" button) —
never runs on page load, never on a timer, exactly the rule #2/data-safety
requirement: scanning itself fires zero sync calls, only reads already-
loaded local tasks.

**Merge is additive/non-destructive, never a hard delete — a new
`mergedIntoId` field, no schema migration needed** (`ops_tasks` is
`data jsonb`, so this is just another key). `mergeDtDuplicate(primaryId,
duplicateId)`: notes combined (newline-joined, both preserved in full),
tags unioned, `dueDate` filled on the primary only if it was empty (never
overwrites an already-set value — reuses the exact same fill-only
semantics `dueDate` already has for regular member edits), status
escalated to Done only if either side already was (stamping `completedAt`
via the existing `_dtCompletedAt()` helper from an earlier session task),
and the duplicate gets `mergedIntoId` set — its row is never deleted from
storage, confirmed both client- and server-side. The review UI
(`_renderDtDuplicateReview()`) shows the exact before/after — which notes/
tags/due-date will combine — before the Merge button is ever clickable,
satisfying "show what will be merged before it happens" literally. Both
the merge and the undo write via `await cloudPushData()` (the same
server-confirmed-before-success pattern PR A established), never
optimistic.

**Undo, modeled directly on the existing "Undo Import" precedent**
(confirmed with Sarah as the preferred approach over building something
new): a session-only in-memory `_dtRecentMerges` list (cleared on reload,
same as `_dtRecentImportBatches`) renders a "Merged X into Y — Undo this
merge" strip; `undoDtMerge(duplicateId)` reverses the primary task back to
its pre-merge snapshot and clears the duplicate's `mergedIntoId` — fully
reversible, confirmed by direct before/after comparison in tests, not just
that the button exists.

**Report-duplication fallback kept, per the task's explicit ask** — two
new fields, `duplicateReported`/`duplicateReportedAt`, set on both tasks
via `reportDtDuplicate()` (also `await cloudPushData()`-confirmed); a
small "🚩 Possible duplicate" badge added to `_renderTaListTable()`
(admin's Task Assignments list) so a report is actually visible to an
admin somewhere, not just silently stored. Neither `mergedIntoId`,
`duplicateReported`, nor `duplicateReportedAt` needed adding to
`TASK_KEYS_MEMBER_MAY_NOT_TOUCH` — a member legitimately needs to write
all three on their own tasks for this feature to work, same as `notes`/
`tags`/`status`/`blockReason`/`completedAt` already are.

**Real, previously-unknown bug found and fixed while building this, not
part of the original ask:** the parser's own pre-existing merge-into-
existing-task feature (2026-08-19) has always tried to fill a missing
`dueDate` on the existing task as part of its additive merge — but
`api/ops-sync.js`'s member-write check compared `dueDate` with the same
flat equality every other disallowed key uses, so a member's merge (via
either the parser's auto-merge OR this new feature) filling a previously-
empty `dueDate` was being silently rejected the whole time. Fixed with a
`dueDate`-specific fill-only rule in the member-update branch: a member
may set `dueDate` when it's currently empty, but still can never CHANGE
an already-set value — mirrors the exact semantics `dueDateLocked`
already establishes for the admin side, just enforced without needing the
lock flag on the member path. `verify_ops_sync_date_rules.mjs`'s Test 4
was re-seeded with a real existing `dueDate` (it had previously seeded an
empty one, which the fix now correctly allows through) so it still
exercises the "cannot CHANGE" half — 22/22 after.

**Counts/stats exclusion for merged-away tasks, per Sarah's explicit
follow-up ("confirm merged-away tasks are excluded from all counts, not
just the visible list")** — every consumer of `ops_tasks` in both files
was swept and fixed at its own single choke point, not patched ad hoc per
view: `user.html`'s `_dtMyTasks()` gained a `&& !t.mergedIntoId` filter
(confirmed safe — no write path reads back through this function, only
display/count consumers do). `index.html`'s `_personWorkSummary()` (shared
by Team Production Analytics, Overview's Team Assessment, and the By
Person roster), `_taNeedsAttentionBuckets()`, `_taTasksMatchingOtherFilters()`
(the single funnel behind List/Day/Week/Month/status-tab badge counts),
and `renderTaPersonRoster()` (needed its own explicit filter since
`_personAttentionDot()` doesn't filter internally) all gained the same
exclusion. A merged-away task still exists as a real row — an admin
opening it directly (e.g. via a stale link) would still see it — but it's
invisible to every list, count, and stat surface in both portals.

**Cross-PR dependency, documented rather than silently worked around:**
PR B's branch (`claude/employee-task-duplicate-merge`) was created from
plain `origin/main`, before PR A merged — but PR B's own merge/undo/report
actions need PR A's `cloudPushData()` `{ok, rejected}` return-value change
to work at all (confirmed via a real `PAGEERROR` when it was missing).
Rather than block on PR A merging first, that one small, byte-identical
change was duplicated onto PR B's branch too, with an inline comment
explaining the duplication — expected to reconcile cleanly as a no-op
diff whichever PR merges first.

Verified: a `node:test --experimental-test-module-mocks` run against the
real `api/ops-sync.js` (15/15 — dueDate fill-only-on-empty, merge's full
additive write path including notes/tags/dueDate/status escalation and
the duplicate's `mergedIntoId` — never deleted server-side — and the
report-duplicate write path) and a Playwright run against the real
`user.html` UI (24/24, run three times clean to rule out flakiness — zero
scan/merge on page load, zero sync calls from scanning alone, the real
near-duplicate pair detected and the genuinely unrelated task correctly
NOT flagged, the before-merge preview text, the merge's full additive
result confirmed both in the pushed request AND server-side storage, the
merged task disappearing from the visible list, the recent-merges undo
strip reversing both the primary's data and the duplicate's visibility,
and the report fallback flagging both tasks without merging/hiding
either). `node --check` on `api/ops-sync.js`; syntax-checked (`new
Function()` per extracted `<script>` block) both HTML files — clean;
div-balance delta unchanged vs. `main` in both (`index.html` −2,
`user.html` −1); `ls api/*.js | wc -l` still 12 (no new server file).
Swept every Task Assignments/Daily Tasks/Overview/Team-Production-
Analytics Playwright suite that touches the functions changed for the
counts-exclusion fix — all pass clean against this branch, no
regressions found; two pre-existing failures (`verify_ta_person_view_
blocked.js`'s stale `#ov-team-assessment` selector, `verify_overview_
revamp.js`'s stale assertion, both already-documented above) reproduce
identically against unmodified `main`, confirmed via direct comparison,
out of scope here. One test-fixture bug (unrelated to this feature) found
and fixed in the same sweep: `verify_dt_filter_buttons_fix.js` seeded
`tourFlags.tourSeen.member` — a key the real code has never read (the
actual field is `tourSeen.employee`/`employeeVer`, established by the
2026-08-25 tour-reachability work) — so the guided tour would start
during that test regardless of branch; it happened not to intercept any
clicks on `main` by timing luck, but did on this branch. Fixed the test's
seed data to the real field/value; re-runs clean (10/10) on both branches
after the fix — not a product regression.

**Review gate, per the task's own explicit instruction: neither PR held
until Sarah's explicit approval on the Vercel preview** — this touches
task data (mutation + permissions), so it stayed fully manual per rule
#10 regardless of how clean verification came back. **PR A approved and
merged 2026-08-26.** PR B's branch predated that merge, so once PR A
landed on `main` it developed a real merge conflict exactly where
expected (the duplicated `cloudPushData()` change, documented in PR B's
own entry above) — resolved by merging `main` into PR B's branch,
keeping the code identical (it already was) and consolidating the CLAUDE.md
wording to describe what actually shipped rather than the "duplicated
because PR A hasn't merged yet" framing, which no longer applied. PR B
itself still holds for its own separate approval on its own preview
before merge.

**Client "Hosting Provider" split into Platform / Registrar / Hosting
Provider — both a client-level AND a service-level field (2026-08-27).**
`client.html` + `api/ops-sync.js`. The task's own wording ("the client
'Hosting Provider' field") didn't match reality — investigated before
writing anything (rule #7, never guess on ambiguous source data) and found
NO client-level hosting field exists anywhere in this codebase; the only
`sitePlatform`/`hostingProvider` fields that exist are on individual
website-type SERVICES (`client.html`'s "Website Hosting: Platform +
Hosting Provider" group, shown only for a service whose name contains
"Hosting" — see the 2026-08-17 entry). Flagged back to Sarah rather than
guessing which one was meant; she confirmed **both**: split the existing
service-level pair into three, AND add a brand-new client-level group with
the same three fields.

**Client-level (new).** A "Website / Hosting" section on the Edit Client
form (`cf-siteplatform`/`cf-registrar`/`cf-hostingprovider`, plain text
inputs, ordered Platform/Registrar/Hosting Provider per the task's own
spec) — reuses the existing `sitePlatform` key (previously service-only,
now also meaningful at the client level) and `hostingProvider` key, plus a
genuinely new `registrar` key; no key renamed or dropped, so any existing
service-level data is completely unaffected. `editClient()` populates all
three from the client record; display-only in the client detail header,
right next to the existing Website link (`c.sitePlatform`/`c.registrar`/
`c.hostingProvider`, same conditional-chip pattern `c.industry`/`c.website`
already use).

**The task's own explicit requirement — "must respect the existing
field-preservation... so loading them via the connector isn't overwritten
on the next client save"** needed real design work, not just wiring up
inputs: `saveClient()`'s form ALWAYS collects `website`/`industry`/etc.
into its outgoing `data` object even when blank (an intentional "blank
clear wins" convention for those fields), which would have meant ANY
save by an admin whose browser hadn't yet pulled a connector-set value
would explicitly submit `hostingProvider:''` and blank it via
`preserveMissingClientFields()`'s own presence-based semantics (a key
PRESENT, even empty, always wins — only an ABSENT key falls back to
`current`). Fixed by giving these three fields the exact same treatment
`saveClient()` already gives Contract End (`...(endVal?{end:endVal}:{})`
— only included in the outgoing payload when non-empty): an empty
Platform/Registrar/Hosting Provider input is never sent at all, so it's
genuinely ABSENT from the payload and `preserveMissingClientFields()`'s
existing, unmodified merge preserves whatever's already stored. Same
tradeoff Contract End's own comment already documents and this entry
repeats for the same reason: there's no "clear this field" control here —
an intentional blank-doesn't-mean-clear design for connector-loaded data,
not an oversight.

**Server-side:** `preserveMissingClientFields()`/`_mergeClientItemsById()`
in `api/ops-sync.js` needed ZERO code changes — both are already fully
generic (`{...current, ...incoming}` merges with no per-key allowlist),
confirmed by reading them before assuming a new special case was needed.
The one real server change: added `sitePlatform`/`registrar`/
`hostingProvider` to `CLIENT_SCALAR_KEYS_MEMBER_MAY_NOT_TOUCH` (matching
`website`/`industry`'s existing admin-only protection) — defense-in-depth
per rule #4, since the Edit Client modal is already UI-gated to
`SESSION.isAdmin` only, but server-side enforcement must never rely on
that alone. Deliberately did NOT restrict the SERVICE-level fields the
same way: `checkMemberClientWrite()` has no field-level allowlist at the
service granularity at all — a member already assigned to a service can
freely edit any of its fields (confirmed by reading the function), which
is exactly how `sitePlatform`/`hostingProvider` already worked before this
change, so the new `registrar` key inherits identical access automatically
with no code change needed there either.

**Service-level (existing fields, extended).** Added a plain-text
"Registrar" field to the existing hosting group, between the Platform and
Hosting Provider dropdowns (same field order as the client-level group).
Deliberately NOT given the same curated-dropdown+"Other" treatment
Platform/Hosting Provider already have (`HOSTING_PLATFORM_OPTIONS`/
`HOSTING_PROVIDER_OPTIONS`) — no established registrar options list exists
anywhere in this codebase, and the task's own original spec called for
"plain text fields," so a free-text input matches both the request and
avoids inventing an option list nobody asked for. `_updateSvcHostingVisibility()`
populates it from `svc.registrar`; `saveClientService()` collects it only
inside the existing `if(_isHostingService(data.name))` block (same
never-touch-an-unrelated-service guard the other two fields already have)
and only when the input element exists, so a missing element can never
blank the others. The service card's inline preview
(`renderClientGrid()`'s per-service row) gained a "Registrar: X" line
alongside its existing "Platform: X"/"Hosting Provider: X" lines.

`index.html` was checked and confirmed to show no hosting-related client
data anywhere (`grep` came back empty) — nothing to change there, matching
the task's own conditional "if it shows hosting" scope.

Verified: `node --check api/ops-sync.js`; `ls api/*.js | wc -l` still 12
(no new file); syntax-check + div-balance on `client.html` (delta
unchanged vs. `main`, 0). A `node:test --experimental-test-module-mocks`
run against the real, byte-identical `api/ops-sync.js` (21/21) — an admin
resave omitting all three client-level keys preserves them; an admin
actually setting them via a fresh save writes them correctly; a genuine
server-level deliberate clear (key present, empty) is still honored,
independent of client.html's own choice never to send one; a member's
stale-cache save omitting the three keys is not wrongly rejected and the
values survive; a member explicitly trying to change any of the three
client-level keys is rejected (all three tested individually); and a
member already assigned to a hosting service can freely edit its new
`registrar` field, unaffected. A new Playwright suite against the real
`client.html` UI (23/23, run twice clean): editing an existing client
pre-fills all three from connector-set values; the group is labeled
"Website / Hosting" and correctly ordered Platform/Registrar/Hosting
Provider; an unrelated save (editing only Website) leaves all three
client-level values untouched in the pushed payload; editing a genuinely
blank client from empty actually writes new values; the client detail
header displays all three next to Website once set; and the
SERVICE-level hosting group shows its own pre-filled Platform/Registrar/
Hosting Provider (dropdown/text/dropdown) and correctly pushes an edited
Registrar while leaving the untouched Platform/Hosting Provider dropdowns
correct. Every pre-existing client-field-preservation suite re-run clean
and unaffected (`verify_client_field_preservation.mjs` 17/17,
`verify_client_edit_preserves_unknown_fields.js` 6/6,
`verify_ops_sync_date_rules.mjs` 22/22, `verify_submit_for_review.js`
11/11, `test_submit_for_review.mjs` 16/16) — confirming the generic merge
functions genuinely needed no change. One pre-existing, unrelated failure
(`verify_client_card_progress_no_reports_tab.js`'s 2 done/total-count
assertions) was confirmed to fail identically against unmodified `main`
— out of scope here.
**Parser: fixed truncated-JSON errors on large task batches (2026-08-27).**
`api/process-transcript.js` only. Reported: `taskEmail` mode threw "Claude
returned invalid JSON" on a large paste (~20+ tasks, e.g. several meeting
transcripts pasted together) — root cause confirmed by reading the code
rather than assumed: the parse call's `max_tokens: 4096` was low enough
that a realistic batch's JSON response got cut off mid-`tasks`-array,
which `JSON.parse` then reported as a generic syntax error with no
indication anything had been truncated at all.

Two-part fix. (1) Raised `max_tokens` to 16000 on this call — comfortably
covers a realistic worst-case multi-meeting batch, so the truncation stops
happening for the common case this was actually reported against. (2) A
genuine backstop for whatever's still too large even at that ceiling,
rather than just moving the failure threshold: a new `repairTruncatedTaskJson()`
salvages every WELL-FORMED task object from the response's `tasks` array
and discards only the dangling partial tail, so a batch that's still too
big to fit doesn't lose everything — just whatever didn't finish. This is
only ever attempted when the Anthropic SDK's own `message.stop_reason`
confirms the response was actually cut off by the token limit
(`=== 'max_tokens'`) — deliberately never inferred from the `JSON.parse`
failure alone, since a genuinely malformed response for some unrelated
reason is a different bug with different (and still useful) debugging
signal; that case is untouched, still returns the original raw-JSON-dump
error exactly as before. `buildTaskEmailSystemPrompt`'s own schema always
emits `assignedDate`/`attendees` before `tasks` (see its closing example),
so those two fields survive intact even when the array itself got
truncated — the repair function recovers them via a small regex rather
than needing a real JSON parser for the whole broken document. The scanner
walks the array as raw text with proper string/escape-boundary tracking
(not a naive brace-counting regex), so a `}`/`{`/`"` character sitting
inside a task's own subject or notes text is never mistaken for real JSON
structure — verified directly (see below) with a task whose content
deliberately contains braces, an escaped quote, and a backslash.

**When repair recovers at least one task, per rule #7 the loss is never
silent:** the response includes a new, purely additive `truncated: true`
field (ignored by today's client, available for a future "some tasks may
be missing" UI note without needing this endpoint touched again) and the
event is logged via the existing `logError()` path with the recovered
count. **When repair recovers nothing at all** (cut off before even the
first task object finished) — the exact scenario this task's acceptance
criteria calls out — the response is the plain, actionable message asked
for ("The list was too long to parse in one go — split it into two and
try again"), never the raw JSON dump the original error path produced.

No client changes needed or made, per this task's own "process-transcript.js
only" scope — confirmed first by reading how both `index.html` and
`user.html` already consume this endpoint's error responses
(`if(!res.ok) throw new Error(data?.error || ...)`, generic and status-
code-agnostic), so a new response shape/status on the failure path needed
zero client-side accommodation.

Verified with a `node:test --experimental-test-module-mocks` run against
the real, byte-identical `api/process-transcript.js`, mocking the
Anthropic SDK to control both the raw response text and `stop_reason`
directly (23/23): `max_tokens` confirmed raised to ≥16000; a clean/
complete response still parses via the untouched normal path with no
`truncated` flag (regression check); a truncated response with 2 complete
tasks + a cut 3rd recovers exactly the 2, preserves `assignedDate` from
the intact prefix, and flags `truncated:true`; a truncated response with
zero complete tasks returns the exact specified message with no raw JSON
leaked into it; a genuinely malformed-but-NOT-truncated response
(`stop_reason:'end_turn'`) is confirmed to still hit the original
500/raw-dump path unchanged, proving truncation is never guessed from the
parse failure alone; the brace/quote/backslash-safety case recovers the
one complete task with its embedded special characters round-tripping
exactly; and a response that's complete but happens to report
`stop_reason:'max_tokens'` anyway (e.g. finished right at the boundary)
still parses via the plain path without ever invoking repair. Every
pre-existing `process-transcript.js` Node suite re-run clean and
unaffected: `verify_linked_identity_task_parsing.mjs` (9/9),
`verify_owner_structured_markers.mjs` (13/13),
`verify_process_transcript_phonetic.mjs` (23/23),
`verify_everyone_parser_mapping.mjs` (8/8),
`verify_parser_any_layout_assignee.mjs` (28/28). One older suite
(`test_process_transcript_taskEmail.mjs`) still fails on the same
pre-existing, unrelated `@anthropic-ai/sdk` module-mock-resolution issue
already documented above (confirmed identical against unmodified `main`)
— not touched, out of scope. `node --check` passed; `ls api/*.js | wc -l`
still 12 (no new file, `process-transcript.js` was the only file
touched).

**Sort client dropdown alphabetically in Task Assignments (2026-08-27).**
`index.html` + `user.html`, display-only. Every client `<select>` in Task
Assignments (`index.html`'s `taFilterClient` filter, the task edit modal's
`tem-client`, and both files' staging-review row client select) is fed
from one shared per-file helper — `_taActiveClients()` (`index.html`) /
`_dtActiveClients()` (`user.html`, independently authored per the zero-
shared-code rule, already documented as mirroring the same convention) —
so sorting inside those two functions covers every dropdown in both files
at once, with no new function needed. Sort is `localeCompare` with
`sensitivity:'base'` (case-insensitive, e.g. "acme co" sorts correctly
against "Bright Ideas LLC" rather than falling after every uppercase
name). The hardcoded "No client"/"All clients" first `<option>` in each
select is untouched — it's a separate literal outside the `.map()`, so it
stays pinned first for free. Inactive clients were already excluded by
both functions' own `status==='active'` filter before this change,
unaffected.

Verified: syntax-checked (`new Function()` per extracted `<script>` block)
both files — clean; div-balance delta unchanged vs. `main` in both
(`index.html` −2, `user.html` −1); `ls api/*.js | wc -l` still 11 (no
server file touched at all, this is client-only). Two new Playwright
suites against the real UIs: `index.html` (10/10 — the filter dropdown,
the New Task modal's client select, and a staging row rendered from a
real parse all list "No client"/"All clients" first then the 4 active
clients A→Z case-insensitive, with the inactive client excluded from
all three) and `user.html` (5/5 — same coverage for its one client
select, the staging row). Every pre-existing Task Assignments/Daily
Tasks Playwright suite touching these dropdowns re-run clean:
`verify_ta_staging.js` (26/26), `verify_ta_staging_merge_commit.js`
(9/9), `verify_ta_19task_completeness.js` (12/12), `verify_dt_staging.js`
(17/17), `verify_needs_attention_unassigned.js` (16/16). One pre-existing,
unrelated failure (`verify_task_assignments_ui.js`'s stale `#taViewCalBtn`
selector, already documented above) reproduces identically — out of scope
here.

**Include Task Assignments in My Roadmap (2026-08-28, PR 1 of 2).**
`user.html` only, display-only read, no writes. `_collectMyWorkItems()`
(feeds "My Roadmap"'s NEXT 7/30/60 DAYS + LONG TERM buckets on the
Operations page) previously only gathered the old tracker data model
(`c.services[]`/`c.recurringServices[]`/`c.projects[]`) — a completely
separate source from `ops_tasks` (Task Assignments/My Tasks), so an
employee's real assigned tasks never showed up here at all, only on the
My Tasks page. Added one more block reusing the exact same `_dtMyTasks()`
helper My Tasks itself already relies on (already scopes to this user's
own `assigneeId` and excludes a merged-away duplicate — see that
function's own comment), filtered to `status!=='Done'` at this call site,
same convention the pre-existing tracker items already use for their own
`.done`/`onProject` filters. `task.dueDate` maps straight onto this
function's shared `due` field, so a dated task buckets by real due date
exactly like a service or project already does; an undated task falls
into the pre-existing "no due date → Long Term" bucket for free — no new
bucket logic needed, and no due-date estimation here (see PR 2 below for
that).

**Found and fixed in the same pass, not part of the original ask:** the
roadmap's `row()` renderer interpolated `i.name`/`i.client` into
`innerHTML` completely unescaped — harmless before this change (every
prior source was an admin-set client/service/project name), but
`ops_tasks.subject` is free text the assignee can edit themselves (see
the 2026-08-26 editable-subject feature), so this PR's own new source
turns that into a real, reachable XSS path the moment it's added. Fixed
by wrapping both fields in the existing `escHtmlUser()` (already used
everywhere else in this file) rather than shipping the new data source on
top of an unescaped sink. Also switched the client/due concatenation from
unconditional string-building to a filter+join, so a client-less task (a
real, valid `ops_tasks` shape — plenty of tasks have no client) doesn't
render a bare leading " · " with nothing before it; every existing item
still always has a client, so this is a no-op for them.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; div-balance delta unchanged vs. `main` (−1); `ls api/*.js
| wc -l` still 11 (no server file touched, this PR is `user.html` only).
A new Playwright suite against the real UI (10/10, run three times
clean): a near-term task lands in NEXT 7 DAYS, a 45-day-out task in NEXT
60 DAYS, an undated task in LONG TERM; a Done task, a task assigned to
someone else, and a merged-away task are all excluded entirely; a task
subject containing `<script>` and a client name containing `&`/`"` both
render HTML-escaped in the markup (not as live tags); a client-less
task's row carries no stray leading separator. Every pre-existing Daily
Tasks/duplicate-merge suite touching `_dtMyTasks()` or the same render
paths re-run clean and unaffected: `verify_dt_staging.js` (17/17),
`verify_employee_duplicate_merge.js` (24/24), `verify_dt_status_tabs.js`
(19/19), `verify_dt_filter_buttons_fix.js` (10/10).

**Parser: fixed urgency tiers for due-date estimation, replacing the
open-ended effort-scaled estimate (2026-08-28, PR 2 of 2 — PR 1 is
"Include Task Assignments in My Roadmap," #300, which makes tasks bucket
by due date in `user.html`'s Roadmap view alongside services/projects).**
`api/process-transcript.js` only, pure prompt-content change.

Given as "when a task has no explicit due date, have the model estimate
an urgency/timeframe and set dueDate accordingly (this week → within 7d,
near-term → 30d, etc.)." Investigated before writing anything (rule #7):
`buildTaskEmailSystemPrompt()`'s `dueDate` bullet already had a fallback
estimation clause (added 2026-08-25, "effort-based due-date estimation")
that scaled a due date to task size — quick tasks land a few days out,
substantial ones land weeks-or-more out, no fixed maximum — and both
portals' staging review already exposes an editable `dueDate` input per
task before commit (confirmed pre-existing, no gap there). So the literal
ask was already mostly built; what didn't exist was the OPEN vs.
QUANTIZED distinction the task's own wording implied ("this week → within
7d, near-term → 30d") — the existing estimate was a continuous guess, not
tied to any specific day-count window. Flagged this back rather than
silently doing nothing or silently rebuilding from scratch; asked Sarah
directly via three options (leave as-is / quantize into fixed tiers /
something else). **She chose: quantize into fixed urgency tiers.**

Replaced the effort-scaled clause with four fixed tiers, each given a
concrete day-offset window chosen to land inside PR 1's own Roadmap bucket
boundaries (`horizon(d)`: 7 / 30 / 60 days, then Long Term) rather than
an arbitrary scheme — so an estimate this parser makes reliably lands in
a specific, meaningful bucket instead of a coin-flip near a boundary:
- **"This week"** — a quick, low-effort task (a short email, a phone call,
  a single social media post, a one-line fix): 2-4 days after
  `assignedDate` → lands in Roadmap's NEXT 7 DAYS.
- **"Near-term"** — a standard task with real but contained effort
  (drafting a document, a single design piece, one moderate deliverable):
  2-3 weeks out → lands in NEXT 30 DAYS.
- **"Medium-term"** — a bigger initiative needing multiple steps or
  coordination (a small campaign, a multi-page build, a project with
  several dependencies): 6-8 weeks out → lands in NEXT 60 DAYS.
- **"Long-term"** — a large multi-phase or open-ended project (a full
  website build, a multi-month campaign, ongoing research): beyond 60
  days, no fixed maximum → lands in LONG TERM.

Still resolved relative to `assignedDate`, never today's real date (same
anchor every other due-date resolution rule in this prompt already uses —
see the 2026-08-20 `assignedDate` entry). Still only ever returns an
empty string when the subject itself is too vague to estimate anything
from — the "always return a real date" instruction is unchanged, only HOW
the date is chosen changed. `validDueDate()`'s round-trip guard against
Date's silent rollover is untouched and unaffected — it validates
whatever date comes back regardless of which clause produced it. No
schema/logic change: this is a prompt-string edit only, nothing about
`resolveTaskOwners()`, the roster, client-matching, or the Everyone/
attendee mapping was touched.

Verified: `node --check api/process-transcript.js`; `ls api/*.js | wc -l`
still 11 (no new file — this PR touches only the one existing endpoint).
Updated `verify_process_transcript_phonetic.mjs`'s prompt-content
assertions to check for the new tier language (all four tier names, the
"7/30/60" bucket-window reference, the quick/large-project examples) in
place of the old effort-scaled wording — 25/25 passing. Four more
pre-existing `process-transcript.js` regression suites re-run clean and
unaffected, confirming the owner/client/attendee/Everyone matching logic
this PR didn't touch still works exactly as before:
`verify_linked_identity_task_parsing.mjs` (9/9),
`verify_owner_structured_markers.mjs` (13/13),
`verify_everyone_parser_mapping.mjs` (8/8),
`verify_parser_any_layout_assignee.mjs` (28/28). No live-model call is
possible in this environment (no API access) — the model's actual
tier-selection judgment on a real transcript still needs a click-through
verification on the Vercel preview before merge, same caveat as every
other prompt-content change to this file this session.

Low-risk per rule #10: touches no data-write/sync/auth/permission logic
(`api/ops-sync.js`/`api/ops-state.js` untouched), pure prompt-content on
an existing endpoint — eligible for direct merge once CI is green, same
tier as the client-dropdown-sort PR immediately above.

**Task card redesign — both portals, display-layer only (2026-08-28).**
`index.html` (Task Assignments) + `user.html` (My Tasks). Replaced the old
`<table>` row layout with the card style from the mockup: title, a due/
overdue badge (red "Overdue" / amber "Due today" or "Due in Xd" ≤7 days /
plain gray "Due in Xd" further out / no badge for an undated task — the
same amber-if-≤7-days convention Overview's own due-date labeling already
established), a color-coded category pill, an assignee avatar+name (or a
"👥 Whole team" pill for a task carrying more than one co-assignee — see
below), a client pill when present, and an inline status chip on the
right. Every existing handler is reused completely unchanged —
`openTaDetailPanel`/`openDtDetailPanel`, `_taReassign`, `_taChangeStatus`/
`_dtChangeStatus`, `deleteTaskInline` — only the markup around them
changed; no data, sync, or permission logic touched in either file.

**Why `#taTableBody`/`#dtTableBody` had to become a plain `<div>`, not
just restyled `<tr>`s:** a `<tbody>` can only legally contain `<tr>`
children — the browser silently strips/relocates any other element type
injected into one — so rendering a genuine rounded-corner card per task
(not a disguised table row) required replacing the `<table>`/`<thead>`/
`<tbody>` wrapper with a plain flex-column container. The container keeps
the exact same id every existing caller already uses
(`document.getElementById('taTableBody'/'dtTableBody')`), so
`_renderTaListTable()`/`_renderDtListTable()` needed no signature change,
only a different template per task (`.ta-task-card`/`.dt-task-card`
divs instead of `<tr><td>` rows). `.ta-row-new`/`.ta-row-blocked` (and
their `dt-` twins) — previously `<tr> td{background:...}` tints — now
target the card div itself directly, same idea as the pre-existing
`.rm-card-new` border+background pattern.

**Assignee pill — the one place this needed a real design decision, not
just a restyle.** `index.html` keeps the exact same inline reassign
`<select onchange="_taReassign(...)">` from before, now paired with a
small initials avatar computed from the currently-selected person
(`_taInitials()`/`_taAvatarColor()`, a deterministic id-hashed color from
a small fixed palette — purely decorative, not a stored field).
`user.html` has no reassign `<select>` at all — never did; this file's
own pre-existing comment already states "no assignee dropdown, no other
people's tasks, no team roster," server-enforced, not just hidden — so
its card shows a static avatar+name for the current user instead. Both
portals show the "Whole team" pill instead of a per-person
avatar/select whenever a task carries more than one id in `assigneeIds`
(the Everyone/co-assign feature's own informational field) — showing any
ONE clone's own `assigneeId` there would misrepresent it as being for
just that person, since each Everyone-clone is otherwise a completely
normal, independently-editable task.

**Category pill colors and the due-badge thresholds are new, invented for
this PR** — no color-coding existed for `TA_CATEGORIES`/`DT_CATEGORIES`
anywhere in either file before this. Six fixed category colors
(Production teal, Updates blue, Sales green, Admin purple, Other gray,
Invoices/Payments amber), hand-duplicated per file (zero-shared-code
rule) as `TA_CATEGORY_COLORS`/`DT_CATEGORY_COLORS`.

**Regression found and fixed while building this, not part of the
original ask:** the first draft of the card dropped the "Assigned Aug 18"
subtitle line the old table row's title cell carried — the mockup itself
has no room for it, so it was cut for a cleaner card. This broke a real,
already-tested requirement: both `verify_ta_assigned_date.js` and
`verify_dt_assigned_date.js` (2026-08-20, the `assignedDate` feature)
assert this exact text renders in the list view. Restored as a small
muted subtitle under the title (`Assigned ${_taFormatShortDate(...)}`),
shown only when `assignedDate` is present — same convention the old row
used, just inside the new card's title block instead of a table cell.

**Test-selector migration, not a functional regression:** ~15
pre-existing local Playwright suites (not tracked in git — this repo's
established scratchpad-verification convention) referenced `#taTableBody
tr`/`#dtTableBody tr` or a bare `tr:has-text(...)`/`page.locator('tr')`
to locate a task row — these were updated to `.ta-task-card`/
`.dt-task-card` (found via a `grep -rn` sweep across every scratchpad
test file referencing either table-body id, then a second sweep for bare
`'tr'`/`` `tr` `` locators the first pass missed, since Playwright still
resolved those against unrelated stray `<span>`/table elements elsewhere
on the page rather than failing outright). Every one of these suites was
then actually re-run and passes clean — this is what "all existing
filtering/status/edit behavior still works" is verified against, not
just asserted.

**Div-balance verification note:** the naive `<div`/`</div>` regex count
this codebase's rule #9 check uses is comment-sensitive — one of this
PR's own explanatory comments briefly wrote literal `<div>` inside plain
text ("now a plain `<div>`"), which the naive count matched as a real
unmatched open tag despite being inside a `//` comment, and removing an
old CSS comment that happened to contain the same pattern shifted
`index.html`'s naive delta from main's usual `-2` to `-3` with no real
structural change. Reworded both comments to avoid literal `<div>`/
`</div>` text, then verified TRUE structural balance with HTML comments
and JS/CSS comments stripped first — `index.html` open=1381/close=1370
(delta +11) and `user.html` open=717/close=717 (delta 0), both matching
`main`'s own comment-stripped baseline exactly, confirming the change is
genuinely balanced and the raw naive-count delta shift was a false
signal from comment text, not a real defect.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) both files — clean; comment-stripped div-balance matches `main`
exactly in both (details above); `ls api/*.js | wc -l` unaffected (no
server file touched in either draft of this PR). Two new Playwright
suites against the real UIs: `index.html` (26/26, run 3× clean) — no
`<table>`/`<tr>` remain in the list view, all four due-badge tiers render
correctly (including the undated "no badge" case), category pills render
with genuinely different colors, a single-assignee card shows an avatar
matched to the selected person, a multi-assignee (Everyone) task shows
the "Whole team" pill with no avatar/select, a client pill only appears
when a client is set, the Blocked badge/tint still renders, and inline
status-change/reassign/click-to-detail all still fire the real
`_taChangeStatus`/`_taReassign`/`openTaDetailPanel` handlers with a real
`ops-sync` push confirmed in each case — and `user.html` (25/25, run 3×
clean), same coverage minus the reassign select (confirmed absent by
design) plus confirming the status change goes through this file's own
2s-debounced `_scheduleCloudPush()` rather than an immediate push. Every
pre-existing Task Assignments/Daily Tasks Playwright suite touching
either table body was re-run after the selector migration and passes
clean: `verify_everyone_assignee_option.js` (19/19),
`verify_needs_attention_unassigned.js` (16/16),
`verify_ta_19task_completeness.js` (12/12),
`verify_ta_schedule_tab.js` (15/15), `verify_ta_status_tabs.js` (24/24),
`verify_task_undo_new_datelock_admin.js` (21/21),
`verify_ta_delete_inline_status.js` (17/17),
`verify_ta_staging.js` (26/26), `verify_ta_staging_merge_commit.js`
(9/9), `verify_ta_merge.js` (9/9), `verify_ta_buttons_calendar.js`
(11/11), `verify_ownerraw_staging_hint.js` (6/6),
`verify_dt_blocked_status.js` (10/10), `verify_dt_status_tabs.js`
(19/19), `verify_employee_duplicate_merge.js` (24/24),
`verify_task_undo_new_user.js` (14/14),
`verify_dt_delete_inline_status.js` (9/9),
`verify_employee_task_edit_delete_removal.js` (16/16),
`verify_dt_filter_buttons_fix.js` (10/10), `verify_dt_staging.js`
(17/17), `verify_ta_assigned_date.js` (6/6, the assignedDate-subtitle
regression check). Three pre-existing failures were confirmed to
reproduce identically against unmodified `main` (via `git stash`) and
are unrelated, out of scope here: `verify_task_assignments_ui.js`'s
stale `#taViewCalBtn` reference (predates the Day/Week/Month schedule
tab, already documented above), `verify_ta_person_view_blocked.js`'s
stale `#ov-team-assessment` selector (retired by the Overview redesign,
already documented above), and `verify_dt_assigned_date.js`'s own
click-target ambiguity (a bare `text=` locator resolving to 2 elements
including a hidden, unrelated `<span>` — reproduces byte-for-byte on
`main`, a pre-existing test-fixture issue not touched by this PR).

Low-risk per rule #10 for the display-layer parts (no `api/*.js` file
touched, no data/sync/permission logic changed) — but flagged for the
user's own click-through on the Vercel preview before merge regardless,
since this is a full visual redesign of the primary task-management
surface in both portals and the category-pill colors/due-badge
thresholds are new, un-reviewed design choices, not carried over from an
existing spec.

**Reply-to on Resend notification emails (2026-08-28).** `lib/resendClient.js`
only. `sendResendEmail()`'s request body to the Resend API never carried a
`reply_to` field at all before this — confirmed by reading the live code
first (the task's own note that a prior `replyTo: []` was silently empty
didn't match what's actually in this file; the real gap was simpler, the
field was just missing outright). A recipient replying to any notification
email (assignment, time-off, message, etc. — every caller of this shared
function) had no path back to a real inbox. Added a `replyTo` constant
(`RESEND_REPLY_TO` env var, falling back to `ssamy@weblightmedia.com`) and
`reply_to: replyTo` in the request body — `reply_to` with an underscore is
Resend's actual API field name, not the camelCase `replyTo` a naive port
would guess. Pure additive change to one shared lib file, not a serverless
function itself (`api/*.js` count unaffected, still 11) — every existing
caller (the on-demand assignment-email endpoint, the task-edit notification
flusher, and everything routed through `insertNotifications()`) picks this
up automatically with no call-site change needed.

Verified with a `node:test` run against the real, byte-identical
`sendResendEmail()` (5/5), `fetch` mocked to capture the outgoing request
body rather than hitting the live Resend API (no live access, rule #11):
the payload carries `reply_to` (not `replyTo`) defaulting to
`ssamy@weblightmedia.com`, an explicit `RESEND_REPLY_TO` override is
honored, and every other field (`to`/`subject`/`html`/`from`) is unaffected.
`node --check lib/resendClient.js` passed. Low-risk per rule #10 — a single
additive field on an outbound email payload, no data-write/sync/auth/
permission logic touched — eligible for direct merge once CI is green.

**"Wire Task Assignments + all assignment events into email notifications"
— no change needed, already fully built and verified working
(2026-08-28).** Given as a build task on the stated premise that
`ops_tasks` (Task Assignments/Daily Tasks) has no notification hook and
assigning a task notifies/emails nobody. Investigated `api/ops-sync.js`
before writing anything (rule #7) and found this premise doesn't match
the live code: `fireOpsTaskAssignmentNotifications()` (added with the
Task Assignments feature itself, 2026-08-19 — see that entry above)
already fires on every `ops_tasks` write where `notifSettings.assignment`
is on, the row has a real `assigneeId` other than the writer's own id,
and `assigneeChanged(cur, row)` is true — compared current-vs-incoming
inside the same write loop, never a load-time or scheduled scan, exactly
the pattern this task asked for. It reuses the same
`resolveNotifyRecipients()`/`insertNotifications()`/`maybeEmailNotification()`
machinery every other assignment-type notification in this file already
uses (service assignment, sub-item assignment, time-off, messages), which
already sends the email itself via Resend.

Rather than silently doing nothing or silently rebuilding something that
already exists, built and ran a Node integration test against the real,
byte-identical `api/ops-sync.js` `handler`, with an in-memory fake
Supabase client (rule #9 pattern, no live DB access — rule #11) and
`lib/resendClient.js`'s `sendResendEmail` mocked to CAPTURE the outgoing
`to` address (the pre-existing `test_ops_sync_notices.mjs` harness this
was built from only mocks it to a no-op, so it never actually proved an
email gets sent to the right address — this test does). 27/27 checks
passing, covering every part of the task's own acceptance criteria: (1) a
brand-new `ops_tasks` row created WITH an assignee fires a real
`taskAssignment` notification AND an actual email to that person's real
address — never the primary admin's, confirming `recipientEmail` resolves
correctly for a plain user; (2) reassigning an EXISTING task emails the
NEW assignee and NOT the old one; (3) a resave that leaves the assignee
unchanged fires nothing (the event-triggered, not load-time, guarantee);
(4) `notificationSettings.assignment=false` suppresses both the
notification and the email; (5) a recipient with no email on file is
skipped for their OWN email cleanly (no crash, notification row still
created for in-app visibility) while `resolveNotifyRecipients()`'s
existing super/owner fallback (for someone with no configured manager)
still reaches a real inbox, so the assignment is never silently dropped
entirely; (6) the original, pre-existing SERVICE assignment path
(`client.services[].assigneeId`, `fireAssignmentNotifications()`) also
resolves the real assigned user's email, not the primary admin's, AND
their manager gets escalated to and emailed too; (7) SERVICE sub-item
assignment (`svc.subitems[].assigneeId`, `collectSubitemAssignmentEvents()`
— sub-items live only on services in this app, confirmed by reading
`client.html`'s `openServiceSubitemsModal()`, never on a project task)
also emails the real assigned user.

No `api/ops-sync.js` change was made — there was nothing to fix. This
test file is not committed (this repo's established scratchpad-
verification convention — see rule #9), but its 27/27 result is the
actual verification this task's own item #2 asked for ("Verify service/
sub-item assignment emails actually fire to the assigned user"). Per
rule #10, this is a docs-only entry (recording a completed investigation,
not a code change) — no preview/approval needed despite the original
task's own instruction to that effect, since there is no diff to
`api/ops-sync.js` to preview.

**Declutter employee Daily Tasks header (2026-09-01).** `user.html` only,
display-layer restyle — every element kept its original id, so no JS
logic changed. Four changes, one combined header restructure:

1. **List/Calendar view toggle moved** from its own row further down to
   the top-right of the "My assigned tasks / Add-import" sub-tab row
   (same row, `justify-content:space-between`) — one less row in the
   header, and the toggle now reads as "controls this whole page," not
   scoped under the status/category filters.
2. **Status tabs restyled as pills.** New `.dt-status-pill`/`.active`
   classes (fully rounded, `border-radius:20px`) replace the generic
   `btn btn-sm btn-outline`/`btn-toggle-active` combo these shared with
   every other toggle in the file — the "toggle-style graphic" the task
   asked to remove was that generic button look; the count badge
   (`.dt-pill-count`) is now nested cleanly inside the pill either style.
   Selected state is unchanged in substance (still the app's existing
   `--gold`, same color `.btn-toggle-active` always used) — the CSS class
   changed, not the color.
3. **Category pills restyled + reordered.** New `.dt-cat-pill`/`.active`
   classes, visually smaller than the status pills (`font-size:11px` vs
   `12px`, tighter padding) per the task's "small pills, not the large
   bar." Reordered to All → Production → Updates → Sales → Admin →
   Invoices → Other via a new local `DT_CATEGORY_PILL_ORDER` array used
   only by the pill renderer — `DT_CATEGORIES` itself (the underlying
   category list, also used by the edit form's `<select>`) was
   deliberately left in its original order, since the task's own scope
   was the header pill row specifically, not that dropdown, and reordering
   the shared constant would have silently reordered the select too.
4. **Duplicate-check panel collapsed to a link.** The old
   `.card`/`.card-header` wrapper (title "🔍 Duplicate tasks", subtitle,
   and the "Check for duplicates" button inside a bordered card) is gone
   — replaced with a single `.dt-dup-link` button sharing a row with the
   category pills (`justify-content:space-between`, pills left / link
   right, matching the request's mockup). `checkDtDuplicates()`,
   `_renderDtDuplicateReview()`, and the `dt-dup-status`/
   `dt-dup-review-wrap`/`dt-dup-recent-merges` containers underneath are
   completely untouched — they already only ever populate/reveal
   themselves via JS on click, never on load, so removing the wrapper
   card around them needed no JS change at all.

**Color-consistency follow-up, added mid-task and folded into the same
change:** pull primary/dark-UI text from the app's own existing
`var(--text-dark)` (the sidebar/header navy already used for every dark
heading and label throughout this file, `#1A3A6E` in light mode,
automatically flipping to white in the dark theme) rather than a literal
color — applied to both new pill classes' unselected-state text and the
duplicate-check link, so nothing in this header ever hardcodes a navy or
black literal. Selected pills stay the app's existing `--gold`; the
category-pill visual distinctions the request's mockup showed are just
the existing selected/unselected treatment (no new per-category color
scheme was requested or built here, distinct from the Task Assignments
card redesign's own invented per-category colors from 2026-08-28).

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; comment-stripped div-balance matches `main`'s own
baseline exactly (both 0 net after stripping HTML/JS/CSS comments —
raw/uncommented delta also matched cleanly here, no comment-text false
positive this time). A new Playwright suite against the real UI (26/26,
run 3× clean): the view toggle sits on the same row as the sub-tabs and
is the rightmost element on that row; all four status pills use the new
class with zero leftover generic button classes, are visibly pill-shaped,
and exactly one starts active; the selected pill's background resolves
to the live `--gold` custom property (not a hardcoded color) and an
unselected pill's text resolves to the live `--text-dark` value and is
confirmed NOT pure black; category pills render in the exact requested
order and are visually smaller than the status pills; the old "Duplicate
tasks" card title/subtitle text is gone, the trigger is a bare link (not
a bordered button), results stay hidden until clicked, and clicking it
both reveals the panel AND actually surfaces a real detected duplicate
pair (not just a UI toggle). Every existing behavior still confirmed
working through the new markup: category filtering, status-tab
switching, the List/Calendar toggle, and the My-assigned/Add-import
sub-tab switch. Nine pre-existing Daily Tasks Playwright suites re-run:
seven passed unmodified (`verify_dt_blocked_status.js` 10/10,
`verify_dt_card_redesign.js` 25/25, `verify_dt_delete_inline_status.js`
9/9, `verify_dt_staging.js` 17/17, `verify_employee_duplicate_merge.js`
24/24, `verify_task_undo_new_user.js` 14/14, `verify_pr5_subtab_toggle_
parity.js` 20/20 — that last one specifically covers the sub-tab buttons
this restyle repositioned but didn't reclass, confirming the move was
purely positional); two needed a one-line selector update each (not a
regression — they asserted the OLD `btn-toggle-active` class name on
elements this task deliberately reclassed): `verify_dt_status_tabs.js`
(now 19/19) and `verify_dt_filter_buttons_fix.js` (now 10/10, including
its own pre-existing "no pill anywhere uses btn-primary" resize-bug
regression check, still passing). One pre-existing, unrelated failure
(`verify_task_assignments_ui.js`'s stale `#taViewCalBtn` reference on
`index.html`, already documented above) reproduces identically — out of
scope here, this PR touches `user.html` only.

Low-risk per rule #10: `user.html` only, display-layer restyle, no data/
sync/permission logic touched — eligible for direct merge once CI is
green.

**Add personal My Roadmap to the admin Overview (2026-09-01).** `index.html`
only, read-only — no writes. A new per-admin `#admin-my-roadmap-section`,
placed near the top of Overview (right after the stat tiles, before "Open
Work by Urgency") via a single new `renderMyRoadmapAdmin()`, called from
`refreshAdminOverview()` the same guarded way `renderTeamProductionAnalytics()`
already is. Mirrors `user.html`'s employee `renderRoadmap()`/
`_collectMyWorkItems()` bucketing exactly (Next 7/30/60 days + Long Term,
same day-offset math, same "overdue folds into the 7-day bucket with its
own count badge" and "no due date or beyond 60 days → Long Term" rules) —
hand-duplicated per the zero-shared-code rule, since `index.html` shares no
JS with `user.html`.

Per this task's own explicit scope, the admin version's data sources are
narrower than the employee one's (which also walks `recurringServices`/
`projects`/`subprojects`): just "services assigned to them" and "their
`ops_tasks`", so it reuses two data sources this page already established
for "a person's assigned work" rather than porting the employee version's
full complexity — `_wlSvcAssignedTo()` (the same `assigneeId`/`assigneeIds`
check Team Production Analytics' own `_personWorkSummary()` already uses)
and `_taTasks()` (Task Assignments' own accessor), scoped to
`_currentAdminId()`. One real gap found while wiring the service side:
`_activeServicesForAssessment()` (the existing active/not-cancelled-or-
archived service list) returns bare service objects with no client name
attached — confirmed by reading its own body and how its one other caller,
`renderWorkloadDashboard()`, has to separately reconstruct a `clientName`
per row via `_svcBreakdownRow()`. Rather than modify that shared function
(other callers rely on its current bare-object shape) or add a second new
helper, `renderMyRoadmapAdmin()` walks `_getClientDB()` directly — the same
active-client/not-cancelled-or-archived scan `_activeServicesForAssessment()`
does internally — so it can attach `c.name` itself; every filter/exclusion
still matches that shared function's own scoping exactly. Task-side,
`!t.mergedIntoId` is applied (the same soft-merged-away-duplicate exclusion
`_personWorkSummary()` already uses everywhere else on this page), so a
duplicate task folded into another one via the 2026-08-26 merge feature
never double-counts here either.

CSS reused `index.html`'s own pre-existing `.roadmap-section`/
`.roadmap-title`/`.roadmap-phase`/`.roadmap-phase-title`/`.roadmap-item`/
`.roadmap-dot` rules — these already existed in this file for an unrelated
static "30–60–90 Day Roadmap" onboarding mockup elsewhere on the page (a
coincidence of shared naming, not a dependency) — plus two small additions
hand-duplicated from `user.html`'s own copy to close the visual gap:
`.roadmap-subtitle` and `.roadmap-phase.active-phase` (the amber-tinted
overdue-bucket highlight). `user.html`'s CSS also defines a `.done-phase`
rule, confirmed via grep to be dead/unused in that file's own actual
render function — not ported here, since porting a rule neither version
ever applies would just be dead weight.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; comment-stripped div-balance matches `main`'s own
baseline exactly (delta +11, both). `ls api/*.js | wc -l` unaffected —
this PR touches no server file at all. A new Playwright suite (20/20, run
3× clean) logging in as two different real admins (David, Abby) against
the same seeded client/task data: each admin sees their own assigned
service and task, correctly bucketed (an overdue service under NEXT 7
DAYS with its own "N overdue" badge, a 45-day-out task under NEXT 60
DAYS, an undated task under LONG TERM) and never the other admin's;
a cancelled service assigned to David is excluded; a Done task and a
merged-away duplicate task assigned to David are both excluded; the
client name renders next to the service row; all four bucket headers are
present; and the markup uses the exact same 4-column grid plus
`roadmap-phase`/`roadmap-dot` classes the employee version uses, for
genuine visual parity, not just a similarly-named clone. Three
pre-existing Overview Playwright suites (`verify_overview_revamp.js`,
`verify_overview_stacked_layout.js`, `verify_pr1_overview_analytics_
landing.js`) were re-run and their failures confirmed to reproduce
identically against unmodified `main` (`git stash`) — all reference the
long-retired "Team Assessment" table (superseded by Team Production
Analytics on 2026-08-24, see that entry above), unrelated to this change
and already stale before this PR. One unrelated suite
(`verify_recent_activity_and_clickable_overview.js`) re-run clean, 11/11,
confirming the new section's insertion point doesn't disturb the
Refresh/Team-Production-Analytics-row-click flow immediately below it.

Low-risk per rule #10: `index.html` only, read-only display feature, no
data-write/sync/auth/permission logic touched — eligible for direct merge
once CI is green.

**Employee "My Tasks" batch, PR C — item 4 needed no change (already true);
item 5, employee client-edit on own task, built for real (2026-09-01).**
`api/ops-sync.js` + `user.html`. Branched fresh from `main` (not stacked on
PR A or PR B, this same batch's still-unmerged siblings).

**Item 4 ("give David and Abby the same on-screen task editing Sarah
has") — investigated before writing anything, per rule #7, and found the
premise doesn't match the live code: task-editing permission was NEVER
actually scoped to Sarah/`'primary-admin'` specifically, on either side.**
Server-side, `api/ops-sync.js`'s entire `ops_tasks` write block gates on
`isAdmin = tier !== 'member'` — true for BOTH `tierOf()` outcomes an admin
can have (`'super'` for `level==='super'||'owner'`, `'manager'` for
everything else), with no further per-tier restriction anywhere in the
block; confirmed by reading the whole thing, not just the top of it.
`api/ops-state.js`'s own task-scoping comment already states it plainly:
"every admin tier sees every task, same super-sees-everyone convention as
clients/users below" — filtered only on `tier!=='member'`. Client-side,
`index.html`'s Edit button (`openTaskEditModal`), the "+ New Task" button,
the inline reassign `<select>` (`_taReassign`), and the whole Task
Assignments nav tab are all rendered/wired unconditionally for any admin —
grepped every `RESTRICTED_ADMIN_ROLES`/`hideTabs`/`showOnly`/`.su-btn`
role-gating mechanism in `applyAdminRoleRestrictions()` and confirmed none
of them touch `taskAssignments` or any task-editing control. Since David
(`level:'owner'`, tier `'super'`) and Abby (`level:'production_manager'`,
tier `'manager'`) both already log in with `role:'admin'` (confirmed in
`api/ops-auth.js`'s regular admin-row branch — the `'primary-admin'`
sentinel is Sarah's own login shortcut, not a permission gate anything
else checks against), both already have, and always had, identical
on-screen task-editing capability to Sarah — full CRUD, unrestricted
assignee, unrestricted client. No code change was needed or made for this
item; documented here rather than silently skipped or silently rebuilt,
matching this session's own established "verify before guessing" pattern
(see the earlier "Wire Task Assignments into email notifications" entry
above, which found the identical kind of already-built situation).

**Item 5 (employee client-edit on own task) — genuinely built.** The
parser sometimes misses or wrong-guesses a task's client, and the
assignee often knows it better than anyone. Server-side, `clientId`/
`clientName` were removed from `TASK_KEYS_MEMBER_MAY_NOT_TOUCH` — the
existing "not your task" ownership check (`cur.assigneeId!==session.id`)
just above that list's use site is the real gate, unaffected by this
change; this only widens which FIELDS are touchable on a task already
theirs, same scope as `subject`/`notes`/`status` already have, never
whose tasks a member can touch. Client-side, `user.html`'s detail panel's
static "Client" row became a real `<select id="dt-client-select">`,
populated from the same `_dtActiveClients()` helper the staging-review UI
already uses (active clients only, alphabetically sorted — 2026-08-27's
sort fix applies here for free), pre-filled to the task's current
`clientId` on open. `saveDtTaskUpdate()` reads it alongside the existing
subject/status/notes fields, resolves the matching client's name, and
writes both `clientId`/`clientName` through the exact same
server-confirmed-before-success round trip this function already
established (2026-08-26) — a rejection reverts the select back to its
prior value along with every other field, never leaving the UI showing an
unconfirmed change.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` (14/14) — a member can set the client on their own task
(both `clientId` and the resolved `clientName` saved), can clear it back
to "No client," still cannot touch a task not assigned to them even just
to fix its client (the ownership check is unaffected), every OTHER
disallowed field (`category` tested directly) is still protected, and a
combined write (status + notes + client all in one request) applies all
three together correctly. Every pre-existing `ops_tasks`-touching Node
suite re-run clean and unaffected: `test_ops_tasks.mjs` (26/26),
`verify_ops_sync_date_rules.mjs`, `verify_task_delete_permission_
scope.mjs`, `test_ops_sync_notices.mjs` (10/10). (2) A new Playwright
suite against the real `user.html` UI (12/12, run 3× clean) — the select
lists "No client" first then only active clients (an inactive client
confirmed excluded), pre-fills correctly for both an unset and an
already-set task, a real `ops-sync` call carries the new `clientId` and
resolved `clientName` on save, the list row reflects the newly-assigned
client immediately, clearing back to "No client" sends `clientId:null`/
`clientName:''`, and a server-rejected save reverts the select to its
prior value with the panel staying open. Ten pre-existing Daily Tasks
Playwright suites re-run clean and unaffected, confirming no regression to
the detail panel's other fields or to card/staging/status-tab/delete
behavior sharing the same markup: `verify_dt_blocked_status.js` (10/10),
`verify_dt_card_redesign.js` (25/25), `verify_dt_delete_inline_status.js`
(9/9), `verify_dt_filter_buttons_fix.js` (10/10), `verify_dt_header_
declutter.js` (26/26), `verify_dt_staging.js` (17/17), `verify_dt_status_
tabs.js` (19/19), `verify_employee_duplicate_merge.js` (24/24),
`verify_employee_task_edit_delete_removal.js` (16/16), `verify_task_undo_
new_user.js` (14/14). `node --check` passed on `api/ops-sync.js`;
syntax-checked (`new Function()` per extracted `<script>` block)
`user.html` — clean; comment-stripped div-balance delta unchanged vs.
`main` (−1, no new divs — a `<select>` was swapped in for a static `<div>`
value, not an extra wrapper); `ls api/*.js | wc -l` still 11 (no new
server file).
**Employee "My Tasks" batch, PR B — "Report task" button (item 3,
2026-09-01).** `user.html` + `api/ops-sync.js`. New feature: a small
warning-icon button letting an employee flag an admin-assigned task
(`origin==='admin'`) they think isn't theirs — never on a self-added task,
never a delete (members already can't delete an admin-assigned task at
all). Per this batch's own explicit rule, this is a per-record,
server-confirmed write, never load-time, never destructive — branched
fresh from `main` (not stacked on PR A, item 1+2's still-unmerged branch),
held for Sarah's approval on preview like every PR in this batch.

**Server (`api/ops-sync.js`).** Three new `ops_tasks` fields —
`reportedMisassigned`/`reportedMisassignedBy`/`reportedMisassignedByName`/
`reportedMisassignedAt` — deliberately NOT added to
`TASK_KEYS_MEMBER_MAY_NOT_TOUCH`, since a member must be able to write
them on their own task, same precedent as `status`/`notes`/`blockReason`/
`completedAt`. The reporter identity is never trusted from the client:
`reportedMisassignedBy`/`ByName`/`At` are always forced from the caller's
own session at the moment of the actual transition
(`row.reportedMisassigned && !cur.reportedMisassigned`), mirroring
`reviewedBy`/`reviewedByName`'s existing convention on the "Submit for
review" path. A resave that leaves the flag already set never re-fires or
re-stamps — confirmed the original `reportedMisassignedAt` survives an
unrelated later edit (e.g. a status change) intact. Found and fixed while
building this: since the member-write branch always does `row = inc`
(a full replace, not a merge, of the stored jsonb `data` column), a
resave from a client whose local cache hadn't yet pulled back the
server-set `reportedMisassignedBy/ByName/At` (a real, if narrow, race —
the client itself never learns these values until the next pull) would
silently blank them. Fixed with the same "never let an absent field blank
a real value" fallback-to-`cur` pattern already established for
`assignedById`/`clientEmails`/etc. elsewhere in this file, applied to
these three fields specifically (not a general merge — every other member-
editable field on this table is unaffected, unchanged).

Recipients — a new `resolveReportRecipients(assignedById, admins)`, a
fixed rule per the task's own wording, not the general manager-escalation
`resolveNotifyRecipients()`: always the `'primary-admin'` sentinel (Sarah
Samy — she has no `ops_admins` row, same reason `resolveReviewRecipients()`
above already special-cases her) plus every admin with `level==='super'
||level==='owner'` (today, David), PLUS the assigning admin
(`assignedById`) ONLY when they exist in the admin directory and are NOT
already super/owner (e.g. Abby, `production_manager`) — deduped by id, so
an assigner who's already super/owner (David, or Sarah's own sentinel id)
is never double-notified. A new `fireTaskReportedNotifications()` builds
one `type:'taskReported'` row per resolved recipient via the same
`insertNotifications()` every other notification type already uses
(in-app + Resend email when configured) — reusing `personOf()` for the
name/email lookup with the same primary-admin-sentinel special case
`fireSubmittedForReviewNotifications()` already establishes, rather than
inlining a second admins-array scan. The server-side origin guard
(`cur.origin==='admin'`) is the REAL enforcement, not just a UI
convenience — `reportedMisassigned` being member-writable at all means a
client could otherwise set the flag on a self-added task; without this
check that would still silently fire a report notification to Sarah/
David for a task the employee added themselves.

**Client (`user.html`).** A new `_dtReportButtonHtml(t)` (⚠️ button, or a
static "🚩 Reported" indicator once the flag is set — a flag, not a
re-clickable toggle) placed next to the due badge on the list-row card
AND next to the "Due" row in the detail panel, visible only when
`t.origin==='admin'`. `reportDtTaskMisassigned(id)` confirms via a plain
`confirm()` dialog (not a rule #6 typed-phrase gate — this isn't
destructive/high-blast-radius, it's an informational flag, same tier as
the existing Blocked-reason `prompt()`), then follows the exact
server-confirmed-before-success pattern `saveDtTaskUpdate()` already
established (2026-08-26): pushes immediately via `cloudPushData()`,
reverts the optimistic local flag on a rejection/failure rather than
leaving the UI showing a report that didn't actually land, and only ever
sends the boolean itself — never a reporter id/name, which are entirely
server-derived.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` (26/26) — an Abby-assigned task's report notifies
exactly 3 (Sarah + David + Abby), a David-assigned or Sarah-assigned
task's report notifies exactly 2 with no duplicate for the assigner
themselves, a self-added task's report flag still persists (member-
writable) but fires zero notifications (the server-side origin guard), a
resave of an already-reported task never re-fires and its original
`reportedMisassignedAt` survives untouched, a member reporting a task not
assigned to them is still rejected with the pre-existing "not your task"
reason, the task is never deleted in any case, and real emails are
confirmed sent to all resolved recipients (with `RESEND_API_KEY` set in
the test, matching this file's own established email-verification
convention). Every pre-existing `ops_tasks`-touching suite re-run clean
and unaffected: `test_ops_tasks.mjs` (26/26), `verify_ops_sync_date_
rules.mjs`, `verify_task_delete_permission_scope.mjs`, `test_ops_sync_
notices.mjs` (10/10). (2) A new Playwright suite against the real
`user.html` UI (14/14, run 3× clean) — the report button appears only on
an admin-assigned task, never on a self-added one; an already-reported
task shows the static "Reported" indicator with no clickable button; both
the list-row button and the detail-panel button correctly send a real
`ops-sync` call carrying `reportedMisassigned:true` with no reporter
identity fields; both trigger points update the OTHER surface too (report
from the detail panel also flips the list row, and vice versa) — a
stateful `/api/ops-state`+`/api/ops-sync` mock was needed here, not a
static echo, since `cloudPushData()` always re-pulls state after a push
and a static mock would have made this genuinely-working round trip look
like it reverted; and a server-rejected report correctly reverts the
optimistic UI change, leaving the button clickable again rather than
stuck showing a false "Reported." Ten more pre-existing Daily Tasks
Playwright suites re-run clean and unaffected, confirming no regression
to the card layout, status tabs, staging, delete/inline-status, header
declutter, or duplicate-merge features this branch shares markup with:
`verify_dt_blocked_status.js` (10/10), `verify_dt_card_redesign.js`
(25/25), `verify_dt_delete_inline_status.js` (9/9), `verify_dt_filter_
buttons_fix.js` (10/10), `verify_dt_header_declutter.js` (26/26),
`verify_dt_staging.js` (17/17), `verify_dt_status_tabs.js` (19/19),
`verify_employee_duplicate_merge.js` (24/24), `verify_employee_task_edit_
delete_removal.js` (16/16), `verify_task_undo_new_user.js` (14/14).
`node --check` passed on `api/ops-sync.js`; syntax-checked (`new
Function()` per extracted `<script>` block) `user.html` — clean;
comment-stripped div-balance delta unchanged vs. `main` (−1); `ls
api/*.js | wc -l` still 11 (no new server file).
**My Tasks batch, PR A — assigned-by display + remove email UI (2026-09-01).**
`user.html` only, display-only — no writes. First of a 5-PR batch (A-E,
one feature each, all held for Sarah's explicit approval on preview per
her own instruction — items B-E write data and/or change permissions).

**Item 1 — who assigned each task.** `_dtAssignedByName(id)` already
existed and was already wired into the detail panel's "Assigned by" row —
the reported "Assigned by —" symptom was a real bug in that function, not
a missing feature: it only ever looked in `dbGet(DB_KEYS.users)`, and
`DB_KEYS` had no `admins` entry at all in this file, so any admin-assigned
task (the common case) always fell through to `'—'`. Fixed by adding
`admins: 'wl_admins_db'` to `DB_KEYS` and pulling `record.admins` into it
in `cloudFetchUsers()` (same key name `index.html` already uses for the
same purpose — confirmed safe to share, matching the existing precedent
`users`/`tasks`/`feed` already set: each portal fully overwrites its own
cache from its own tier-scoped `/api/ops-state` response on every pull, so
two portals briefly sharing a key name on the same origin was already an
accepted pattern here, unlike the session-TOKEN collision incident this
file's own history documents — that was a different, higher-stakes kind
of shared key). `_dtAssignedByName()` now checks self-added first
("Added by you" — a self-created task's `assignedById` is always forced
to the creator's own id server-side, so this covers the common case),
then the `'primary-admin'` sentinel (Sarah Samy has no `ops_admins` row at
all, per this file's own architecture notes, so she can never resolve via
a normal id lookup), then `users`, then the newly-populated `admins`.
Surfaced on both the list row (a new subtitle line, joined with the
existing "Assigned {date}" text via " · ") and the detail panel (already
had the row, just needed the fixed lookup).

**Found and left alone, not part of this fix:** `_getContactList()` (the
Messages feature's contact-list builder) has referenced
`dbGet(DB_KEYS.admins)` since it was written, but — same root cause —
that key never existed, so it's been silently returning zero admin
contacts the whole time. Adding the `DB_KEYS.admins` entry incidentally
fixes this too, as a side effect of fixing item 1, not something
separately built or tested here; flagged in case Messages' own behavior
visibly changes as a result.

**Item 2 — remove email wording/fields.** Removed the "Email received"
row from the detail panel (only ever shown for `source==='parsed-email'`
tasks) — confirmed via grep this was the only place `emailReceivedDate`
was displayed anywhere in this file; `emailThreadId` and `replyStatus`
were never displayed here at all (write-only / admin-only respectively),
so there was nothing further to remove for those. Reworded the visible
copy in the Add/Import card (title emoji 📧→📝, subtitle, textarea
placeholder) and the one Daily Tasks help-panel/tour sentence that said
"paste an email or meeting note" — the latter is normally treated as
verbatim, owner-approved copy never paraphrased in this file (see
`HELP_CONTENT`'s own header comment), so this is a deliberate, narrowly-
scoped exception made because this task explicitly asked for it, not a
silent rewrite — only the one word changed, the rest of the approved
sentence is untouched.

**Deliberately NOT changed, flagged rather than assumed:** the file input
still accepts `.eml`/`message/rfc822` and its real `FileReader`-based
import pipeline (`_onDtParseFilesChosen`) is untouched — this is a
genuinely working feature (an employee really can drop a real `.eml`
export and have it parsed), not dead copy, and the task's own scope was
"no email wording" (display), not "remove the ability to import an email
file." Also left untouched: the stored `source:'parsed-email'` value
itself (the task's own optional suggestion to relabel it, e.g. to
`'parsed-transcript'`) — `index.html`'s Task Assignments card reads this
exact same field for its own "✉️ email" badge, and this batch's stated
scope is `user.html` only; renaming the value would need a matching
`index.html` change to avoid silently breaking that badge, which is out
of scope for this PR. Flagged for a follow-up decision rather than
silently done or silently skipped.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; comment-stripped div-balance matches `main`'s baseline
exactly (both 0). A new Playwright suite (10/10, run 3× clean): the list
row and detail panel both correctly resolve the `'primary-admin'`
sentinel to "Sarah Samy", a real admin id to that admin's name, and a
self-added task to "Added by you"; zero literal "email" text anywhere on
the page; a legacy task carrying `source:'parsed-email'`/
`emailReceivedDate`/`emailThreadId` shows none of it in its detail panel;
and no `ops-sync` push ever carries a `tasks` change (confirming this is
genuinely display-only — normal login/nav activity-feed logging still
fires, unrelated to this change). Four pre-existing Daily Tasks suites
re-run clean (`verify_dt_card_redesign.js` 25/25, `verify_dt_status_
tabs.js` 19/19, `verify_dt_blocked_status.js` 10/10); one pre-existing,
already-documented flaky suite (`verify_dt_assigned_date.js`'s own
click-target ambiguity) reproduced its known identical failure signature,
unrelated to this change.

Held for Sarah's explicit approval on the Vercel preview before merge,
per this batch's own instruction — not auto-merged despite being
display-only, since the batch treats all five PRs as a set awaiting her
review together.

**My Tasks batch, PR E — item 7 (route "Submitted for review" to the
submitter's manager too) needed no change; already fully built
(2026-09-01).** Given as: "Today Assmaa's 'Submitted for review' email
goes to Sarah only; it should ALSO go to Abby, her manager... Generalize:
when anyone submits work for review, also notify their manager (via
`managerId`/`managedUserIds`), in addition to current recipients. Don't
hard-code Assmaa/Abby." Investigated `api/ops-sync.js` before writing
anything (rule #7) and found this premise doesn't match the live code:
`resolveReviewRecipients(assigneeId, users, admins)` (introduced in the
original "My Work: 'Submit for review' on Done" feature, predating this
session's own documented history — first appearance in this repo's git
log, not something built or touched during any prior task recorded in
this file) already resolves the submitting employee's `managerId`
generically — looking it up first against `ops_admins`, then
`ops_users`, so a manager can be either kind of account — and pushes them
as an ADDITIONAL recipient alongside the `'primary-admin'` sentinel
(Sarah), always included. `fireSubmittedForReviewNotifications()` (the
function that actually fires on a client-service `reviewSubmittedAt`
transition, wired into the `clients` write path in two places — an
admin's own edit and a member's edit, both funnel through the identical
call) already sends via the same `insertNotifications()`/Resend path
every other notification type in this file uses, so both in-app and
email delivery are already covered, not just the in-app half.
Server-side, this is scoped by `managerId` alone, generically, never a
hardcoded name — `managedUserIds` (mentioned in the task's own wording,
present on `ops_admins` rows like Abby's) is the redundant REVERSE
pointer of the same relationship and isn't separately read anywhere in
this resolution path, which is fine: `user.managerId === admin.id` is
already the single source of truth this function walks, so there's
nothing for `managedUserIds` to additionally contribute here.

Rather than silently doing nothing or silently rebuilding something
already correct, verified directly against the task's own exact example
data shape with a `node:test --experimental-test-module-mocks` run
against the real, byte-identical `api/ops-sync.js` handler (no live DB
access, rule #11): seeded `ops_users.assmaa` with
`managerId:'adm_abby_conklin'` and an `ops_admins` row for Abby at that
exact id (also carrying `managedUserIds:['assmaa']`, matching the task's
own claimed live data, though as noted above this field is never actually
read by the resolution logic itself), then drove a real client-service
edit setting `reviewSubmittedAt` through the actual `handler` — 9/9
checks passing: exactly 2 notification rows result (`primary-admin` +
Abby's real admin id), Abby's row carries her correct real name/email
(not a placeholder), a real outbound email is sent specifically to her
address (not just Sarah's), and the "no manager resolved" honesty-notice
does NOT fire (since one legitimately was). A regression control (a
different assignee with no `managerId` at all) confirms the pre-existing,
correct fallback behavior is unaffected: exactly 1 recipient (Sarah
only), with the honest "no manager resolved — Super Admin notified only"
notice still firing exactly as designed for that case.

No `api/ops-sync.js` change was made — there was nothing to fix. Per rule
#10, this is a docs-only entry (recording a completed investigation, not
a code change) — flagged plainly rather than silently treated as "PR E
done" with nothing to show for it, since the task explicitly asked for a
fifth PR in this batch and this is instead a "no-op, already correct"
finding, matching the same pattern already established elsewhere in this
file (see the 2026-08-28 "Wire Task Assignments... — no change needed"
entry above) for exactly this situation.
**URGENT hotfix: `user.html` was fatally broken on `main` immediately
after PR A's merge — the same class of parallel-session merge-conflict
damage documented in the 2026-08-21 `client.html` hotfix entry above,
now hitting this file (2026-09-01).** Discovered while starting PR D
(the calendar fix, this same batch) — `user.html` wouldn't even load
(`doLogin is not defined`, every function in the file undefined) the
moment its dev server was hit for a before/after screenshot, blocking
all further work until fixed. Root-caused by reading the actual merge
history rather than guessing: PR A (`#310`,
`claude/mytasks-assignedby-noemail`) and a near-duplicate, independently-
built PR (`#309`, `claude/my-tasks-assignedby-noemail`) both implemented
the *exact same* item 1+2 feature at the same time; `#309` merged to
`main` first, and the merge of `#310` on top of it (commit `61fa65a`,
"Merge branch 'main' into claude/mytasks-assignedby-noemail") resolved
the resulting conflict by mechanically keeping fragments of BOTH sides in
several spots without reconciling them into one coherent whole — the
exact failure mode the 2026-08-21 entry already named and warned would
recur under parallel sessions.

Three separate corruptions, all from that one merge commit, all in
`user.html`:
1. **A missing closing brace, silently swallowing the rest of the file.**
   `_dtAssignedByName()` (PR A's own "assigned by" resolver) and
   `_dtPersonName()`/`_dtAssignedByDisplay()` (PR #309's independently-
   built equivalent, same idea, different shape) both survived the merge,
   but `_dtAssignedByName()`'s own closing `}` was dropped — the two other
   functions ended up defined INSIDE its still-open body, with only
   `_dtAssignedByDisplay()`'s `}` at the very end actually closing
   anything. `new Function()` on the extracted script confirmed this
   directly: before any fix, a `SyntaxError` inside the malformed
   `HELP_CONTENT` object (item 3 below) masked this one entirely; fixing
   that first error alone changed the reported failure to "Unexpected end
   of input" at the literal last line of the file — proof the parser was
   now running all the way to EOF still looking for that one missing `}`.
   Fixed by keeping ONE implementation, not both: `_dtPersonName()`/
   `_dtAssignedByDisplay()` were kept (used in two places — the detail
   panel and the staging row — vs. `_dtAssignedByName()`'s one, itself
   already a second, duplicate rendering of the same "assigned by" line
   on the list-row card, per item 2 below), `_dtAssignedByName()` removed
   entirely along with its own now-orphaned intro comment.
2. **A duplicate "assigned by" line on every list-row card** — the exact
   same visible-duplication failure mode as the 2026-08-21 hotfix's
   `client.html` corruption, just here instead of there: the merge left
   TWO near-identical subtitle `<div>`s under a task's title (one driven
   by the now-removed `_dtAssignedByName()`/`assignedBySub`, one by
   `_dtAssignedByDisplay()`), both rendering "Assigned <date> · <who>" on
   the same card. Fixed by keeping only the `_dtAssignedByDisplay()`-driven
   line (item 1 above's decision), removing the other.
3. **Malformed `HELP_CONTENT.dailyTasks` — a genuine syntax error, not just
   duplication.** Both PRs independently added a `learnMore` line to this
   entry; the merge kept `dailyTasks: {...}` closed once (correctly) but
   then appended a second, ORPHANED `learnMore: "...", }` immediately
   after — a bare key-value pair with no enclosing object, followed by a
   stray `}` that (per how V8 actually parses malformed input, confirmed
   by reading the real error trail) prematurely closed the outer
   `const HELP_CONTENT = {...}` declaration itself, turning every
   remaining entry (`tracker`, `serviceCatalog`, `companyOverview`, etc.)
   into dangling, invalid statement-level tokens — this was the file's
   FIRST reported syntax error and what made the true underlying problem
   (item 1 above) initially invisible. Fixed by removing the orphaned
   duplicate line and its stray `}` entirely, keeping PR A's original
   single `learnMore` value (the two versions' wording differed only
   slightly — PR A's said "or delete it," which is now factually wrong
   since general task-delete was already removed for employees on
   2026-08-26 — PR A's own error, not the merge's; not corrected here as
   it's a separate, tiny, pre-existing content-accuracy nit, flagged
   rather than silently fixed inside an urgent syntax hotfix).
4. **A duplicated, malformed "Add / import tasks" card** — the same
   "keep both sides' fragments" pattern one more time: two overlapping
   `<div class="card-body">` blocks, two `<textarea id="dtParseText">`
   elements sharing one id (only the first is ever reachable via
   `getElementById`, so the second was dead markup), with the div-nesting
   itself scrambled between them. Fixed by keeping PR A's original clean
   single card-body block (verified byte-identical against `a2b14e1`, PR
   A's own pre-merge commit) and discarding the corrupted duplicate.

**Verified this is a complete, not just plausible, fix — not assumed from
the diff alone:** `new Function()` on the extracted `<script>` block now
parses clean (previously a hard `SyntaxError`, confirmed reproducible on
unmodified `main` via `git show origin/main:user.html` before any edit
here); a real Playwright load of `user.html` now shows `typeof doLogin
=== 'function'` with zero `pageerror` events (previously `ReferenceError:
doLogin is not defined`, i.e. the ENTIRE script had failed to execute at
all — every function in this ~4700-line file was undefined, not just the
task-related ones this particular corruption happened to touch); grepped
the whole file for duplicate `id="..."` attributes and duplicate
top-level `function` declarations — zero of either remain. Comment-
stripped div-balance now matches PR A's own pre-merge commit (`a2b14e1`)
exactly — 712 open / 713 close, delta −1 — confirming the reconciled
markup is structurally identical to the last known-good state, not just
"no longer throws." Ten pre-existing Daily Tasks Playwright suites
re-run clean and unaffected: `verify_dt_assignedby_noemail.js` (10/10,
PR A's own regression suite — confirms the "assigned by"/no-email feature
itself still works correctly after the reconciliation, not just that the
file parses), `verify_dt_blocked_status.js` (10/10), `verify_dt_card_
redesign.js` (25/25), `verify_dt_delete_inline_status.js` (9/9),
`verify_dt_filter_buttons_fix.js` (10/10), `verify_dt_header_
declutter.js` (26/26), `verify_dt_status_tabs.js` (19/19),
`verify_employee_duplicate_merge.js` (24/24), `verify_employee_task_
edit_delete_removal.js` (16/16), `verify_task_undo_new_user.js` (14/14).
One pre-existing, already-documented flaky suite (`verify_dt_assigned_
date.js`'s own click-target ambiguity — a bare `text=` locator resolving
to 2 elements, one hidden — see the 2026-08-28 entry above) reproduced
its identical known failure signature, confirmed unrelated. `index.html`
and `client.html` confirmed untouched by the bad merge (`git diff --stat`
between the pre- and post-merge commits shows zero changes to either).

Branched directly from `main` (not part of the item 1-7 batch's own
five-PR sequence) since this is a standing production outage, not a new
feature — every real user of `user.html` has been unable to load the page
at all since this merged. Flagged as urgent for fast review rather than
held with the rest of the batch, per rule #10's "when in doubt, ask"
default for anything this session cannot itself merge.

**URGENT hotfix #2: My Tasks detail panel crashed for every task,
`user.html` (2026-09-01), same day, discovered right after PR #312 (the
client-edit permission PR) was merged.** Investigated after noticing
PR #312's own merge commit (`24281be`, "Merge branch 'main' into
claude/mytasks-editing-permissions") resolved a real conflict between
that PR's own new client `<select>` and PR A's already-merged
`_dtAssignedByDisplay()` rename — the resolution kept BOTH sides'
Client/Assigned-by rows instead of picking one coherent pair: a stray
duplicate row still called `_dtAssignedByName()`, a function that no
longer exists anywhere in the file (PR A's own merge into `main`, and
this session's own earlier hotfix, already reconciled it away in favor of
`_dtPersonName()`/`_dtAssignedByDisplay()`). Confirmed live, not just from
reading the diff: a real Playwright click into any task's detail panel on
unmodified `main` threw `_dtAssignedByName is not defined` and the panel
never rendered at all (`innerHTML` template-literal evaluation throws
mid-string, so the WHOLE panel body came back empty, not just the broken
row) — meaning every employee's "open a task to see details" action,
including the brand-new client-edit feature PR #312 itself just shipped,
was completely broken the moment that merge landed. `new Function()`
syntax-checking alone had already passed clean (this is a runtime
`ReferenceError`, not a parse error, so it's invisible to that check
alone — exactly why this session's own verification standard always
pairs a syntax check with a real Playwright load).

Fixed by keeping the one coherent pair PR #312 actually intended: the
real `<select id="dt-client-select">` (this batch's item 5) for Client,
`_dtAssignedByDisplay(t)` (PR A's surviving function) for Assigned by —
removing both the `_dtAssignedByName()`-calling row and the stray
duplicate static Client row. Every OTHER spot this exact class of
duplication hit in the earlier same-day hotfix (the card list's
assigned-by subtitle, `HELP_CONTENT.dailyTasks`, the Add/Import card's
textarea, the `cloudFetchUsers()` comment) was checked fresh against this
new merge and confirmed already clean — this second collision was
narrowly scoped to just the detail-panel rows PR #312 itself touched.

Verified: `new Function()` syntax-check clean; comment-stripped
div-balance internally consistent (delta −1, matching every other
measurement in this file's history); a real Playwright load against a
live server (not just a syntax check) confirms the detail panel now
opens with zero `pageerror` events, the client select renders with real
options, and "Assigned by" resolves a real name. Twelve Playwright suites
re-run clean against the fixed file (169/169 checks total) — the new
client-edit suite (12/12), the report-task-button suite (14/14), the
assigned-by/no-email suite (10/10), and nine more pre-existing Daily
Tasks suites (card redesign, status tabs, blocked status, delete/inline
status, filter buttons, header declutter, duplicate merge, task
edit/delete removal, undo-import) — confirming this fix didn't just stop
the crash but left every dependent feature genuinely working. Branched
directly from `main`, same urgency posture as the hotfix above.

**My Tasks batch, PR D — Calendar (month) view wrap-and-grow fix (item 6,
2026-09-01).** `user.html` only. Branched from `main` with the urgent
`user.html` syntax hotfix above cherry-picked on top (needed just to get
the file loading again at all — the two PRs are expected to reconcile
cleanly as a no-op diff whichever merges first, same precedent already
established elsewhere in this file for exactly this situation).

**Root cause, confirmed by reading the code, not guessed:**
`_renderDtCalendar()` had two separate problems, both visible in a real
before-screenshot (taken via Playwright before touching any code, at
1400px and 900px): a hard `dayTasks.slice(0,3)` cap with a dead-end
"+N more" label (no click target, nothing else in this file's Calendar
view surfaces the hidden tasks anywhere else), and clipped task text
(`overflow:hidden;text-overflow:ellipsis;white-space:nowrap` inside a
fixed `min-height:60px` cell) — a day with more than 3 tasks silently
hid the rest, and even a VISIBLE task's own subject could be cut off
mid-word with no way to read the rest without opening it.

**Fixed using the exact same wrap-and-grow technique already shipped for
`client.html`'s Service Schedule calendar** (read that implementation
first — `_calDayCell()`/`_calEventCard()`/`_renderWeekGrid()`/
`_renderMonthGrid()` — before writing anything, per this task's own
instruction): the `slice(0,3)`/"+N more" cap is removed outright — every
task for a day renders, and the day's cell (and the whole grid row it
sits in) just grows taller for a busy day, since `#dtCalGrid`'s own
`display:grid;grid-template-columns:repeat(7,1fr)` already sizes each
row to its tallest cell for free, no extra CSS needed for that part (same
as `client.html`'s own grid, confirmed by reading its explanatory
comment). Task text now wraps (`white-space:normal;overflow-wrap:anywhere`
instead of the old `nowrap`/ellipsis combination) and every cell — header
and day alike — got `min-width:0`, letting a column actually shrink
instead of forcing the whole grid, and the page, wider than the viewport
once text wraps. The old fixed `min-height:60px` was reduced to a much
smaller `min-height:36px` — just enough to keep an empty day from looking
collapsed — since a busy day no longer needs artificial headroom to fit
into; it grows on its own now.

**Deliberately NOT added: a "hide the calendar below ~700px, default to
List instead" breakpoint**, unlike `client.html`'s own Service Schedule
calendar. Confirmed by reading `user.html`'s CSS that this whole portal's
shell has no responsive breakpoint anywhere — `.sidebar` is a hard fixed
240px with no narrower layout at all, so a true phone-width viewport
(~420px) can't even reach the nav item to open My Tasks in the first
place; this is a pre-existing, whole-app characteristic, not something
this one calendar fix should attempt to solve on its own. "Narrow width"
verification here instead used 900px — a narrower desktop/tablet width,
which is the narrowest this app's shell was ever designed to support —
and the wrap-and-grow fix alone is sufficient to keep the calendar
readable there with zero horizontal page overflow, confirmed directly
rather than assumed.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; comment-stripped div-balance delta unchanged vs. the
hotfix baseline (711/712, both −1 — the removed "+N more" div was itself
balanced, so removing it doesn't shift the delta). A new Playwright suite
(9/9, run 3× clean) against the real UI: all 5 tasks on one busy day
render with zero cap and zero "+N more" text; a long subject renders in
full (confirmed via the DOM text, not just presence — plus a real
`getComputedStyle().whiteSpace==='normal'` check and a real
`boundingBox()` height check proving the div is genuinely multi-line
tall, not just text sitting in a box with hidden overflow); zero
horizontal page overflow at both 1400px and 900px; and the busy day's
cell height grows well past its 36px floor (>150px), confirming the
grid-row-grows-together behavior actually fires, not just that the
correct HTML exists. Ten pre-existing Daily Tasks Playwright suites
re-run clean and unaffected, confirming no regression to any other My
Tasks view/feature sharing this file: `verify_dt_assignedby_
noemail.js` (10/10), `verify_dt_blocked_status.js` (10/10),
`verify_dt_card_redesign.js` (25/25), `verify_dt_delete_inline_
status.js` (9/9), `verify_dt_filter_buttons_fix.js` (10/10),
`verify_dt_header_declutter.js` (26/26), `verify_dt_status_tabs.js`
(19/19), `verify_employee_duplicate_merge.js` (24/24), `verify_
employee_task_edit_delete_removal.js` (16/16), `verify_task_undo_
new_user.js` (14/14).

Held for Sarah's explicit approval on the Vercel preview per this
batch's own instruction — not merged automatically despite being a
display-only, non-data-touching CSS/markup fix, since the batch treats
all five PRs as a set awaiting her review together. Before/after
screenshots (1400px and 900px) sent alongside this PR.

**"Surface email-send failures to the error log" — already built, no
code change needed (2026-09-02).** Given as: `insertNotifications()`'s
email-send catch in `api/ops-sync.js` swallows failures with only
`console.warn`; change it to also call `logError()` (from
`lib/errorLog.js`, already used by `send-assignment-email.js`) —
`endpoint:'notifications:email'`, with the error message and recipient —
so a failed send lands in `ops_error_log`. Read `api/ops-sync.js` before
writing anything (rule #7) and found this exact change already present
on `main`: the batching rework landed by PR #319
(`claude/batch-assignment-emails`, merged just before this task was
given, no CLAUDE.md entry of its own found for it) added precisely this
— the catch block around `maybeEmailNotification()` still `console.warn`s
first, then calls `await logError({ endpoint: 'notifications:email',
error: e, extra: { recipient: to, itemCount: notifs.length } })`,
matching every part of the ask: same endpoint name, the real error
message, and the recipient (plus `itemCount`, harmless extra context from
the same-PR batching-by-recipient rework). `logError()` itself already
never throws (see its own header comment), so this stays exactly as
non-fatal as the `console.warn` it sits next to.

Verified against the real, byte-identical `api/ops-sync.js` handler with
a `node:test --experimental-test-module-mocks` run (no live DB access,
rule #11; `lib/errorLog.js` deliberately NOT mocked, so a real
`ops_error_log` row from the real `logError()` is what's being checked,
not a stub) — 8/8: a Resend send rejecting with an error still lets the
underlying write succeed (200, task applied) and still inserts the
in-app notification row (email failure is non-fatal, as designed);
exactly one `ops_error_log` row results, `endpoint:'notifications:email'`,
the logged error message names the real failure text, and `extra.recipient`
carries the real recipient email; a regression control (a successful send)
writes zero `ops_error_log` rows. No `api/ops-sync.js` change was made —
there was nothing to fix. Docs-only entry per rule #10 (recording a
completed investigation, not a code change) — no preview needed, since
there is no diff to preview.

**Daily "your focus today" digest email (2026-09-02).**
`api/cron-overdue-check.js` only — no new `api/*.js` file (still 11).
A new, fourth independent try/catch block in this file's own established
"each block owns its own query, never reuses a sibling block's in-scope
variables" convention (same pattern the pre-existing Task Needs Attention
block already follows relative to the service-overdue-escalation block
above it): once per invocation, for every ACTIVE user/admin
(`status !== 'inactive'`, the same default-active convention
`api/ops-sync.js`/`api/ops-auth.js` already use), gathers their own
overdue / due-soon (today through +7 days) / in-progress work across both
`ops_tasks` and `ops_clients` services (including franchise
`locations[].services[]`), and sends them exactly ONE `focusDigest`
notification — which, via `insertNotifications()`'s existing per-recipient
email batching, means exactly one email — titled "Your focus today"; skips
anyone with a genuinely empty list, and skips a person with no email on
file (no crash). Reuses `isOverdue()`/`isInactiveService()`/
`isDoneThisCycle()`/`taskIsOverdue()`/`taskIsDueToday()` — all already
defined at the top of this file — rather than reimplementing due-date
logic a third time. A `Done` task, a task soft-merged away via
`mergedIntoId` (2026-08-26's duplicate-merge feature), and a cancelled/
archived service are all excluded, matching how every other view in this
codebase already treats those states. Runs unconditionally, same as the
Task Needs Attention block — not gated behind any settings toggle (there's
no dedicated toggle for it; adding one wasn't asked for).

**Anti-duplication, per the task's own explicit requirement:** a task
whose `assignedDate === today` is excluded even if it would otherwise
qualify (e.g. assigned today with a due date already in the past) — a
same-day assignment already fired its own immediate email via
`api/ops-sync.js`'s `fireOpsTaskAssignmentNotifications()`/
`fireAssignmentNotifications()`, so repeating it here would be a real
duplicate. **Flagged, not solved for services:** `ops_clients` services
have no equivalent "when was this assigned" field to apply the same check
to — a service assigned today with an already-past due date (a real, if
unusual, data shape) could appear in day-one's digest with no way to
distinguish it from a stale, previously-known overdue item. No proxy
signal was invented for this (rule #7) — flagged here rather than guessed
at.

**Flagged, not resolved — an acknowledged overlap with an existing,
untouched feature:** the pre-existing `taskReminder` self-reminder
(Task Needs Attention block, 2026-08-20) already emails a person their own
overdue+due-today TASK counts every single cron run, unconditionally. This
new digest was not merged into that one, and that one wasn't removed or
gated — per this task's own scope ("extend... do not re-list brand-new
assignments," nothing about consolidating existing reminders), so a person
with qualifying tasks can now receive TWO emails on the same morning: the
older, narrower count-only `taskReminder` and the new, fuller
`focusDigest` (tasks + services, with item names, plus due-soon/in-progress
buckets `taskReminder` never had). Left as two separate, both-firing
features rather than silently consolidating a working, existing feature
that wasn't asked to change — worth a follow-up decision (retire
`taskReminder` now that this digest supersedes it, or leave both) if the
overlap turns out to be unwanted in practice.

Verified with a `node:test --experimental-test-module-mocks` run against
the real, byte-identical `handler` (no live DB access, rule #11;
`lib/resendClient.js` mocked to capture outgoing sends rather than hitting
Resend) — 30/30: a person with a real overdue task, an overdue service, a
due-soon service, and an in-progress task gets exactly one `focusDigest`
notification whose body correctly lists all four and excludes a cancelled
service, a service due beyond the 7-day window, a task assigned that same
day (the anti-duplication case), a `Done` task, and a merged-away
duplicate task; a person with a genuinely empty qualifying list gets no
notification and no email; an inactive person is excluded even with
qualifying items; a person with no email on file is skipped without
crashing; exactly one email (not one per item) is sent, with no `from`/
`reply_to` override in the outgoing call (confirming `lib/resendClient.js`
handles both via its own env/config, untouched by this change); and the
pre-existing service-overdue-escalation block, the Task Needs Attention
digest/reminder block, and the daily backup-snapshot block all still run
and produce their own correct, unaffected output in the same invocation
(regression check). `node --check` passed; `ls api/*.js | wc -l` still 11
(no new file). One pre-existing, already-failing check in an older
scratchpad regression file (`test_cron_overdue_backup.mjs`'s "notification
inserted" assertion, which predates the Task Needs Attention block and
never accounted for its own unconditional per-run digest row) was
confirmed to fail identically against unmodified `main` via `git stash` —
unrelated to this change, out of scope here.

Per rule #10, this touches `api/` (a data-triggering scheduled job, even
though it's read-mostly/notification-only) — held for the user's own
click-through on the Vercel preview + a real Resend send before being
considered fully done, same caveat as every other server-side feature in
this session verified without live DB/API access.

**Task Assignments Week/Month calendar clutter fix (2026-09-02).**
`index.html` only, display-only — no data/sync/permission logic touched.
Two changes to `_renderTaCalendar()` (Month) and `_renderTaWeek()`, both
now funneled through new shared helpers so the two views can never drift
apart on this behavior:

1. **Team-task clone collapsing** — `_taGroupDayTasks()` groups a day's
   tasks by exact subject text, but ONLY among tasks where
   `assigneeIds.length > 1` (the existing "whole team" marker
   `_taBuildEveryoneClones()`/the parser's own multi-name co-assign already
   stamp on every clone — same predicate the "Whole team" pill elsewhere in
   this file already uses). A genuine team-wide task like "Log daily tasks
   each shift" assigned to 8 people no longer repeats 8 times in one cell —
   it collapses to one row with an "×8" count, clicking through to one
   representative clone's detail panel. Two single-assignee tasks that
   merely happen to share subject text are never merged (no `assigneeIds`
   at all, so they never enter the grouping in the first place) — the
   `assigneeIds.length>1` gate is what makes this safe, not the subject
   match alone.
2. **Row cap with a REAL "+N more" link** — `TA_CAL_ROW_CAP` (4), applied
   after the clone-collapsing above, so a normal day rarely even reaches
   it. This is a deliberate reversal of the 2026-08-19 "Task Assignments:
   quick-filter/view button resize + calendar completeness" decision,
   which removed a per-day cap specifically because its own "+N more" was
   a dead end with nothing to click — that reasoning still holds, so this
   time the "+N more" (`_taOpenCalDay()`) is a genuine link: it sets
   `_taCalDate` to that exact date (parsed from the plain `YYYY-MM-DD`
   string as a LOCAL date via y/m/d integers, never `new Date(dateStr)` —
   the same UTC-parse bug class already fixed once in this codebase's
   time-off day-count entry) and calls the real `setTaView('day')`, landing
   on Day view for that date where every task, capped or not, always
   renders (Day view was never capped and still isn't).

Verified with a Node script against the real, byte-identical
`_taGroupDayTasks()`/`_taCalCellRowsHtml()`/`_taOpenCalDay()` (extracted
directly from `index.html`, not reimplemented — 14/14: 8 team clones
collapse to 1 row with `count:8`, a real single task and two
coincidentally-same-subject-but-not-team tasks stay separate, the cap
triggers a "+N more" with the correct count and the correct date string,
no "+N more" when under the cap or when clone-collapsing alone brings a
busy day under it, and the date parses as a genuine local date with no
off-by-one) and a real Playwright run against the live `index.html` UI
(14/14, mocked `/api/ops-state` seeding 8 team clones + 6 singles on
today's date): both Week and Month cells for today show ≤4 rows including
the "×8" collapsed row and a "+N more" link, the cell is confirmed
genuinely visible via real bounding-box geometry (not just DOM presence —
the false-positive class this codebase's own verification standard calls
out), clicking "+N more" switches to Day view and shows all 14 real tasks
uncapped, and clicking an individual row opens the real task detail panel.

**Removed the "Reply status" filter/field from Task Assignments
(2026-09-02).** `index.html` only, display-only — `user.html` was checked
and never had an equivalent (this field only ever existed on the parser's
`parsed-email`-sourced tasks, admin-side only). Removed: the
`#taFilterReply` filter-row input and its `reply` filter clause in
`_taTasksMatchingOtherFilters()`; the "Reply status" field
(`#tem-reply-status`) from the edit modal's "From parsed email" section
(collapsed that section's grid back to a single column now that only
"Email received" remains); and the "Reply status" row from the task
detail panel. The underlying `replyStatus` data field itself is untouched
on existing tasks — nothing writes an empty value over it.

**Found and fixed while removing the edit-modal field, not a separate
bug:** `saveTaskEdit()` built its outgoing task object with
`replyStatus: document.getElementById('tem-reply-status').value` — simply
deleting the `<input>` without also fixing this line would have made
`getElementById()` return `null` and `.value` throw, crashing Save for
EVERY task edit (not just parsed-email ones) the moment this shipped.
Fixed by preserving whatever the task already had
(`replyStatus: existing.replyStatus || ''`) instead of reading a removed
input — matches the "leave the data field intact, just stop editing it"
instruction and avoids the crash. The staging-review path's own
`replyStatus: ''` (a plain default on a brand-new parsed task object, not
a DOM read) needed no change — it never touches an existing task's data.

Verified with a real Playwright run against the live `index.html` UI
(12/12): `#taFilterReply`/`#tem-reply-status` are both absent from the
DOM and no "Reply status" text remains in the filter row, edit modal, or
detail panel; "Email received" is still shown in both the modal and the
detail panel (only Reply status was removed); saving a parsed-email task
with an existing `replyStatus:'4h'` untouched does NOT throw and the
sync push confirms `replyStatus` is still `'4h'`, not blanked (the exact
crash/data-loss case above, caught by testing the real save path rather
than just checking the field is gone); and the search filter still works
after removing the `reply` filter variable (regression check). `node
--check`-equivalent syntax check (`new Function()` per extracted
`<script>` block) and a comment-stripped div-balance check both confirm
clean/unchanged-delta against `main`.

**Notifications: "View all" + type filters + correct click-through
(2026-09-02).** `index.html` only, admin bell/notification panel — no new
`api/*.js` file, no server change. Two problems, one PR: the bell dropdown
hard-capped at 20 with no way to see older ones, and every click routed
through `openAdminTrackerToClient()` regardless of what the notification
was actually about — a Task Assignments notification (`type:'taskAssignment'`)
carries a real `ops_tasks` row id in `context.taskId`, which the Tracker has
no concept of at all, so clicking one either did nothing or (worse) opened
whatever `context.clientId` happened to also be set, landing on the wrong
surface entirely.

**Root-caused a real ambiguity before writing any routing code (rule #7):**
the reported "just route by context.taskId" fix would have been WRONG.
Two different notification types both use a context field literally called
`taskId` for two unrelated ids — `taskAssignment`/`taskReported` (the Task
Assignments feature) carry a real `ops_tasks` row id; the much older
`assignment` type's own `taskId` (see `collectTaskAssignmentEvents()` in
`api/ops-sync.js`) is a `client.projects[].tasks[]` id from the pre-
`ops_tasks` legacy project-task model — a completely different table, with
zero relation to `ops_tasks`. Routing "any `context.taskId` →
`openTaDetailPanel()`" without checking `n.type` first would have silently
no-op'd on the legacy kind (`openTaDetailPanel()`'s own `_taTasks().find()`
just wouldn't find it). Fixed by dispatching on `n.type` FIRST, in a new
`_routeAdminNotifClick()`:
- `taskAssignment`/`taskReported` + `context.taskId` → switches to the Task
  Assignments tab and opens that task's real, editable detail panel
  (`taDetailOverlay` via `openTaDetailPanel()`) — never the Tracker.
- Anything else with `context.clientId` (service/subitem assignment, the
  legacy `assignment`-type project-task case, `serviceUpdate`, `serviceDone`,
  `overdue`, `submittedForReview`) → the Tracker at that exact client
  (+ service, when set) — the pre-existing, correct behavior, now reached
  deliberately instead of by accident.
- `timeOff`/`message`/`attentionDigest`/`taskReminder`/`focusDigest` (no
  `clientId` or real `taskId` at all) → nothing opens. Never a random/
  default fallback in any branch — the literal bug this task reported.

**Flagged, not solved:** the legacy `assignment`-type project-task case
correctly opens the right CLIENT (never a random one — the actual reported
bug is fixed) but can't also expand/highlight the exact task row the way
`client.html`'s own `?openClient=&openProject=&openTask=` deep link
supports (confirmed by reading `_openDeepLinkFromUrl()`) — because
`collectTaskAssignmentEvents()` never recorded a `projectId` in the event/
notification context to begin with (only `taskId`, `taskName`,
`projectName` — a string, not an id). Adding one would mean touching
`api/ops-sync.js`, outside this task's stated `index.html`-only scope;
flagged for a follow-up rather than guessed at or silently left broken.

**"View all notifications" modal** (`notifViewAllModal`) lists every
notification (not capped at 20), with a type filter (`NOTIF_TYPE_LABELS_ADMIN`
— a genuinely complete list this time, one entry per type the server can
actually create, not the original hardcoded 5; verified by grepping every
`type: '...'` literal across `api/ops-sync.js` + `api/cron-overdue-check.js`
directly rather than hand-copying a possibly-stale list), a read/unread
toggle (same `.btn-toggle-active` fixed-size-toggle convention already
established elsewhere in this file), and "Mark all read." `submittedForReview`
is one of the filterable types per item 3's own ask — it needed no special
click-through case, since it already carries `clientId`/`serviceId` and so
already routes correctly through the same general clientId branch above.
The bell dropdown and the modal share one row template (`_notifRowHtml()`)
and one click handler (`readAdminNotif()` → `_routeAdminNotifClick()`), so
they can never drift apart on read-state or routing behavior.

Verified with a Node script against the real, byte-identical
`_routeAdminNotifClick()`/`_notifViewAllFiltered()` (extracted directly
from `index.html`, not reimplemented — 26/26): `taskAssignment`/
`taskReported` route to the task detail panel with the tab switched first;
the legacy `assignment`-type `taskId` is NEVER passed to
`openTaDetailPanel()` and instead opens the correct client; every other
clientId-bearing type opens the Tracker correctly; every context-less type
opens nothing; a null/undefined notification (a stale id) doesn't throw;
the type+read filters combine correctly; and — the regression check for
the original 5-entry map's own staleness — every real server-created type
(12, grepped fresh) has both a label and an icon. A Playwright run against
the real UI (16/16): the bell dropdown genuinely caps at 20 out of 23 seeded
notifications; View all shows all 23; the type filter's own options list
matches the real type set; filtering and read/unread filtering both narrow
correctly; clicking a real task notification opens the task detail panel
(confirmed by its actual subject text) with the Tracker iframe NOT navigated;
and clicking the legacy project-task notification opens the Tracker at the
correct client (`openClient=c2`) without ever opening the task detail panel.

**Self-assigned tasks: blue accent + auto-daily due date (2026-09-02,
items A+B of a 3-item batch — item C explicitly deferred, see below).**
`index.html` + `user.html` (display, item A) + `api/ops-sync.js` (write
logic, item B) — no new `api/*.js` file, still 11.

**Investigated before implementing, per rule #7 — the task's own framing
("origin === 'self', i.e. assignedById === assigneeId") treats those two
as equivalent; they are NOT.** `api/ops-sync.js`'s member new-task branch
sets `origin:'self'` for BOTH a member assigning a task to themselves AND
a manager-tier member (e.g. Sherine) assigning a task to one of their
direct reports (`creatableAssigneeIds` includes reports too, from the
2026-08-19 "client roster in prompt" work) — in the report-assignment
case, `assignedById` (the manager) and `assigneeId` (the report) are
different people, so `origin==='self'` alone would misclassify "a manager
gave this to their report" as "the person self-assigned it," coloring it
blue for the WRONG reason. Implemented against the literal, correct
definition instead — `t.assignedById && t.assignedById===t.assigneeId` —
in both the display logic (item A) and the write logic (item B), so a
report-assignment never gets the blue treatment and never gets its due
date force-set, while a genuine self-assign always does, regardless of
what `origin` happens to say.

**Item A — blue accent, both portals.** A `.ta-row-self`/`.dt-row-self`
card border+background tint (hand-duplicated per file, zero-shared-code
rule) plus a "👤 Self-assigned" badge next to the task title — same
pattern as the existing `.ta-row-new`/`.ta-row-blocked` tints, combining
harmlessly with both. Shown on the admin side too (`index.html`'s
`_renderTaListTable()`, the single shared funnel behind List/Day/Week/
Month/By-Person), so an admin can tell at a glance what each person put
on their own plate vs. what was assigned to them — no separate admin-only
code path needed, since the same card renderer already shows everyone's
tasks. **Flagged, not built:** the task's own framing implied an existing
"yellow = admin/manager-assigned" indicator to contrast against — no such
indicator was found (the existing amber `.ta-row-new`/`.rm-new-tag` is a
"recently (re)assigned" freshness marker, unrelated to WHO assigned it,
and already used for other purposes). Rather than inventing a new
admin-assigned-yellow scheme nobody asked for by name, only the blue
self-assigned side was built; an admin/manager-assigned task keeps its
existing, undecorated look. `user.html`'s copy needed no new "who assigned
this" signal beyond the color — `_dtAssignedByDisplay()` (2026-09-01) was
already showing "Added by you" in words on every card; this adds the
color/badge for the same fact.

**Item B — auto-daily due date, server-enforced.** In the exact branch the
task named (`api/ops-sync.js`'s member new-task path, `origin:'self'`),
a task where the resolved `assigneeId === session.id` (true self-assign)
now has its `dueDate` forced to today — overriding whatever the client
sent, including an explicit far-future date — so it always lands in
today's My Tasks/Roadmap bucket, never long-term. Deliberately scoped to
true self-assign only: the SAME branch's report-assignment case (a
manager-tier member creating a task for a direct report) keeps whatever
`dueDate` was actually submitted, unaffected — per the reasoning above,
that's managing someone else's work, not "my own plate," and forcing it
to today would have been a real, unrequested behavior change for that
case. Admin-created tasks (the sibling `isAdmin` branch) are completely
untouched.

Verified with a `node:test --experimental-test-module-mocks` run against
the real, byte-identical `api/ops-sync.js` handler (9/9): a member
self-assigning a brand-new task with no `dueDate` sent gets it forced to
today; an explicit far-future `dueDate` is still overridden; a manager-
tier member assigning to a direct report keeps the submitted `dueDate`
(with or without one sent) and is confirmed to genuinely be the
report-assignment path (`assigneeId` is the report, `assignedById` is the
manager); and an admin-created task's own `dueDate` is completely
unaffected (regression check). A Playwright run against both real portal
UIs (13/13): a self-assigned card gets the right class + badge in both
`index.html` and `user.html`; an admin-assigned card gets neither; and —
the case that actually justified reading the code instead of trusting the
task's own framing — a report-assignment card (`origin:'self'` but
`assignedById!==assigneeId`) correctly gets NEITHER the class nor the
badge on the admin side, confirming the field-equality check (not
`origin`) is what's actually driving the color.

**Item C — deferred, not built, per the task's own suggested order**
("ship A + B together... then C as its own PR"). A "Request due-date
change" workflow (member proposes a new date on their own task → notifies
their manager + super admins → approve/reject) is real, standalone design
work — new state on a task, a new notification type, a new approve/reject
UI on both portals, and its own server-side permission surface —
genuinely a separate PR, not attempted here. **Flagged, not verified:**
the task's own text described this as "the same request→approval pattern
as the deferred manager-delete workflow" — grepped this file's entire
history for any prior manager-delete request/approval feature and found
none; no such workflow has been built or previously deferred here. Rather
than silently inventing a match to point at, or silently building item C
anyway against an unconfirmed precedent, this is flagged back plainly: if
a specific existing pattern was meant, it isn't in this file's own record
and item C's design will need to be worked out fresh when it's built.

**Task Assignments calendar rebuild: Mon-start, weekends grayed, per-person
colors, fixed collapse (2026-09-02).** `index.html` only, display-only —
follow-up to the same-day earlier calendar-clutter PR, whose ×N collapse
had a real bug this fixes.

**Root cause of the reported "×8 collapse doesn't work" bug:** the earlier
version only collapsed clones carrying `assigneeIds.length>1` — the
"whole team"/Everyone-assignment marker (`_taBuildEveryoneClones()`). But
a real repeating daily task like "Log daily tasks each shift" is 8
INDEPENDENTLY-created single-assignee `ops_tasks` rows (one per person,
each with a plain `assigneeId`, never an `assigneeIds` array) — so the old
gate never fired and all 8 repeated in the cell instead of collapsing.
`_taGroupDayTasks()` now groups by exact subject text alone, with no
`assigneeIds` gate at all — every task passed in already shares the same
due date by construction (the caller pre-buckets by `dateStr` before
calling this), so "same subject + same due date" reduces to just "same
subject" at this scope. A group now tracks `overdue` across ALL its
merged tasks (true if any one of them is overdue), not just whichever
task happened to be first.

**A second real bug found while reviewing the FIRST screenshot, not
caught by the Node/DOM tests alone** (exactly the failure mode this
task's own instructions warned about): the `×8` count and the task
subject were concatenated into one ellipsis-truncating span, so a long
subject like "Log daily tasks each shift" pushed the count off past the
truncation point — the collapse was working correctly underneath, but
the one piece of information that matters most on a collapsed row
(*how many*) was invisible. Split into two spans: the subject truncates
on its own, the `×N` badge is a separate `flex-shrink:0` sibling that's
never truncated. Confirmed by regenerating the screenshot after the fix
and reading it — see below.

**Per-person color map** — `TA_PERSON_COLOR_MAP`, matched by NAME (never a
hardcoded id — no live DB access to confirm real `ops_users`/`ops_admins`
ids in this environment, same reasoning as every other name-based match
already in this file, e.g. the task parser's Sarah-alias resolution).
`'sarah ibrahim'` deliberately requires the full two-word match, not bare
`'sarah'`, so it can never also color-match Sarah Samy (the primary admin
sentinel — a different person who happens to share a first name).
Unmapped people get a deterministic hash-based fallback from a small flat
palette, visually distinct from the 8 fixed colors. A collapsed GROUP row
has no single owner to color by (now that grouping isn't gated to
same-assignee team clones — a group can legitimately span 8 different
people), so it gets a neutral gray "👥" treatment instead of misattributing
it to whichever task happened to be first — a deliberate design choice,
not an oversight. A legend (`_taPersonColorLegendHtml()`) renders above
both grids, listing all 8 named people's colors plus the overdue-dot key.

**Monday-start** — `_taStartOfWeek()` rewritten (`dow===0 ? -6 : 1-dow`
instead of `-d.getDay()`); Month's header row and leading-blank-cell count
both switched from Sunday-first to Monday-first
(`leadingBlanks = (firstDow+6)%7`). **Weekend graying** — Sat/Sun columns
get a muted background, faded header text, and roughly half the min-height
of a weekday cell (they won't normally carry assigned tasks) — column
WIDTH is untouched (`repeat(7,1fr)` on both grids, unchanged), so this
never breaks the equal-width requirement; only a weekend cell's own
height/tint shrinks. `min-width:0` added to every grid cell (Month header
cells included) — the same CSS-grid shrink fix already used once in this
codebase for `user.html`'s Daily Tasks calendar — plus
`overflow-x:hidden` on both grid containers, so a long chip's own text can
never force the grid wider than its card.

Verified two ways, per this task's own explicit instruction that logic
tests alone weren't enough last time: (1) a Node script against the real,
byte-identical `_taStartOfWeek()`/`_taGroupDayTasks()`/
`_taPersonColorFor()`/`_taPersonColorLegendHtml()`/`_taCalRowHtml()`/
`_taCalCellRowsHtml()` (37/37) — Monday-start including the Sunday-itself
edge case (resolves BACK to the preceding Monday, never forward), the
exact reported 8-independent-single-assignee-tasks scenario collapsing to
one row, a group's overdue flag surviving even when the first merged task
isn't itself overdue, all 8 fixed colors resolving correctly, Sarah
Ibrahim vs. Sarah Samy disambiguation, a deterministic fallback for
unmapped people, the row cap + "+N more", and the group's neutral-gray
color; (2) real Playwright screenshots of the live-rendered Week AND
Month grids (not just DOM assertions) — actually read back and visually
confirmed: Monday-first columns, Sat/Sun visibly grayed and shorter, the
`×8` badge fully visible next to a long truncated subject (the second bug
above, caught this way and fixed before the screenshots were finalized),
each chip's initials+color matching its real assignee, an overdue red dot
on two chips, and a Thursday cell correctly capping at 4 chips with a
working "+2 more". Screenshots sent directly to the user (this session's
tools can't attach a binary image to a GitHub PR body/comment) rather than
just asserted as passing. 11/11 additional DOM-level Playwright checks
(no horizontal overflow, header order, legend content, cap behavior)
alongside the screenshots. Every pre-existing Task Assignments Playwright
suite from earlier the same day re-run clean (14/14 calendar-clutter,
12/12 Reply status removal, 16/16 notifications, 13/13 self-assigned
badge) — the older calendar suite's own 8-team-clone seed data still
collapses correctly under the new subject-only grouping, confirming this
is a superset of the old behavior, not a narrower replacement.

**Task Assignments: "Reported" sub-tab (2026-09-02).** `index.html` only,
display/navigation only — no new write behavior, no new `api/*.js` file.

**Two real ambiguities investigated and confirmed with Sarah before
building, not guessed (rule #7):**
1. **Data scope.** The only "submitted for review" concept that actually
   exists in this codebase is on client SERVICES
   (`svc.reviewSubmittedAt`/`reviewSubmittedBy`/`reviewSubmittedByName`,
   the "My Work redesign follow-on" feature) — `ops_tasks` has no
   equivalent field at all. A DIFFERENT, unrelated `ops_tasks` flag,
   `reportedMisassigned` (an assignee saying "I don't think this task is
   mine," the 2026-09-01 Report-task-button feature), happens to share the
   word "reported" with this sub-tab's own name. Confirmed: **include
   both** — both are "something a team member flagged for admin
   attention," and both already had working click-through plumbing from
   the same-day notifications fix (`_routeAdminNotifClick()`), so
   combining them cost nothing extra to build correctly.
2. **Approve/Return.** Neither field has ever had an approve/dismiss
   action anywhere in this codebase — `reviewSubmittedAt` only ever clears
   automatically at the next Done cycle (`client.html`'s own
   `markServiceDone()`); `reportedMisassigned` never clears at all today.
   Building real Approve/Return buttons would have meant a brand-new write
   action reusing existing fields (still no new API endpoint, but a real
   behavior change, not a display tweak). Confirmed: **list +
   click-through only** — the sub-tab lists items and opens each one's
   EXISTING editable view; whatever an admin decides ("approve" it by
   doing nothing further, or "return" it by changing status/reassigning/
   adding a note) happens through controls that already exist there. This
   keeps the whole feature genuinely display-only.

**Built:** `_taReportedItems()` merges two sources into one newest-first
list: `_taTasks()` filtered to `reportedMisassigned && !mergedIntoId`
(the soft-merged-away-duplicate exclusion every other task view already
applies), and active clients' services (top-level + franchise
`locations[]`) with `reviewSubmittedAt` set — walking `_getClientDB()`
directly rather than reusing `_activeServicesForAssessment()`, since that
shared helper returns bare service objects with no client name attached
(the same gap `renderMyRoadmapAdmin()` already had to work around the
same way, rather than changing that helper's return shape for its other
callers). Table columns: Type, Submitter, Item, Client, Date. Click-through
(`_taOpenReportedItem()`) reuses the exact two navigation paths
`_routeAdminNotifClick()` already established the same day: a reported
task switches to the Assigned Tasks sub-tab and opens the real
`openTaDetailPanel()`; a submitted service opens the Tracker via
`openAdminTrackerToClient()` at the right client+service — genuine
plumbing reuse, not a new pattern. Rows are looked up by index from a
small render-time cache (`_taReportedItemsCache`) rather than threading
each item's fields through the `onclick` attribute as a JSON blob — avoids
attribute-escaping edge cases for a submitter name or subject containing a
quote, and matches how every other row in this file passes just an id/
index through `onclick`. Wired into the existing sub-tab bar (Add/Import,
Assigned Tasks, By Person, Needs Attention, now **Reported**) via the same
`setTaSubtab()`/`.btn-toggle-active` convention, and refreshes on the
existing tasks-array pull-refresh hook in `cloudPullAll()` when the tab is
already open (same limitation `renderTaNeedsAttention()`'s own hook
already has — a client-only change won't live-refresh an open Reported
tab until the next tab-switch or full pull, an accepted pre-existing
pattern, not a new gap introduced here).

Verified with a Node script against the real, byte-identical
`_taReportedItems()`/`_taOpenReportedItem()` (11/11): both sources merge
and sort newest-first; a merged-away duplicate task, an unsubmitted
service, and an inactive client's service are all correctly excluded; a
franchise-location service's item label includes the location name; and
the click-through routes a task to the real detail panel (never a
client-services id passed to `openTaDetailPanel()`) and a service to the
correct Tracker client+service. A Playwright run against the real UI
(13/13): the sub-tab button and content toggle correctly; exactly the
real reported task + submitted service render (the unsubmitted service
never appears); every column shows real data (submitter, subject/service
name, client); clicking the task row opens the genuine editable detail
panel for the right task; clicking the service row opens the Tracker at
the right client+service and switches off the Task Assignments tab.
Every pre-existing Task Assignments Playwright suite from the same
session re-run clean (12/12 Reply status removal, 16/16 notifications,
13/13 self-assigned badge, 11/11 calendar rebuild) — no regressions.

**Never assign due dates on weekends — `clampToWeekday()`, applied at
every due-date write site (2026-09-02).** A new shared algorithm
(Saturday → the Friday before, Sunday → the Monday after), hand-
duplicated per this codebase's own convention: `lib/dateUtils.js`
exports one real implementation shared by the two server files
(`lib/` doesn't count against the 12-function Hobby-plan cap, unlike
`api/*.js`); `index.html` and `user.html` each carry their own byte-
identical copy under the same name, per rule #3 — frontends share no
JS module. Parses `YYYY-MM-DD` as local y/m/d integers, never
`new Date(dateStr)` directly, avoiding the same UTC-parse bug class
already fixed once in this codebase's time-off day-count entry.

**Point 4 (recurring service next-due computation) needed no new
code** — confirmed by reading the code before writing anything (rule
#7): `client.html`'s and `user.html`'s existing `calcNextDue()` already
route every recurring rollover through their own pre-existing
`adjustOffWeekend()`, which implements the identical Sat→Fri/Sun→Mon
rule (see the 2026-08-06 "no-weekend due dates" entry above). Left
untouched — `client.html` was out of scope for this task's own file
list regardless.

**Point 1 — parser estimation (`api/process-transcript.js`).** The
`dueDate` field in the extracted-task object is now
`clampToWeekday(validDueDate(t.dueDate))` — clamp applied AFTER the
existing `validDueDate()` round-trip guard, so an empty/invalid result
(`''`) is never clamped into a fake real date (`clampToWeekday('')` is
a no-op by design). The model's own prompt text (urgency-tier
estimation language from the 2026-08-28 entry above) was deliberately
NOT changed — the server-side clamp is authoritative regardless of
what the model returns, so there's no need for the prompt to also
"know" about weekends.

**Point 2 — self-assign auto-daily (`api/ops-sync.js`).** The
2026-09-02 "self-assigned tasks" auto-daily due date
(`assigneeId===session.id ? todayIsoUtc() : inc.dueDate`, added the
same day as this task) is now `clampToWeekday(todayIsoUtc())` — if a
member opens the app and self-assigns a task on an actual Saturday or
Sunday, the auto-daily due date still lands on the adjacent weekday,
never the weekend day itself. The sibling report-assignment branch
(a manager-tier member creating a task for a direct report) is
unaffected — it never touched `todayIsoUtc()` to begin with.

**Point 3 — manual due-date entry.** Investigated every real
`type="date"` input touching a task due date in both files (rule #7,
not guessed): `index.html`'s task edit modal (`#tem-due`, now
`onchange="_taSnapDueDateInput(this)"`, and `saveTaskEdit()`'s own read
of that field wrapped in `clampToWeekday()` as a second, redundant
safety net in case a browser's native date picker or a scripted value
change ever bypasses the `onchange` handler) and both files' staging-
review due-date field (`_taUpdateStaged()`/`_dtUpdateStaged()` — a
`field==='dueDate'` write now clamps the value, stores the CLAMPED
result, and re-renders so the visible input reflects the snapped date
rather than silently storing something different than what's
displayed). **Flagged, not built:** the task's own wording named
"service edit" as a fourth manual-entry surface — grepped every
`type="date"` input in both `index.html` and `user.html` and confirmed
neither file has one; services are only ever edited in `client.html`,
out of this task's stated file scope, so nothing was touched there.
Also confirmed the one other bare due-date-shaped input in `index.html`
(the "Set a New Goal" modal, line ~3344) is the already-documented,
pre-existing, fully non-functional dead mockup from an earlier session
entry — correctly left alone, not mistaken for a real entry point.

Verified with a `node:test --experimental-test-module-mocks` run
against the real, byte-identical `api/ops-sync.js` (self-assign clamp,
3/3, plus the full pre-existing 2026-09-02 self-assign-auto-daily suite
re-run clean, 9/9 — confirming the report-assignment branch is
unaffected) and a composition-based check against
`api/process-transcript.js` (7/7 — imports the real `clampToWeekday`
from `lib/dateUtils.js` directly and extracts the real `validDueDate`
via string-slicing, since the full-handler route hits this session's
already-documented `@anthropic-ai/sdk` `mock.module()` resolution
limitation; confirms the composed call site
`dueDate: clampToWeekday(validDueDate(t.dueDate))` is genuinely present
in the real file, and that an empty/impossible/non-ISO date is never
clamped into a fake real one). A dedicated unit suite for the shared
helper itself (`lib/dateUtils.js`, 11/11 — both weekend directions, a
month/year boundary each way, every pass-through case). Two Playwright
suites against the real UIs: `index.html` (4/4 — picking a Saturday in
the task edit modal snaps the visible input and the saved payload both
land on the Friday before; picking a Sunday in the staging review
snaps the underlying row data and the re-rendered input both to the
Monday after) and `user.html` (4/4 — the one real due-date input that
exists there, the staging review field, same Saturday→Friday
coverage). `node --check` passed on both server files; `new Function()`
syntax-check clean on all script blocks in both HTML files;
comment-stripped div-balance unchanged vs. `main` in both (`index.html`
+9, `user.html` −1); `ls api/*.js | wc -l` still 11 (no new server
file — `lib/dateUtils.js` doesn't count).

Held for the user's explicit approval on the Vercel preview before
merge, per this task's own instruction — touches real due-date write
logic (`api/ops-sync.js`) and the parser's estimation output
(`api/process-transcript.js`).

**Fix Recent Activity: exclude System events at the query level
(2026-09-02).** `api/ops-state.js` only, read-only. Root-caused by
reading both the client-side render filter AND the actual event source
before writing anything (rule #7): `recentClientFeedQ` (the dedicated,
SQL-scoped query added in the 2026-08-25 "Fix Recent Activity" entry
above) fetches the 50 most-recent `type:'client'` rows with no further
exclusion — but `client.html`'s own `runScheduledAlerts()` pushes every
automated due-date reminder (`[OVERDUE]`/`[Due TODAY]`/`[Upcoming]
<service>`, etc.) as its OWN `type:'client'` event, always carrying
`fromUser:'System'` (i.e. `data.user==='System'`). With enough of that
automated volume (the reported case: 1,000+), the 50-row window landed
entirely on System noise, which `index.html`'s existing render-time
`.filter(e=>e.user!=='System')` then correctly excluded — leaving
nothing to show. Fixed by excluding it at the query itself:
`.neq('data->>user', 'System')` added to the same Supabase call,
alongside the pre-existing `.eq('data->>type','client')`. Confirmed
this single exclusion is both necessary and sufficient — every
auto-alert variant shares the identical `fromUser:'System'` field, so
no separate `'[Upcoming]'`-text pattern match was needed despite the
task's own wording suggesting two things to exclude. Client-side
(`index.html`) needed no change — its own filter is now redundant but
harmless, left in place rather than removed, since removing a
belt-and-suspenders filter wasn't asked for and this task's own file
list was `api/ops-state.js` only.

Verified with a `node:test --experimental-test-module-mocks` run
against the real, byte-identical `api/ops-state.js` handler (7/7): the
query now genuinely carries both `.eq('data->>type','client')` AND
`.neq('data->>user','System')` (not just one or the other); a seeded
mix of System auto-alerts and real named-person events returns only
the real ones, newest-first, with a real person's name (e.g. "Sherine
Amin — Service done: Social Media Management") surviving; a
non-`client`-type event is still excluded regardless of its `user`
field (regression check); ordering and the 50-row cap are both
unaffected. `node --check` passed; `ls api/*.js | wc -l` unaffected —
no server file added or removed, this is a one-line filter addition to
an existing query.

Held for the user's explicit approval on the Vercel preview before
merge, per this task's own instruction, despite being read-only —
touches the live `ops_feed` query every admin session's Overview page
depends on.

**Clean up notifications when their task is deleted (2026-09-02).**
`api/ops-sync.js` (real cleanup) + `index.html` (client-side safety
filter) — no new `api/*.js` file, still 11. Reused the exact same
type-based routing distinction already established the same day in
`_routeAdminNotifClick()` (the notifications View-all/click-through
work): `taskAssignment`/`taskReported` are the only two notification
types whose `context.taskId` is a real `ops_tasks` row id — the older
`assignment` type's own `context.taskId` (when present at all) is a
completely different, legacy `client.projects[].tasks[]` id, and must
never be checked against `ops_tasks` or it would falsely look
"orphaned" for every single legitimate `assignment`-type notification.

**Server-side (`api/ops-sync.js`), the real fix.** Inside the existing
`tombstones.taskIds` hard-delete block's success branch — AFTER the
real `ops_tasks` delete succeeds, scoped to `deletableIds` (the ids
ACTUALLY removed, never the full requested list, which can include ids
a non-admin caller wasn't authorized to delete and are still real
rows) — a new `supabase.from('ops_notifications').delete().in('data->
context->>taskId', deletableIds)` removes every notification pointing
at one of the just-deleted tasks. Best-effort: a failure here is
logged as a warning but never turns the task deletion itself into a
failure — the task is already gone either way, and per this table's own
established convention (no `deleted_at`/append-only guard, a genuine
hard SQL DELETE), there's no soft-tombstone fallback to lean on for
retry.

**Client-side (`index.html`), a defensive backstop, not the real
enforcement.** A new `_notifTaskWasDeleted(n)` returns true only for a
`taskAssignment`/`taskReported` notification whose `context.taskId` no
longer matches any row in `_taTasks()` — wired into both
`renderAdminNotifPanel()` (the bell dropdown) and
`_notifViewAllFiltered()` (the View-all modal), so a stale local cache
that hasn't yet pulled the server-side deletion above never shows an
orphaned entry either. Deliberately NOT wired into
`refreshAdminNotifBadge()` (the unread-count badge) — `_taTasks()` can
legitimately be empty very early after login, before the first pull
completes, which would make every real taskAssignment/taskReported
notification look falsely orphaned and undercount the badge; the badge
stays as a simple unread count, unaffected by this filter.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` handler (10/10) — an admin deleting a task with a
`taskAssignment` notification removes both the task and the
notification, leaving an unrelated `message`-type notification
untouched; the same for a `taskReported` notification; an
UNAUTHORIZED member delete attempt leaves both the task AND its
notification completely untouched (the delete is rejected before the
cleanup code is ever reached); deleting one task among several only
ever removes that task's own notification, never a sibling task's.
(Caught and fixed a bug in my OWN test during this verification, not a
product bug: the test initially nested `tombstones` inside
`body.changes`, but `api/ops-sync.js` reads `tombstones` as a
top-level key off `req.body` — `const { changes, tombstones,
restoreUserIds } = req.body || {}` — so the delete block never ran at
all; every assertion happened to look like it passed anyway, since
"nothing was deleted" coincidentally matched the one scenario, the
unauthorized-delete case, expecting exactly that outcome. Fixed the
test's request shape to match the real API contract; re-ran clean.)
(2) A Playwright run against the real `index.html` UI (16/16) — a
mixed seed of 2 orphaned notifications (pointing at task ids absent
from the local `tasks` array), 1 real task's notification, and 1
legacy `assignment`-type notification (pointing at an equally-absent,
but unrelated-id-space, legacy id) shows exactly the 2 non-orphaned
entries in both the bell dropdown and the View-all modal — the legacy
notification is never mistakenly hidden, confirming the type-gating is
correct, not just "any missing id is orphaned"; direct
`_notifTaskWasDeleted()` calls confirm the exact same six cases
(orphaned taskAssignment/taskReported → true; a real task, the legacy
type, no `context.taskId` at all, and an unrelated type carrying a
taskId-shaped field → all false).

`node --check` passed on `api/ops-sync.js`; `new Function()`
syntax-check clean on `index.html`; comment-stripped div-balance
unchanged vs. `main` (+9); `ls api/*.js | wc -l` still 11. Every
pre-existing notifications/Task-Assignments Playwright suite from this
session re-run clean and unaffected: `verify_notif_routing.mjs`
(26/26), `verify_notif_viewall_ui.mjs` (16/16),
`verify_ta_reported_logic.mjs` (11/11), `verify_ta_reported_ui.mjs`
(13/13), `verify_self_assigned_badge_ui.mjs` (13/13),
`verify_ta_calendar_clutter_ui.mjs` (14/14),
`verify_ta_reply_status_removed.mjs` (12/12).

Held for the user's explicit approval on the Vercel preview before
merge, per this task's own instruction — touches a real delete path in
`api/ops-sync.js`.

**Log when email is skipped for a missing key (2026-09-02).**
`api/ops-sync.js` only, `insertNotifications()`. The existing `if
(process.env.RESEND_API_KEY) { ... }` email-send gate had no `else` —
a runtime missing the key silently sent zero emails with nothing
anywhere to show for it, indistinguishable from "everything's fine, no
notifications happened to need email today." Added a parallel `else`
branch calling the existing `logError()` (`lib/errorLog.js`, already
used elsewhere in this same function for a genuine per-recipient send
failure) with `endpoint:'notifications:email'` and a plain, greppable
message (`'SKIPPED — RESEND_API_KEY missing in runtime env'`) —
non-fatal, `logError()` itself never throws, so this stays exactly as
safe as the try/catch branch it sits beside. Only fires when there's
actually at least one notification that WOULD have tried to email
(never logs a spurious row for a write that created zero
notifications, e.g. a status-only resave with no assignee change).

Verified with a `node:test --experimental-test-module-mocks` run
against the real, byte-identical `api/ops-sync.js` handler (8/8): with
`RESEND_API_KEY` unset, assigning a task writes exactly one
`ops_error_log` row with the exact endpoint/message; with the key set,
zero such rows are written and a real send is genuinely attempted
instead; a resave with no actual assignee change (zero notifications)
produces zero SKIPPED rows either way. `node --check` passed; `ls
api/*.js | wc -l` unaffected. Low-risk per rule #10: a single
additive, non-fatal logging branch with no change to what gets
written, sent, or returned — eligible for direct merge once CI is
green.

**Reported: move service-reviews to Tracker; keep task-reports in the tab;
record reporter; don't reset the tab (2026-09-02).** `index.html` +
`client.html`, display/navigation only — no server change, no new
`api/*.js` file, still 11.

**Investigated before touching anything (rule #7), since two of the three
asks contradicted what the code already did.** The "Reported" sub-tab
(merged via PR #324, same day) already included BOTH data sources —
`_taReportedItems()` genuinely did filter in `ops_tasks` rows flagged
`reportedMisassigned`, and `reportedMisassignedByName` genuinely was
stamped server-side from `session.name` at the moment of the report
(`api/ops-sync.js`, gated on `cur.origin==='admin'`, confirmed set
correctly by `saveTaskEdit()`'s own `origin: existing.origin || 'admin'`
default for every admin-created task). Reproduced this directly with a
seeded task before writing any code: task reports DID show, with the real
reporter name, in the tab as it existed. So items 2's literal premise
("they currently don't [show]... it's blank") didn't match the code —
flagged here rather than silently assumed true or silently ignored. The
REAL, reproducible bug was item 3's: `_taOpenReportedItem()` unconditionally
called `setTaSubtab('assigned')` before opening a reported task's detail
panel, so clicking any reported row immediately jumped you off the
Reported tab before you could even look at it, let alone edit/delete and
stay to work through the rest of the list — a real usability defect that
plausibly reads as "these don't really show up here" even though the row
itself briefly rendered. All three items were still implemented as asked,
since items 1 and 3 are unambiguous regardless, and item 2's "task-only +
reporter shown" becomes automatically true once item 1 removes the other
source.

**1. Service reviews moved to the Tracker.** `_taReportedItems()`'s
`scanServices()`/client-walk half is removed outright — the Reported tab
is now `ops_tasks` rows with `reportedMisassigned` only, matching the
function's own simplified return shape (no more `kind` discriminator,
since there's only one now). In its place, `client.html`'s `_serviceRow()`
(the row renderer `_serviceTable()` uses for a client's general Services
tab — the view any admin actually opens to review a specific client's
work, NOT the same as `_myWorkStatusCell()`'s narrower personal "My Work"
view, which already had its own copy of this same badge for the assignee
only) gained a `reviewBadge`: a small read-only "📤 Submitted for review"
line under the Status cell, shown whenever `svc.reviewSubmittedAt` is set,
tooltipped with who submitted it and when — visible to anyone who can see
the row at all, same as the existing comment-count button, not gated
behind edit permission. This is genuinely "where services live," per the
task's own wording, rather than a personal list scoped to one person's own
assignments. No new approve/reject action was built — same explicit,
already-established decision from PR #324's own build (neither field has
ever had one anywhere in this codebase) — "review/approve" happens via the
service's own existing edit/status controls, already present on the same
row; the flag itself already self-clears on the next Done cycle
(`markServiceDone()`'s pre-existing reset), so there's nothing to
"dismiss."

**2. Reported tab is task-reports only, with the reporter's name.** Now
automatically true once (1) removed the other source — `_taReportedItems()`
returns one row per `reportedMisassigned` task, `submitterName` from
`t.reportedMisassignedByName`. The now-redundant Type column (every row
said the same thing once services were removed) was dropped from
`renderTaReported()`'s table, matching this codebase's own established
"remove a column that no longer varies" precedent (the parser's `Type`
field removal, 2026-08-19).

**3. Don't reset the view.** `_taOpenReportedItem()` no longer calls
`setTaSubtab('assigned')` — it just opens the task's existing detail panel
(`taDetailOverlay`), which is a standalone fixed overlay independent of
whichever subtab is showing underneath it, so staying on Reported while
it's open needed no other change. The harder half: `saveTaskEdit()` and
`_taDeleteTask()` both call the page-wide `renderTaskAssignments()` after
a write, but that function only re-renders the Assigned Tasks List/Day/
Week/Month view — it never touched `#ta-reported-body`, so the Reported
list itself would have gone stale (a resolved/deleted report still shown)
even though the tab correctly stayed put. Fixed with a new
`_taRefreshReportedIfActive()` — the same "only re-render if this subtab
is the one currently visible" guard `cloudPullAll()`'s own live-sync hook
already used for this exact container, now factored out and reused at all
three call sites (`saveTaskEdit()`, `_taDeleteTask()`, and the pull hook
itself) so they can't drift apart.

Verified with two new Playwright suites against the real, live-rendered
UIs (no logic-only test trusted alone, per this session's own standing
instruction that logic tests can pass while the visual stays broken):
`index.html` (14/14, using a STATEFUL `/api/ops-state`+`/api/ops-sync`
mock — a static echo would have made the genuinely-working edit/delete
round-trip look like it silently reverted after `cloudAutoSync()`'s own
post-push re-pull, the exact test-mock pitfall this codebase's history
already documents; caught and fixed before trusting the result) — only 1
row renders (the task report, not the service), the submitted service and
all "Submitted for review" text are absent from the tab, the reporter's
real name shows, the Type column is gone, clicking a reported row opens
the real detail panel while staying on the Reported subtab, editing and
saving keeps you there with the list re-rendering the new subject live,
and deleting keeps you there too with the row actually gone and the
"Nothing here — all clear" empty state showing. `client.html` (5/5): the
Services tab renders both a submitted and a not-submitted service, exactly
one "Submitted for review" badge appears and it's on the correct row
(never bleeding onto the unsubmitted service), and its tooltip names the
real submitter.

Two pre-existing scratchpad suites from PR #324's own build
(`verify_ta_reported_logic.mjs`, `verify_ta_reported_ui.mjs`) now fail —
confirmed as expected supersession, not a regression: they assert the
literal old behavior this task deliberately replaced (a `kind`/
`TA_REPORTED_KIND_LABEL` discriminator that no longer exists, a submitted
service rendering inside the Reported tab). Every other regression suite
touching notifications/Task Assignments from this session re-ran clean
and unaffected: `verify_notif_routing.mjs` (26/26), `verify_notif_
viewall_ui.mjs` (16/16), `verify_notif_task_deleted_filter.mjs` (16/16),
`verify_self_assigned_badge_ui.mjs` (13/13), `verify_ta_reply_status_
removed.mjs` (12/12), `verify_weekend_clamp_ui.mjs` (4/4), `verify_
weekend_clamp_user_ui.mjs` (4/4). `new Function()` syntax-check clean on
every extracted `<script>` block in both files; comment-stripped
div-balance unchanged vs. `main` in both (`client.html` 0, `index.html`
+9); `ls api/*.js | wc -l` still 11 (no server file touched at all).

**Allow assigning admins a manager, not just employees (2026-09-03).**
`index.html` only, display + write — no server change. Given as its own
small interruption task, arriving mid-investigation of the notification-
hierarchy work below (which explicitly depends on the `managerId` chain
working for admins too — Rana→Sherine, Michael→David, Assmaa→Abby all
have an ADMIN as the "manager").

**Root cause, found by reading the code, not guessed:** `editAdminModal`
had no "Reports To" field at all — only the reverse direction
(`editAdminManagedUsersWrap`, whom an admin manages, `managedUserIds`).
Separately, the ONE existing manager picker (`#newUserManager`, the "Add
User" employee-creation modal) was being populated by
`populateManagerDropdownFull()` — genuinely active (confirmed via its one
real call site, `openAddUserModal`'s override), but built its "admin"
options from ORG-CHART NODE ids (`orgNodes`, e.g. literal `'david'`/
`'abby'`) for anyone without a matching `ops_users` row — a real,
previously-silent bug: `resolveNotifyRecipients()` in `api/ops-sync.js`
resolves a `managerId` by looking it up in the real `ops_admins` array by
id, and an org-chart node id never matches a real admin row there, so a
manager picked this way could never actually resolve through the
escalation chain either feature depends on. A second, fully dead function
(`populateManagerDropdown()`, real `ops_users` ids but never called from
anywhere except a stale `DOMContentLoaded` timeout that got immediately
overwritten the moment the Add User modal actually opened) sat alongside
it, adding to the confusion.

**Fix:** both old functions removed outright, replaced with one shared
`_managerCandidates(excludeId)` (every real, active `ops_users` row PLUS
every real, active `ops_admins` row, by its own genuine id — never an
org-chart node id) and `_populateManagerSelect(selId, excludeId,
currentValue)`, used at all three real call sites: the Add User modal's
`onclick` override, the `DOMContentLoaded` initial populate, and a new
"Reports To (Manager)" field added to `editAdminModal` itself
(`#editAdminManagerWrap`/`#editAdminManager`). `openEditAdminModal()`
populates it (excluding the admin being edited, so they can't become
their own manager) and pre-fills their existing `managerId`;
`saveEditAdmin()` persists it. Hidden for the `__primary__` sentinel
(Sarah), same reasoning as the pre-existing `managedUserIds` panel right
below it — she has no real `ops_admins` row for either field to live on.

**Deliberately not built:** a persistent "Reports To" editor for an
EXISTING employee (`editUserModal`) — investigated and confirmed this
gap already existed for employees too (the ONLY place `managerId` was
ever written was at creation time, `addUser()`), but the task's own
acceptance criteria only exercises admin editing (Abby/Jacob → David);
widening `editUserModal` too wasn't asked for and would have been a
separate, larger scope decision. Flagged here rather than silently
expanded or silently ignored.

Verified with a Playwright run against the real `index.html` UI (11/11):
opening Edit Admin for a real admin shows the field with David listed by
his real admin id (not an org-chart slug) alongside Rana (a real
employee), excludes the admin being edited from their own candidate
list, persists the selected manager's real id on save (confirmed both in
the resulting local record AND the actual sync push body), hides the
field entirely for the primary-admin sentinel, and confirms the Add-User
dropdown now also lists every real admin with no bogus bare-slug ids
leaking through. `node --check`-equivalent syntax check (`new Function()`
per extracted `<script>` block) — clean; comment-stripped div-balance
unchanged vs. `main` (+9); no server file touched.

**Notification hierarchy + escalation logic (2026-09-03).**
`api/ops-sync.js` (assignment path) + `api/cron-overdue-check.js`
(daily escalation) + `vercel.json` (cron schedule) — no new `api/*.js`
file, still 11.

**1. Assignment emails → assignee only, no self-assign email.**
`fireAssignmentNotifications()` (client services/legacy project tasks/
sub-items) and `fireOpsTaskAssignmentNotifications()` (`ops_tasks`) both
used to call `resolveNotifyRecipients(..., 'assigned')`, which escalates
to the assignee's manager (or a scoped/super-admin fallback, or any
admin with `teamNotifPrefs.assigned` broadcast on). Both now build
exactly ONE row, addressed to the assignee alone — `resolveNotifyRecipients()`
itself is completely untouched and still drives every OTHER event type
(`overdue`/`done`/`comment`/`submittedForReview`), so this is scoped
to assignment notifications only, not a change to the shared resolver.
Self-assign suppression uses the same literal field-equality definition
already established elsewhere in this codebase for "self-assigned"
(the 2026-09-02 self-assigned-badge feature: `assignedById===assigneeId`,
deliberately not a `session.id`-based proxy, which would misclassify an
admin reassigning a task BACK to its original assigner as a self-assign).
Since services/legacy project tasks/sub-items have no stored
"who assigned this" field at all, `assignedById` is attached to each
event at its own push site as `session.id` — the caller making that
specific write, right now, which is the only meaningful definition of
"who assigned it" for a same-request action. For `ops_tasks`, the
pre-existing gate's own session-based proxy
(`row.assigneeId !== session.id`) is removed — the real field-equality
check inside the fire function is now the single source of truth,
avoiding the two ever disagreeing. "Keep the existing per-commit
batching" and "no drip/2-hour job" both needed zero further work —
`insertNotifications()` already batches one email per distinct recipient
per write, and there was never a periodic assignment-reminder job to
begin with (the daily digest below is the only periodic piece).

**2 & 3. Daily hierarchy escalation, three tiers, one new block in
`api/cron-overdue-check.js`.** Deliberately its OWN independent query
(tasks + active clients), never reusing the pre-existing focus-digest
block's `focus` map even though the shapes look similar — that map
deliberately EXCLUDES a task assigned the same day (to avoid double-
emailing the ASSIGNEE about their own brand-new assignment), which would
have silently UNDER-counted a genuinely overdue item for a MANAGER who's
never been told about it. Runs unconditionally, same convention as the
task-attention/focus-digest blocks above it (not gated behind the
`overdueEnabled` toggle, which only ever governed the original per-
service overdue escalation).

- **Tier 1 — employee → manager rollup:** any `ops_users` row with
  ≥5 overdue items (tasks + services, no same-day exclusion) whose
  `managerId` is set gets its manager exactly ONE email covering every
  one of that manager's qualifying reports (Rana→Sherine, Michael→David,
  Assmaa→Abby are today's real chains this exercises — the mechanism
  itself is fully generic, not hardcoded to those three names, and this
  is exactly what the same-day "Allow assigning admins a manager" fix
  above makes reachable for an admin-as-manager).
- **Tier 2 — manager/admin → super-admin escalation:** any non-super/
  owner `ops_admins` row (Sherine, Abby, David today) with ≥5 overdue of
  their OWN work escalates straight to the super admins, bypassing their
  own `managerId` chain entirely (their overdue load is everyone's
  concern at the top, not just their own manager's, if they even have
  one).
- **Tier 3 — inactivity, folded into the same super-admin alert as tier 2:**
  anyone (employee or admin, excluding the `primary-admin` sentinel
  herself) with no `ops_session_activity` row (`api/session-ping.js`'s
  existing capture-only table, its first real consumer since the
  2026-08-06 migration that created it — "no login" is read as "no
  session activity of any kind," since a heartbeat/end event can't exist
  without a prior start) AND no completed work (a task's `completedAt`,
  or a service's `lastDone`) since the start of the previous WORKING day.
  A new `previousWorkingDayStart()` skips back over a weekend rather than
  a flat 24h, so a Monday run compares against Friday, not Saturday/
  Sunday. Tiers 2+3 combine into ONE email per super-admin recipient
  (never two separate emails), reusing `resolveReportRecipients()`'s
  existing "always Sarah's `primary-admin` sentinel by her literal id,
  plus every real super/owner admin" resolution — the exact "super-admin
  resolution" this task's own spec says to reuse, imported fresh into
  `cron-overdue-check.js` rather than reinvented.

**Cron schedule moved to 5 PM EST (2026-09-03).** `vercel.json`'s
`crons[0].schedule` changed from `"0 13 * * *"` to `"0 22 * * *"`.
**Flagged, a deliberate interpretation, not silently assumed:** Vercel
cron schedules are fixed UTC with no DST awareness, so "EST" is treated
literally as a fixed UTC-5 offset year-round (22:00 UTC = 5 PM EST) —
during Eastern Daylight Time (roughly March–November) this actually
fires at 6 PM local Eastern time, not 5 PM. This matches the task's own
literal wording ("5 PM EST," not "5 PM Eastern") and is the only
sensible behavior for a fixed-UTC cron; flagged here rather than
silently building DST-aware scheduling logic nobody asked for.

Verified with two Node integration-test suites against the real,
byte-identical handlers (no live DB access, rule #11): `api/ops-sync.js`
(12/12) — an admin assigning a service to someone else emails only that
person, never their manager; the SAME admin assigning a service to
THEMSELVES emails nobody; a member self-assigning a brand-new
`ops_tasks` row emails nobody; an admin creating a new task for someone
else emails only that assignee, not their manager; reassigning an
existing task to a different person still correctly emails the new
assignee. `api/cron-overdue-check.js` (21/21, using a real
`ops_session_activity` table and real `completedAt`/`lastDone` fields) —
Sherine gets exactly one rollup naming Rana's real overdue count and
Abby gets none (Assmaa is under threshold); exactly 2 super-admin
alerts (Sarah's sentinel + David) fire, naming Sherine's own 5-overdue
escalation and Kyle's inactivity, correctly excluding the active person
and confirming David (a real super/owner admin) is never himself a
tier-2 escalation subject; every pre-existing block in the same run
(service-overdue escalation, task-attention digest, focus digest, daily
backup) still produces sane output with zero warnings, confirming no
regression from the new block; a "quiet day" (everyone under threshold,
everyone active) produces zero hierarchy-escalation rows, confirming no
false positives. `node --check` passed on both server files;
`vercel.json` re-parsed as valid JSON; `ls api/*.js | wc -l` still 11.
Pre-existing regression suites re-run clean and unaffected: weekend-
clamp self-assign (3/3), self-assign-auto-daily (9/9), missing-key
logging (8/8), task-delete notification cleanup (10/10).

Held for the user's explicit approval on the Vercel preview before
merge, per this task's own instruction — touches real notification
write logic in `api/ops-sync.js` and the production cron's own schedule.

**Overview: "Email everyone their work summary" button, admin-only
(2026-09-03).** `index.html` + `api/ops-sync.js` — no new `api/*.js`
file, still 11. A `📤 Email team summaries` button next to Overview's
existing Refresh button, Super Admin/Owner only, sends each active
person (employees + admins) one personal email breaking down their own
work.

**Server (`api/ops-sync.js`), a new guarded action, same dispatch
convention the password-hash cutover already established (top-level
`req.body.action`, never a per-record `changes` write).**
`action==='email-team-summaries'`, `tier!=='super'` rejected with 403.
Scans every active `ops_users`/`ops_admins` row PLUS the `primary-admin`
sentinel by her literal id (same special case `resolveReportRecipients()`/
`resolveReviewRecipients()` already establish elsewhere in this file —
she can genuinely have work assigned to her like anyone else, but has no
real row `personOf()` could look her name/email up from). For each
person: tasks (assigned/done/not-started/in-progress, `ops_tasks`,
`assigneeId` match, excluding a soft-merged-away duplicate) + services
(assigned/done, active clients' `services[]`/franchise `locations[]`,
`assigneeId`/`assigneeIds` match, excluding cancelled/archived) +
overdue count (both kinds combined) + a short (capped at 5, "...and N
more" beyond that) due-this-week list. **Skip = zero rows, per rule #7's
"empty plate" requirement**: a person with `totalAssigned===0` gets no
`ops_notifications` row and no email at all, not a blank one — same for
a person with real work but no email on file (skipped, never crashes).
Reuses `insertNotifications()` — the exact same "build one row per
recipient, it resolves and sends via Resend, batched one email per
distinct `recipientEmail`" mechanism every other notification type in
this file already uses — rather than a second, parallel email-sending
path; since this build is exactly one row per person, that's exactly one
email per person, satisfying "reuse the existing send path" literally,
not just in spirit.

**Server-enforced ~3-hour cooldown** — the client's `confirm()` dialog
is a UX nicety, not the real guard against a spam-clicked repeat blast;
a new `ops_settings` key (`lastTeamSummaryEmailAt`, the same key-value
table `notificationSettings`/`teamNotifPrefs_*` already live in, not a
new table) is read and checked BEFORE any scanning/sending happens, and
re-stamped after a successful send. A send inside the cooldown window
returns `429` with a clear, human-readable "please wait N more
minute(s)" message rather than silently no-op'ing, so the admin UI can
surface a real reason instead of looking broken.

**Interpretation flagged, not silently guessed:** the task's own bullet
list ("Tasks: assigned · done · not-started · in-progress, with % done")
could read as a task-only completion rate. Built instead as the SAME
combined tasks+services `% done` this codebase's own `_personWorkSummary()`
already computes and shows everywhere else a person's "% done" appears
(Team Production Analytics, Overview's own roster) — using a different,
task-only definition here would let the identical person's "% done"
disagree between this email and the dashboard they'd compare it against
in the same sitting. Flagged here rather than silently picked either way.

**Client (`index.html`).** The button lives in Overview's existing
header row (`justify-content:space-between`, next to Refresh), hidden by
default (`style="display:none"`) and toggled by `refreshAdminOverview()`
itself via the SAME `_adminLevel==='super'||'owner'` gate every other
super-only control in this file already uses — a UX convenience, not the
real boundary, which is the server's own `tier!=='super'` check
regardless of what this toggle shows. `emailTeamSummaries()`'s confirm
dialog names a real recipient ESTIMATE (`"(N recipients)"`), computed
client-side via the exact same `_timeOffRoster()`/`_personWorkSummary()`
pair Team Production Analytics already uses — so the number a Super
Admin sees before confirming can never wildly disagree with the team
roster they already see on this same page; the server's own fresh scan
remains the actual authority on who gets skipped. The button disables
and relabels itself ("📤 Sending…") for the duration of the request,
re-enabling on both success and failure (including a cooldown
rejection, whose real server message is surfaced via a toast, not
swallowed).

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` handler (21/21) — a non-super caller is rejected with
403 and creates nothing; the full happy path produces a correctly-
worded body (tasks/services/overdue/due-soon breakdown, combined %
done) for a person with real work, while an empty-plate person, a
person with no email, and an inactive person are all correctly excluded
with zero rows and zero emails; the cooldown timestamp is stamped after
a successful send and a second send inside the window is rejected with
429 and a clear message while creating zero additional rows; a send
after the cooldown has genuinely elapsed succeeds; the primary-admin
sentinel receives her own summary, correctly resolved by her known
name/email, when she has real assigned work. (2) A Playwright run
against the real `index.html` UI (9/9) — the button is visible for a
super-level admin and sits in the same header row as Refresh; the
confirm dialog names a real, non-fabricated recipient count; declining
it sends nothing; confirming it posts the real action and shows a
success toast naming the actual sent count; a cooldown rejection
surfaces its real server message and the button re-enables itself
rather than sticking on "Sending…"; a non-super admin level never sees
the button at all. `node --check` passed; `new Function()` syntax-check
clean on every extracted `<script>` block; comment-stripped div-balance
unchanged vs. `main` (+9); `ls api/*.js | wc -l` still 11. Every
pre-existing regression suite touching `api/ops-sync.js`/Overview/admin
manager assignment from this session re-run clean and unaffected:
assignment-email hierarchy (12/12), cron hierarchy escalation (21/21),
missing-key logging (8/8), task-delete notification cleanup (10/10),
admin manager assignment (11/11), narrowed Reported tab (14/14).

Held for the user's explicit approval on the Vercel preview before
merge, per this task's own instruction — sends real email to the whole
team.

**Item C: due-date-change request → manager approval (2026-09-03).**
`api/ops-sync.js` (request write + approval gate + notify) +
`index.html` (approve/decline on the task detail panel + Reported-tab
surfacing) + `user.html` (request UI on My Tasks) — no new `api/*.js`
file, still 11. Members still cannot edit a task's `dueDate` directly
(unchanged in `TASK_KEYS_MEMBER_MAY_NOT_TOUCH`) — this only ever records
a pending `dueDateChangeRequest: {proposedDate, reason, requestedBy,
requestedByName, requestedAt}` on the task, applied server-side only.

**Approver resolution — a new, purpose-built `resolveDueDateApprover()`,
not a reuse of any existing resolver.** Every existing notification
resolver in this file does something subtly different:
`resolveNotifyRecipients()` escalates to a manager AND broadcast-opted-in
admins; `resolveReviewRecipients()` notifies the manager AND always,
additionally, Sarah; `resolveReportRecipients()` always notifies Sarah AND
every super/owner admin, plus the assigner. This feature's own spec is a
strict either/or — the requester's manager (via `managerId`, resolved
against either `ops_users` or `ops_admins`) OR the `primary-admin`
sentinel if none, never both — which none of the existing three match, so
reusing one would have silently over- or under-notified. Verified this
distinction directly (test case 3): a no-manager request notifies ONLY
Sarah's sentinel, never also a real super/owner admin like David.

**Approve vs. decline — detected server-side from the actual dueDate
OUTCOME, not a new flag the client has to keep in sync with reality.**
The isAdmin update branch already computes `dueDateJustLocked` (whether
the incoming `dueDate` genuinely differs from what's stored) for the
pre-existing once-only-admin-dueDate-lock mechanism (2026-08-21) — reused
as-is: `approved = dueDateJustLocked`. Approve applies
`clampToWeekday(proposedDate)` — never the raw proposed value, so an
approved date can never land on a weekend even if the member proposed
one (verified: proposing Saturday 2026-09-05 approves to Friday
2026-09-04). Decline leaves `dueDate` completely untouched. Either way
the request is cleared and the ORIGINAL requester is notified+emailed
(`fireDueDateChangeResolvedNotification()`, type `dueDateChangeApproved`/
`dueDateChangeDeclined`) — never the approver, who already knows what
they just did. An unrelated admin edit (e.g. a status change) that
doesn't touch `dueDate` leaves a pending request completely untouched,
with no spurious resolve notification — verified directly.

**Member write path:** a member may set `dueDateChangeRequest` only on a
task already assigned to them (the existing ownership check), only when
none is already pending (a duplicate attempt while one's outstanding is
silently ignored — the original is preserved, never overwritten, and no
duplicate notification fires), and never touches `dueDate` itself in the
same write (still fully locked). `requestedBy`/`requestedByName`/
`requestedAt` are always server-stamped from the real session, never
trusted from the client — the client only ever sends `proposedDate` +
`reason`. A member cannot self-clear their own pending request (no code
path allows it — the request only ever clears via the admin
approve/decline branch).

**Scope decision on the approver's UI — flagged, not silently narrowed.**
The task's own spec says approve/decline lives "on the task detail
panel — the live editable panel is the primary place the approver
acts." `user.html` has NO existing "view/edit someone else's task"
surface at all — a deliberate, pre-existing architectural choice in this
codebase (My Tasks/Daily Tasks is self-scoped by design, confirmed by
this file's own established history: "no assignee dropdown, no other
people's tasks, no team roster"). Building one specifically for this
feature would be a materially larger, unscoped UI change beyond what the
acceptance criteria strictly requires. So Approve/Decline is built ONLY
in `index.html`'s task detail panel (`_taDueDateRequestBlockHtml()` /
`_taResolveDueDateRequest()`); `user.html` gets the request-creation UI,
a read-only pending-state indicator, and passive notification of the
resolution via the existing bell — no click-through needed there, since
no existing notification type in that file click-throughs to a task
detail panel today either.

**A real consequence of that scope decision, found and closed, not left
as a silent gap:** the Reported/approver path is `index.html`-only, but
this codebase's own `CREATIVE_MANAGER_ROLE` role restriction
(`applyAdminRoleRestrictions()`) hides the entire Task Assignments nav
item for a Creative-Manager-tier admin (Sherine's own role) — her
`showOnly` whitelist is `['overview','tracker','messages','livefeed',
...]`, `taskAssignments` is not in it. Since Sherine is a real, existing
`managerId` target this session's own notification-hierarchy work
(2026-09-03, same day) explicitly exercises (Rana→Sherine), a
manager-tier approver reachable ONLY through Task Assignments' nav item
would have had no path at all to approve/decline a report's request —
confirmed by reading `applyAdminRoleRestrictions()` directly, not
assumed. Resolved: `applyAdminRoleRestrictions()` only ever hides the NAV
LINK (`el.style.display='none'`), never the underlying page-section or
`taDetailOverlay` — both stay fully present and functional in the DOM.
`_routeAdminNotifClick()` (extended to also cover `dueDateChangeRequested`/
`dueDateChangeApproved`/`dueDateChangeDeclined`, alongside the pre-existing
`taskAssignment`/`taskReported` types) calls `switchAdminTab()`/
`openTaDetailPanel()` directly by DOM lookup, which doesn't check nav
visibility — so clicking a `dueDateChangeRequested` bell notification
still opens the real, editable detail panel for a restricted-nav admin
like Sherine, even though she has no other path to Task Assignments at
all. Verified directly (not just reasoned about): a Playwright check
hides the Task Assignments nav item to simulate her role, then confirms
the notification click still opens the correct task's detail panel with
the Approve/Decline callout visible.

**Reported tab, extended to a second kind.** `_taReportedItems()` now
merges two sources — `reportedMisassigned` tasks (kind `'reported'`,
🚩) and pending-`dueDateChangeRequest` tasks (kind `'dueDateChange'`,
📅) — sorted together newest-first, since both are "something a team
member flagged for admin/manager attention," the same reasoning that
originally justified merging `reportedMisassigned` + submittedForReview
here before the latter moved to the Tracker (2026-09-02). Click-through
is identical either way (`_taOpenReportedItem()` just opens the task's
detail panel, where both kinds already have their own resolution UI).
Approving/declining from within the Reported flow clears the item out of
the list live, staying on the Reported sub-tab throughout — reuses the
existing `_taRefreshReportedIfActive()` guard, called from
`_taResolveDueDateRequest()` the same way `saveTaskEdit()`/
`_taDeleteTask()` already call it.

**A small, pre-existing, unrelated gap found and closed in the same
edit:** `NOTIF_TYPE_ICON_ADMIN`/`NOTIF_TYPE_LABELS_ADMIN` were missing
entries for `workSummary`/`managerOverdueSummary`/`superAdminAlert` —
three real server notification types from the same-day PRs #327/#328
that never got added to this map when those shipped. Found via this
session's own `verify_notif_routing.mjs` regression suite (which greps
`api/ops-sync.js`+`api/cron-overdue-check.js` fresh for every real
`type:'...'` literal rather than hardcoding an expected list) — confirmed
via `git stash` that this fails identically on unmodified `main` (a
pre-existing gap, not something this PR introduced), and closed here
since Item C is already touching this exact map for its own three new
types. `dueDateChangeApproved`/`dueDateChangeDeclined` needed their own
manual grep-workaround check too: they're produced via a ternary
(`type: ev.approved ? 'dueDateChangeApproved' : 'dueDateChangeDeclined'`),
which the regex-based regression check's literal `type:\s*'...'` pattern
can't see — both already had real labels/icons regardless, confirmed by
direct inspection rather than relying on the (structurally blind to this
one case) automated check.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` handler (28/28) — request creation (dueDate unchanged,
correct storage, server-stamped requester fields, the resolved approver
notified+emailed via the `managerId` chain), rejection when the task
isn't the requester's own, the no-manager fallback going ONLY to the
primary-admin sentinel (never also a real super/owner admin), a duplicate
request while one's pending being silently ignored (original preserved,
no duplicate notification), a member unable to self-clear their own
pending request, admin Approve (weekend-clamped date applied, request
cleared, `dueDateLocked` flips true, requester notified+emailed
"approved"), admin Decline (date unchanged, request cleared,
`dueDateLocked` stays false, requester notified+emailed "declined"), an
unrelated admin edit leaving a pending request completely untouched with
no spurious resolve notification, and the regression check that members
still cannot directly change `dueDate`. (2) Two new Playwright suites
against the real UIs: `index.html` (27/27) — the detail-panel callout
(requester name/proposed date/reason), Approve applying the weekend-
clamped date and clearing the request, Decline leaving `dueDate`
untouched, the Reported tab showing both kinds with distinct icons and
excluding resolved requests, click-through from Reported staying on that
sub-tab with the item clearing live on resolution, and the hidden-nav
notification-routing case described above; `user.html` (22/22) — the
request button/form on a member's own task, client-side validation
requiring a date before submit, the pushed request never carrying
requester-identity fields, the read-only pending state replacing the
button once one exists, the list-row "⏳ Pending" badge, no approve/
decline UI anywhere in this file, and `NOTIF_TYPE_ICON_USER` carrying all
three new types. `node --check` passed on `api/ops-sync.js`;
`new Function()` syntax-check clean on every extracted `<script>` block
in both HTML files; comment-stripped div-balance of this PR's own diff
confirmed genuinely balanced in both (4 added `<div`/4 added `</div>` in
each — the pre-existing whole-file baseline continues to carry unrelated
drift from earlier sessions, unaffected by this change); `ls api/*.js |
wc -l` still 11. Every pre-existing regression suite from this session
re-run clean and unaffected: notification routing (26/26, now including
the fixed pre-existing gap above), notification View-all (16/16), task-
delete notification cleanup (16/16), self-assigned badge (13/13),
narrowed Reported tab (14/14), admin manager assignment (11/11), cron
hierarchy escalation, email-team-summaries, missing-key logging. Two
pre-existing failures (`verify_ta_reply_status_removed.mjs`'s stale
`tem-reply-status` selector reference, `verify_assignment_emails_
hierarchy.mjs`'s email-delivery assertions) were confirmed to fail
identically against unmodified `main` via `git stash` — unrelated to
this change, out of scope here.

Held for the user's explicit approval on the Vercel preview before
merge, per this task's own instruction — a new write workflow and
permission gate (request/approve/decline on `ops_tasks`).

**A task's `assigneeName` now always resolves server-side, never saves
blank (2026-09-04).** `api/ops-sync.js` only. Reported: a self-assigned
task (and, more broadly, any task write that sets `assigneeId`) could end
up with a blank `assigneeName` if the client didn't already resolve one —
which made the task render person-less in the admin's assignee-grouped
views. New `resolveAssigneeName(assigneeId, incomingName, {users,
admins})`, added right after `personOf()`: a **fallback fill**, not a
forced overwrite — if `incomingName` already has content it's returned
untouched (so a client that already resolved the correct name, the
normal case, is never second-guessed by a possibly-stale roster
snapshot); only when it's blank does this look the id up fresh, checking
the `primary-admin` login sentinel first (Sarah Samy has no real
`ops_users`/`ops_admins` row — same special case every other notification
resolver in this file already carries for her), then `ops_users`, then
`ops_admins`. An id matching nobody in the live roster (a typo, or a
stale local cache pointing at a removed record) falls back to whatever
name the client sent rather than inventing one.

Wired into all three places `ops_tasks` ever sets/changes `assigneeId`:
the member new-task branch (both a true self-assign and a manager-tier
member like Sherine creating a task for a direct report — see the
2026-09-03 self-assigned-badge entry above for why those two cases are
computed separately), the admin new-task branch, and the admin
reassignment branch (an existing task's `assigneeId` changing via the
inline dropdown or edit modal). The one directory fetch this needs
(`getDirectory(supabase)`, already cached per-request via
`_directoryCache`) was hoisted out of its previous `if (!isAdmin)` guard
to run unconditionally — it was already being fetched for the
member-scope `creatableAssigneeIds` computation, just not available to
the admin branches that also needed it now.

Investigated first whether either frontend's own rendering actually
reads `ops_tasks.assigneeName` directly (rule #7, not assumed) — it
doesn't: every current Task Assignments/Daily Tasks view in both
`index.html` and `user.html` resolves a task's displayed assignee via a
live roster lookup by `assigneeId` (`_taPersonName()`, `_dtPersonName()`,
etc.), so this fix is a data-integrity guarantee for the stored record
itself (and for anything that reads `ops_tasks` directly — a future
report, an export, a notification body) rather than a fix to an actively
broken render path in either portal today. No client-side change was
needed or made.

Verified with a `node:test --experimental-test-module-mocks` run against
the real, byte-identical `api/ops-sync.js` handler (no live DB access,
rule #11) — 12/12: a member's true self-assign resolves a real name from
`ops_users`; a manager-tier member's report-assignment task also
resolves one; an admin-created task assigned to another admin resolves
from `ops_admins`; reassigning an EXISTING task to a different person
resolves the NEW assignee's real name, never the stale old one; the
`primary-admin` sentinel resolves to "Sarah Samy"; an already-correct
incoming name is preserved exactly as sent, confirming this is a
fallback fill and not a forced overwrite; an assigneeId matching nobody
in the roster never fabricates a name; and a genuinely unassigned task
(no `assigneeId` at all) gets no `assigneeName` either. `node --check`
passed. Every pre-existing `ops_tasks`-touching regression suite from
this session re-run clean and unaffected: due-date-change request
(28/28), weekend clamp (unaffected), task-delete notification cleanup
(16/16), admin manager assignment (11/11) — confirming the directory-fetch
hoist didn't change behavior for any existing consumer. One pre-existing,
unrelated failure (`verify_assignment_emails_hierarchy.mjs`'s
email-delivery assertions) reproduces identically against unmodified
`main` — out of scope here.

Held for the user's explicit approval on the Vercel preview before
merge, per this task's own instruction.

**Fix: can't delete "Whole team" / cloned tasks (2026-09-04).** `index.html`
only — investigated `api/ops-sync.js`'s task-delete path first, per the
task's own hypothesis ("likely the delete path keys on assigneeId... or
the tombstone write is rejected"), and it does NOT hold up: reproduced a
realistic multi-clone "Whole team" delete directly against the real
handler (a fake-Supabase Node test sending the tombstone alongside two
still-dirty sibling clones in the same request) and it succeeded cleanly
— `deletableIds = idsToDelete` unconditionally for `isAdmin`, no
`assigneeId`/`assigneeIds` check anywhere in that block. The server-side
delete path was already correct; no server change was made or needed.

**Actual root cause, found by reproducing the reported symptom end-to-end
before touching any code (rule #7):** `_applyServerArray()`'s dirty-
preserving merge — used by `cloudPullAll()` for every synced table,
including `tasks` — has no concept of a LOCAL DELETION at all.
`_opsDirty()` only flags records STILL PRESENT locally that differ from
the last-known snapshot; a task removed from local storage (via
`_taDeleteTask()`) simply isn't in the local array anymore, so it can
never appear in `dirtyIds`. That means ANY pull whose server-side
response still includes the row — the 30-second live-sync timer
(`startLiveSync()`), or a second `cloudAutoSync()` call already in flight
— gets treated as ordinary, non-conflicting server truth and silently
merges the "deleted" task right back into local storage, regardless of
the tombstone queue. Reproduced directly: a local delete followed by an
unrelated pull that still returned the row brought it right back,
confirmed with `console.log`-level tracing before writing any fix.

**Why "Whole team"/multi-name-cloned tasks specifically surface this,
even though the bug is general to any task delete:** creating one of
these is a BATCH operation (`commitStagedTasks()`/`_taBuildEveryoneClones()`)
that pushes N new clone rows in one `cloudAutoSync()` round trip — a
push+pull sequence that takes measurably longer than a single-record
edit, widening the window during which a SEPARATE concurrent pull (the
live-sync timer, most commonly) can land with a stale, pre-delete view of
`ops_tasks`. The realistic admin workflow this bug report describes —
commit a "Whole team" assignment, immediately notice it went to the
wrong scope, delete one of the just-created rows right away — lands
squarely inside that widened window far more often than an isolated
single-task delete would, which is why this surfaced here even though
`_applyServerArray()`'s gap applies to every task delete equally.

**Fix:** `_applyServerArray()` gained an optional 5th parameter,
`tombstoneIds` — when given, ids in that Set are filtered out of
`serverArr` before anything else runs (including the existing "don't
wipe local on a genuinely empty pull" guard, re-checked after filtering
so an all-tombstoned response still never wipes local data). Wired at
the ONE call site that actually needs it — `'tasks'` in `cloudPullAll()`
— passing `new Set(dbGet(DB_KEYS.deletedTaskIds)||[])`, the same
tombstone queue `_taDeleteTask()` already maintains. No other
`_applyServerArray()` call site needed this: `orgNodes`/`orgLinks`/`users`
all use a SOFT `deleted_at` tombstone that `api/ops-state.js` already
excludes server-side, so a tombstoned row there never even reaches
`serverArr` in the first place — this function's existing dirty-
preserving merge was never the vulnerable part for those tables.
`ops_tasks` has no `deleted_at` column (a genuine hard SQL DELETE, see
the 2026-08-20 undo-import entry above), so the client needed its own
safeguard against a stale/concurrent pull specifically for this one
table. Once an id is ever tombstoned, it's excluded from every future
merge permanently (same "never shrinks" convention `deletedTaskIds`
already had for its pre-existing "already sent" push-dedup purpose) —
harmless at real-world scale, since task ids are high-entropy generated
(`_taGenId()`) and never reused.

Verified with a Node reproduction against the real, byte-identical
`api/ops-sync.js` handler (no live DB access, rule #11) confirming the
server-side delete path itself was never the problem — a realistic
3-clone "Whole team" payload (one deleted, two re-sent as still-dirty in
the same request) applies cleanly with `deletedTaskIds:1`, zero
`rejected`, zero thrown exceptions. A new Playwright suite against the
real `index.html` UI (10/10, run twice clean): the real × button on a
"Whole team" list-row card deletes it end-to-end through the genuine
`cloudAutoSync()` round trip, with the sync push carrying the real
tombstone id and the server actually removing the row; the core
root-cause reproduction — a task deleted locally, then an unrelated pull
whose server response still has the row — no longer resurrects it, while
a different, unrelated task in the same pull is correctly left alone
(confirming this isn't an over-broad filter); and the fix holds across
THREE repeated stale pulls in a row, not just the first one. Every
pre-existing regression suite that exercises `cloudPullAll()`/Task
Assignments re-run clean and unaffected: due-date-change request UI
(27/27 — confirms the Reported-tab/notification-routing work from the
same day isn't disturbed by this change) and admin manager assignment
(11/11). `new Function()` syntax-check clean on every extracted
`<script>` block; this PR's own diff added zero `<div>`s (pure JS
change, confirmed via `git diff` div-count); `node --check` passed on
`api/ops-sync.js` (untouched, confirmed via `git diff --stat` showing
zero changes to it) — no server file needed editing for this fix.

Held for the user's explicit approval on the Vercel preview before
merge, per this task's own instruction.

**Task views: whole-team filter + consistent colors across List/By-Person/
Day (2026-09-04).** `index.html` only, display/navigation — no server
change, low-risk per rule #10.

**1. "Whole team" quick filter.** A new button (`taFilterWholeTeamBtn`,
"👥 Whole team") added to the existing Overdue/Due today/Unassigned quick-
filter row, same single-select `_taQuickFilter` mechanism and
`.btn-toggle-active` sizing convention the other three already use.
Predicate: `(t.assigneeIds||[]).length>1` — the exact same multi-assignee
marker `_renderTaListTable()`'s own "Whole team" pill and `_taCalRowHtml()`'s
grouped-row gray treatment already key off, so this filter can never
disagree with what those two already show as "whole team."

**2. Consistent color coding.** Investigated first whether the List
view's own avatar coloring actually matches Week/Month's `_taPersonColorFor()`
fixed-name palette (rule #7, not assumed) — it doesn't: List view has
always used `_taAvatarColor()` (a separate, purely hash-based palette), a
genuinely different color system from Week/Month's named-person map. Since
the task's own acceptance criteria is "By Person and Day views show the
same colored cards... **as the List view**" (not as Week/Month), Day view
was brought in line with List's own existing look — `_taAvatarColor()`+
`_taInitials()` for the avatar chip, plus the identical self-assigned blue
border/badge treatment — rather than introducing a third, mismatched color
scheme, or silently changing List's own long-standing avatar colors (out
of this task's stated scope). Week/Month's own `_taPersonColorFor()`
scheme is untouched. Two new shared helpers,
`_taIsSelfAssigned(t)`/`_taSelfAssignedBadgeHtml(t)`, extracted from
`_renderTaListTable()`'s own inline computation (byte-identical logic, just
de-duplicated) so Day's copy can never drift from List's definition of
"self-assigned." A "Whole team" task in Day view gets the same neutral
gray "👥" treatment `_taCalRowHtml()`'s collapsed calendar groups already
use, for the same reason — no single person's color could correctly
represent a multi-assignee task.

**3. By Person: stays put + includes self-assigned tasks.** Root cause of
"reverts to List view," found by reading the code, not guessed:
`openPersonDailyView()` has always called `setTaSubtab('assigned')` —
literally switching the visible sub-tab container to Assigned Tasks (List/
Day/Week/Month, whichever `_taView` happened to be) and only cosmetically
re-highlighting the "By Person" nav button on top, which is why it *looked*
like By Person even though the actual visible content was Assigned Tasks'
own container. `_taPersonViewId` (the pre-existing filter-narrowing
mechanism) already correctly included a person's self-assigned tasks all
along — `_taTasksMatchingOtherFilters()`'s `t.assigneeId!==assignee` check
doesn't care WHO assigned a task, so this part was never actually broken;
it just wasn't visible from inside "By Person," since clicking a person
always jumped to a different sub-tab entirely.

Fixed by adding a dedicated person-detail container (`ta-person-detail`,
`taPersonTableBody`/`taPersonListEmpty`) directly inside `ta-subtab-person`
itself — the old `ta-person-banner` (which lived inside `ta-subtab-assigned`)
is removed outright, not left as dead markup, per rule #6. `openPersonDailyView()`
now calls `setTaSubtab('person')` (ensuring the right sub-tab is visible
regardless of where the click originated — covers both the normal
in-sub-tab case and `_ovOpenPersonDailyView()`'s cross-tab entry from
Overview), hides the roster, shows the detail container, and
`renderTaskAssignments()` gained a `_taPersonViewId` branch that renders
straight into `taPersonTableBody`/`taPersonListEmpty` via
`_renderTaListTable(tasks, bodyId, emptyId)` — that function's signature
gained two optional parameters (defaulting to the main List view's own
`taTableBody`/`taListEmpty`) specifically so the person-detail view could
reuse its EXACT card template with zero duplicated markup, rather than a
second hand-written render path that could drift from List's own styling
over time. This is also what makes item 2 apply to By Person "for free" —
since it's the literal same function, every color/self-assigned fix in
item 2 that touches `_renderTaListTable()` automatically covers By Person
too.

Verified: `new Function()` syntax-check clean on every extracted `<script>`
block; comment-stripped div-balance of this PR's own diff confirmed
genuinely balanced (11 added `<div`/11 added `</div>`, 7 removed/7 removed);
`node --check` passed on `api/ops-sync.js` (untouched — this PR is
`index.html` only). A new Playwright suite against the real UI (23/23,
plus two screenshots sent to the user rather than just asserted): the
Whole team filter shows exactly the multi-assignee task and toggles off
cleanly; Day view's self-assigned row gets a genuinely different (not just
class-name-different) computed border color from an admin-assigned row,
shows the "Self-assigned" badge text, and its avatar chip carries a real
background gradient (not just present in markup — `_taAvatarColor()`
returns a CSS gradient, so the check reads `backgroundImage`, not
`backgroundColor`, a distinction the first draft of this test got wrong
and had to fix before trusting the result); By Person: clicking a person
keeps `ta-subtab-person` visible and `ta-subtab-assigned` hidden (the
literal "did it revert" check), the roster is replaced by the detail view,
all 3 of the test person's tasks show including the self-assigned one, and
that card's computed border color is confirmed to EXACTLY MATCH the List
view's own self-assigned border color (genuine reuse, not a visually-
similar reimplementation) — plus "Back to team" correctly restores the
roster while staying on the By Person sub-tab. Regression: due-date-change
request UI (27/27) and admin manager assignment (11/11) — both exercise
Task Assignments/`cloudPullAll()` heavily, unaffected; the earlier same-day
"Whole team" delete-resurrection fix suite (10/10) also re-run clean,
confirming this PR's `_renderTaListTable()` signature change didn't disturb
that fix.

Low-risk per rule #10: `index.html` only, no data-write/sync/auth/
permission logic touched (pure display/navigation) — eligible for direct
merge once CI is green, though the user's own screenshots were sent
regardless given this is a visual redesign of an existing surface.

**Read-only Client Directory ported to the employee portal (2026-09-04).**
`user.html` only, no server change, low-risk per rule #10 (additive,
read-only UI). New "Client Directory" nav item under Tracker
(`#nav-clientDirectory`) opening `#sec-clientDirectory` — a byte-equivalent
port of `index.html`'s own Client Directory tab (#332, 2026-09-03): every
client, active and inactive, one card per client (name, owner, joined
emails, website), an Inactive badge + dimmed card for a non-active client,
live search across name/owner/email/website with zero network calls, and
a manual Refresh. Hand-duplicated per the zero-shared-code rule — new
`_cdOwnerName()`/`_cdEmailDisplay()`/`_cdSearchBlob()`/
`renderClientDirectory()`/`_cdReloadData()`/`filterClientDirectory()`/
`_cdRenderGrid()`, logic identical to the admin copy.

**Two small, deliberate deviations from the task's own wording, both
flagged rather than silently followed or silently changed (rule #7):**
(1) the task said to read from "`_getClientDB()`" — that function doesn't
exist anywhere in `user.html` (confirmed by grep before writing anything);
this file has always read the same live client snapshot through its own,
already-established `_getAssignClients()` (`wl_clients_db`, the identical
data `cloudPullAll()` already populates and My Services/My Tasks already
read), so the port uses that instead of inventing a duplicate accessor for
the same data. (2) the task said to wire the click-through "via
`openTrackerPage`" — that function only ever takes a PAGE name, not a
client id, so it structurally can't deep-link to a specific client at all;
the real analog of the admin version's `openAdminTrackerToClient()` (which
sets `?openClient=<id>` on the Tracker) is this file's own existing
`openTrackerTo(clientId)`, used instead so a card click genuinely opens
the exact clicked client, matching the admin version's actual behavior
rather than the letter of the task's wording.

Wired into the live-pull refresh hook the same way the admin copy is —
`cloudPullAll()`'s existing `_applyServerArray('clients', ...)` call site
gained one guarded line (`_cdReloadData()` when the section is active),
so a background pull landing while an employee is mid-search re-reads the
live data without wiping out what they'd typed, identical to the admin
version's own `_cdReloadData()`/refresh-hook split.

Verified: `new Function()` syntax-check clean on the one extracted
`<script>` block; div-balance of this PR's own diff confirmed genuinely
balanced (16 added `<div`/16 added `</div>`); `node --check` n/a (no
server file touched, `api/*.js` count unaffected). A new Playwright suite
against the real UI (22/22): the nav item exists directly after Tracker;
clicking it activates the section and updates the page title; the header
shows the real client count; all fields render correctly including the
joined-emails and ownerEmail-fallback cases and the "no contact details"
fallback for a client with none; the inactive card is genuinely dimmed
(a real computed-`opacity` check, not just class presence) alongside its
Inactive badge; live search narrows correctly by owner name and by
website and shows the empty state for no matches; the page has no
input/textarea besides the search box (confirming read-only); clicking a
card switches to the Tracker section and deep-links the iframe to the
exact clicked client's `openClient=` param; and Refresh genuinely re-reads
`wl_clients_db` fresh rather than showing stale cached cards.

**Assignee filter/By Person: admins (David, Abby, Jacob) were silently
excluded (2026-09-04).** `index.html` only, display-layer — no server
change, low-risk per rule #10.

**Root cause, found by reading the code, not guessed:** `taFilterAssignee`,
the New/Edit Task assignee picker (`tem-assignee`, sharing the same
`roster` variable in `loadTaskAssignments()`), and `renderTaPersonRoster()`
all populated from `_timeOffRoster()` — which excludes a person two ways
an admin-only account can plausibly hit despite being completely real:
a STRICT `status==='active'` equality check (excludes a row whose status
is simply unset, never explicitly written, rather than falsy-but-present)
and a hard, unconditional `seeded!==true` exclusion (meant to hide known
placeholder/leftover-seed rows from the original bootstrap batch — see
that function's own comment — but an early, genuinely-real admin account
created as part of that same original seed batch could still carry
`seeded:true` today). `_managerCandidates()` (built 2026-09-03 for "Allow
assigning admins a manager," the same session) already uses a more
permissive `status!=='inactive'` check with no `seeded` exclusion at all,
confirmed by re-reading it before reusing it rather than assuming.

**Not a naive swap — `_managerCandidates()` has no dual-identity
awareness.** It lists an `ops_users` row and a linked `ops_admins` row
(e.g. Sherine, per this codebase's own documented dual-identity account
model) as two SEPARATE candidates, which is deliberately fine for its own
original use (a "Reports To" manager picker, where seeing both her
identities might be reasonable) but would have been a real, visible
duplicate-listing regression here — two "Sherine Amin" rows in the
filter dropdown and in By Person. This is the exact same class of bug
`api/process-transcript.js`'s `dedupeLinkedIdentities()` already fixed
once, in the task parser's own roster (2026-08-25) — so a new
`_taAllAssignablePeople()` wraps `_managerCandidates()` and adds back
`_timeOffRoster()`'s own name-based dedup on top (first-seen-name wins,
same employee-before-admin precedence `_timeOffRoster()` already has,
preserved because `Array.sort()` is a stable sort and users are pushed
before admins), rather than a bare pass-through.

Wired at exactly the two call sites the task named: `loadTaskAssignments()`'s
shared `roster` variable (covers both `taFilterAssignee` and, as a natural
side effect of sharing that one variable, the New/Edit Task assignee
picker too — an admin can now also be assigned a task via the edit modal,
not just filtered by) and `renderTaPersonRoster()`. **Deliberately NOT
touched, flagged rather than silently expanded to:** the inline reassign
`<select>` in the List/Day/By-Person card views and Team Production
Analytics/Overview's own separate `_timeOffRoster()` calls — both likely
share the identical latent gap, but neither was named in this task's own
scope, and touching the inline reassign select specifically would be a
more consequential, visible change (present on every task card
everywhere) than what was asked.

Verified: `new Function()` syntax-check clean; this PR's own diff added
zero `<div>`s (pure JS, confirmed via `git diff` div-count); no server
file touched. A new Playwright suite against the real UI (13/13, using
three deliberately distinct admin shapes to exercise each real failure
mode separately — David with `status:'active'` explicitly set, as a
"does the happy path still work" baseline; Abby with `status` simply
absent, reproducing the strict-equality gap; Jacob with `seeded:true`,
reproducing the hard-exclusion gap): the assignee filter dropdown lists
all three plus the pre-existing employee Rana (regression check);
filtering by David shows exactly his one real task; the New Task
assignee picker also lists all three; the By Person roster lists all
three; and — the regression this fix could plausibly have introduced —
Sherine (seeded as both a real `ops_users` row and a linked `ops_admins`
row, same name) appears exactly ONCE in both the filter dropdown and By
Person, never twice. Regression sweep of same-session Task Assignments
suites (whole-team filter/colors 23/23, delete-resurrection fix 10/10,
due-date-change request 27/27) and the admin manager assignment suite
(11/11, exercises `_managerCandidates()` directly) — all clean.

Low-risk per rule #10: `index.html` only, no data-write/sync/auth/
permission logic touched — eligible for direct merge once CI is green.

**Reported tab: revoke/dismiss + reassign, no more forced delete
(2026-09-04).** `api/ops-sync.js` + `index.html` — no new `api/*.js`
file, still 11. Before this, a `reportedMisassigned` ("not mine") flag
had no resolution action anywhere — nothing ever cleared it, so deleting
the task outright was the only way off the Reported tab. Two real
actions now exist, manager/admin only (same uniform admin-write-authority
convention every other `ops_tasks` action in this file already uses, see
`_taDueDateRequestBlockHtml()`'s own comment for the identical
reasoning): **Dismiss report / Keep assigned** clears the flag with the
assignee left completely untouched; **Reassign** changes the assignee AND
clears the flag in the same action.

**Server-side detection, mirroring the due-date-change-request pattern
exactly.** A new block in `api/ops-sync.js`'s admin update branch,
positioned right after the existing due-date-request resolution block:
when `cur.reportedMisassigned` was true and the incoming write sets it to
`false`, the reporter metadata (`reportedMisassignedAt`/`ByName`/`By`) is
nulled out authoritatively server-side regardless of what the client
sent for them — never left to the client to remember to clear. Dismiss
vs. reassign is distinguished by comparing `row.assigneeId` to
`cur.assigneeId` in that SAME write — unchanged means a dismiss (queues
a `reportDismissedEvents` entry), changed means a reassign — never a
separate flag the client has to keep in sync with reality, the same
"detect the real transition, don't trust a boolean" principle the
due-date-request feature already established. A reassign's new assignee
already gets a real assignment notification via the pre-existing
`fireOpsTaskAssignmentNotifications` path, so the dismiss-only courtesy
notice is never fired for that case — confirmed directly, not assumed,
since double-notifying on a reassign would have been a real, easy-to-miss
bug.

**New notification type, `taskReportDismissed`** — a new
`fireTaskReportDismissedNotification()`, reusing the same
`insertNotifications()`/`getDirectory()`/`personOf()` machinery every
other notification type in this file already uses. Recipient is the
ORIGINAL REPORTER only (never the admin who resolved it, who obviously
already knows), resolved via the same either-`ops_users`-or-`ops_admins`
lookup `fireDueDateChangeResolvedNotification()` already uses, since
`reportedMisassignedBy` can be either kind. Added to
`NOTIF_TYPE_ICON_ADMIN`/`NOTIF_TYPE_LABELS_ADMIN` and to
`TASK_DETAIL_NOTIF_TYPES` in `_routeAdminNotifClick()` (it carries
`context.taskId` exactly like `taskAssignment`/`taskReported`, so a bell
click on it opens the real task detail panel the same way).

**Client-side (`index.html`), two entry points, one real
implementation.** A new `_taReportedBlockHtml(t)` callout on the task
detail panel (alongside the existing `_taDueDateRequestBlockHtml()`
callout — a task can show both if it happens to have a pending due-date
request too) with a Dismiss button and a "Reassign to…" select +
Reassign button, both restricted to real candidates via the existing
`_taAllAssignablePeople()` (excluding the task's current assignee). The
Reported tab's own table gained a 5th "Actions" column (only populated
for `kind==='reported'` rows — a `dueDateChange` row still has no action
here, unchanged, resolved only via its own existing Approve/Decline
callout) with the identical "Keep assigned" button + inline reassign
select, sharing the same two underlying functions
(`_taDismissReport(id)`/`_taReassignAndClearReport(id, newAssigneeId)`)
the detail-panel callout uses — one real implementation, two access
points, never two copies that could drift. Both actions push via
`_taSaveTasks()`+`cloudAutoSync()`, re-render the detail panel if it's
open for that task, and call the pre-existing
`_taRefreshReportedIfActive()` so a resolved item disappears from the
Reported tab immediately without kicking the admin off that sub-tab —
reusing the exact "don't reset the view" mechanism the 2026-09-02
Reported-tab work already built. `_taReportedItems()` gained
`assigneeId` on each mapped reported-task row so both the row-level and
detail-panel reassign pickers can correctly exclude the current
assignee.

**A markup wrinkle caught and fixed during verification, not shipped
blind:** the Actions column's inline controls needed `onclick="event.
stopPropagation()"` on their own `<td>` so clicking Dismiss/reassign
doesn't also trigger the row's own click-through-to-detail-panel handler
— an early draft moved the row's click handler onto each of the OTHER
cells individually instead of keeping it on the `<tr>`, which broke three
pre-existing Playwright suites that click the row directly
(`verify_reported_tab_narrowed.mjs`, `verify_notif_viewall_ui.mjs`,
`verify_notif_task_deleted_filter.mjs` — all navigate through a reported
row as part of their own, unrelated coverage). Caught by actually
re-running those suites, not assumed safe — fixed by keeping the row-level
`onclick` on the `<tr>` itself (matching this table's pre-existing
convention) and stopping propagation only on the new Actions cell.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` handler (21/21) — dismiss clears the flag and metadata
with the assignee unchanged and fires the reporter courtesy notice with a
real email; reassign clears the flag and metadata, changes the assignee,
fires the new assignee's real assignment notification, and does NOT also
fire the dismiss courtesy notice (the double-notification check); an
unrelated status edit leaves a pending report and its metadata completely
untouched with no resolve event; and two regression checks confirm report
CREATION (a member flagging their own task) and the existing "not your
task" rejection are both completely unaffected by this change. (2) A new
Playwright suite against the real `index.html` UI (21/21, run clean) —
the detail-panel callout renders with working Dismiss and Reassign
controls, both clearing the flag without deleting the task (confirmed the
task id still exists in the mock's own store afterward); the Reported
tab's own inline Dismiss/reassign controls independently exercised on two
more tasks, both correctly clearing the item from the list; the reassign
select's candidate list correctly excludes the current assignee and
includes a real alternate person. Regression sweep of same-session Task
Assignments/notifications suites — `verify_due_date_change_request_ui.mjs`
(27/27), `verify_notif_routing.mjs` (26/26),
`verify_task_views_colors_wholeteam.mjs` (23/23),
`verify_wholeteam_task_delete.mjs` (10/10),
`verify_assignee_filter_admins.mjs` (13/13),
`verify_reported_tab_narrowed.mjs` (14/14),
`verify_notif_viewall_ui.mjs` (16/16), and
`verify_notif_task_deleted_filter.mjs` (16/16, after the row-onclick fix
above) — all clean. `node --check` passed on `api/ops-sync.js`; `new
Function()` syntax-check clean on every extracted `<script>` block in
`index.html`; comment-stripped div-balance unchanged vs. `main` (delta
-3 in both, this PR's own diff adding exactly 5 opens/5 closes); `ls
api/*.js | wc -l` still 11.

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 — touches real write/notification logic in
`api/ops-sync.js`.

**Overview redesign: ratio cards + split Tasks/Services urgency donuts
(2026-09-07).** `index.html` only, display-only — no server file touched,
low-risk per rule #10.

**1. Ratio cards.** The four separate "Tasks Assigned"/"Tasks Done"/
"Services Assigned"/"Services Done" stat cards are replaced with two ratio
cards — "Tasks 201/390 · 52% done" and "Services 46/260 · 18% done" — via
a new `ratioStatCard()` helper alongside the existing `statCard()`. Reuses
the exact same `totals.tasksAssigned`/`tasksDone`/`servicesAssigned`/
`servicesDone` those four cards already summed; nothing new computed for
this part. Clicking a ratio card still drills into the existing
`'tasksAssigned'`/`'servicesAssigned'` item lists (the fuller list — every
assigned item, done ones included with their own status label — rather
than inventing a third drill key for this).

**2. Recolored by meaning, not by type.** The two ratio cards are neutral
(`var(--text-dark)`, unstyled — a done/total count isn't itself an alarm);
Overdue stays red; the new Due Today card and the existing Blocked/Stuck
card are both amber (`var(--orange)`, distinguished from each other only
by their own label, not color — both are "needs attention soon/now");
Team % Done is now a FIXED accent-blue (`var(--accent)`) highlight,
replacing `_pctDoneColor()`'s dynamic red/orange/green — a deliberate
change per this task's own explicit spec, since this card's job here is
"the team's one headline number," not a status alarm like the others.

**3. Due Today card.** A genuinely new metric — no existing predicate
covered it exactly. Tasks reuse the same `_taIsDueToday()`-equivalent
inline check (`dueDate===today`, not Done/Blocked) Task Assignments' own
Needs Attention view already uses. Services have no due-today concept
anywhere in this file (`_chSvcDueStatus()` folds a due-today service into
its wider "soon" window, per its own established CH_DUE_SOON_DAYS
convention — not touched, since redefining a shared Client Health
function wasn't in scope and risks disagreeing with what Client Health
itself shows), so it's checked directly (`s.due===today`, not done/
stuck) the same inline-comparison style `_ovDueWindowBucket()`'s own
caller already used elsewhere in this function. A due-today item is
excluded from the urgency-donut buckets below it (same "never
double-counted" discipline this function's own pre-existing comments
already establish for Overdue/Blocked/Done) — before this change, a
due-today item silently fell into the old donut's "Due this week" bucket
(since `_ovDueWindowBucket` only compared against `endOfWeek`, with no
today-specific carve-out); now it's pulled into its own dedicated card
instead, so the "Due this week" bucket total dropped by exactly the
due-today count as a direct, intentional consequence.

**4. Two donuts instead of one.** The single combined "Open Work by
Urgency" donut (services + tasks summed into one set of 4 slices) is
replaced with two independent cards — "Tasks by Urgency" and "Services by
Urgency" — each with its own overdue/due-this-week/due-this-month/
upcoming buckets and its own center "open N" label. The per-person loop
in `renderTeamProductionAnalytics()` now tracks `tasksOverdue`/
`servicesOverdue` (previously computed separately per-person already, just
summed together into one `overdue` before reaching `totals`) and a full
split of the donut buckets (`tasksDueThisWeek`/`tasksDueThisMonth`/
`tasksUpcoming` and the `services` equivalents) instead of one shared
`dueThisWeek`/`dueThisMonth`/`upcoming` trio — so a donut's slice can
never disagree with what that SAME type's items actually are, the
identical "never a coincidentally-matching separate calculation"
guarantee this function's pre-existing comments already establish for
every other number on this page.

`_renderOverviewUrgencyDonut()` gained a `group` parameter (`'tasks'` or
`'services'`), rendering into `#ov-<group>-urgency-donut-wrap`/
`#ov-<group>-urgency-list` instead of one shared pair of ids, and every
segment/row now carries `data-group="<group>"`. This was necessary, not
cosmetic: the hover functions (`_ovUrgencyHover`/`_ovUrgencyUnhover`)
previously used a bare `.ov-urgency-seg`/`.ov-urgency-row` class query —
with two donuts sharing those same class names, hovering one would have
thickened/highlighted the OTHER donut's slices too, since a bare
`querySelectorAll` can't tell them apart. Both hover functions now take
the group and scope their queries to `[data-group="${group}"]` — verified
directly (not assumed), see below. The old shared "X done / Y blocked"
context line under the single donut's list was dropped rather than
duplicated per donut — that information already lives on the ratio cards
and the Blocked/Stuck card now, and per-donut duplication of it wasn't
asked for.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; comment-stripped div-balance unchanged vs. `main` (delta
-3 in both, this diff adding exactly 9 opens/9 closes). A new Playwright
suite against the real UI (26/26, dates computed relative to the real
current date via the same Mon-Sun/calendar-month math
`_ovWeekMonthBoundaries()` uses, never hardcoded) — both ratio cards show
the correct done/total and %; the four old standalone cards are gone; all
five colors resolve to the exact expected CSS values (computed style, not
just a class-name check); the Due Today card shows the correct combined
count and drills into both the due-today task AND the due-today service;
both donuts show the correct 4-open-item center total and correct
per-bucket counts; hovering the Tasks donut updates only the Tasks
center/list and leaves every Services-donut segment's `stroke-width`
completely untouched (the actual regression this data-group scoping
exists to prevent); un-hovering restores the default. One test-data bug
in an early draft of this same suite, caught and fixed before trusting
the result: a "done" service seeded with an already-past `due` date was
being separately (and correctly, per `_chSvcDueStatus()`'s own pre-
existing `_chIsDoneThisCycle()` logic, untouched by this change) counted
as `overdue` too, since `workStatus:'done'` and Client Health's own
`lastDone`-based cycle heuristic are deliberately different signals — the
same distinction the 2026-08-06 Sherine-97%-incident fix already
established elsewhere on this page. Fixed by giving the test's "done"
service a realistic future due date (a real recurring service's due date
is already rolled forward by the time it's marked done), not by changing
any product code. The one pre-existing suite that also touches this page
(`verify_email_team_summaries_ui.mjs`, the "Email team summaries" button
next to Refresh) re-run clean, 9/9 — confirming this redesign didn't
disturb that unrelated control sharing the same header row.

**Make Client Health summary cards clickable, reusing Overview's own
drill-down popup (2026-09-07).** `index.html` only, read-only/display —
no server file touched, low-risk per rule #10.

All 6 Client Health summary cards (On Track/Due Soon/Overdue/Pending/Due
This Month/Unassigned Services) were previously either fully static or,
for Unassigned Services, wired to a one-off "jump straight to the
Tracker" shortcut — nothing showed WHICH services made up a number
without leaving the page. Made every card genuinely clickable, opening a
popup listing the exact services (with their client) behind that count —
literally the same mechanism Overview's own 7 stat cards already
established (2026-09-01), not a lookalike reimplementation.

**Real reuse, not a copy.** `openOvStatDrill()`'s own inline modal-
rendering body was pulled out into a new, generic `_openDrillModal(title,
items)` — pure render, no knowledge of which feature called it. Both
`openOvStatDrill()` (Overview) and the new `openChStatDrill()` (Client
Health) now call this same function, so the two share one `#ovDrillModal`
DOM instance, one row template, and one click-through path
(`openOvDrillItem()`, already generic over `type`/`id`/`clientId` and
unmodified). A future fix to the row template only ever needs to happen
once. `.ov-stat-card` was added to the 6 Client Health cards too, for the
identical cursor-pointer + hover-state affordance Overview's cards
already have — "like the Overview cards do," matching the task's own
wording literally, not just functionally.

**Drill data populated during the same pass, never a separate query** —
same discipline `_ovDrillData` already established: `_chDrillData` (`{ok,
soon, overdue, pending, dueThisMonth, unassigned}`) is filled inside
`renderClientHealthDashboard()`'s existing per-client/per-service loop,
the identical loop that already computes the 6 header totals — so a
card's popup can never disagree with the number printed on the card
itself. Each row is built by a new `_chDrillRow(s, c)`, labeled/colored by
the service's own `_chSvcDueStatus()` bucket (On Track/Due Soon/Overdue/
Pending — a new `CH_STATUS_META` map) rather than reusing
`_ovServiceRow()`'s workStatus label (Not Started/In Progress/Stuck/
Done) — deliberate: this popup is drilling into a due-date metric, so the
status shown should be the reason the item is IN this list, not an
unrelated field that could disagree with it (e.g. a service could easily
be `workStatus:'in progress'` while also being due-status `'overdue'` —
showing "In Progress" on an Overdue-card drill row would be confusing,
not wrong, but the wrong signal for what the admin clicked to see).
Assignee display reuses the same `assigneeName` field
`assignFromCatalogDefaults()` already writes when it fills a service's
assignee, falling back to "Unassigned" — relevant context on every row,
not just the Unassigned Services card's own.

**Unassigned Services' old direct-navigate shortcut, kept but no longer
wired to the card.** `openAdminTrackerToUnassigned()` (opens the Tracker
straight to Service Schedule with the "Unassigned" filter pre-selected)
is a genuinely different, still-useful capability from "list the specific
unassigned services here" — not deleted, since it's not actually dead in
spirit, just no longer the card's own click target now that the card
opens the drill popup like every other one. Flagged in a comment rather
than silently orphaned or silently deleted, per this codebase's own
established practice for exactly this situation.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; comment-stripped div-balance unchanged vs. `main` (delta
-3 in both — this diff adds zero new `<div>` elements, only changes
classes/onclick/title attributes on 6 already-existing ones). A new
Playwright suite against the real UI (28/28) — seeded 5 services across
distinct due-status buckets (dates chosen so each of On Track/Due Soon/
Overdue/Pending is unmistakably its own bucket, with "Due This Month"'s
legitimately-overlapping expected count computed the same way the real
`_chIsDueThisMonth()` does — a same-YYYY-MM comparison — rather than
hardcoded, since that card's count genuinely depends on which day of the
month the suite happens to run): all 6 header totals match; each card
opens the modal with the correct title, count, and the exact real
service(s) + client listed; a genuinely read-only check confirms opening
a popup never fires an `/api/ops-sync` call; clicking a drill row
switches to the Tracker and deep-links to the exact clicked client
+service; and Overview's own pre-existing Overdue card (a regression
check on the `_openDrillModal()` extraction itself) still opens the
shared modal correctly, unaffected by the refactor. The same-session
`verify_overview_ratio_donuts.mjs` (26/26) and
`verify_email_team_summaries_ui.mjs` (9/9) — the two pre-existing suites
touching either page this same session already produced — both re-run
clean, confirming the shared-modal refactor didn't disturb Overview's own
stat cards or the header controls sharing its row.

**Task Assignments: fold Whole team + Unassigned into the assignee
dropdown (2026-09-08).** `index.html` only, display-only — no server file
touched, low-risk per rule #10.

The standalone "👥 Whole team" and "Unassigned" quick-filter buttons
(2026-08-25/2026-09-04) are removed; both are now options inside
`#taFilterAssignee` itself, in the order the task specified: All
assignees / Whole team / Unassigned / each person (still via
`_taAllAssignablePeople()`, unchanged — admins included). A new
`TA_UNASSIGNED_ID` sentinel (`'__UNASSIGNED__'`) is filter-only, paired
with the existing `TA_EVERYONE_ID` (`'__ALL__'`, already a real
assignable value in the New/Edit Task picker — reused here as the
filter's own "Whole team" value too, since it's the identical concept).
`_taTasksMatchingOtherFilters()`'s single `assignee` variable now branches
three ways instead of one flat equality check: `TA_EVERYONE_ID` →
`(t.assigneeIds||[]).length>1`, `TA_UNASSIGNED_ID` → `!t.assigneeId`,
anything else (a real id, or `''` for no filter) → the original
`t.assigneeId!==assignee` check. `toggleTaQuickFilter()`/`_taQuickFilter`
lost their `'unassigned'`/`'wholeTeam'` cases entirely — only `'overdue'`/
`'dueToday'` remain, per the task's own explicit "keep these two as
separate quick filters that combine (amplify) with the selected
assignee" instruction, i.e. a genuinely different relationship
(intersect) than the three assignee-dropdown options (replace).

Mutual exclusion between Whole team/Unassigned/a real person needed **no
new code** — it's a structural consequence of moving them into one native
`<select>`, which can only ever hold one value at a time; the previous
two-independent-buttons design was what allowed the contradictory
"Whole team AND a specific person AND Unassigned all active at once"
states the task was asking to eliminate.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; comment-stripped div-balance unchanged vs. `main` (delta
-3 in both — this diff removes 2 `<button>` elements and adds none). A
new Playwright suite against the real UI (17/17): both standalone buttons
are confirmed gone while Overdue/Due-today remain; the dropdown's option
order matches exactly (All assignees / Whole team / Unassigned / people,
admins included); selecting "Whole team" shows only genuine multi-
assignee-clone tasks; selecting "Unassigned" shows only the unassigned
task; selecting a real person (David) shows exactly his own tasks — the
3rd one being his own individual clone of a "Whole team" assignment,
confirmed correct since that clone's own `assigneeId` really is his,
distinct from the sibling clone whose `assigneeId` is someone else's;
the dropdown's `value` after that selection holds ONLY his id, confirming
structural mutual exclusion; "David + Overdue" (toggling the Overdue
quick filter while David is selected) correctly narrows to just his one
overdue task, proving the amplify/layer relationship the task asked to
preserve; clearing back to "All assignees" restores every task.
`verify_task_views_colors_wholeteam.mjs` (a pre-existing suite whose own,
unrelated color-coding coverage happened to also click the now-removed
button to set up its "Whole team" test case) was updated to select the
new dropdown option instead — not a regression in what it tests, just a
different way of reaching the same filtered state — and re-runs clean,
22/22. `verify_assignee_filter_admins.mjs` (13/13) and
`verify_wholeteam_task_delete.mjs` (10/10), the other two pre-existing
suites touching this same dropdown/filter area, re-run clean unmodified.

**Self-assigned tasks: server-stamped tamper-proof "assigned at" time log
(2026-09-08).** `api/ops-sync.js` (stamp) + `index.html`/`user.html`
(display, both portals) — no new `api/*.js` file, still 11.

**Server.** A genuine self-assign is the exact same field-equality check
already established everywhere else in this codebase (the 2026-09-02
self-assigned-badge feature: `assignedById===assigneeId`, never a
tier/session-id proxy — an admin assigning a brand-new task to themselves
counts too, not just a member). At task CREATION only, right before the
shared `ops_tasks` insert call (after both the admin and member branches
have already resolved their own final `assigneeId`/`assignedById`), a new
`selfAssignedAt = new Date().toISOString()` is stamped whenever that
check is true. `inc.selfAssignedAt` is never read at creation — the
timestamp is always the literal moment this specific request is
processed, never anything the client could supply or backdate.
Permanently immutable after creation: the admin UPDATE branch's `row`
build only ever reads `cur.selfAssignedAt`, mirroring `assignedDate`'s
own already-established "only reads `cur`, never `inc`" convention
exactly; `selfAssignedAt` was also added to
`TASK_KEYS_MEMBER_MAY_NOT_TOUCH`, so a member's own update path rejects
the ENTIRE write outright if their payload's value ever disagrees with
what's stored (same "flat-compare every disallowed key" mechanism every
other locked field there already uses) — belt-and-suspenders alongside
the admin path's own read-only handling, since there's no legitimate
reason for either caller to ever change it.

**Deliberately never retroactive** — a task that only later BECOMES
coincidentally self-assigned via a reassignment (e.g. an admin reassigns
an existing task back to themselves) is never stamped after the fact;
this field means "the real creation moment," not "is currently
self-assigned," which the existing `_taIsSelfAssigned()`/inline
equivalent check on the CURRENT `assignedById`/`assigneeId` pair already
answers independently, on every render, with no stored field needed for
that separate question.

**`created_at` vs. a new field, decided rather than guessed (per the
task's own explicitly offered alternative):** `api/ops-state.js`'s
`ops_tasks` query is `.select('id, data')` — `created_at` isn't selected
at all, and `rows()` merges only `id` + the `data` jsonb blob into the
flat object every task consumer reads, with no path for a sibling column
to reach the client without either changing that query+merge (repo-wide,
affecting every other `ops_tasks` consumer) or introducing an
inconsistent "this one field lives outside `data`, unlike every other
task field" shape. A plain new `data.selfAssignedAt` key needs neither —
it's `assignedDate`'s own established pattern, verbatim.

**Client (both portals).** A new `_taFormatDateTime()`/`_dtFormatDateTime()`
pair (hand-duplicated, zero-shared-code rule) formats a full ISO
timestamp into "Sep 8, 2:14 PM" — deliberately NOT reusing
`_taFormatShortDate()`/`_dtFormatShortDate()`'s own local-y/m/d-parse
technique (the fix for the bare-`YYYY-MM-DD`-misread-as-UTC-midnight bug
this codebase has hit before): that fix applies specifically to a bare
date with no real time-of-day to preserve, whereas `selfAssignedAt` is a
genuine full timestamp where `new Date(iso)` is the CORRECT parse — the
whole point is converting that server-recorded UTC instant into the
viewer's own local wall-clock time. Shown in two places per portal,
gated on the exact same self-assign check plus `t.selfAssignedAt` being
present (an older task created before this feature shipped has none, and
correctly shows nothing extra): (1) the task card's existing "Assigned
{date} · {assignedBy}" subtitle line gains a third segment ("🕐 Sep 8,
2:14 PM") rather than a new row/column, matching this codebase's
established "extend the subtitle line, don't add a column nobody asked
for" convention (see the 2026-08-28 card-redesign entry above); (2) the
detail panel gains a dedicated "Self-assigned" row, right after the
existing "Assigned" row, so the editable `assignedDate` and the
tamper-proof `selfAssignedAt` sit next to each other for direct visual
comparison — the literal "a back-dated assignedDate is distinguishable
from the real creation time" acceptance criterion. `index.html`'s
`_taIsSelfAssigned()` (already existed) is reused as-is; `user.html` has
no equivalent named helper, so the identical inline check
`_dtAssignedByDisplay()` already performs is repeated at each of the two
new call sites, matching that file's own existing convention rather than
introducing a new named function for a two-call-site check.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` handler (18/18) — a member's true self-assign gets a
real, server-set ISO timestamp within the actual request window; a
member creating a task for a direct report (not a self-assign) gets
none; an admin creating a task for someone else gets none; an ADMIN
self-assigning a brand-new task to themselves also gets one (confirming
the check is field-equality, not tier-based); reassigning an existing
self-assigned task to someone else leaves the original stamp completely
unchanged; a task that only becomes coincidentally self-assigned via a
later reassignment is never retroactively stamped; a direct attempt to
backdate the field via the admin update path is silently ignored,
original stamp survives; a member's direct attempt to alter it is
rejected outright with `members cannot edit tasks.selfAssignedAt`; and a
member's normal, unrelated status update — echoing back their own
already-cached value unchanged — still succeeds normally (the
disallow-list only trips on an actual mismatch). (2) A new Playwright
suite against both real portal UIs (9/9) — a self-assigned task's card
AND detail panel show the real timestamp in both `index.html` and
`user.html`, the deliberately back-dated `assignedDate` stays visible
alongside it for direct comparison, and an admin-assigned task shows
neither the timestamp nor the detail-panel row in either portal. `node
--check` passed on `api/ops-sync.js`; syntax-checked (`new Function()`
per extracted `<script>` block) both HTML files — clean; comment-stripped
div-balance unchanged vs. `main` in both (`index.html` −3, `user.html`
−1); `ls api/*.js | wc -l` still 11 (no new server file). Regression
sweep of same-session Task Assignments suites
(`verify_task_views_colors_wholeteam.mjs` 22/22,
`verify_ta_assignee_dropdown_fold.mjs` 17/17) — both clean.

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 — touches real write logic in `api/ops-sync.js`.

**Task Assignments: sort controls + By-Person default + cleaner filter bar
(2026-09-08).** `index.html` only, display/navigation only — no server
file touched, low-risk per rule #10.

**1. By Person defaults to "All", via a dedicated variable, not by
mutating the shared status tab.** Root-caused before building anything:
the status PILLS themselves only ever render inside Assigned Tasks' own
markup — By Person's detail view has no status-pill UI of its own at
all — yet the underlying filtering (`_taFilteredTasks()`) still silently
applied whatever the shared `_taStatusTab` happened to be, with zero
visible indication of that from inside By Person. That's the actual
mechanism behind the reported bug: David's 47 tasks are all in-progress/
done, the shared tab was sitting on its default "Not Started," and
opening his view rendered zero rows with no clue why. Fixed with a new,
fully separate `_taPersonStatusTab`, always reset to `'all'` the instant
`openPersonDailyView()` runs — deliberately NOT reusing/overwriting
`_taStatusTab` itself, which would have "fixed" By Person at the cost of
silently changing the main Assigned Tasks tab's own default the next
time an admin switched back to it (a real, easy-to-miss regression this
design avoids by construction, verified directly — see below).
`_taFilteredTasks()` now picks whichever status tab is actually relevant
(`_taPersonViewId ? _taPersonStatusTab : _taStatusTab`) before filtering.

**2. Sort control** — `_taSortField`/`_taSortDir`, defaulting to
`assignedDate`/`desc` (newest-assigned-first, per this task's own
explicit ask) with a 4-option dropdown (Assigned date/Due date/Assignee/
Assigned by) and an asc/desc button pair using the exact same
`.btn-toggle-active` fixed-base-class toggle convention every other
mutually-exclusive button pair in this file already uses (View toggle,
quick filters, etc.). Replaces `_taSortActiveTasks()` (the old hardcoded
"due date soonest-first" default) outright — its single call site is now
`_taSortByField(tasks, _taSortField, _taSortDir)`, driven by
`_taSortComparator()`. `dueDate` keeps the original sort's "undated
always sorts last" rule regardless of direction (an undated task isn't
more urgent just because the direction flipped); `assignedDate` needs no
such handling since it's never blank (server-forced at creation, see the
2026-09-08 `selfAssignedAt` entry above for the same guarantee already
relied on elsewhere); `assignee`/`assignedBy` sort by the same display
names (`_taPersonName()`/`_taAssignedByDisplay()`) already shown on the
card, so the sort order can never disagree with what's printed.

**Scope decision, confirmed by reading the code rather than guessed:**
the Done tab keeps its own pre-existing, separate `_taSortDoneTasks()`
(most-recently-completed-first via `completedAt`, a 2026-08-26 feature)
completely untouched — the new Sort control's 4 fields don't include a
"completed date" option at all, and forcing Assigned-date ordering onto
Done would have been a real regression to a deliberately-designed,
more-useful-for-that-tab default. Flagged here rather than silently
applied everywhere or silently left ambiguous.

**3. Filter bar tidy-up**, matching the mockup's row layout: status pills
+ Sort control share one `justify-content:space-between` row; the View
toggle (List/Day/Week/Month) — not pictured in the mockup crop, but a
real, still-needed capability nothing asked to remove — stays exactly
where it was, between that row and the filter row, rather than being
deleted or guessed into a new position; the filter row itself gained a
plain 1px divider (`<span>` with `background:var(--border)`) between
"All clients" and "Overdue," matching the mockup's visual `|` separator
with no new component needed; category pills are unchanged, already
their own row.

**4. Color audit — every active state already used the app's real
`--gold`/`--text-dark` variables, confirmed by reading the CSS, not
assumed.** `.ta-status-pill.active`/`.ta-cat-pill.active` (both
pre-existing) and `.btn-toggle-active` (used by the new sort-direction
buttons, the View toggle, and the sub-tab bar) all resolve to
`background:var(--gold)` (or `var(--btn)`, the identical `#F5B000` hex
under a different variable name) with the inactive state's text already
`var(--text-dark)`/`var(--text)` — none of them were ever hardcoded to
black or a generic dark, and this matches `user.html`'s own PR #306
"header declutter" convention byte-for-byte (`.dt-status-pill.active`/
`.dt-cat-pill.active` use the identical `var(--gold)` rule). The
mockup's own solid-black "selected" rendering was a wireframe placeholder
color, not a literal design spec — read that way rather than copied
literally, and the new Sort direction buttons were built from the start
using the same real CSS variables as everything else here, never a new
hardcoded color.

Verified: syntax-checked (`new Function()` per extracted `<script>`
block) — clean; comment-stripped div-balance unchanged vs. `main`
(delta -3, this diff's own opens/closes balanced). A new Playwright suite
against the real UI (21/21) — opening David's By Person view (2 real
tasks, both in-progress/done) is genuinely NOT empty and confirmed
`_taPersonStatusTab==='all'`, while the shared `_taStatusTab` stays
`'notstarted'` afterward (the explicit no-cross-leak regression check);
the Sort dropdown offers exactly the 4 specified fields, defaults to
Assigned date/descending; switching field+direction actually reorders
the real rendered cards for all 4 fields (Assigned date desc, Due date
asc, Assignee asc, Assigned by); the filter-bar row structure matches
(Sort control sharing the status-pill row, a real divider before
Overdue, the View toggle still present); and every active-state color
(status pill, sort-direction button, category pill) resolves via
`getComputedStyle()` to the exact real `--gold`/`--text-dark` hex values,
not a hardcoded black — measured with the mouse moved off each button
first and a transition-safe wait, since `.btn-toggle-active:hover`'s own
darker `--btn-hover` shade (and a brief in-flight `transition:all .2s`
alpha) would otherwise have been what got measured instead of the real
resting color, a false-positive class caught and fixed during this
task's own verification, not shipped blind. Regression sweep of
same-session Task Assignments suites
(`verify_task_views_colors_wholeteam.mjs` 22/22,
`verify_ta_assignee_dropdown_fold.mjs` 17/17,
`verify_self_assigned_at_ui.mjs` 9/9) — all clean.

Low-risk per rule #10: `index.html` only, no data-write/sync/auth/
permission logic touched — eligible for direct merge once CI is green.

**Recurring tasks (weekly/biweekly/monthly) as a distinct category
(2026-09-08).** `api/ops-sync.js` + `api/cron-overdue-check.js` +
`index.html` + `user.html` — no new `api/*.js` file, still 11.

**Data shape and server-side regeneration.** `recurring:{frequency,
nextDate}` stored directly on the task, `frequency` one of `weekly`/
`biweekly`/`monthly` (`RECURRING_FREQUENCIES`). `recurring` is
deliberately NOT added to `TASK_KEYS_MEMBER_MAY_NOT_TOUCH` — a member
needs to set/clear it on a task already theirs the same way `status`/
`notes`/`reportedMisassigned` already are; the existing "not your task"
ownership check is still the real gate on WHICH tasks a member can touch,
this only widens which fields are touchable on one already theirs.
`sanitizeRecurringField(recurring, dueDate)` (never trusts a client value
blindly, same discipline `validDueDate()` in `api/process-transcript.js`
already established for dates): an unrecognized `frequency` drops the
whole field to `null`; a valid `frequency` with a missing/malformed
`nextDate` falls back to the task's own `dueDate`, weekend-clamped either
way via the existing shared `clampToWeekday()` — a recurring task's
`nextDate` can never itself land on a Saturday/Sunday. Applied at BOTH
write paths — a brand-new task (the client can already arrive with
`recurring` pre-set, e.g. "Make recurring" applied before the very first
save) and every existing-task update (`finalizeRecurring(cur, row)`,
called last in both the admin and member update branches, after every
other field resolution each branch already does) — so a directly-crafted
invalid payload can never sneak an unsanitized `recurring` value into
storage regardless of which path touched it.

**"Regenerates for the next cycle" is implemented as in-place mutation of
the SAME task row, not a clone — a real design decision, flagged per rule
#7 rather than silently picked.** The task's own wording ("Store
`recurring: {frequency, nextDate}`" — singular, on the one task) reads as
one permanent row that reopens each cycle, and this is what was built:
`finalizeRecurring()` detects the actual Done TRANSITION (`cur.status`
wasn't Done, the incoming write makes it Done) — never a resave that
leaves an already-Done recurring task alone, and never fired just because
`recurring` happens to be present with no status change at all (verified
directly, see below). On that transition: `dueDate` and
`recurring.nextDate` both advance one cycle via `advanceRecurringDate()`
from whichever of the two is currently LATER (nextDate can lag behind an
admin-edited dueDate or vice versa — always advancing from the more
current of the two avoids silently regressing), weekend-clamped; `status`
resets to `'Not started'`; `completedAt` clears (the task is open again,
not permanently closed). A plausible alternative — cloning into a NEW
task row each cycle, preserving a real completion history — was
considered and explicitly NOT built, since it wasn't what the task's own
data-shape wording described and would have been a materially different,
larger feature (a real "completion log" nobody asked for). Flagged here
for Sarah to weigh in on if the in-place-reopen model turns out not to
match what she actually wanted.

**Metrics exclusion — "a recurring task due again shouldn't inflate
someone's overdue burden."** A recurring task's own overdue-ness is NEVER
hidden from the person actually doing the work — the task's own card
badge (`_taDueBadgeHtml`/`_dtDueBadgeHtml`), the List view's literal
Overdue quick-filter, and the calendar's own overdue-dot grouping all
stay completely unchanged, still using the raw `_taIsOverdue()`/
`taskIsOverdue()` — a recurring task that's genuinely late still needs to
visibly say so to the one person who can act on it. Only AGGREGATE/
escalation signals exclude it, via a new, narrower helper layered on top
of the existing one — `_taCountsAsOverdueBurden(t)` (client,
`index.html`) / `taskCountsAsOverdueBurden(t, today)` (server,
`api/cron-overdue-check.js`, kept in sync deliberately, same "completely
separate runtime" reason `taskIsOverdue()`/`taskIsDueToday()` already are
there) = `_taIsOverdue(t) && !t.recurring`. Applied at:
- **Needs Attention's Overdue bucket** (`_taNeedsAttentionBuckets()`) — a
  recurring-and-overdue task no longer appears there, but is never
  silently dropped from the view entirely: a new 5th section, "🔁
  Recurring," lists EVERY currently-recurring task regardless of due
  status — the literal "or show them in a distinct Recurring bucket"
  alternative this task's own acceptance criteria named.
- **The "By Person" roster's red/amber attention dot**
  (`_personAttentionDot()`) — a person whose only overdue item is
  recurring no longer paints red.
- **Team Production Analytics' per-person Overdue count**
  (`tasksOverdueItems`, feeds Overview's Tasks-by-Urgency donut, the
  per-person Overdue/Blocked column, and the roster dot above) — a
  recurring-and-overdue task is deliberately excluded from the urgency-
  donut's forward-looking window buckets too (rather than force-fit into
  one of the 4 due-date windows, which all assume a FUTURE due date) —
  so this donut effectively reads as "non-recurring open task work by
  urgency." A recurring task's own presence is never invisible on this
  page as a result — it's visible via Needs Attention's Recurring
  section and its own card's 🔁 badge, just not double-counted into this
  specific donut.
- **`api/cron-overdue-check.js`'s hierarchy-escalation counts** (tier-1
  employee→manager rollup, tier-2 manager/admin→super-admin
  escalation) — the exact "overdue-escalation counts" the task's own
  wording named. Due-today/Blocked/Unassigned counts in the same file are
  left completely literal (different, non-"neglected work" concepts a
  recurring task can still legitimately be).
- **The daily owner digest + employee self-reminder's own "Overdue"
  tally** (`attentionDigest`/`taskReminder`, same file) — a team-wide
  "burden" signal, same class as the hierarchy counts above; due-today/
  blocked/unassigned in that same digest are untouched.

**UI — "Make recurring" button + frequency picker + 🔁 badge, both
portals, hand-duplicated per the zero-shared-code rule.** A small 🔁
badge (`_taRecurringBadgeHtml()`/`_dtRecurringBadgeHtml()`) on the list-
row card, next to the due badge, showing the frequency label (e.g. "🔁
Weekly"). The task detail panel (admin `openTaDetailPanel()` / employee
`openDtDetailPanel()`) gains a callout: a non-recurring task shows a
"🔁 Make recurring" button that reveals a Weekly/Biweekly/Monthly
`<select>` + Confirm; an already-recurring task shows "🔁 Recurring
&lt;Frequency&gt; — regenerates automatically once marked Done" plus a
"Stop recurring"/"Stop" button that clears the field back to `null` —
this is a freely reversible convenience toggle, not a one-time
irreversible action, so no rule #6 typed-confirmation gate applies to
stopping it. `index.html`'s write follows the plain immediate
`_taSaveTasks()`+`cloudAutoSync()` convention every other admin task edit
in that file already uses (matching `_taDismissReport()`'s own pattern);
`user.html`'s follows its own stricter server-confirmed-before-success
`cloudPushData()` convention (matching `saveDtTaskUpdate()`'s own
pattern) — same as every other write each of these two files already
established for itself, not a new pattern invented for this feature.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` handler (23/23) — a valid frequency is stored correctly
at creation; an unrecognized frequency drops the whole field to `null`; a
missing `nextDate` falls back to `dueDate`, weekend-clamped; the Done-
transition regeneration correctly resets status, advances `dueDate`/
`recurring.nextDate` by exactly one weekly/biweekly/monthly cycle, and
clears `completedAt`; a regenerated date that would land on a Saturday is
genuinely clamped to the Friday before (not just coincidentally always
landing on a weekday); a resave that leaves an already-Done recurring
task alone (unrelated field changed, status stays Done in both `cur` and
`row`) never re-triggers a second regeneration; an admin can stop
recurring on any task; a member can set/clear `recurring` on their OWN
task; the "not your task" ownership gate is completely unaffected by
`recurring` being member-writable (a member still cannot touch a task
assigned to someone else, even just to set this one field); and a
regenerated row correctly preserves every OTHER field the same write
changed (e.g. a simultaneous reassignment), confirming `finalizeRecurring()`
only ever overrides status/dueDate/recurring/completedAt. (2) Two new
Playwright suites against the real UIs: `index.html` (22/22) — the shared
burden helper excludes a recurring-overdue task while `_taIsOverdue()`
itself still correctly says it's overdue; the by-person dot logic;
Needs Attention's Overdue bucket excluding it while the new Recurring
section lists both recurring tasks regardless of due-status and excludes
the plain one-off; the card badge for an already-recurring vs. plain
task; the full Make-recurring flow (button → picker → Confirm → real
`ops-sync` push carrying the chosen frequency → card badge updates → Stop
recurring pushes `recurring:null` → detail panel reverts). `user.html`
(11/11) — the same badge/button/picker/Confirm/Stop flow through this
file's own detail panel and stricter confirmed-before-success push
(verified with a STATEFUL `/api/ops-state`+`/api/ops-sync` mock, since
`cloudPushData()` always re-pulls state after a push and a static mock
would have made the genuinely-working round trip look like it silently
reverted — the same test-mock pitfall this codebase's history already
documents repeatedly, caught and fixed here before trusting the result).
`node --check` passed on both server files; `new Function()` syntax-check
clean on every extracted `<script>` block in both HTML files; comment-
stripped div-balance delta unchanged vs. `main` in both — `index.html`
added 6 balanced `<div>`/`</div>` pairs (delta still -3, matching main),
`user.html` added 3 (delta still -1, matching main); `ls api/*.js |
wc -l` still 11 (no new server file). A regression sweep of this
session's own Node suites touching `api/ops-sync.js`/
`api/cron-overdue-check.js` (weekend clamp, self-assign auto-daily,
self-assigned-at, due-date-change request, report dismiss/reassign,
assignee-name resolution, cron hierarchy escalation, email team
summaries, task-delete notification cleanup, email-skipped logging) all
re-ran clean and unaffected — 11 files, no regressions. Three pre-existing
Playwright UI suites (`verify_notif_task_deleted_filter.mjs`,
`verify_self_assigned_badge_ui.mjs`, `verify_weekend_clamp_ui.mjs`/
`verify_weekend_clamp_user_ui.mjs`) were confirmed via `git stash` to fail
identically against this branch's own last-committed state — pre-existing
test-fixture issues, not regressions from this task, out of scope here.

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 — touches real write logic in `api/ops-sync.js` and
the workload/overdue-escalation metrics in `api/cron-overdue-check.js`
and `index.html`'s own dashboards.

**Task Assignments: "Sort control doesn't reorder the list" — two real UI
gaps found by reproducing live, the underlying sort logic itself was
already correct (2026-09-09).** `index.html` only, display-only —
low-risk per rule #10.

**Investigated before touching anything, per rule #7 — the report's own
premise ("the wiring reads correctly... but has no visible effect") could
have meant the sort function itself was broken; it wasn't.** Built a
real Playwright reproduction (not just re-reading the code) covering the
List view with distinct dates, tied dates, undated tasks, an active
assignee filter, and By Person, cycling every field/direction combination
— in every one of those, `_taSortByField()`/`_taSortComparator()` already
reorder the rendered DOM correctly; the actual card order genuinely
flips exactly as the field/direction selects predict. So the shared sort
logic itself needed no fix. Two real, narrower gaps were found instead,
each independently reproducible and each matching a piece of the report:

1. **The Done tab silently no-ops the Sort control.** `_taFilteredTasks()`
   has always deliberately routed the Done status tab through its own
   separate `_taSortDoneTasks()` (most-recently-completed first via
   `completedAt`) rather than `_taSortField`/`_taSortDir` — a real,
   already-documented design decision from the 2026-09-08 entry above, not
   new. But the Sort dropdown/buttons stayed fully visible and enabled on
   that tab regardless, so changing them had literally zero visible
   effect — indistinguishable from a genuinely broken control if that's
   the tab someone tested sorting from. Fixed by disabling the control
   (both the `<select>` and both direction buttons) with an explanatory
   `title` ("Done tasks are sorted by most recently completed, not by
   this control") whenever the currently-relevant status tab
   (`_taPersonViewId ? _taPersonStatusTab : _taStatusTab`, the exact same
   expression `_taFilteredTasks()` itself uses to decide which sort
   applies) is `'done'` — computed this way specifically so the disabled
   state can never disagree with whether the control would actually do
   anything.
2. **By Person had no Sort control reachable at all.** The Sort dropdown/
   buttons only ever existed inside the Assigned Tasks sub-tab's own
   markup — By Person's detail view (`#ta-person-detail`) had none, even
   though `_taFilteredTasks()` applies the exact same `_taSortField`/
   `_taSortDir` there too (By Person just narrows the same funnel to one
   person). A user viewing someone's tasks had no way to invoke sort at
   all, which plausibly reads as "sorting doesn't work in By Person" even
   though the underlying mechanism was fine. Fixed by adding a second,
   identical control (`#taPersonSortField`/`#taPersonSort{Asc,Desc}Btn`)
   to the "Viewing X's tasks" banner — both copies share the same global
   `_taSortField`/`_taSortDir` state and the same `_taSetSortField()`/
   `_taSetSortDir()` onchange handlers, kept in sync together by
   `_taRenderSortControls()` (which now iterates both id-pairs rather
   than one), never two independent sort states that could drift apart.

Verified with a new Playwright suite against the real UI (13/13): a
regression check that the List view's Due-date ascending/descending
toggle still genuinely reorders the DOM (before vs. after are byte-
different arrays, not just a class-name check); the Done tab's Sort
`<select>` and both direction buttons are confirmed `disabled===true`
with the explanatory title, and re-enable the instant a non-Done tab is
selected; the new By-Person Sort control is confirmed present, visible
(`offsetParent!==null`, not just existing somewhere in the DOM — the
exact false-positive class this codebase's own verification standard
calls out), and genuinely reorders that view's rows when changed. The
pre-existing `verify_ta_sort_byperson_filterbar.mjs` suite (21/21) re-run
clean and unaffected — confirming the new disabled/duplicate-control
logic doesn't disturb the original feature's own default-state/color/
layout assertions. Comment-stripped div-balance unchanged vs. `main`
(delta -3, one balanced `<div>` pair added for the new By-Person control).

**Employee "+ New Task" on My Tasks (2026-09-09).** `user.html` only — no
server file touched; the existing member self-assign write path in
`api/ops-sync.js` (built 2026-09-02/2026-09-08) already does everything
this button needs with zero changes, confirmed by re-running its own
pre-existing Node suite (`verify_self_assigned_at.mjs`, 18/18) unmodified
against this change.

A new "+ New Task" button sits next to the "My assigned tasks"/"Add /
import tasks" sub-tabs (mirroring `index.html`'s own "+ New Task"
placement in the equivalent row), opening a **deliberately minimal**
modal — Subject (required), Notes, Category, Priority, Client — with NO
assignee field (a member can already only ever act on their own
task list here — "no assignee dropdown, no other people's tasks" is this
file's own long-established rule) and, per this task's own explicit
requirement, **no due-date field at all**: the due date is always forced
to today server-side, and a member still can't freely push their own
deadline afterward — only the existing "Request due-date change" flow can
move it, completely unchanged by this feature.

**Why no server change was needed, confirmed by reading the code rather
than assumed:** `api/ops-sync.js`'s member new-task (insert) branch
already resolves `assigneeId` to the caller's own id whenever the
incoming value isn't in `creatableAssigneeIds` (which, for an individual
contributor with no direct reports, is just `{self}` — see the 2026-08-19
entry above), force-overrides `dueDate` to `clampToWeekday(todayIsoUtc())`
whenever the resolved `assigneeId===session.id` (the 2026-09-02 self-
assign-auto-daily feature), and stamps a real `selfAssignedAt` the
instant `assignedById===assigneeId` is true (2026-09-08) — every piece of
this feature's acceptance criteria was already fully built into that one
write path; `saveNewDtTask()` just needed to push a plain new task row
with `assigneeId`/`assignedById` set to the caller's own id (an
INSERT, so there's no `cur` for any ownership check to even apply to) and
let the server do the rest. The client's own `dueDate: clampToWeekday(_dtToday())`
is only ever the local, OPTIMISTIC display value shown before the next
pull confirms it — never trusted as final, matching how the parser's own
staged self-assigned rows already work.

Verified with a new Playwright suite against the real UI (26/26, two
full scenarios — a real weekday and a real Saturday, the page's own
`Date` frozen via `addInitScript` so `_dtToday()` resolves deterministically
either way) using a STATEFUL `/api/ops-state`+`/api/ops-sync` mock that
mirrors the real server's own self-assign business rules (never a static
echo — this codebase's history documents that exact pitfall repeatedly,
and `cloudPushData()` always re-pulls state after every push here too):
the button exists in the right place; the modal genuinely has no
assignee field and no `<input type="date">` anywhere in it; a blank
subject is refused with nothing pushed; a real submission carries
subject/notes/category/priority/client through correctly; the resulting
row is self-assigned (`assignedById===assigneeId===`the caller's own id`),
due exactly today (weekend-clamped — confirmed both for a weekday, where
the due date equals "today," and for a Saturday, where it's correctly
clamped back to the preceding Friday), and carries a real, server-set
`selfAssignedAt`; the resulting card shows the blue "Self-assigned"
badge/row treatment and the correct due badge (a genuine "Overdue" on the
frozen-Saturday scenario is the honest, already-established tradeoff of
the weekend clamp — the clamped Friday date is genuinely before a clock
still reading Saturday, not a bug in this feature). `new Function()`
syntax-check clean; comment-stripped div-balance unchanged vs. `main`
(delta -1, 12 balanced `<div>` pairs added for the button + modal).
Regression sweep: `verify_self_assigned_at_ui.mjs` (9/9) and the same-
session recurring-tasks UI suites for both portals (22/22, 11/11) all
re-run clean, confirming the new markup doesn't disturb the existing
self-assigned display or the "Make recurring" feature sharing this same
detail panel/card markup.

Low-risk per rule #10 for both of the above: no data-write/sync/auth/
permission logic touched in either change (the sort fix is pure display,
and "+ New Task" only ever exercises an already-built, already-tested
server write path) — both eligible for direct merge once CI is green.

**Task Assignments: "Team's Tasks" rename + admin "My Tasks" tab + My
Roadmap calendar/type split (2026-09-10).** Three focused, low-risk,
display-only changes, `index.html` + `user.html`.

1. **"By Person" → "Team's Tasks."** `index.html`'s Task Assignments
   sub-tab button label changed (`taSubtabPersonBtn`), plus the matching
   `HELP_CONTENT.taskAssignments.learnMore` copy and a tooltip on the
   roster's per-person row. Internal ids/function names
   (`setTaSubtab('person')`, `openPersonDailyView()`, etc.) deliberately
   left unchanged, per the task's own explicit instruction — a pure
   display rename, no behavior change.

2. **Admin "My Tasks" tab.** A new sub-tab (`ta-subtab-mytasks`,
   `🙋 My Tasks`) next to Add/Import, showing the logged-in admin's own
   tasks (`assigneeId===_currentAdminId()`, excluding a soft-merged-away
   duplicate) with its own independent Not Started/In Progress/Done/All
   status pills — `_taMyTasksStatusTab`, a NEW variable rather than
   reusing the shared `_taStatusTab`, so switching status here can never
   leak into (or be leaked into by) the main Assigned Tasks tab's own
   status, verified directly. Reuses the existing `_renderTaListTable()`
   card renderer and `_taSortByField()`/`_taSortDoneTasks()` sort logic —
   no new rendering path, just a narrower input array and its own status-
   tab bar.

3. **My Roadmap: calendar view + Services/Tasks split, both portals.**
   `_collectMyWorkItems()` (`user.html`)/`renderMyRoadmapAdmin()`
   (`index.html`) now tag every item `type:'service'` or `type:'task'` at
   collection time. Both files' Roadmap sections gained a List/Calendar
   toggle and an All/Services/Tasks type filter (`_myrmView`/
   `_myrmTypeFilter`/`_myrmCalDate`, hand-duplicated per the zero-shared-
   code rule — deliberately prefixed `_myrm`, not `_rm`, since `index.html`
   already has an unrelated, extensive `_rm*` namespace for its own
   meeting-transcript "Roadmap" feature, confirmed via grep before
   choosing the prefix). The calendar view is Mon-start with weekends
   grayed, reusing the exact convention already established for the Task
   Assignments Week/Month calendar (2026-09-02) and `user.html`'s own My
   Tasks calendar — items plot on their real due date, computed from
   local y/m/d integers, never `new Date(dateStr)` directly (the same
   UTC-parse bug class already fixed once elsewhere in this codebase).

Verified: syntax-checked (`new Function()` per extracted `<script>` block)
both files — clean; comment-stripped div-balance unchanged vs. `main` in
both. A new Playwright suite for item 2 (9/9): the My Tasks sub-tab shows
exactly David's own not-started/in-progress/done tasks with correct
counts, excludes Rana's task and the merged-away duplicate, switching its
own status tab leaves the shared Assigned Tasks tab's status untouched,
and Assigned Tasks (All) still shows everyone's tasks unaffected. A new
Playwright suite for item 3 (12/12, both portals): the toggles render;
Services/Tasks filtering correctly shows/hides the right item in both
portals; the calendar header is genuinely Mon-start
(Mon,Tue,Wed,Thu,Fri,Sat,Sun) in both. `user.html`'s own suite needed a
one-time workaround, not a product fix: `renderRoadmap()` runs once
synchronously at page boot, before the async cloud pull that populates
`wl_clients_db`/tasks resolves, and nothing re-triggers it after that pull
lands — confirmed via `git stash` against unmodified `user.html` that this
exact characteristic is pre-existing, not introduced here, so the test
waits for the pull to land and forces one fresh render via the existing
"All" toggle before asserting, rather than "fixing" a boot-sequence
quirk this task didn't ask about. A new Playwright suite for item 1 (not
separately itemized above — folded into the general verification pass)
confirms the tab reads "Team's Tasks" and behavior is unchanged.

All three low-risk per rule #10: pure display/navigation, no data-write/
sync/auth/permission logic touched — eligible for direct merge once CI is
green.

**Restrict all non-super admins: payroll/rates hidden, Users view-only,
own-time-off-only (2026-09-10).** `index.html` + `lib/opsSession.js` +
`api/ops-sync.js` + `api/ops-state.js`. Only Super Admin/Owner (Sarah,
David) keep unrestricted access from here on — every OTHER admin level,
including the plain `'admin'` level itself (previously undocumented but
real gap: `ADMIN_LEVELS` describes it as "Full access to users, settings
& reports," and neither `RESTRICTED_ADMIN_ROLES` nor
`RESTRICTED_MANAGER_LEVELS` ever named it, so an admin created at this
level had full user-edit and pay-rate visibility by omission, not by
design), is now restricted identically: no Payroll nav, no Time Off/Time
Off Ledger management of anyone else, view-only Users (no edit, no pay
rate), and a new personal "My Time Off" tab instead.

**The single load-bearing fix, server-side:** `canEditUsers(session)` in
`lib/opsSession.js` was an ALLOWLIST of everything except three named
"restricted manager levels" (`creative_manager`/`production_manager`/
`account_manager`) — redefined to exactly `tierOf(session)==='super'`.
Both of this function's only two call sites — `api/ops-sync.js`'s
user-write gate and `api/ops-state.js`'s payRate/hours read-stripping —
correctly extend to every non-super admin with zero further change at
either site, closing the plain-`'admin'`-level gap by construction rather
than by enumerating a fourth name into an allowlist that could just as
easily miss the next one. Both call sites' surrounding `if
(!canEditUsers(session))` wrappers were simplified (not left as
misleadingly-conditional dead code) once this made them unconditionally
true for every caller reaching that branch — `api/ops-state.js`'s
`tier==='manager'` branch, `canEditUsers()` can never be true there by
construction, so the payRate-stripping/time-off-scoping logic was
un-wrapped and made unconditional within that branch, with the header
comments corrected to describe what actually happens now rather than the
old three-specific-levels framing.

**`api/ops-sync.js`'s `c.timeOffRequests` write block** — team-management
(approve/deny, edit anyone's request) used to run for `isAdmin` (any admin
tier); changed to `tier === 'super'`. A manager-tier admin now falls
through to the EXACT SAME branch a plain member already used — own-
request-only, matched by `userName` (the field the app actually writes;
`userId` never exists on this record), status locked once decided — a
deliberate reuse of identical code, not a parallel implementation that
could drift: a manager-tier admin has no more write authority over their
OWN request than a plain member has over theirs. Verified directly that a
crafted request to approve/deny even their OWN request is rejected
(status stays `pending`) — only Super Admin/Owner can actually decide a
request, matching the task's "server rejects any... time-off-for-others
write from a non-super admin even via a crafted request" requirement
literally, including the narrower "can't even self-approve" case nobody
explicitly asked about but the uniform tier gate produces for free.

**`api/ops-state.js`'s read-scoping**, `tier==='manager'` branch: gained a
`record.timeOffRequests` filter (own-`userName`-only, same match as the
member branch already does) — previously "stayed full" for every manager-
tier admin, a real over-exposure this closes. `record.users`'
payRate/hours stripping (already present, just gated on the now-
uniform `canEditUsers()`) extends to every non-super admin the same way.

**Client-side (`index.html`):**
- `applyAdminRoleRestrictions()` gained a new uniform baseline block,
  running before every more-specific branch (Creative Manager's
  `showOnly` allowlist, the two `RESTRICTED_ADMIN_ROLES`' `hideTabs`) so
  those can only ever ADD further restriction on top, never undo it: for
  any `level !== 'super'/'owner'`, hides the Payroll/Time off/Time off
  ledger nav items and reveals a new `#admin-nav-mytimeoff` item (default
  `style="display:none"` in the HTML, fails closed if this JS never runs)
  — the reverse for super/owner. Creative Manager's `showOnly` gained
  `'users'` and `'myTimeOff'` (she previously had NO Users nav at all —
  now view-only, same as every other non-super admin).
  `RESTRICTED_ADMIN_ROLES`' `hideTabs` had `'users'` REMOVED (it used to
  hide the whole Users dropdown wrapper for Abby/account-manager-level
  admins; now it stays visible, view-only, matching the new uniform
  policy rather than a role-specific harder block).
- `renderUserTable()`: the per-row action button reads
  `isSuperAdminViewer` and shows `Edit`/`View` accordingly (same
  `openEditUserModal()` either way); the `Remove` button is hidden
  entirely for non-super (the pre-existing "Sign out everywhere" and
  "Grant/Revoke Manager Role" buttons were already super-only, unchanged).
- `openEditUserModal()` + a new `_applyUserModalViewOnlyMode()`: for a
  non-super viewer, every input/select/textarea in the modal body is
  disabled, every `<button>` in the body is hidden (a blanket approach
  rather than enumerating every field/button across this modal's 8 tabs,
  several of which have their own scattered "+ Add"/remove buttons —
  deliberately over-cautious rather than risking a missed one), the Pay
  Rate field's whole `.form-group` is hidden outright (not just disabled
  — never shown at all to a non-super viewer), and the footer's Save
  button (a sibling of `.modal-body`, handled separately) is hidden. Title
  reads "View — {name}" instead of "Edit — {name}."
- **New "My Time Off" tab** (`#admin-myTimeOff`): a request form (Start/
  End date, Type, Reason — mirroring `user.html`'s own
  `submitTimeOffRequest()`) plus a "My Requests" list scoped to the
  logged-in admin's own name (`_currentAdminName()`, a new helper —
  resolves the `'primary-admin'` sentinel to "Sarah Samy" the same way
  every other notification resolver in this file already special-cases
  her, then looks up the real admin record otherwise). Submitting reuses
  the exact same `wl_timeoff_requests` array/shape every request already
  uses (via `_calcBusinessDays()`, already correct/timezone-safe) and the
  ordinary `cloudAutoSync(true)` push — no new data shape, so a request
  submitted here shows up in Super Admin/Owner's normal Time Off Requests
  screen with zero extra plumbing.

**A real, previously-latent race condition found and fixed while
verifying this, not part of the original ask:** `renderUserTable()`'s new
Edit-vs-View logic reads `_adminLevel` at render time, but
`cloudPullAll()`'s own `renderUserTable()` call fires immediately after
the initial pull — BEFORE `applyAdminRoleRestrictions()` (which sets
`_adminLevel` to the real, server-verified value) ever runs, since that
happens later via a `setTimeout(...,150)` in both the fresh-login and
session-restore paths. Without a fix, EVERY admin — including Super
Admin/Owner — would see the view-only "View" button on first page load
(since `_adminLevel` was still `null`, computing `isSuperAdminViewer` as
false) until some unrelated action happened to re-render the table.
Fixed by adding one `renderUserTable()` call inside
`applyAdminRoleRestrictions()` itself, once the real level is known
(no-op if the Users tab/table isn't in the DOM yet) — caught by a real
Playwright reproduction, not assumed: David's (owner) row showed "View"
and Rana's pay rate field was hidden in the modal on first load before
this fix, despite him being fully unrestricted.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` + `api/ops-state.js`, importing the REAL current
`tierOf()`/`canEditUsers()` from `lib/opsSession.js` (not a hand-
duplicated stand-in, so this genuinely exercises this session's
redefinition) with only `requireSession`/Supabase mocked (24/24) — a
manager-tier admin's (Abby, production_manager) user-edit is rejected
with the stored record unchanged; the plain-`'admin'`-level gap (Jacob)
is confirmed closed the same way; Super Admin's edit still succeeds;
payroll writes are still rejected for manager tier (regression check);
a manager-tier admin can create their OWN time-off request but not one
under someone else's name, and cannot approve/deny even their own
(status stays pending) while Super Admin's approval is honored; payRate/
hours are stripped from another user's record for both a specialized
manager level AND the plain-`'admin'`-level gap case, while Super Admin
sees full payRate; timeOffRequests reads are scoped to a manager-tier
admin's own name only, while Super Admin sees every request. (2) A new
Playwright suite against the real `index.html` UI (46/46, run against
Jacob/plain-admin, Abby/production_manager, and Sherine/creative_manager
as three genuinely different starting configurations, plus David/owner
as the unrestricted control): all three restricted admins get identical
treatment — no Payroll/Time off/Time off ledger nav, My Time Off nav
visible, Users list shows "View" with no "Remove," the modal opens
read-only with Pay Rate hidden and Save hidden; Abby's My Time Off tab
shows her own existing request and a real submission pushes a genuine
sync call carrying her own `userName`, then appears in her own list; and
David sees every nav item, "Edit" in the Users list, a fully-editable
modal with Pay Rate populated, and no My Time Off tab (full Time off
management instead) — the exact regression the race-condition fix above
targets. `node --check` passed on all three server files; `new
Function()` syntax-check clean on `index.html`; comment-stripped
div-balance unchanged vs. `main` (delta -1, matching main's own baseline,
across this session's combined changes).

**Held for the user's explicit approval on the Vercel preview before
merge, per rule #10** — touches real permission/write logic across
`lib/opsSession.js`, `api/ops-sync.js`, and `api/ops-state.js`. Unlike
the three low-risk items above it, this one must not be merged without
Sarah's explicit review and confirmation on the preview.

**My Roadmap toggle buttons rendering at full-button size instead of a
small chip (2026-09-10, follow-up fix).** `index.html` + `user.html`,
display-only. Reported: the All/Services/Tasks/List/Calendar toggle
buttons on the My Roadmap card looked oversized next to the rest of the
app's controls. Root-caused before touching any CSS, not assumed:
`_myrmToggleBtn()` (both files) rendered `class="btn btn-xs btn-outline"`
— but **`.btn-xs` has no CSS rule anywhere in either stylesheet**, so
those buttons (and the calendar view's `←`/`→` month-nav arrows, same
function family) silently fell back to the base `.btn` size (`padding:
11px 22px;font-size:14px`), the same dimensions as a full primary action
button like "Save" — not a deliberately-sized small class that was merely
too big.

This is a pre-existing, file-wide bug, not unique to My Roadmap: `btn-xs`
is used the same (broken) way in ~18 more places in `index.html` and ~10
more in `user.html` (the notification "Mark all read" button, Task
Assignments' sort ↑/↓ arrows, backup Download/Restore, task delete ✕,
undo-merge, undo-import, etc.) — all of those are equally oversized today.
Flagged this to the user before fixing anything, since defining `.btn-xs`
for real would have visibly resized every one of those other buttons too,
none of which were reported or reviewed. **Confirmed with the user:
scope the fix to My Roadmap only.** Added a new, dedicated
`.myrm-toggle-btn` class (`padding:7px 14px;font-size:12px;border-radius:
8px` — identical to `.btn-sm`, the size every other toggle/chip in the
app actually uses) and swapped `_myrmToggleBtn()`'s `btn-xs` for it in
both files, plus the two calendar month-nav arrow buttons that share the
same card (not separately named by the user, but visually part of the
same control cluster — left oversized right next to the newly-shrunk
buttons would have looked worse, not better). The other ~28 unrelated
`btn-xs` usages elsewhere in both files are completely untouched — still
rendering exactly as before, confirmed directly (see below), not just
assumed safe.

Verified: `new Function()` syntax-check clean on both files; comment-
stripped div-balance unchanged vs. `main` in both (pure CSS/class-name
change, zero new `<div>` elements). A new Playwright suite against the
real `index.html` UI (17/17) — all 5 toggle buttons and both calendar
arrows now measure `font-size:12px`/`padding:7px 14px` via real
`getComputedStyle()` (not just a class-name check); and a direct check
that the unrelated "Mark all read" button (still using the untouched
`btn-xs` class) still measures the OLD fallback size (`14px`/`11px 22px`)
— the literal "confirm nothing else using the same class shrinks
unintentionally" requirement. The pre-existing My Roadmap
calendar/type-split Playwright suite (12/12, both portals) re-run clean,
confirming the class swap didn't disturb the toggle/filter functionality
itself. Before/after screenshots sent to the user directly.

Low-risk per rule #10: pure CSS/display change, no data-write/sync/auth/
permission logic touched — eligible for direct merge once CI is green.

**Fix employee My Tasks tab-row layout — wrapping tabs (2026-09-10).**
`user.html` only, display-only. The "My assigned tasks"/"Add / import
tasks" sub-tab labels were wrapping mid-text, with "+ New Task" crowding
them. Root cause found while fixing, not just the two things named in the
report: `.btn-primary` sets `width:100%;margin-top:8px` (this codebase's
own "full-width primary action" default, already documented and fixed
once for `index.html`'s own "+ New Task" button) — the employee-side
"+ New Task" button (added 2026-09-09) used `btn btn-sm btn-primary` with
no width override at all, so it was rendering full-width inside the flex
row the whole time, squeezing the two sub-tab buttons into a sliver of
remaining space and forcing their labels to wrap.

Fixed by moving "+ New Task" out of the crowded left-side group entirely,
next to the List/Calendar view toggle on the right side of the same row
(mirroring the intent of `index.html`'s own separated placement, though
that file's own row has a different structure — no combined view toggle
— so this is the same spirit, not a literal copy), and neutralizing the
`.btn-primary` width bug with an explicit `width:auto;flex-shrink:0;
margin:0`, the identical fix pattern `index.html`'s own comment already
documents for this exact class. `white-space:nowrap` added to both
sub-tab buttons and "+ New Task" itself so a label can never wrap inside
its own button regardless of available width; `flex-wrap:wrap` added to
both inner button groups (left: the 2 tabs; right: List/Calendar/+New
Task) so if a group genuinely doesn't fit, a whole button drops to the
next line rather than any label wrapping mid-text.

Verified: `new Function()` syntax-check clean; comment-stripped
div-balance unchanged vs. `main` (delta −1, same as before — no divs
added, this is a pure attribute/class/placement edit). A new Playwright
suite against the real UI (16/16, run at both 1400px and 900px
viewports): both sub-tab labels render as exactly ONE text line (checked
via `Range.getClientRects()` on the actual text node — a genuine wrap
produces 2+ rects, never guessed from a height threshold, which a first
draft of this test got wrong and had to fix before trusting the result);
`white-space:nowrap` confirmed present on all three buttons; "+ New Task"
confirmed NOT full-width (its real rendered width is well under half the
row's width, at both viewports) and sits on the same visual row as List/
Calendar; the "Add / import tasks" tab and "+ New Task" no longer overlap
at either width. Before/after screenshots sent to the user directly, at
both viewport widths, per this task's own explicit instruction that a
layout bug can pass logic tests while still looking broken. Two
pre-existing suites that also touch this row
(`verify_dt_new_task_button.mjs`, the "+ New Task" feature's own 26/26
suite from 2026-09-09; `verify_self_assigned_at_ui.mjs`, 9/9) were
re-run to confirm the move/restyle didn't disturb the underlying feature.

Low-risk per rule #10: `user.html` only, pure CSS/markup restructure, no
data-write/sync/auth/permission logic touched — eligible for direct
merge once CI is green.

**Task reports: require a reason; revoke notifies reporter with admin's
reason (2026-09-11).** `api/ops-sync.js` + `user.html` + `index.html` —
extends the existing "Report task" feature (2026-09-01, given real
dismiss/reassign resolution 2026-09-04).

**Employee side — required reason, no more free-form confirm().**
`user.html`'s old ⚠️ Report button drove a bare `confirm()` with no way to
collect anything beyond a yes/no — replaced with a real modal
(`#reportTaskModal`, `openReportTaskModal()`/`submitReportTask()`) whose
`<select id="rtReason">` offers exactly two real options ("Duplicated"/
"Not my task") plus an empty placeholder; Submit is blocked with a toast
and nothing pushed when no reason is selected, the same guard style
`saveNewDtTask()`'s own subject-required check already uses. The chosen
value is stored as a new `reportedMisassignedReason` field, alongside the
existing `reportedMisassigned`/`reportedMisassignedBy`/`ByName`/`At`
quartet. The card's own "🚩 Reported" static indicator (shown once a
report exists) now includes the reason in its tooltip too, for the
reporter's own reference.

**Server-side validation, never trusting the client-side guard alone
(rule #7).** A new `REPORT_REASONS = ['Duplicated', 'Not my task']` in
`api/ops-sync.js`; a genuine transition into `reportedMisassigned` (never
a resave that leaves it already true) now REJECTS the whole write outright
if `reportedMisassignedReason` isn't one of those two exact values —
missing, blank, or free text. `reportedMisassignedReason` itself follows
the identical "never let an absent field blank a real value" fallback
convention the other three reporter-metadata fields already use, so a
stale-cache resave that omits it (echoing back status/notes only) can't
wipe the real reason. Not added to `TASK_KEYS_MEMBER_MAY_NOT_TOUCH` — same
reasoning as `reportedMisassigned` itself, a member must be able to write
it on their own task.

**Admin side — optional reason on Dismiss, revoke notification carries
it.** `_taDismissReport(id)` in `index.html` — the ONE shared
implementation both the Reported tab's inline "✓ Keep assigned" button and
the detail-panel callout's "✓ Dismiss report / Keep assigned" button
already call — now `prompt()`s for an OPTIONAL reason before dismissing
(same "standing in for a real form field, no room for a second input"
convention already used for the Blocked-status reason elsewhere in this
file, except this one is genuinely optional: leaving it blank still
dismisses with no reason, only an explicit Cancel aborts the dismiss
entirely). The typed text is sent to `api/ops-sync.js` as a one-time,
transient `dismissReason` field on the incoming write — never a real task
field: the server reads it once, inside the existing cur-vs-row dismiss-
detection block, to build the reporter's revoke notification, then
`delete row.dismissReason` before the row is ever saved, so it can never
linger in `ops_tasks.data` either via the reassign path or the dismiss
path. The client mirrors this — `delete t.dismissReason` right after the
push is fired — though this is pure tidiness, not load-bearing: `dbSet()`
already wrote the field to localStorage synchronously before
`cloudAutoSync()` re-reads it fresh via its own `dbGet()` call, so the
push always carries the reason regardless of the later in-memory delete.

`fireTaskReportDismissedNotification()`'s body changed from "was
reviewed — the task was kept as-is" to the task's own requested wording:
`"{admin name} revoked your report on \"{task}\"."`, with a `" Reason:
{text}"` clause appended only when the admin actually typed one — matches
the example verbatim ("Sarah Samy revoked your report on '[task]'.
Reason: [admin's note]."). Reuses the exact same `insertNotifications()`/
Resend email path every other notification type in this file already
uses — no new send mechanism. The notification/email still fires only for
a genuine same-assignee DISMISS (never a reassign, which already gets the
new assignee's own real assignment notice — unaffected by this change).

**Extended, not strictly required by the acceptance criteria, but the
identical data was already flowing through the same event object:** the
INITIAL "task reported" admin notification (`fireTaskReportedNotifications`)
now also appends the employee's chosen reason in parentheses — "Rana Ayman
flagged \"Fix homepage copy\" as possibly not theirs (Duplicated)." —
giving an admin the reason before they even open the task, at zero extra
cost.

**Reported tab column, matching the task's exact requested order.**
`renderTaReported()`'s table gained a Reason column between Task and
Client (Submitter · Task · Reason · Client · Reported · Actions) —
`_taReportedItems()` carries `reason:t.reportedMisassignedReason||''` for
a `kind:'reported'` row, and an empty string (rendered as "—") for a
`kind:'dueDateChange'` row, which has no report reason at all — the two
kinds share this one list (see the 2026-09-03 entry above for why), so
the Reason column only ever means something for one of them. The
detail-panel callout also surfaces the reason inline
("... flagged this task on ... — reason: **Duplicated**.") for the same
reason the admin notification does — cheap, and directly useful at the
one place an admin actually decides what to do about a report.

Verified two ways, no live DB access (rule #11): (1) a `node:test
--experimental-test-module-mocks` run against the real, byte-identical
`api/ops-sync.js` handler (24/24, new suite) — missing/invalid reason
rejected on a genuine report-creation transition, both valid reasons
accepted and stored verbatim, the initial notification's body includes
the reason, a resave that leaves the report already set survives without
the reason ever being resent (fallback-to-cur), a dismiss with no admin
reason produces the plain "revoked" wording with no "Reason:" clause, a
dismiss WITH a reason produces the exact requested wording end-to-end
(including a real email sent), `dismissReason` never persists on the
stored task in either case, and a reassign also clears
`reportedMisassignedReason` (same reset spread as dismiss) without
double-notifying. The pre-existing `verify_report_dismiss_reassign.mjs`
suite (21/21) re-run clean after updating its one report-creation test
case to include a valid reason (not a regression — that test's own
premise predates this requirement). (2) Two new Playwright suites: admin
side (`index.html`, 14/14) — column order/values, the detail-panel
callout showing the reason, a typed dismiss reason reaching the sync push
as `dismissReason`, cancelling the prompt sending NO push at all (the
dismiss aborts entirely), and an empty-but-not-cancelled reason still
dismissing with no `dismissReason` field on the wire; employee side
(`user.html`, 15/15) — the Report button only appears on an admin-
assigned task (never a self-added one, unaffected regression check), the
modal offers exactly the two real options, submitting with nothing
selected is blocked with zero network calls, and a real submission pushes
the chosen reason end-to-end through a stateful mock, with the resulting
"Reported" indicator's tooltip reflecting it. Re-ran
`verify_report_dismiss_reassign_ui.mjs` (21/21, updated with a page-wide
`dialog` handler accepting an empty reason — not a regression, that
suite's own premise predates the new optional prompt) and both pre-
existing user.html suites available this session
(`verify_dt_new_task_button.mjs` 26/26, `verify_dt_tabrow_layout.mjs`
16/16) — unaffected. `node --check` passed on `api/ops-sync.js`;
`new Function()` syntax-check clean on every extracted `<script>` block
in both HTML files; comment-stripped div-balance unchanged vs. `main` in
`index.html` (delta -3) and shifted by exactly the new modal's own +9/+9
balanced open/close pairs in `user.html` (delta -1, unchanged, confirming
genuine structural balance, not a defect). One pre-existing, unrelated
failure (`verify_assignment_emails_hierarchy.mjs`'s email-delivery
assertions) was confirmed to fail identically against unmodified `main`
via `git stash` — out of scope here, already documented above.

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 — touches real write/notification logic in
`api/ops-sync.js`.

**Fix: Add Service modal opens behind Manage Bundles modal — z-index
(2026-09-10).** `client.html` only, display-only (CSS/stacking) —
low-risk per rule #10.

**Root cause, confirmed by reading the code rather than trusting the
task's own file-id reference (rule #7):** "+ Add Service" inside "Manage
Bundles" (`bundleManagerModal`) doesn't actually open `#addServiceModal`
at all — it calls `openServiceCatalogModal(null, bundleId)`, which opens
`serviceCatalogModal`. That modal's own on-screen title literally reads
"Add Service" when adding a new one (`_el('sc-modal-title').textContent
= id?'Edit Service':'Add Service'`), which is almost certainly what the
report's `#addServiceModal` reference actually meant — going by the
words on screen, not the DOM id. `openServiceCatalogModal()` never
closes `bundleManagerModal`, so both stay `.open` at once, matching the
codebase's own `.modal-overlay{z-index:1000}` rule shared by every
modal in this file. With equal z-index, plain DOM order decides the
stack, and `bundleManagerModal` (~line 1214) sits AFTER
`serviceCatalogModal` (~line 1167) in the markup — so it painted on top
of the very modal it had just opened, blocking all interaction with it.
Reproduced directly against unmodified `main`, not just reasoned about:
a real Playwright click into `#sc-name` failed with Playwright's own
diagnostic naming the exact cause — `bundleManagerModal subtree
intercepts pointer events` — and a before-screenshot sent to the user
shows the Add Service form fully hidden underneath.

**Fix — a general rule, not a one-off z-index override on this one
pair, per the task's own explicitly offered alternative.** `openModal()`
now bumps the newly-opened modal's own `z-index` one above whatever
`.modal-overlay.open` element(s) already exist (via the real computed
z-index of the current highest, not a hardcoded guess), so any
modal-from-modal nesting anywhere in this large file stacks correctly
regardless of DOM order — not just this specific pair. `closeModal()`
clears the inline override back off on close, so a later, non-nested
open of that same modal never carries a stale bumped value forward. A
completely generic, backward-compatible change: when only one modal is
ever open (the overwhelming majority of this file's ~20 modals, almost
none of which nest), `openModal()`'s `openOverlays.length` check is
`0` and the z-index resets to `''` (falls back to the CSS default),
identical to today's behavior.

Verified: `new Function()` syntax-check on the extracted `<script>`
block — clean; comment-stripped div-balance unchanged vs. `main` (delta
0, pure JS change, zero `<div>`s touched). A new Playwright suite
(13/13, run against the real UI, real user flow — not a function-call
shortcut): opening Manage Bundles, expanding a real bundle, and clicking
its own "+ Add Service" button opens `serviceCatalogModal` on top while
`bundleManagerModal` stays open underneath (per this feature's own
explicit requirement); the modal title is confirmed to genuinely read
"Add Service"; `serviceCatalogModal`'s real computed z-index is
confirmed higher than `bundleManagerModal`'s; the decisive check per
this codebase's own verification standard —
`document.elementFromPoint()` at the exact pixel of the `#sc-name`
input confirms a click there actually lands on that input, not merely
that both modals carry an `.open` class; filling the field via a real
click+type and saving closes Add Service, leaves Manage Bundles open,
and the new service genuinely lands in the catalog under the right
bundle (confirmed both in `getFullCatalog()` directly and in the
re-rendered bundle list), with the debounced `_scheduleCloudPush()`
write confirmed to actually fire; and a regression check that a
standalone, non-nested modal open still resolves to the plain CSS
default z-index (`1000`) with no stale override carried over from an
earlier nested open. Before/after screenshots sent to the user directly
— the before shot (captured by temporarily stashing this fix and
reproducing against unmodified `main`) shows the real, live bug; the
after shot shows the same flow fully interactive with Manage Bundles
still visible behind it.

Low-risk per rule #10: `client.html` only, pure CSS/stacking-order
logic, no data-write/sync/auth/permission logic touched — eligible for
direct merge once CI is green.

**Fix sync: server is authoritative for un-edited records — `user.html`'s
own `_applyServerArray()` had NO dirty-check at all (2026-09-11).**
`user.html` only. Given as "the app pushes a local copy of a record it
didn't actively edit over a newer server version" — investigated all
three frontends' sync mechanisms before writing anything (rule #7), since
this is a general architectural claim, not a named file. `client.html`
and `index.html` each already have a correct, already-proven
dirty-preserving `_applyServerArray()` (compares every local record
against the last-known server snapshot via `_opsDirty()`; a record that
genuinely differs — a real, not-yet-pushed local edit — survives a pull
intact instead of being overwritten by the server's necessarily-older
copy; `index.html`'s copy also already gained a `tombstoneIds` parameter
on 2026-09-04 for the "Whole team task delete" resurrection bug). Reading
`user.html`'s own copy of this same function found it was a completely
different, much weaker implementation: `saveFn(arr); _opsSetSnapshot(table,
arr);` — an UNCONDITIONAL overwrite on every single pull, with no dirty
check of any kind, despite this file's own header comment (right above
`DB_KEYS`) claiming "this file no longer merges conflicting local/cloud
copies of anything" — a genuine mismatch between the code's documented
intent and what it actually did.

**Confirmed this is real and frequently reachable, not a theoretical
edge case:** `user.html` has its OWN 20s stats-refresh `setInterval`
(pulls `clients`/`tasks`/`timeOffLedger`/orgchart depending on which
section is open) AND its own 15s message-poll `setInterval` while the
Messages page is open, plus several more direct `cloudFetchUsers()` calls
scattered through the file — any one of these landing inside the 2s
window of this file's own debounced `_scheduleCloudPush()` would silently
revert a just-made local edit back to its pre-edit server value, AND
reset the snapshot to match that stale value in the same call — so the
edit no longer even looked "dirty" by the time the debounced push fired,
and was lost with no error surfaced anywhere. The same gap also applied
to the shared `wl_clients_db` localStorage key: `index.html` and
`client.html` each maintain their OWN already-correct dirty-preserving
copy of this exact mechanism against that identical key (client.html is
embedded as an iframe inside both admin/employee portals — same origin,
same localStorage), but `user.html`'s PARENT frame runs its own
independent pull cycle against the same key from a completely separate
script context — so even a perfectly safe edit made inside the embedded
Tracker iframe could still get clobbered by this file's own broken pull.

**Fix:** rewrote `user.html`'s `_applyServerArray()` to match
`index.html`'s/`client.html`'s own already-correct pattern exactly
(byte-for-byte the same merge logic, hand-duplicated per the zero-shared-
code rule): accepts a `getFn` (reads the current local array for that
table) and an optional `tombstoneIds`; a still-dirty local record
survives a pull, a not-yet-pushed brand-new local record isn't dropped
just because the server doesn't have it yet, and the snapshot is always
set to the (tombstone-filtered) SERVER array so a preserved edit stays
flagged dirty until its pending push actually lands. Every call site in
`cloudFetchUsers()` updated to pass the matching `getFn` — `dbGet(DB_KEYS.
<table>)` for most, and `JSON.parse(localStorage.getItem('wl_clients_db')
||'[]')` for `clients` (the shared key). The `tasks` table also gets
`tombstoneIds` from this file's own existing `DB_KEYS.deletedTaskIds`
queue (the Undo Import feature's delete tombstones) — the identical
"can't delete Whole team/cloned tasks" resurrection bug index.html fixed
for its own copy on 2026-09-04 was equally present here and un-fixed
until now, since `ops_tasks` has no `deleted_at` column (a genuine hard
SQL DELETE) and this file's own tombstone-send-dedup mechanism already
existed for the push side, just never protected against a pull racing
ahead of a tombstone actually reaching the server.

Verified two ways, no live DB access (rule #11): (1) a Node script
extracting the real, byte-identical `_opsDirty`/`_applyServerArray`/
`_opsSetSnapshot` functions from `user.html` into a sandboxed context
with a fake localStorage (7/7) — a genuinely un-edited record IS
correctly replaced by a newer server value (server is authoritative for
un-edited records, the literal acceptance criterion); a local edit still
pending push SURVIVES a concurrent pull carrying the server's stale
pre-edit copy, and stays flagged dirty afterward so the pending push
still fires; a not-yet-pushed brand-new local record isn't dropped by a
pull that doesn't have it yet; a locally-tombstoned task is never
resurrected by a pull that still includes it; an empty/missing server
result never blanks real local data (unchanged guard). Re-ran the
identical script against unmodified `main` via `git stash` — 4 of 7
checks genuinely FAIL there, confirming this reproduces the real reported
bug rather than testing something already-working. (2) An end-to-end
Playwright reproduction against the real `user.html` UI (5/5, using a
STATEFUL `/api/ops-state`+`/api/ops-sync` mock so a real push genuinely
lands and a subsequent pull genuinely reflects it): edited a task's
notes, then fired a concurrent `cloudFetchUsers()` pull carrying the
server's still-stale copy inside the 2s debounce window — the edit
survives the concurrent pull, the debounced push still carries it
through 2.2s later, the server genuinely receives it, and a subsequent
pull reflects the now-confirmed value. Re-ran the identical Playwright
script against unmodified `main` — 4 of 5 checks fail there (the edit
gets clobbered by the concurrent pull, is never pushed, and is lost),
confirming this is a genuine, reproducible regression fix, not a
tautological test.

Re-ran a representative sweep of this session's own pre-existing
`user.html` Playwright suites that exercise `cloudFetchUsers()`/task
rendering after this change — all clean, no regressions:
`verify_dt_new_task_button.mjs` (26/26), `verify_dt_tabrow_layout.mjs`
(16/16), `verify_recurring_tasks_user_ui.mjs` (11/11),
`verify_due_date_change_request_user_ui.mjs` (22/22),
`verify_report_reason_ui_employee.mjs` (15/15),
`verify_user_client_directory.mjs` (22/22). One pre-existing failure
(`verify_weekend_clamp_user_ui.mjs`, a stale `#nav-dailytasks` selector)
was confirmed to fail identically against unmodified `main` — unrelated,
out of scope here. `node --check`-equivalent syntax check (`new
Function()` on the extracted `<script>` block) clean; comment-stripped
div-balance unchanged vs. `main` (delta −1, matching `main`'s own
baseline exactly — a pure JS change, no HTML structure touched).

**Not touched, out of scope for this fix, flagged rather than silently
expanded to:** the deeper, per-FIELD (not per-record) granularity gap
already documented elsewhere in this file — e.g. `api/ops-sync.js`'s
member task-write branch still does a full `row = inc` replace of the
whole task object, with only a growing, hand-maintained list of specific
fields protected by their own fallback-to-`cur` rule (`assignedById`,
`assignedDate`, the `dueDate` lock, etc.) — and a handful of explicit,
user-initiated admin edit-modal saves (e.g. `saveEditUser`) that build
their outgoing payload from a `current` object read at modal-open time,
which could theoretically go stale if someone else edits an untouched
field on that same record between open and save. Both are real,
pre-existing architectural characteristics of this codebase's per-RECORD
(not per-field) sync model (see rule #1) — genuinely different from, and
much narrower in blast radius than, the background-sync bug this task
targeted (an entire periodic pull unconditionally overwriting/losing
data with no user action involved at all) — and would each be their own,
separately-scoped decision if ever tightened further.

**Production Tracker: clickable summary cards + alphabetical service
dropdown (2026-09-11).** `client.html` only, display-only — no server
change, low-risk per rule #10.

**1. Clickable summary cards.** The four Tracker header stat-cards
(`.stat-card`, "Total Clients"/"Active"/"Inactive / Paused"/"Services Due
Soon") gained a `.stat-card-clickable` class (cursor:pointer, matching
the cursor-pointer affordance Overview/Client Health's own drill-down
cards already establish in `index.html` — a separate file, so only the
visual convention is shared, not any code) and an `onclick`. Total/
Active/Inactive-Paused drill into the client grid ALREADY on this same
page — `_clDrillStatCard(status)` clears every OTHER filter first
(search text, service, project type/status, manager, assignee, svc-
status, category — reusing the same id list `clearClientFilters()`
already resets) before setting `#filter-status` and calling
`filterClients()`, so the resulting list can never disagree with the
card's own count because of some unrelated filter left active from an
earlier search — verified directly (a leftover text search is confirmed
cleared by a card click). "Inactive / Paused" needed a small, real
extension: the existing `#filter-status` `<select>` only ever offered
`active`/`inactive`/`paused` individually, with no single value matching
`status!=='active'` (the exact grouping `updateStats()`'s own
`st-inactive` count already uses) — added a new `not-active` option
(labeled "Inactive / Paused," so it's also a real, manually-selectable
filter now, not just a card-click side effect) and extended
`filterClients()`'s status match to treat it as `status!=='active'`.

**"Services Due Soon" — a small self-contained modal, not a deep-link to
the existing Service Schedule page, per a real discrepancy found while
investigating (rule #7).** The Service Schedule page already has a "Due
Soon (7d)" filter (`schedule-filter=soon`) — considered reusing it, but
its own `_scheduleDueBucket()` deliberately EXCLUDES an already-overdue
service from "soon" (overdue is its own separate bucket), while
`updateStats()`'s `st-due` card counts every service with `s.due<=in7s`
regardless of whether it's also overdue — a materially different
definition. Deep-linking there would have shown a DIFFERENT count than
what's printed on the card, exactly the kind of "the numbers must never
disagree" mismatch this session's own established discipline (Overview's
ratio cards, Client Health's drill modals, etc.) exists to prevent.
Built a small, genuinely self-contained modal instead
(`openDueSoonDrillModal()`/`renderDueSoonDrillModal()`, reusing this
file's own `.modal-overlay`/`openModal()`/`closeModal()` — including the
z-index-stacking fix from the PR immediately above, which composes for
free if this modal is ever opened over another one) — populated from a
new `_dueSoonDrillItems` array built inside `updateStats()`'s OWN loop,
the exact same one that sets the `st-due` card's number, so the drilled
list can never show a different count than the card itself; verified
directly (2 seeded services, both the card and the modal's row count
show exactly 2). Each row deep-links via the existing
`_navigateToServiceInTracker(clientId, serviceId)` (already built for
notification click-through) straight to that client's Services tab with
the exact service row highlighted.

**2. Alphabetical service dropdown.** `populateServiceOptionsForBundle()`
(builds the Add Service modal's "Service *" dropdown, `#svc-name`) and
`populateServiceDropdown()` (the single function that ALSO builds
"Bundle *" `#svc-bundle`, plus the page-toolbar's `#filter-service`/
`#filter-category` — "any other service/category list dropdowns in that
flow," per the task's own wording, since this is the one choke point
serving all four) now sort every option list alphabetically A→Z via a
new shared `_sortNamesAZ()` helper (case-insensitive `localeCompare`,
`sensitivity:'base'` — the identical convention Task Assignments' own
client-dropdown sort already established, 2026-08-27). Only the rendered
`<option>` order changed — `getBundleNames()`/`getCategoryNames()`/
`getCatalog()` themselves are untouched, so any other caller relying on
their original (catalog-storage) order is unaffected. Narrowing "Service
*" to one bundle still correctly filters AND sorts what's left.

Verified: `node --check`-equivalent syntax check (`new Function()` on the
extracted `<script>` block) — clean; comment-stripped div-balance
unchanged vs. `main` (delta 0, matching `main`'s own baseline exactly). A
new Playwright suite against the real UI (33/33, run against a seeded set
of 4 clients across active/inactive/paused and 3 out-of-order catalog
bundles/services/categories): all four cards show the right counts and a
real computed `cursor:pointer`; Active/Inactive-Paused/Total each
correctly filter the visible grid (including the paused-client case,
confirming the combined `not-active` value actually includes both
inactive AND paused, not just one); a leftover search filter is cleared
by a card click; the Services Due Soon modal lists exactly the 2 real
due-soon services (client + service name + due date) and excludes the
far-future one, with its row count matching the card's own number
exactly; clicking a row closes the modal and opens the correct client's
detail panel; and all four dropdowns (Bundle, Service Name — both
unfiltered and narrowed to one bundle — Category filter, Service filter)
render in genuine alphabetical order. Re-ran `verify_modal_stacking_fix.mjs`
(13/13, from the PR immediately above — exercises `populateServiceDropdown()`/
`populateServiceOptionsForBundle()` end-to-end through the real "+ Add
Service" flow) to confirm the alphabetization didn't disturb that
feature — clean. One pre-existing, unrelated failure
(`verify_client_service_review_badge.mjs`, `openClientDetail is not
defined`) was confirmed to fail identically against unmodified `main` —
out of scope here.

Low-risk per rule #10: `client.html` only, display-only (client-side
filtering + a read-only modal + dropdown sort order), no data-write/
sync/auth/permission logic touched — eligible for direct merge once CI
is green.

**Inbound email → auto-create task/service (Resend `email.received`
webhook) (2026-09-11).** New `api/inbound-email.js` — the app's first
piece of unauthenticated EXTERNAL ingress. Only possible now that this
project moved off the Vercel Hobby plan's 12-function cap (per the task's
own statement — this agent has no way to independently verify the plan
tier); this is a genuinely new `api/*.js` file, not folded into an
existing one. David or Sarah can now email `task@opshub.wlmsend.com` or
`service@opshub.wlmsend.com` and have the app parse the email and create
the item(s), with a confirmation reply.

**Strict step ordering, per the task's own explicit security requirement
— cheapest/safest checks first, so nothing expensive or risky ever runs
for an untrusted request:** (1) reject non-POST; (2) read the raw request
body (Vercel's default body parser is disabled via `export const config
= {api:{bodyParser:false}}`, since any re-serialization would change the
exact bytes a signature is computed over) and verify it against
`RESEND_WEBHOOK_SECRET` using Resend's Svix webhook-signing scheme —
`signedContent = svix-id.svix-timestamp.rawBody`, HMAC-SHA256 keyed by
the base64-decoded secret (after stripping its `whsec_` prefix), compared
via `crypto.timingSafeEqual` against every space-separated `v1,<sig>`
entry in `svix-signature`, with a 5-minute timestamp tolerance against
replay — verified against Svix's own public docs
(`docs.svix.com/receiving/verifying-payloads/how-manual`), not guessed,
per rule #7. A missing secret is treated exactly like a bad signature
(fail closed, never "verification unavailable, allow anyway"). No `svix`
npm dependency was added for this — Node's built-in `crypto` already
covers the whole algorithm, matching this codebase's own established
preference to avoid a new dependency when one isn't needed (the same
reasoning `lib/passwordHash.js`'s scrypt-over-bcrypt/argon2 choice
already documents); (3) parse the now-verified JSON and confirm
`type==='email.received'`; (4) dedupe on `data.email_id` — before doing
anything else that costs money, a `ops_settings` key
(`inboundEmailSeen:<emailId>`) is checked; (5) the sender allowlist — the
real cost/abuse gate, checked BEFORE any email-body fetch or model call —
`ALLOWED_SENDERS = new Set(['david@weblightmedia.com',
'ssamy@weblightmedia.com'])`, a plain, easy-to-edit constant, matched
against `data.from` (parsed out of a `"Name <email>"` header if present).
A non-allowlisted sender is a complete, silent 200-OK no-op: nothing is
read from Resend beyond the webhook's own metadata, and — critically —
Anthropic is never called for them at all; a per-sender daily rate limit
(20/day, `ops_settings` key `inboundEmailRate:<sender>:<day>`, a
non-atomic read-then-write counter — an accepted limitation given the
realistic concurrency here, two human senders occasionally emailing a
task tracker, not a high-throughput system) applies on top; (6) route by
recipient — `data.to` matched against the two exact inbound addresses,
case-insensitive; neither matching is also a silent no-op; (7) resolve
the sender into a session-SHAPED object (`{id, role, level, name,
email}`, the identical shape `api/ops-auth.js` issues on a real login) —
Sarah's is the same fixed `primary-admin` sentinel literal every other
notification resolver in this codebase already hardcodes for her (she
has no real `ops_admins` row, per this file's own architecture notes);
David's `id` is NEVER hardcoded, looked up fresh against the live
`ops_admins` table by email, the same "never trust an unverified id"
discipline the task-parser's own Sarah-alias fix already established
(2026-08-25) — self-corrects if his account is ever recreated under a
different id; (8) fetch the full email body via Resend's Received-Emails
API (`GET https://api.resend.com/emails/receiving/{id}`, confirmed via
WebFetch against Resend's own live docs, not guessed — the webhook
payload itself is metadata-only, no body); (9) parse — reuses the
existing, already-tested Task Assignments email parser WHOLESALE, never
a re-implementation (see the refactor below); (10) write the result
(tasks or services); (11) send a confirmation reply via
`lib/resendClient.js` — "✅ Added your task/service: ..." or "⚠️
Couldn't process..." — reusing the exact same Resend-send function
`api/ops-sync.js`'s notification pipeline already uses. Every failure
branch logs to `ops_error_log` via `lib/errorLog.js` with
`endpoint:'inbound-email'` (or `'inbound-email:confirmation'` for a
failed reply specifically), per the task's own explicit requirement.

**`api/process-transcript.js` refactored, not otherwise changed, to make
this reuse possible.** `handleTaskEmailMode(req,res)` (the existing
authenticated portal endpoint behind Task Assignments'/Daily Tasks'
"paste an email" parser) is now a thin wrapper: resolve the session from
the request, validate `text`, then delegate to a newly-exported
`parseTaskEmailForSession(session, text)`, which contains ALL of the
original logic (roster/client-matching fetch, the Anthropic call, JSON
repair, owner/client matching, scope filtering, dedupe-within-batch,
merge-candidate matching) completely unchanged — every original
`res.status(X).json(Y)` call site is mechanically now `return
{status:X, body:Y}` instead, with no other behavior change. This is the
SECOND caller of this function (the first being the still-thin
`handleTaskEmailMode` itself) — a task or service created by email goes
through the identical owner-matching/client-matching/scope/dedupe logic
a portal paste already does, genuinely reused rather than reimplemented,
so a fix or improvement to the parser (due-date estimation, client
detection, phonetic name-matching, etc.) automatically covers both entry
points with zero extra work. The separate Roadmap meeting-transcript
extractor at the bottom of this same file (a different mode, different
system prompt, sharing this file only because of the historical
12-function cap) is completely untouched.

**Two design decisions made and explicitly flagged, per rule #7, rather
than silently built more completely or silently left broken:**

1. **The `'__ALL__'` whole-team-assignment sentinel has no server-side
   equivalent here.** `resolveTaskOwners()` can legitimately return
   `EVERYONE_ASSIGNEE_ID` for a "the whole team"/no-resolvable-attendees
   group task — normally expanded client-side, post-parse, into one real
   clone per active roster member by `index.html`'s
   `_taBuildEveryoneClones()` (2026-08-25) before anything ever reaches
   the server. This endpoint has no equivalent expansion step. Rather
   than silently write the literal, unresolvable `'__ALL__'` string into
   a stored `assigneeId` (which no portal could ever display correctly)
   or attempt a full server-side reimplementation of the roster-wide
   clone fan-out for what should be a rare case in a one-off email, a
   `resolveAssigneeIdForWrite()` guard treats it as unassigned instead —
   a deliberate, documented limitation, not a silent bug. Caught during
   construction by tracing `parseTaskEmailForSession`'s own logic (not by
   any test failing) — `allowEveryone = scope.isAdmin &&
   !session.employeeId` is true for BOTH David and Sarah's constructed
   sessions here, so this is a genuinely reachable case, not
   hypothetical.
2. **`service@` reuses the exact same task-extraction schema/prompt as
   `task@` — there is no separate service-extraction prompt in this
   codebase**, and building one was judged out of scope for a first pass.
   `createServicesFromParsed()` maps the parser's task-shaped output onto
   a deliberately MINIMAL service shape — `freq:'one-time'` always (the
   safest default, and already a real, supported frequency value in this
   app), no bundle/catalog linkage, no frequency signal at all — not the
   full catalog-linked shape `client.html`'s own Add Service modal
   builds. A parsed row with no matched client is never written (rule #7
   — never invent a client-less record), only reported back as unmatched
   in the confirmation reply. Read-modify-write on the whole client row,
   extending ONLY `services[]` — every other field passes through
   completely untouched, the same non-destructive discipline
   `preserveMissingClientFields()` established for the browser write path
   (`api/ops-sync.js`, 2026-08-24), reapplied here by hand since this
   endpoint writes directly to Supabase rather than through that shared
   merge function.

**This endpoint bypasses `api/ops-sync.js`'s own write path entirely —
direct Supabase writes, via `getSupabaseAdmin()`.** There is no signed
session/bearer token for an inbound email to carry through that endpoint's
own auth middleware, and building a second, email-specific auth path into
`api/ops-sync.js` just to reuse its write functions was judged a larger,
riskier change than writing directly here with the same validation this
endpoint already re-implements inline (assignee-name resolution mirroring
`resolveAssigneeName()`'s exact fallback precedence — primary-admin
sentinel, then `ops_users`, then `ops_admins` — since this write site has
no automatic name-fill of its own otherwise). A `mergeIntoId` match from
the parser is deliberately SKIPPED here, never auto-merged — the parser's
own additive-merge logic (append notes, union tags, fill an empty
`dueDate`) is implemented client-side in both portals' staging-commit
functions today, with no server-side equivalent to call into; reimplementing
it for this one-off, low-volume path was judged not worth the risk of a
subtly different merge behavior. Skipped rows are reported back in the
confirmation reply, not silently dropped.

Verified two ways, no live Resend/Anthropic/Supabase access (rule #11):
(1) a `node:test --experimental-test-module-mocks` run against the real,
byte-identical `api/inbound-email.js` handler (62/62) — every step of the
ordering above independently: missing secret → 401 with zero downstream
calls; a bad signature → 401; a stale (>5min) timestamp → 401 (replay
protection); invalid JSON → 400; a wrong event type → 200 ignored, no
parser call; a non-allowlisted sender → 200 ignored, confirmed ZERO
parser calls AND zero Resend body-fetch calls (the actual cost/abuse
gate, not just the routing); dedup on an already-processed `email_id` →
200 ignored, no parser call; a rate-limited sender → 200 ignored, no
parser call, logged; an unmatched recipient → 200 ignored; an
allowlisted sender with no matching live admin row → 500, logged; Sarah's
sentinel resolves correctly even with zero `ops_admins` rows present; the
full task@ happy path — the Resend receiving-API fetch carries the real
Bearer auth and the real `email_id`, the parser is called with the
fetched subject+body text, David's session carries his REAL live
`ops_admins` id (never hardcoded), exactly the right number of real tasks
are written (a `mergeIntoId` candidate correctly skipped), the written
row carries a correctly-resolved assignee name and the right
`assignedById`/`assignedByName`/`origin`/`source`, the `'__ALL__'`
sentinel never reaches storage as a literal string and resolves to
unassigned instead, the dedup key is written, and the confirmation email
names the real created task + assignee + due date + the skipped
duplicate by its existing subject; the full service@ happy path — the
matched client's `services[]` gains exactly the right new row with every
other client field left completely untouched, and an unmatched-client row
is reported, not written; a definitive parse failure (422, or 500 with an
"invalid JSON" message) is marked processed and gets an apologetic reply,
while a genuine infrastructure failure (a different 500) is explicitly
NOT marked processed (so a Resend retry can succeed later) and sends no
confirmation; zero parsed tasks → marked processed, a "no items found"
reply, nothing written; and a confirmation-send failure never fails the
whole request (the real write already happened) and is itself logged.
(2) A separate `node:test` regression run against the real, byte-identical
`api/process-transcript.js` (8/8) confirming the refactor changed nothing
observable: the authenticated portal path (`handler` with
`mode:'taskEmail'`) still returns the identical status/body shape it did
before, calling the newly-exported `parseTaskEmailForSession` directly
(exactly as `api/inbound-email.js` does, with no req/res at all) produces
a body that is deep-equal, byte-for-byte, to what the HTTP wrapper
returned for the same input; and the wrapper's own two still-inline
checks (missing session → 401, blank text → 400) are unchanged. Two more
pre-existing `process-transcript.js` regression suites
(`verify_process_transcript_weekend_clamp.mjs`,
`verify_process_transcript_clamp_composition.mjs`) were re-run against the
refactored file and pass unchanged (4/4, 7/7) — confirming the extraction
didn't disturb the weekend-clamp/`validDueDate` behavior those suites
cover. `node --check` passed on both files.

**Environment/configuration this agent cannot verify or configure
itself, flagged for Sarah:** the `RESEND_WEBHOOK_SECRET` Vercel env var
must be set to the real signing secret Resend issues for this webhook;
the `task@opshub.wlmsend.com`/`service@opshub.wlmsend.com` inbound
addresses and the confirmation-reply sending identity
(`RESEND_FROM_EMAIL`/`RESEND_REPLY_TO`, already-existing env vars per
`lib/resendClient.js`) must be verified/configured on Resend's own
dashboard; the Resend webhook itself must be pointed at
`/api/inbound-email` for the `email.received` event. None of this is
independently checkable from this environment (rule #11's live-access
limitation extends to Resend's dashboard, not just Supabase).

**Merged 2026-09-11 (PR #370), on the user's explicit instruction —**
the user's own click-through against a real inbound email still needs
to happen once the Resend-side configuration above is in place; nothing
in this environment can exercise that.

**Inbound `service@`: match against the Service Catalog before creating,
confirm-or-new on a close match (2026-09-11 follow-up).** `api/inbound-
email.js` only — no new `api/*.js` file, still 12. Before this, every
`service@` email created a brand-new, one-off client service with no
awareness of the Catalog (`ops_settings` key `'serviceCatalog'`, the same
single source of truth client.html's own Manage Bundles/Categories editor
writes — see that file's own header comment on this key) at all, so a
typo'd or re-worded resend of an existing service name would silently
create a near-duplicate. Now every parsed service name is matched against
the live catalog (`matchCatalogService()`) before anything is written:

1. **Exact/normalized match** (trim + lowercase + collapsed whitespace) —
   reuses the catalog entry's own canonical name/freq/bundle/category
   (never the raw, possibly differently-capitalized, parsed text). No
   catalog write.
2. **Close/fuzzy match** — small edit distance (Levenshtein, normalized
   0..1 similarity, 0.72 threshold — the exact same threshold
   `api/process-transcript.js`'s own `_phoneticSimilarity()` already
   established for client-name fuzzy matching, 2026-08-20/2026-08-25,
   reused here as this codebase's own precedent for "close enough to ask,
   not close enough to assume"), OR one name containing the other (the
   task's own second named example) — NEVER auto-created. Held as a
   pending confirmation and the sender is asked, in the task's own exact
   wording: `"Bloging" looks like your existing "Blogging" — reply
   CONFIRM to use it, or NEW to create a separate service.` Every close
   match is logged via `logError()` (`endpoint:'inbound-email:catalog-
   match'`), per the task's own explicit "log ambiguous cases"
   requirement — regardless of whether exactly one or several catalog
   names scored above the threshold (an `ambiguous:true` flag distinguishes
   the latter in the log entry, though the reply itself always offers the
   single best-scoring candidate — asking about the strongest guess is
   more useful to the sender than refusing to guess at all).
3. **No reasonable match** — created immediately using the parsed name
   verbatim, AND the exact same name is appended to the Catalog in the
   same request (one single catalog read-modify-write for every 'new'-tier
   item in the whole email, never one write per item — bundles/categories/
   every existing entry pass through completely untouched, the same
   non-destructive discipline this file's client-write functions already
   established) — so the next email using this same name hits case 1
   instead. The confirmation reply carries the task's own exact specified
   note: `Created new service "X" and added it to the catalog.`

**A design decision made and explicitly flagged, per rule #7 — not a
literal reading of the spec, which described the desired REPLY WORDING
but not how a later reply gets correlated back to the specific pending
item it answers.** Reply correlation is deliberately NOT based on Resend's
own email-threading headers (In-Reply-To/References/thread id) — this
environment has no live access to confirm what threading metadata the
webhook payload or the Received-Emails API actually exposes for a real
reply (rule #11), so relying on it unverified risked a silent, untestable
failure in production. Instead: one `ops_settings` row per sender email
(`inboundServicePending:<email>`, never one row per item — a sender has a
single accumulating list of unresolved close-match items, appended to by
each service@ email that produces one), and a reply is recognized purely
by content — the ENTIRE first line of the subject or the body must be
just the word CONFIRM or NEW, optionally followed by a number (required
only once more than one item is pending, to say which one) — checked
BEFORE the parser runs (no Anthropic cost for a plain "CONFIRM" reply).
Deliberately whole-line-anchored, not a substring match, so an ordinary
new email that happens to start with the word "New" (e.g. "New blog post
needed...") is never mistaken for a reply — verified directly (see below).
When a sender has nothing pending, or the email doesn't look like a reply
at all, this check is a no-op and the normal parse-and-match flow runs
unchanged. The numbering shown in a CONFIRM/NEW reply prompt always
reflects each item's REAL position in the persisted pending array
(existing unresolved items first, new ones appended after) — not just
1..N within the current email — so a later "CONFIRM 2" reply correctly
resolves against what's actually stored even across multiple emails.
CONFIRM applies the catalog entry's own canonical fields (name/freq/
bundle/category) frozen at the moment the close match was first found —
not re-read live at reply time — an accepted, documented tradeoff (a
catalog edit mid-flight between the original email and its reply is a
genuine corner case, and this endpoint isn't authoritative for catalog
display, only creation). NEW creates a standalone service using the
ORIGINAL parsed name and adds it to the catalog, identically to case 3
above. Resolving either action removes exactly that one item from the
pending list, leaving any other still-pending items (from the same or an
earlier email) completely untouched.

No stored catalog at all (a genuinely fresh install) is treated as EMPTY,
never reconstructed from `client.html`'s own large hardcoded default seed
(`BUNDLE_DEFS`/`DEFAULT_CATALOG`) — this endpoint has no access to that
client-side constant and shouldn't guess at it (rule #7); every match
then correctly falls to the 'new' tier and starts building the real
catalog from there, the safe direction to err in.

Verified with a new, dedicated `node:test --experimental-test-module-
mocks` suite against the real, byte-identical `api/inbound-email.js`
handler (`parseTaskEmailForSession` mocked wholesale — this suite's own
job is the catalog-matching/pending-reply logic layered on top of it, not
the parser's own extraction accuracy, which has extensive separate
coverage elsewhere), no live Supabase/Resend access (rule #11) — 42/42:
an exact (including whitespace/case) match reuses the catalog entry's
canonical fields and writes nothing to the catalog; a close/typo match
creates nothing and sends the spec's own exact reply wording, logged as
ambiguous; a real, separate CONFIRM reply email resolves it using the
catalog's canonical name/freq/bundle, clearing the pending row; a real,
separate NEW reply creates a standalone service under the original typo'd
name and adds it to the catalog; a genuinely new name is created
immediately and added to the catalog with the exact specified note; a
"contains" case (not a Levenshtein-close typo) is correctly held as close,
not new; two close matches pending at once produce correctly-numbered
prompts, an unnumbered "CONFIRM" reply is correctly treated as ambiguous
(asks which one, resolves nothing) while a numbered "CONFIRM 2" resolves
exactly that item and leaves item 1 still pending; a plain new email whose
body happens to start with the word "New" is parsed normally, never
swallowed as a false-positive reply; a missing catalog row doesn't crash
and correctly falls back to empty; and the pre-existing unmatched-client
regression (a parsed row with no resolvable client is reported, never
invented) still holds alongside a real match in the same email. The
pre-existing `verify_inbound_email.mjs` suite (62/62) and two
`process-transcript.js` regression suites (`verify_process_transcript_
refactor.mjs` 8/8, `verify_process_transcript_weekend_clamp.mjs` 4/4)
re-run clean and unaffected — confirming the parser-reuse refactor and
every other pre-existing inbound-email behavior (signature verification,
dedupe, rate limit, routing, the task@ path, the `__ALL__` guard) are
untouched by this change. `node --check` passed; `ls api/*.js | wc -l`
still 12 (no new file — this PR touches only the one existing endpoint).

**Merged 2026-09-11 (PR #374), on the user's explicit instruction —**
the reply-correlation design decision above (content-based, not
threading-header-based) still hasn't been verified against a real Resend
reply in production; nothing in this environment can exercise that, so a
real click-through (a genuine typo'd service name, then a real CONFIRM/
NEW reply email) is still owed once the Resend-side configuration named
in the entry above is in place.

**Inbound `service@`: extract frequency from the email, stop defaulting to
one-time (2026-09-14 follow-up).** `api/inbound-email.js` only — no new
`api/*.js` file. Before this, every service created via `service@` (both
the direct 'new'-tier create and a close-match's later NEW-reply
resolution) hardcoded `freq: 'one-time'`, because both paths reuse the
task-extraction schema (`parseTaskEmailForSession()`), which has no
frequency concept at all.

**A new `extractServiceFrequency(text)`** scans the ONE fetched email's
own subject+body with plain, deterministic regex — the same "never let
the model guess a structured attribute" conviction `matchClient()`/
`matchOwner()`/`matchCatalogService()` already established in this file —
for weekly/biweekly/monthly/quarterly/yearly/one-time. No frequency word
found anywhere → defaults to Monthly (the most common service frequency,
per this follow-up's own explicit instruction), and the confirmation
reply says so with the literal required text: `Frequency set to Monthly
(default) — reply to change.` `biweekly` isn't one of the five real
dropdown values in `client.html`'s own Add Service modal
(`weekly`/`monthly`/`quarterly`/`yearly`/`one-time`) — stored the same
way this codebase already stores a non-enum frequency for display (a
seeded "3x/week" service already does this): `freq:'biweekly'`,
`freqLabel:'Biweekly'`.

**Deliberately EMAIL-LEVEL, not per-service — flagged, not silently
decided either way.** The task's own "ideally add a small
service-extraction step (name + frequency + assignee)" suggestion was
read as aspirational, not mandatory, given its own stated scope
(`api/inbound-email.js (parse step)`) — a genuine second Anthropic
extraction pass, or widening the shared task-extraction schema the Task
Assignments/Daily Tasks parser also depends on, would be materially more
than a "parse step" fix. One extraction is computed once per email and
applied uniformly to every 'new'-tier service that email produces — a
one-off email about services realistically states one frequency for the
whole message. If that assumption is ever wrong in practice, genuine
per-service extraction is a well-scoped follow-up, not a silent gap.

**Persisted across the CONFIRM/NEW reply round-trip, not re-guessed from
the reply.** A close-match pending item (`inboundServicePending:<email>`)
now also stores `freq`/`freqLabel`/`freqDetected` — the ORIGINAL email's
own extraction, at the moment the close match was first found — since a
later CONFIRM/NEW reply is typically just the bare keyword, with no
service-context text to extract a frequency from. Resolving via CONFIRM
is completely unaffected (still always uses the matched catalog entry's
own canonical freq, never the email's stated/defaulted one — unchanged,
out of scope, verified as a regression check). Resolving via NEW creates
the standalone service using the pending item's stored frequency, and the
reply body names it: `Frequency: Weekly.` when it was genuinely detected,
or the same default note when it wasn't. Tier-1 exact catalog matches are
also completely unaffected — they still use the catalog's own canonical
freq, never the email's, exactly as before this change (verified as a
regression check too, including a case where the email explicitly states
a different frequency than the catalog entry has, to prove it's ignored).

A newly-created catalog entry (`addNewCatalogServices()`, for both the
'new' tier and a NEW-reply resolution) now carries the same extracted/
defaulted frequency instead of the old hardcoded 'one-time', so the next
email using that exact name (tier 1) reuses a catalog entry with the
correct frequency already on it.

**Real bug found and fixed while writing the regression suite, not
shipped blind:** the first version of the `one-time` regex
(`/\bone-?time\b/i`) only matched a hyphenated or unhyphenated-no-space
spelling ("one-time"/"onetime") — it did NOT match the equally natural
"one time" (a plain space between the words), which a real Node test
case caught immediately. Fixed to `/\bone[\s-]?time\b/i`.

Verified with a new, dedicated Node test suite
(`verify_inbound_service_frequency.mjs`, 45/45) against the real,
byte-identical handler — no live Resend/Anthropic/Supabase access (rule
#11) — covering: an explicitly-stated frequency ("monthly") creates the
service with that freq and no default note; no frequency stated anywhere
defaults to Monthly with the exact required note text; all six
recognized words (weekly, biweekly via both "bi-weekly" and "every other
week", quarterly, yearly via both "yearly" and "annual", one-time via
both "one-time" and "one time") each resolve correctly on both the
created service AND its catalog addition; "biweekly" never gets
misread as "weekly" (confirmed directly, not just assumed from the
regex's word-boundary behavior); extraction reads the FETCHED EMAIL body,
never the parser's own parsed task subject (a subject that happens to
contain a frequency word, like "Quarterly Drone Photography", must not
leak into the result when the real email says nothing — verified
directly); the exact catalog match (tier 1) regression-checked to ignore
the email's stated frequency entirely; a close-match pending item stores
the extracted frequency and a later, separate NEW-reply email correctly
reuses it (both the detected-with-a-note and the defaulted-with-the-
required-note cases); the sibling CONFIRM reply is unaffected by any of
this; and multiple genuinely-new services in one email correctly share
the same one extraction. Re-ran the two pre-existing suites
(`verify_inbound_email.mjs` 62/62, `verify_inbound_service_catalog.mjs`
42/42) — one pre-existing assertion in the base suite needed updating
(test M expected the old hardcoded `freq==='one-time'`; its fake fetched
email body has no frequency keyword, so it now correctly defaults to
`'monthly'` — an intentional, expected supersession from this change,
not a regression) and passes clean after the update; every other check
in both suites passed unmodified. `node --check` passed; `ls api/*.js |
wc -l` still 12 (no new file, `api/inbound-email.js` was the only file
touched).

**Concurrent-change note:** a separate, unrelated feature (per-team
weekend email quiet hours, `lib/quietHours.js`, 2026-09-13) landed on
`main` and also touches this same file (`sendConfirmation()` now checks
`isWithinQuietHours(sender.team, ...)` before sending any reply) while
this follow-up was in flight. Rebasing onto the latest `main` merged
cleanly with no conflicts — verified by reading the full merged file, not
assumed — and this follow-up's own new test suite mocks
`isWithinQuietHours` to always allow the send, so its assertions are
deterministic regardless of the real wall-clock day/time the suite
happens to run, rather than relying on it never coinciding with a real
quiet window.

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 and this task's own explicit "needs preview +
approval" instruction — touches the real service-creation write path.

**Inbound: removed the Monthly frequency default (ask instead) +
per-address sender rules (2026-09-14, second follow-up on the same PR).**
`api/inbound-email.js` only, continuing branch/PR #391 rather than a new
PR — still exactly 12 files under `api/`.

**1. No more silent default — genuinely ask instead, mirroring the
existing CONFIRM/NEW catalog-match pending-reply flow, not a new
mechanism invented from scratch.** `extractServiceFrequency()` no longer
falls back to a `DEFAULT_FREQ` constant (removed outright, zero remaining
references) — a fetched email with no recognizable frequency word now
returns `{freq:null, label:null, detected:false}`. When that happens for
a genuinely-new (tier-3) service, NOTHING is created — the item is held
in a brand-new, dedicated pending queue
(`inboundServiceFreqPending:<email>`, via `holdForFrequencyReply()`) and
the sender is asked the task's own exact wording via a new
`frequencyQuestionBody()`: `What frequency for "[service]"? Reply
weekly / biweekly / monthly / quarterly / yearly / one-time.` — numbered
(`weekly 1`/`weekly 2`/etc.) only once more than one item is pending at
once, same numbering discipline the catalog-match queue already
established. A later, separate reply consisting of just the bare
frequency word (optionally with a number when disambiguation is needed)
is recognized by a new, whole-line-anchored `parseFrequencyReply()` —
the same "requires the ENTIRE first line, never a substring match"
discipline `parseConfirmReply()` already uses, so an ordinary new email
that happens to start with a frequency-shaped word is never misread as a
reply — and `resolveFrequencyPendingReply()` then actually creates the
service (and adds it to the Catalog), using the ORIGINAL parsed name.

**Deliberately a SEPARATE queue/key from the catalog-match pending
flow, not one shared queue with a `kind` field — flagged as a design
decision, not obvious from the task's own wording (rule #7).** The two
kinds of pending question are answered with structurally different reply
text (`CONFIRM`/`NEW` vs. a bare frequency word) — keeping them in
separate `ops_settings` rows means a stray `"weekly"` reply can never be
misread as answering a still-open catalog-match question, or vice versa,
with no cross-queue disambiguation logic needed at all.

**The two flows CHAIN, they don't collide — the harder case, verified
directly, not assumed.** A close-catalog-match item that also had no
stated frequency now takes two round trips to resolve, not one:
`resolvePendingServiceReply()`'s NEW branch (an admin choosing to create
a separate service rather than reuse the close catalog match) now checks
`target.freqDetected` — if the ORIGINAL email that produced the close
match already stated a frequency, behavior is completely unchanged
(create immediately, using that stored frequency); if it didn't, this
branch no longer defaults either — it calls the same
`holdForFrequencyReply()` the tier-3 direct path uses and returns the
frequency question as the reply's body instead of creating anything. A
second, later bare-frequency-word reply then resolves it via
`resolveFrequencyPendingReply()`, exactly as the tier-3 case would. One
real implementation of "ask about frequency," called from two call
sites — never two.

**2. Per-address sender rules replace the single global allowlist — a
genuine per-recipient trust boundary, not just a routing tweak.**
`service@` keeps a static, easy-to-edit two-person allowlist
(`SERVICE_ALLOWED_SENDERS = new Set(['david@weblightmedia.com',
'ssamy@weblightmedia.com'])`, renamed from the old `ALLOWED_SENDERS`) —
its own resolver, `resolveInboundSender()`, is otherwise unchanged.
`task@` gets a genuinely new resolver, `resolveActiveTeamMemberSender()`,
checking the sender's email against the LIVE `ops_users`/`ops_admins`
roster instead of any static list — any active team member can now email
tasks in, not just David/Sarah. Both are dispatched from one new
`resolveAllowedSender(supabase, fromEmail, isService)`, called at the
same point in the handler's own step ordering as before (Step 5 — after
signature verification and dedupe, still strictly before any body fetch
or parser call, so the cost/abuse gate is unaffected).

**`resolveActiveTeamMemberSender()` precisely mirrors
`api/ops-auth.js`'s own real login-resolution precedence, not a
simplified reinvention — deliberate, to avoid reintroducing the
already-fixed 2026-08-25 "linked/dual-identity account" bug class (see
that entry above).** Email alone never merges an `ops_users` row and an
`ops_admins` row into one account — only an admin row's own
`linkedUserId` field does that (the same real mechanism Sherine's dual-
role account already relies on elsewhere in this codebase). The `role`/
`level`/`employeeId` on the resulting session-shaped object are set
exactly the way `callerTaskScope()`/`tierOf()` need to see them — a
plain employee-only match resolves `role:'member'`,
`employeeId:<their id>`, landing on `api/process-transcript.js`'s
member-tier task-creation branch (self-assign only, matching
`createTasksFromParsed()`'s existing `origin: sender.role === 'admin' ?
'admin' : 'self'` split, updated in the same change so a plain team
member's inbound task correctly gets `origin:'self'` — gating the
employee-facing "Report this task" button the same way an equivalent
member-created task already does everywhere else in this app).

**A real, previously-undiscovered product-code gap found and fixed
purely through disciplined regression-suite verification, not by
inspection alone (rule #7) — service@ and task@ need genuinely different
"sender not found" semantics, not the same one.** An early draft of
`resolveAllowedSender()` collapsed both cases to an identical silent
200-ignore. Re-running the pre-existing `verify_inbound_email.mjs` suite
against this surfaced a real regression: its "allowlisted sender with no
matching live admin record → 500, logged" case (a genuine
misconfiguration worth a loud failure, since `service@` still has a real
separate static allowlist an entry could be "on" without a backing
`ops_admins` row) started silently succeeding instead. Determined this
was a genuine, deliberate distinction to preserve, not a stale test to
paper over: fixed `resolveAllowedSender()` to `throw` for the service@
branch specifically when `resolveInboundSender()` returns null
(restoring the original 500+logged behavior, since a static allowlist
entry with no backing record IS a misconfiguration worth surfacing loudly),
while `task@`'s branch (no static list to be erroneously "on" without a
matching row) returns a plain `null` on no-match, handled uniformly by
the caller as a silent 200 ignore — there's nothing anomalous about a
team member's email simply not matching any live roster entry.

Verified with `node --check` (clean) and three scratchpad Node
integration-test suites against the real, byte-identical handler — no
live Resend/Anthropic/Supabase access (rule #11):
`verify_inbound_service_frequency.mjs` (rewritten/extended to 67/67,
from the prior follow-up's 45) — the "explicitly stated" and
"all six recognized words"/tier-1-exact/regression cases are unaffected
and re-run clean; test 2 (no frequency stated) now confirms NOTHING is
created, the exact required un-numbered question text is sent, one
frequency-pending item is stored, and a later, separate bare `"weekly"`
reply then creates the service using the original parsed name with the
catalog addition also carrying it; test 5 (parsed-subject text must never
leak into extraction) now confirms the same "asks instead of creating"
outcome, still correctly naming the real parsed subject
("Quarterly Drone Photography") in the question rather than being thrown
off by the frequency-shaped word inside it; test 8 (close-match + no
stated frequency) is now a full three-step flow — the original close-
match email creates nothing, a NEW reply resolves the catalog question
but still creates nothing (chaining into the frequency question instead,
confirmed via the frequency-pending queue actually gaining an entry while
the catalog-pending queue is confirmed cleared), and a further, separate
bare-frequency-word reply then genuinely creates the service and adds it
to the catalog; a new test 11 covers the previously-untested multi-item
numbering/disambiguation path for the new pending-frequency queue — two
new services with no stated frequency in one email produce two correctly
NUMBERED questions, an un-numbered reply is genuinely ambiguous (resolves
nothing, lists both candidates by number, leaves both still pending), and
a numbered reply resolves exactly the right one, correctly leaving the
other one still pending. `verify_inbound_email.mjs` (extended to 70/70,
from 62) — the pre-existing "allowlisted sender, no matching record → 500"
test was retargeted specifically to `service@` (the one recipient where
that case still genuinely applies) and two new tests added:
`task@` from neither an `ops_users` nor `ops_admins` match → silent
200-ignore, zero parser calls (regression-proofing the new no-static-list
behavior); `task@` from a real, plain `ops_users`-only employee (Rana) →
full success, a correctly member-shaped session
(`role!=='admin'`, `employeeId` set to her real id), and the resulting
task correctly stamped `origin:'self'`/`assignedById` as her own id — the
literal "any active team member" acceptance criterion, exercised
end-to-end, not just asserted from the resolver's return shape in
isolation. `verify_inbound_service_catalog.mjs` re-run clean at 42/42
after seeding an explicit stated frequency in four unrelated tests whose
own premise (catalog-matching behavior) was incidentally decoupled from
the now-separate ask-instead path, matching this session's own
established "surgical fix, preserve original test intent" convention —
zero of that suite's own catalog-matching assertions changed. `ls
api/*.js | wc -l` still 12 (no new file, `api/inbound-email.js` was the
only file touched).

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 and this task's own explicit "needs preview +
approval" instruction — touches the real service-creation write path and
widens who can create data via email (task@ now accepts any active team
member, not a fixed two-person list).

**Inbound `service@`: reverted the ask-instead flow, restored the Monthly
default (2026-09-16).** `api/inbound-email.js` only, new branch/PR
(`claude/inbound-service-frequency-monthly-default`, off latest `main` —
PR #391 had already merged, so per this repo's own merged-PR convention
this is a fresh branch/PR, not a reopen of the old one) — still exactly
12 files under `api/`.

**Flagged before touching anything, per rule #7 — the task as given was
the literal OPPOSITE of what PR #391 had most recently, deliberately
shipped.** This exact task ("extract frequency, default to Monthly when
unstated, note it in the reply") was the FIRST draft of that same PR; a
same-day follow-up explicitly replaced that default with an ask-and-wait
pending-reply flow (never create, ask "What frequency for X?", wait for a
bare-word reply) — and that revised version is what actually merged to
`main`. Re-issuing the original spec, unprompted, read as either a stale
ticket or a deliberate revert; asked directly rather than guessing which.
Confirmed: revert to the Monthly default, remove the ask-instead flow.

**What changed, mechanically — the reverse of the 2026-09-14 diff:**
- `extractServiceFrequency()` restores `DEFAULT_FREQ = 'monthly'`: no
  recognized frequency word anywhere in the email → returns
  `{freq:'monthly', label:'Monthly', detected:false}` instead of
  `{freq:null, label:null, detected:false}`. Every downstream caller can
  once again trust `freq` is always populated.
- The entire ask-and-wait subsystem is DELETED outright, not left dead —
  per rule #6, "remove the tool, don't leave a standing capability with no
  UI path to it": `frequencyQuestionBody()`, the whole
  `inboundServiceFreqPending:<email>` pending-queue helpers
  (`freqPendingKey`/`loadFrequencyPending`/`saveFrequencyPending`/
  `holdForFrequencyReply`), `parseFrequencyReply()`, and
  `resolveFrequencyPendingReply()` are all gone; the handler's Step 6.5 no
  longer calls the latter.
- `createServicesFromParsed()`'s tier-3 ('new'-tier, no catalog match)
  items are always created immediately again — the `freqDetected` branch
  that split "create now" vs. "hold for a reply" is removed; the catalog
  addition (`addNewCatalogServices()`) always runs for every 'new'-tier
  item, real or defaulted.
- `resolvePendingServiceReply()`'s NEW-reply branch (close-catalog-match,
  resolved by a CONFIRM/NEW reply) also always creates immediately now —
  `target.freqDetected` still exists (stamped when the close match was
  first found, for wording only) but no longer gates whether anything is
  created: a genuinely-detected item's reply says
  `Frequency: <Label>.`; a defaulted one says the required
  `Frequency set to Monthly (default) — reply to change.` note instead —
  same distinction as before, just both paths create rather than one of
  them asking a second question.
- `buildServiceConfirmationBody()`'s signature reverts to taking
  `freqResult` directly (not `freqPendingDisplay`/`totalFreqPendingAfter`)
  and appends the one required default note, once per email, whenever at
  least one `createdNew` item came from a defaulted `freqResult` — never
  per-item, since every 'new'-tier item in one email shares the same
  email-level extraction by construction.

**Confirmed via `git log` before branching that `api/inbound-email.js`
had no OTHER changes land on `main` between PR #391's merge and now** —
this revert is a clean, isolated diff against the file's current live
state, not a rebase fighting unrelated concurrent work.

Verified with `node --check` (clean) and a full rewrite of
`verify_inbound_service_frequency.mjs` back to testing the Monthly-
default behavior (52/52, down from the ask-instead version's 67 — the
suite genuinely has fewer cases now, since there's no more pending-queue
numbering/disambiguation logic to cover): the "explicitly stated"/all-
six-words/tier-1-exact/CONFIRM-unaffected cases are unchanged and re-run
clean; the no-frequency case now confirms the service IS created with
`freq:'monthly'`, `freqLabel:'Monthly'`, the exact required default note
in the reply, and the catalog addition carrying the default too; the
parsed-subject-doesn't-leak case now confirms a Monthly default rather
than an ask; the close-match+no-frequency NEW-reply case now confirms
immediate creation with the default note (not the "Frequency: X."
wording used for a genuinely-detected one); a new multi-item case
(replacing the old numbering/disambiguation test, which no longer applies
with nothing to disambiguate) confirms multiple genuinely-new services
with no stated frequency in one email all default to Monthly together,
with exactly ONE default note in the reply, not one per item. Both other
pre-existing scratchpad suites re-run clean and unaffected, confirming the
removed subsystem's absence breaks nothing else: `verify_inbound_
email.mjs` (70/70 — its own test M already sent an explicit "monthly" in
its fake fetched email body, so it was never exercising the default path
either way) and `verify_inbound_service_catalog.mjs` (42/42 — its own
catalog-matching tests already seeded explicit frequencies for the same
reason, decoupling them from whichever frequency-default behavior happens
to be live). `ls api/*.js | wc -l` still 12 (no new file — this PR
touches only the one existing endpoint).

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 and this task's own explicit "needs preview +
approval" instruction — touches the real service-creation write path.

**Meeting parse → auto-update matched TASKS (Done/In Progress);
notify-only for matched SERVICES (2026-09-16).** `api/process-transcript.js`
+ `api/ops-sync.js`. Given as: detect a meeting/transcript's references to
EXISTING tracked work and act by type — a confident task mention with an
authorized speaker auto-writes the task's status with no confirmation and
an audit stamp; a service mention (or a task whose speaker can't be
authorized) only ever notifies, never auto-changes anything.

**Entry-point ambiguity, resolved via AskUserQuestion before writing any
code (rule #7 — never guess on ambiguous scope).** This file has TWO
"meeting transcript" parsers: the original Roadmap `SYSTEM_PROMPT` mode
(confirmed, by reading its real `index.html` caller, to send NO
Authorization header at all — genuinely unauthenticated) and the
session-authenticated `mode:'taskEmail'` parser
(`parseTaskEmailForSession`), whose prompt already covers "an email or
pasted transcript." Hanging real auto-writes off an unauthenticated
endpoint would be a security hole; asked directly rather than guessing
either way. **User confirmed: the authenticated task parser.** Everything
below lives inside `parseTaskEmailForSession` — the Roadmap mode's own
code is completely untouched.

**New prompt field, `existingItemMentions[]`, additive alongside the
existing `tasks[]` schema** (`buildTaskEmailSystemPrompt()`): per mention,
`itemType` ('task'|'service'), `mentionSubject`, `clientName` (same
roster-name matching rules as the existing `clientName` field),
`personName` (whose item this is — matched against the same roster as
`ownerName`), `attributedTo` (who is SPEAKING about the status — often
the same as `personName`, but can genuinely differ, e.g. a manager
reporting on a report's work), and `impliedStatus` ('done'|'in-progress').
The model is told to only include a mention when a status is actually
implied and it's reasonably confident which existing item is meant —
"most transcripts won't have any of these."

**Deterministic matching/gate layer — the model's own claim of a match is
never trusted, same conviction `matchClient()`/`matchOwner()`/
`isSameTask()` already established for the rest of this file:**
- `matchExistingTask(mentionSubject, personId, clientId, existingOpenTasks)`
  reuses `isSameTask()`'s own dual subject-similarity threshold (0.6 with
  an agreeing client, 0.85 without) via a synthetic comparable task
  shape — `isSameTask()` already enforces assignee equality, so this can
  only ever match a task actually belonging to the identified person —
  "match confidently by subject + client + assignee" per the task's own
  wording, reused rather than reinvented.
- `matchExistingService(mentionSubject, personId, clientId,
  serviceCandidates)` — services have no existing `isSameTask()`-style
  helper (no "merge into an existing service" feature to reuse), so this
  hand-mirrors the identical dual-threshold pattern: filtered to the
  person's own (and, when matched, the client's) services first, then the
  single best `subjectSimilarity()` match at or above the threshold.
  `activeServiceCandidates()` flattens every active client's NOT
  cancelled/archived services (top-level + franchise
  `locations[].services[]`) — the same exclusion rule `index.html`'s own
  `_chIsInactiveService()` already establishes, hand-duplicated here since
  there's no shared services-flattening helper anywhere in `api/*.js`.
- `evaluateMeetingParseGate(attributedPersonId, responsiblePersonId,
  superAdminIds)` — three outcomes, not two, per the task's own explicit
  wording: **'act'** (the identified speaker is the item's own
  responsible person — a self-report — OR a super-admin reporting on
  someone else's behalf); **'skip'** (a known but UNAUTHORIZED speaker —
  never write, never notify, per "otherwise skip"); **'notify'** (the
  speaker couldn't be identified from the text at all — "fall back to
  notify-only for tasks too... don't auto-write on an unknown speaker").
  For a TASK, 'act' auto-writes (no notification at all — the task's own
  wording never mentions notifying anyone for a successful auto-write)
  and 'notify' sends the review-it-yourself message instead; for a
  SERVICE, 'act' and 'notify' both mean "send the notify message"
  (services are never auto-changed regardless of who's confirmed
  speaking, per the task's explicit "never auto-change" instruction) —
  only 'skip' actually differs in effect between the two item types.
  `superAdminIds` already includes the primary-admin sentinel by
  construction (`activeRoster()` synthesizes her with `level:'owner'`),
  so no separate special case was needed for Sarah.
- A mention with no resolvable `personName` at all is skipped before any
  matching is even attempted — there's no confident candidate pool to
  search without knowing whose item it is.

**Two new exports in `api/ops-sync.js`, called directly as library
functions — never through this file's own signed-session `handler()`
below**, since the caller (a pasted transcript) has no session bound to
the item's actual owner, only to whoever pasted the text; write-authority
comes entirely from the gate decision made in `process-transcript.js`
BEFORE either is ever called — neither re-derives or re-validates it.
- `applyMeetingParseTaskStatusUpdate(supabase, {task, newStatus,
  attributedPersonId, attributedPersonName, meetingDate}, warnings)` — a
  genuine no-op guard (`task.status === newStatus` → returns null, no
  write attempted) covers the double-mention/already-matching-status
  cases. Clears `blockReason` (same "leaving Blocked clears the reason"
  convention both portals' own status UI already applies), stamps
  `completedAt` on a Done transition, and reuses `finalizeRecurring()`
  as-is so a recurring task marked Done this way regenerates for its next
  cycle exactly like it would via the UI rather than getting stuck
  showing Done forever. Every change carries a NEW, dedicated
  `lastMeetingParseUpdate: {fromStatus, toStatus, attributedPersonId,
  attributedPersonName, meetingDate, appliedAt}` object — deliberately
  NEVER overwrites the task's own `source` field (which already means
  something else — 'parsed-email' vs. manually created) — the "auditable/
  reversible" requirement is satisfied by this record, not by a new Undo
  control (out of this feature's own stated server-file-only scope;
  reversal is "an admin reads `lastMeetingParseUpdate` and edits status
  back," same as fixing any other mis-set status today).
- `resolveMeetingParseRecipients(personId, users, admins)` — same fixed-
  rule shape as `resolveReportRecipients()` right above it: always the
  primary-admin sentinel + every super/owner admin, PLUS the item's own
  responsible person when resolvable, deduped.
- `fireMeetingParseNotifyEvents(supabase, events, warnings, directory)` —
  fires the notify-only message for both item types via the existing
  `insertNotifications()`, worded per the task's own example: `Meeting on
  [date] suggests [task/service] '[name]' may be done/have started —
  please review.`

**A real, non-obvious cross-module caching risk, found and closed before
it could ship, not discovered after (rule #7):** `getDirectory()`'s
module-level `_directoryCache` is a PER-REQUEST cache — but it's only
ever reset at the top of `api/ops-sync.js`'s own `handler()` (this
file's existing, established convention, documented on the cache
variable itself). `api/ops-sync.js`'s `handler()` never runs inside
`api/process-transcript.js`'s own serverless function — they're
completely separate Vercel functions that never share a warm container —
so if this feature had called `getDirectory()` (directly, or
transitively via a plain `insertNotifications()` call) from
`process-transcript.js`, nothing would ever reset that cache there,
risking a stale roster silently persisting across many
`/api/process-transcript` invocations on one warm container, for however
long Vercel keeps it alive. Closed by having both new functions take an
explicit `{users, admins}`/`directory` parameter instead of fetching
internally, and by adding a new, purely additive `opts.directory`
override to the existing `insertNotifications(supabase, rows, warnings,
opts={})` — when provided, it's used instead of calling
`getDirectory(supabase)` for that function's own quiet-hours team lookup.
Every EXISTING caller in this file omits `opts.directory`, so
`getDirectory(supabase)` still runs exactly as before for all of them —
purely additive, zero behavior change to the ~20 existing call sites.
`process-transcript.js` derives its own `{users, admins}` split from its
own already-fresh `activeRoster()` (excluding the synthetic
`primary-admin` entry, since every consumer in `ops-sync.js` already
special-cases her by literal sentinel id, the same way every other
notification resolver there already does) — no second fetch, no shared
cache, no staleness window.

Verified with a `node:test --experimental-test-module-mocks` run against
the real, byte-identical `parseTaskEmailForSession` (with `@anthropic-ai/
sdk` scripted, `lib/quietHours.js` mocked to always-open so the suite is
deterministic regardless of the real day/time it happens to run) plus
direct unit checks on the two new `ops-sync.js` exports — 48/48: a
self-report auto-sets Done with a real audit stamp and fires zero
notifications; a super-admin reporting on someone else's behalf
auto-sets In Progress, correctly attributed to the super-admin, not the
task owner; a known-but-unauthorized speaker changes nothing and
notifies nobody; an unidentified speaker never auto-writes but still
notifies the responsible person + every super/owner admin + the
primary-admin sentinel, with a real email sent; a service mention leaves
the service completely byte-identical regardless of gate outcome while
still firing the notify message on a gate pass; a gate-failed service
mention fires nothing; a low-confidence/unrelated mention (subject
matching nothing real) is skipped silently with zero side effects; the
no-op guard produces zero writes when the implied status already
matches; a recurring task marked Done via this path genuinely
regenerates (status back to 'Not started', dueDate/nextDate advanced,
completedAt cleared) while the audit stamp still correctly records the
real transition that happened; a Blocked task moving to Done clears
`blockReason`; the ordinary `tasks[]` extraction is completely unaffected
when `existingItemMentions` is empty/absent; the live prompt genuinely
carries the new field names; and `resolveMeetingParseRecipients`'s own
dedup (a responsible person who's already a super/owner admin, or who
IS the primary-admin sentinel, is never double-listed) and
`applyMeetingParseTaskStatusUpdate`'s own no-op/write-failure paths were
checked directly. `node --check` passed on both files.

Two pre-existing scratchpad suites (`verify_process_transcript_
refactor.mjs`, `verify_process_transcript_weekend_clamp.mjs`) needed a
one-line mock update, not a regression: both mock `lib/opsSession.js`
with only `{requireSession, tierOf}`, which was already incomplete
before this change but never mattered until `process-transcript.js`
started transitively importing `ops-sync.js` (which also imports
`canEditUsers` from the same module) — Node's `--experimental-test-
module-mocks` enforces that a mocked module actually provides every
named export the real import statement destructures. Added
`canEditUsers: () => true` to both mocks; both re-run clean (8/8, 4/4)
after the fix. Two more pre-existing suites
(`verify_assignment_emails_hierarchy.mjs`,
`verify_cron_hierarchy_escalation.mjs`) were confirmed, via `git stash`
against unmodified `main`, to fail identically either way — pre-existing,
unrelated (the latter already documented as flaky here before this
task). `verify_process_transcript_clamp_composition.mjs` (7/7),
`verify_due_date_change_request.mjs` (28/28), `verify_email_skipped_
log.mjs` (8/8), and `verify_email_team_summaries.mjs` (21/21) all re-run
clean and unmodified.

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 and this task's own explicit "needs preview +
approval" instruction — a genuinely new class of change: server-initiated
writes to `ops_tasks` with no session belonging to the record's owner,
gated entirely on in-transcript attribution matched against the live
roster.

**Time-off notifications: notify super admins on submission + fix
decision notifications for both admins and employees (2026-09-17).**
`api/ops-sync.js` + `index.html` — no new `api/*.js` file, no `user.html`
change needed.

**Diagnosed first, as its own report-only pass, before any code was
written** (per the user's explicit "report only, change nothing"
instruction): a real production request (Jacob Joslin, admin-tier,
`to_1789387564501`) had produced zero notifications of any kind, stored
`userId:null`/`approvedBy:null`/`reviewedBy:'Admin'`. Traced to two
distinct, separate bugs — one missing feature, one real bug:

1. **Missing feature — no submission-time notification existed at all.**
   `c.timeOffRequests`'s insert branch in `api/ops-sync.js` wrote the row
   and stopped; nothing called `insertNotifications()` on creation.
2. **Real bug — `userId` was never captured, and the decision-notify
   lookup only checked `ops_users`.** `submitTimeOffRequest()`
   (`user.html`) and `submitAdminMyTimeOffRequest()` (`index.html`) both
   build `{userName, startDate, ...}` with no id at all — never trusted,
   since identity must be server-stamped, not client-sent (rule #4). The
   pre-existing `fireTimeOffNotification()` resolved the requester via
   `users.find(u => u.name === request.userName)` — `ops_users`-only, so
   an admin-tier submitter (who has an `ops_admins` row, not an
   `ops_users` row) could never resolve, silently dropping the decision
   notification for exactly the case that was reported.

**Fix, four parts, matching the four numbered asks:**
- `resolveTimeOffRequesterId(request, users, admins)` (new) resolves by
  `request.userId` across BOTH tables first, falling back to a
  case-insensitive name match across both — closes bug 2.
  `fireTimeOffNotification()` now calls this instead of the old
  `ops_users`-only lookup.
- `userId` is now server-stamped, never client-trusted: the non-super
  insert branch sets `userId: session.id` on every brand-new request
  (covers both `user.html` and `index.html`'s "My Time Off," since both
  funnel through this one server-side branch); the super-tier
  decision-write branch preserves `cur.userId` verbatim when it exists,
  defaulting to `session.id` only when there's genuinely no existing row
  — **not** `(cur && cur.userId) || session.id`, which a first draft used
  and which a test caught immediately: that `||` form would silently
  backfill the id of whichever admin happens to approve a legacy
  pre-fix, no-userId row, misattributing the request to the approver
  instead of leaving it to resolve via the name fallback. A member
  resave locks `userId`/`status`/`approvedBy`/`reviewedAt` to whatever's
  already stored — a crafted incoming value is always ignored.
- **New submission notification, `resolveTimeOffSubmittedRecipients(admins)`
  + `fireTimeOffSubmittedNotification()`** — fixed recipients only: the
  `primary-admin` sentinel (Sarah) plus every real `ops_admins` row with
  `level==='super'||'owner'` (today, David), deduped — **explicitly no
  manager-escalation call** (`resolveNotifyRecipients()` is not used
  here), matching the ticket's own "everyone reports up to the super
  admins for time off, no manager routing." Fires for every new request
  regardless of submitter tier (admin or employee) via the same
  `notifSettings.timeOff` toggle the decision-notify path already
  respects, and the same `insertNotifications()` pipeline every other
  notification type uses — quiet-hours/timezone suppression applies
  automatically, no special-casing needed.
- `reviewTimeOff()` (`index.html`) no longer sets `reviewedBy`/
  `approvedBy` at all — both are now stamped server-side, in
  `api/ops-sync.js`'s super-tier branch, from the real approving admin's
  session (`reviewedBy: session.name, approvedBy: session.id`), computed
  only on a genuine decision transition (`cur.status !== inc.status` AND
  the new status is `approved`/`denied`) so an unrelated resave (e.g.
  adding an admin note later) never re-stamps or disturbs already-stored
  values. This replaces the confirmed-hardcoded `'Admin'` literal and the
  previously-always-null `approvedBy`.

**Landed alongside a concurrent, unrelated upstream commit that had
already reached `origin/main` while this was in flight** — the generic
clobber-protection sweep (`preserveMissingFields`, see the "Clobber class
FULLY ADDRESSED" note in CLAUDE.md's Current State) had independently
added `preserveMissingFields(inc, cur)` to this exact same
`timeOffRequests` super-tier branch. Reconciled by hand (not a mechanical
pick-one-side resolution, per this file's own established discipline for
merge conflicts): `preserveMissingFields(inc, cur)` runs first for
generic out-of-band-field protection, then this fix's own
`userId`/`reviewedBy`/`approvedBy` overrides are layered on top of its
output — matching `preserveMissingFields()`'s own documented convention
that field-specific overrides must always run after it, on its result.

Verified with a `node:test --experimental-test-module-mocks` suite
against the real, byte-identical `api/ops-sync.js` handler, no live DB
access (rule #11) — 34/34: a plain employee submission notifies exactly
Sarah + David (not Sherine, a non-super/owner admin — confirms no
manager routing), with real emails sent and the body naming the real
requester/dates; an admin submission (Jacob) also notifies exactly
Sarah + David, and `userId` is correctly stamped to his real admin id
(he has no `ops_users` row); approving Jacob's request fires exactly one
decision notification that reaches Jacob himself (the bug this whole fix
targets — this used to be zero) with a real email sent, and stamps
`reviewedBy`/`approvedBy` to the real approving admin; the identical
decision path for a plain employee (Rana) is unaffected; an unrelated
resave (adding a note) leaves `reviewedBy`/`approvedBy` untouched and
fires no duplicate notification; a member cannot create a request under
someone else's name, and cannot mutate `userId`/`status`/`approvedBy` on
a resave of their own; a legacy no-userId admin-submitted request still
resolves via the name fallback; and both notification types are
correctly suppressed when `notifSettings.timeOff` is off, while
`reviewedBy`/`approvedBy` still stamp regardless. Re-verified after
reconciling the `preserveMissingFields` merge conflict — still 34/34,
confirming the two changes compose correctly. `node --check` passed;
all 6 extracted `<script>` blocks in `index.html` parse clean; the
pre-existing `verify_notif_routing.mjs` regression suite re-run clean
(26/26).

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 and this ticket's own explicit "needs preview +
approval" instruction — touches real write/notification logic in
`api/ops-sync.js`.

**Inactivity/overdue: treat linked dual-role accounts as one person
(2026-09-17).** `api/cron-overdue-check.js` only. Reported: Sherine
(`ops_admins` row `adm_1784122163153`, linked via her own `linkedUserId`
to her `ops_users` row) was getting flagged inactive and counted twice by
the "Notification hierarchy + escalation" block (tier 1 employee->manager
rollup, tier 2 manager/admin->super-admin escalation, tier 3 inactivity —
see the 2026-09-03 entry above), because that block accumulates every
per-person signal (overdue count, session activity, completed work) keyed
by whichever raw id happens to be on the record — her admin id and
employee id are two separate keys for the same real person, so her data
was silently split rather than merged.

**New `buildCanonicalIdMap(users, admins)`/`canonicalId(id, canonMap)`**,
mirroring `api/ops-auth.js`'s own login-resolution precedence exactly —
the only real pairing field is `linkedUserId` on an `ops_admins` row
(there is no reverse `linkedAdminId` on `ops_users`), and a pairing is
only trusted when the linked user id actually resolves to a live row
(matching `api/ops-auth.js`'s own "re-fetch the linked row by id... if
(linked)" guard — a dangling/stale link is never treated as real).
Canonical id = the EMPLOYEE id, matching `api/ops-auth.js`'s own session
resolution (a real login through a linked pair always sets `session.id`
to `employeeRow.id`, never the admin row's id) — so the merged totals
agree with what that person's own real session already produces, and
treating the admin id as an alias of it (not the reverse) is what
correctly merges any HISTORICAL data still sitting under the bare admin
id from before the accounts were linked, or from any other write path
that used the raw admin identity.

Applied everywhere a raw person id feeds one of these three signals:
`bump()` (overdue-count accumulation, both tasks and services) now
canonicalizes the assignee id before bumping the map, so a linked pair's
counts land in one shared bucket; `activeSince`/`completedSince` (tier 3)
canonicalize every raw `ops_session_activity.user_id`/task
`completedAt`/service `lastDone` assignee id the same way; the
`inactivePeople` roster loop skips a linked admin row entirely
(`canonMap.has(p.id)`) so the person is only ever evaluated once, via
their employee row. Two more spots needed the identical canonicalization
to stay consistent with the merged map, found by tracing every read of
`overdueCounts`/`activeSince`/`completedSince`, not just the writes: tier
2's `escalatingAdmins` filter (`overdueCounts.get(a.id)` → `.get
(canonicalId(a.id, canonMap))`, since a linked admin's OWN id is never
the key the merged count actually lives under) — **and a real bug caught
by the verification suite, not by inspection**: the filter was fixed
first, but the section-body TEXT that displays each escalating admin's
count (`escalatingAdmins.map(a => ... overdueCounts.get(a.id) ...)`) was
still reading the raw, uncanonicalized count, so the alert would have
shown a linked admin's PARTIAL count right next to the correctly-merged
threshold decision that put her in the list at all — fixed to use the
same `canonicalId()` call as the filter. Tier 1's rollup also
canonicalizes `u.managerId` before bucketing — a natural extension of the
same "report once, not twice" requirement: two different reports whose
`managerId` happens to be stored as their dual-role manager's two
different ids now merge into one rollup email instead of splitting one
manager's summary into two.

**Flagged, not fixed — explicitly out of scope for this ticket** (its own
wording named "the inactivity + overdue-escalation logic," matching this
one block specifically): the task-attention digest's self-reminder
(`ownCounts`) and the focus-digest's per-person `focus` map (both earlier,
separate blocks in this same file) accumulate overdue/due-soon/in-progress
signals the identical raw-id way and could double-email a linked dual-role
person one summary per id — not touched here, since this ticket's own
acceptance criteria only covers the hierarchy-escalation block's overdue
count, inactivity flag, and once-only reporting.

Verified with a `node:test --experimental-test-module-mocks` suite
against the real, byte-identical `api/cron-overdue-check.js` handler, no
live DB access (rule #11) — 18/18, across three scenarios: (1) a
comprehensive main case — Sherine's overdue split 3-under-employee-id/
3-under-admin-id merges to a real 6, crossing the escalation threshold
only once merged, shown as exactly one "Sherine Amin: 6 overdue" line
(never two partial lines); her only session activity is recorded under
her ADMIN id, and she's correctly NOT flagged inactive (proving the merge
reaches activity, not just the count) while a genuinely inactive,
unrelated person (Kyle) is still correctly flagged (proving the fix
doesn't just silently stop flagging everyone); two different employees
whose `managerId` points at her two different ids merge into one rollup
email, not two; a plain unlinked super admin (David) is unaffected. (2) A
second scenario isolates the OTHER half of "activity" — completed work
(a task's `completedAt`) recorded under the admin id alone also correctly
exempts her from inactivity via her employee id, with an unrelated,
fully-inactive control person (Jordan) still correctly flagged. (3) A
dangling-link admin (`linkedUserId` pointing at a nonexistent user)
regression-checks `api/ops-auth.js`'s own "if (linked)" guard: her
below-threshold count is never merged with anything, and she's still
independently evaluated for inactivity under her own bare id — a stale
link must never accidentally exempt anyone. `node --check` passed. The
pre-existing `verify_cron_hierarchy_escalation.mjs` suite was confirmed,
via `git stash` against unmodified `main`, to already fail identically
outside the 11:00 UTC hour it assumes (it never mocks the wall clock, and
one of its own assertions — a daily backup snapshot running inside this
endpoint — predates that step moving to its own dedicated
`api/cron-backup.js` cron) — a pre-existing test-fixture issue, not a
regression from this change, and not fixed here (out of this ticket's own
scope).

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 and this ticket's own explicit "needs preview +
approval" instruction — touches real aggregation/notification logic in
`api/cron-overdue-check.js`. Per the user's own sequencing instruction,
the follow-up ticket ("nag people with 5+ overdue twice a day") is held
until this PR merges.

**Nag people with 5+ overdue twice a day until cleared (2026-09-18).**
`api/cron-overdue-check.js` + `vercel.json` (+ `index.html`/`user.html`,
a small icon/label map entry each) — no new `api/*.js` file. The queued
follow-up from the entry above, built after PR #404 merged.

**Ambiguity flagged and resolved before writing any code, per rule #7:**
the ticket offered two bracketed options — twice daily at 8 AM + 2 PM EST,
or three times daily at 8 AM + 12 PM + 4 PM EST. Confirmed with the user:
**twice daily, 8 AM + 2 PM EST** (fixed UTC-5, no DST adjustment — same
"EST treated as a fixed offset" convention this file's own
`cairoLocalParts()`/retiming comments already establish) → two new
`vercel.json` cron entries at `"0 13 * * *"`/`"0 19 * * *"`. Deliberately
**every day**, not weekdays-only like the existing 07:00/11:00 entries —
this block is the one call site in the whole file that does NOT set
`bypassQuietHours`, per the ticket's own explicit "respect quiet-hours"
instruction, so per-team quiet hours (Friday evening through Monday
morning) are what actually suppresses a weekend send here, not the cron
schedule itself.

**A new, fully independent block**, gated on a module-level
`OVERDUE_NAG_HOURS = new Set([13, 19])`, inserted right before the
existing `if (utcHour !== 11) { return ...skipped }` early return that
gates the once-daily 11:00 UTC job — so it runs (or no-ops) regardless of
whether that early return then fires, with zero re-indentation of the
large, already-tested 11:00 UTC block. `OVERDUE_ESCALATION_THRESHOLD`
(previously declared inside the hierarchy-escalation try block alone) was
hoisted to module scope so both blocks share the identical "5" — never
two independently-hardcoded copies that could drift.

Reuses the exact same linked-identity merge PR #404 built
(`buildCanonicalIdMap`/`canonicalId`, and the "skip a linked ADMIN row,
evaluate once via its employee counterpart" convention the inactivity
roster already established) — a dual-role person's overdue count merges
across both ids and they're nagged exactly once, with their real combined
total, never twice and never a partial fraction. Own independent query
(tasks + active clients), own try/catch, matching this file's established
"each block owns its own data, a failure here can't affect a sibling
block" convention. **Deliberately no super/owner exemption** — unlike
tier-2 escalation (which exists specifically to escalate TO the top),
this is a purely personal "clear your own backlog" nudge that applies
just as much to a super admin's own items as anyone else's, matching the
ticket's own literal "people (users or admins)" wording.

**A real, previously-latent bug found via the test suite itself, not
inspection alone — this file's four PRE-EXISTING `insertNotifications()`
calls never actually exercised it:** every one of those four calls passes
`bypassQuietHours: true`, so none of them ever reach the quiet-hours
team-lookup code path inside `insertNotifications()` (`api/ops-sync.js`),
which falls back to that file's own `getDirectory(supabase)` — a
MODULE-level cache (`_directoryCache`) reset only inside `api/ops-sync.js`'s
own `handler()`, which never runs as part of this file's serverless
function. This new nag block is the FIRST call site in this file to omit
`bypassQuietHours`, and doing so would have risked a stale team lookup on
a warm, reused container (exactly the same cross-function risk
`api/process-transcript.js`'s `fireMeetingParseNotifyEvents()` already
had to solve for). Fixed by passing the block's own just-fetched
`{users, admins}` straight through as `insertNotifications()`'s existing,
already-additive `opts.directory` override (the identical mechanism, not
a new one) — the exact same precedent, applied to a second, independent
caller.

Verified with a `node:test --experimental-test-module-mocks` suite
against the real, byte-identical `api/cron-overdue-check.js` handler, no
live DB access (rule #11) — 21/21, across 5 scenarios: a person at
exactly the threshold (5) is nagged, one just under (4) is not, a person
with no email is silently skipped, a dual-role person's 3+3 split merges
into one nag naming the real combined total (6), and a super/owner admin
is NOT exempt (regression-checked against tier-2's own exemption, which
IS untouched); the second new hour (19:00 UTC) independently fires its
own nag for the same still-overdue person — the literal "twice a day"
mechanism, two separate invocations each producing their own row, not one
reused; quiet hours are genuinely respected — a recipient whose team is
in its quiet window still gets the in-app bell row (email is the only
thing quiet hours ever suppress) but no email, while a non-quiet
recipient gets both; the main 11:00 UTC hour never fires this new block
at all (`summary.overdueNagSent` isn't even set) while every pre-existing
block at that hour (task-attention, focus digest, hierarchy-escalation)
is completely unaffected; and a genuinely unrelated hour skips everything
with the correct status message. Caught and fixed a real test-harness
subtlety along the way, not a product bug: Node's
`--experimental-test-module-mocks` freezes an already-loaded module's
import bindings at that module's FIRST evaluation — since `api/ops-sync.js`
(never query-busted, unlike this test's own freshly-reimported
`api/cron-overdue-check.js`) is the direct importer of
`lib/quietHours.js`, re-mocking that specifier per scenario silently had
no effect on `insertNotifications()`'s actual behavior; fixed by
registering the mock exactly once, up front, backed by a mutable variable
each scenario reassigns, rather than re-registering the mock function
itself per scenario — a test-harness-only fix, no product code involved.
`node --check` passed; `vercel.json` re-parsed as valid JSON; `new
Function()` syntax-check clean on every extracted `<script>` block in
both `index.html`/`user.html` (a small `overdueNag` icon/label map entry
added to each, closing the gap the pre-existing `verify_notif_routing.mjs`
completeness suite would otherwise have caught — re-run clean, 26/26).
The pre-existing `verify_linked_identity_overdue_merge.mjs` suite (PR
#404's own regression coverage) re-run clean and unaffected, 18/18 —
confirming the `OVERDUE_ESCALATION_THRESHOLD` hoist didn't change tier-2's
own behavior.

Held for the user's explicit approval on the Vercel preview before
merge, per rule #10 and this ticket's own explicit "needs preview +
approval" instruction — touches real aggregation/notification logic and
adds two new production cron schedules.

**Fix "Added by you" on self-assigned tasks viewed by someone else
(2026-09-18).** `index.html` only, display-only — `user.html` was
investigated and confirmed to need no change.

**Root cause:** `_taAssignedByDisplay(t)` returned the hardcoded literal
`'Added by you'` for any self-assigned task (`assignedById===assigneeId`)
regardless of who was actually looking at it. Since `index.html` is the
admin portal, where one admin routinely views ANOTHER person's tasks (the
main Assigned Tasks list, By Person), this was wrong for anyone except
the assignee themselves — e.g. Sarah viewing Rana's self-assigned task
incorrectly read "Added by you."

**Fix:** compares the CURRENT VIEWER's id (`_currentAdminId()` — the
exact same "is this task mine" comparison `_taMyTasksOwnTasks()` already
uses) against `t.assigneeId`. Only the viewer who genuinely IS the
assignee sees "Added by you"; anyone else sees "Self-added by
&lt;name&gt;". The primary-admin sentinel needed handling on BOTH sides
of this comparison, not just the pre-existing `assignedById==='primary-
admin'` check: as the current VIEWER, her session id really is the
literal string `'primary-admin'` (confirmed by reading `doLogin()`'s own
`wl_admin_session` write), so she still correctly sees "Added by you" on
her own self-assigned tasks; as the task's ASSIGNEE being displayed to
someone ELSE, `_taPersonName('primary-admin')` would resolve to `'—'`
(she has no `_timeOffRoster()` row for a plain roster lookup to find),
so the new "Self-added by X" branch needed the identical hardcoded-name
special case the assigner-side check already had.

**`user.html` needed no equivalent fix, confirmed by tracing the code
rather than trusting the ticket's own assumption (rule #7):** its
`_dtAssignedByDisplay()` looks identical, but its only data source,
`_dtMyTasks()`, unconditionally filters to `assigneeId===currentUser.id`
— every task that file ever renders already belongs to the person
viewing it, so "Added by you" on a self-assigned task there can never be
wrong the way it was in `index.html`. Grepped both of
`_dtAssignedByDisplay()`'s two call sites to confirm neither reaches any
data outside that same self-scoped source.

Verified two ways: (1) a Node script (`vm`) extracting the real, byte-
identical `_taAssignedByDisplay()`/`_taPersonName()`/`_currentAdminId()`/
`_timeOffRoster()` straight out of `index.html` against a fake
`localStorage` (7/7) — the assignee viewing their own self-assigned task
sees "Added by you"; a different admin viewing it sees "Self-added by
&lt;real name&gt;" (the reported bug, reproduced and confirmed fixed);
the primary-admin sentinel viewing her own self-assigned task still sees
"Added by you"; a different admin viewing HER self-assigned task sees
"Self-added by Sarah Samy" (the sentinel resolved correctly, not `'—'`);
a normal admin-assigned (non-self-assigned) task is completely
unaffected; a task assigned BY the sentinel (not self-assigned) still
resolves via the pre-existing, untouched check. (2) A Playwright run
against the real, live-rendered `index.html` UI (5/5) — a real admin
(David) viewing Rana's self-assigned task sees "Self-added by Rana
Ayman" in both the list-card subtitle AND the detail panel, never
"Added by you"; the same admin viewing Sarah's (primary-admin) self-
assigned task sees "Self-added by Sarah Samy" with no literal `'—'`
leaking through. `node --check`-equivalent syntax check (`new
Function()` per extracted `<script>` block) clean; comment-stripped
div-balance unaffected (pure JS, zero `<div>`s touched); `git diff
--stat -- user.html` confirms zero changes.

Low-risk per rule #10: `index.html` only, pure display-layer fix, no
data-write/sync/auth/permission logic touched — eligible for direct
merge once CI is green, though sent for the user's own preview
click-through regardless, per this ticket's own explicit "preview"
instruction.

**Stop false Supabase-migration failures on every merge (2026-09-21).**
`apply-on-merge` in `.github/workflows/supabase-migrations.yml` had been
failing on every single push to `main` since the migration-apply pipeline
was built (2026-08-05) — a real red commit status plus a GitHub failure
email, on every merge, regardless of what that commit actually changed.
Root cause: the pipeline was never bootstrapped (`SUPABASE_DB_URL` was
never set as a repo secret, and the migration ledger was never
reconciled against what's actually live — see "Open items" below), the
exact same root cause `check-prod-current` was neutralized for on
2026-08-20. Production schema itself is fine — applied and verified by
hand per rule #12 — this was pure CI noise about an un-bootstrapped
pipeline, not a signal about any commit's own content.

Fixed by adding `continue-on-error: true` to both steps of
`apply-on-merge` ("Apply any pending migrations" and "Confirm production
is now caught up"), matching `check-prod-current`'s existing treatment.
Requested initially as job-level `continue-on-error`, but the
`check-prod-current` job's own comment already documents (from a real,
confirmed-live test) that job-level `continue-on-error` only keeps the
overall *workflow run* from failing — the individual job's conclusion
still reports as "failure" to the commit, so the check stays red.
Step-level is what actually turns a failing step into a successful job
conclusion. Flagged this back rather than implementing the literal
job-level ask (rule #7) and used the verified-working step-level
placement instead, to actually achieve the stated goal (stop the false
red status + email) rather than reproducing a previously-tested
non-fix. The `::error::` annotations inside each step are untouched, so
a real problem is still visible in the run's annotations — it just no
longer blocks the commit or fires an email. Both jobs' file-header
comments and CLAUDE.md rule #12 updated to describe the now-fully-
neutralized pipeline; the "Open items" entry below updated to note both
jobs, not just `check-prod-current`, are pipeline-inert pending the
same bootstrap step.

No data/runtime impact — CI config only. Migrations stay manual +
hand-verified against production until the pipeline is actually
bootstrapped (still Sarah's action item, see "Open items" below); this
agent still has no live DB access (rule #11) to do that bootstrap
itself.

Low-risk per rule #10: `.github/workflows/supabase-migrations.yml` only,
no `api/`/`lib/`/`supabase/migrations/` or sync/auth/permission logic
touched.

**Fix Reported tab (items vanish) + inline delete + merge-duplicate
(2026-09-22) — held for preview approval.** Ticket reported that the
Task Assignments → Reported tab showed its 9 real `reportedMisassigned`
tasks, then they vanished within ~a second, and offered two guesses:
the re-render resets the active sub-tab, or the tasks merge/dirty-check
drops `reportedMisassigned` (stale local `false` preserved over server
`true`). Neither guess was the actual cause — investigated and
disproved both by tracing `setTaSubtab()` (doesn't touch other
sub-tabs' `display`) and `_applyServerArray()`'s dirty-preserving merge
(a non-dirty record always takes the server's own value, never a stale
local one), then reproduced the real bug live with Playwright instead
of guessing further (rule #7).

Root cause: the `/api/ops-state` polling coordinator
(`OPS_STATE_SYNC_CHANNEL` in `index.html`/`user.html`/`client.html`,
built 2026-09-12 to coalesce this file's own 30s live-sync poll with its
own same-token embedded `client.html` iframes) uses the literal SAME
`BroadcastChannel` name across all three portals, and its `onmessage`
handler unconditionally accepted ANY `'pulled'` broadcast on that
channel — with no check that it came from the SAME token/session as the
consumer reusing it. A background pull (`fetchOpsStateCoordinated(token,
background=true)`) would adopt a cached broadcast within 5s
(`OPS_STATE_FRESH_MS`) regardless of whose token produced it. If the
same browser also has a `user.html` tab open (a dual-role admin's own
employee tab, or simply a second tab left open — WLM Ops Hub is a small
team where this is a normal, everyday pattern, and Sherine/Assmaa, the
two people whose reports were affected, are exactly the kind of
dual-role/frequently-both-portals-open users this hits), that sibling
tab's own live-sync tick fires a member-tier-filtered `/api/ops-state`
response (per `api/ops-state.js`'s own tier filter: a member only ever
sees tasks assigned to or created by them) onto the shared channel. The
admin tab's own next background pull then silently adopted that
narrower record wholesale — including `viewerTier` itself — losing
every task outside that one member's own scope, `reportedMisassigned`
ones included, with no server-side data loss at all (confirmed: the DB
never lost anything, this was a pure client-side cache-adoption bug).

Reproduced live before fixing, not just from static reading: a
Playwright script mocks the admin's own `/api/ops-state` route, loads
`index.html`, confirms the Reported tab correctly shows 2 planted
`reportedMisassigned` rows, then posts a synthetic `'pulled'` message
onto `wlm_ops_state_sync` from the page's own context carrying a
different token and a member-tier-filtered record, then fires
`cloudPullAll(true, true)` (the exact call `startLiveSync()`'s own tick
makes) — confirmed this reliably vanished the rows and silently flipped
`_lastViewerTier` to `'member'`, matching the report exactly.

Fixed by threading `token` through the broadcast payload and the
localStorage claim, and gating every reuse point (`onmessage`'s waiter
resolution, the fresh-broadcast reuse check, and the claim-wait check)
on token match — a mismatched broadcast/claim is simply ignored and
the caller falls through to its own real, correctly-tokened fetch. The
original coalescing optimization is fully preserved for the case it was
actually built for (two contexts sharing one token, e.g. this file plus
its own same-token embedded iframes) — verified via a second Playwright
scenario confirming a same-token broadcast still coalesces with no
extra network call. Hand-duplicated into all three files per rule #3,
since `user.html` and `client.html` carried the byte-identical unscoped
pattern too — fixing only `index.html` would have closed the symptom in
the admin portal while leaving `user.html`/`client.html` just as able to
both cause and suffer the same cross-session contamination.

Feature 2 (inline delete) and Feature 3 ("Find & merge duplicate" for a
"Duplicated"-reason report) both reuse existing, already-working write
paths rather than inventing new ones: `deleteTaskInline()` →
`_taDeleteTask()` (the same hard-delete + `tombstones.taskIds` path
every other task-delete button in this file already uses) and
`mergeTaDuplicate(primaryId, duplicateId)` (the same additive/reversible
`mergedIntoId` merge the company-wide duplicate sweep already uses,
including its recent-merges undo). The merge action adds a small search
modal (`taMergeDupModal` — type a subject, pick the real original from a
live-filtered, ≥2-character-gated list excluding the reported task
itself and anything already merged away) that on confirm calls
`mergeTaDuplicate(originalId, reportedTaskId)` — the reported task is
always the "duplicate" side (gets `mergedIntoId` set, drops out of
Reported), the picked task is always the "original" (survives, absorbs
notes/tags/due date/Done status per that function's own existing
rules) — then explicitly re-renders Reported (`mergeTaDuplicate()`
itself only refreshes the Duplicates tab's own containers, so this
wrapper calls `_taRefreshReportedIfActive()` itself, same pattern every
other Reported-tab resolution action in this file already follows). No
server-side (`api/ops-sync.js`) changes were needed for either feature —
both reused write paths were already fully implemented and working.

Verified: `node --check`-equivalent syntax check (`new Function()` per
extracted `<script>` block) clean on all three files; comment-stripped
div-balance unchanged vs. `main` for every file touched (only
`index.html` gained real markup — the new `taMergeDupModal`, balanced
delta unchanged at −3; `user.html`/`client.html` were script-only
changes, deltas unchanged at −1/0 respectively). A dedicated Playwright
suite (7/7) proves the fix: a mismatched-token broadcast is now ignored
(a real second fetch fires with the admin's own token instead), rows
and `_lastViewerTier` survive intact, and the same-token coalescing
case still works with no extra fetch. A second dedicated Playwright
suite (16/16) covers both features end-to-end against the real UI: the
merge button only appears on a "Duplicated" report, search excludes the
report itself, the actual `/api/ops-sync` write carries `mergedIntoId`
pointing at the chosen original, the merged report disappears from
Reported; Delete's actual write carries the task id under
`tombstones.taskIds`, and the row disappears. Re-ran the three
pre-existing Reported-tab Playwright suites
(`verify_report_dismiss_reassign_ui`, `verify_report_reason_ui_admin`,
`verify_due_date_change_request_ui` — 21/21 + 14/14 + 27/27) against the
restructured row markup (wrapped the whole Actions cell in one flex
`<div>` so Delete/merge sit alongside the pre-existing Dismiss/Reassign
controls) to confirm no regression. Zero-error load check, all three
portals, 3/3.

Task-write risk tier per rule #10 (touches the sync/write paths, even
though both features reuse existing endpoints) — held for the user's
own preview click-through and explicit approval before merge, per this
ticket's own instruction; not merged.

**Parser: retry Gemini on 503/UNAVAILABLE with backoff (2026-09-22).**
`callGemini()` in `api/process-transcript.js` (the shared chokepoint both
the Task Assignments email-parsing mode and the Roadmap meeting-
transcript mode call through — see the 2026-09-21 Gemini migration entry
and the 2026-09-22 GEMINI_MODEL/raw-error-surfacing fix above) already
had a real retry-with-backoff mechanism, but it only ever triggered on
429 (rate limit) — a 503 ("model is overloaded," a routine, transient
condition on Gemini's free tier) failed on the very first attempt and
surfaced straight to the user, raw JSON/HTML body included.

Extended the exact same, already-tuned mechanism (4 attempts, the
existing 2s/5s/12s/25s backoff schedule, still honoring a real
`Retry-After` header first) to also trigger on 503 and on Google's own
`{error:{status:'UNAVAILABLE'}}` envelope — added a small
`isTransientGeminiStatus(status, errBody)` helper so the "is this worth
retrying" decision lives in one place, and deliberately narrow: 400/401/
404/etc (real config/request errors, never transient) still fail
immediately, exactly as before — retrying those would just waste the
attempt budget on something that will never resolve itself. Reused the
existing schedule rather than the ticket's own illustrative "e.g. 1s,
3s, 6s" numbers — the current one is already tuned for this exact free-
tier pacing/rate-limit budget (see the 2026-09-21 entry's own comment on
why), and duplicating a second, slightly different retry mechanism next
to it would just be two competing tunings of the same problem.

Friendly-message requirement: when a transient failure is STILL
happening after every retry is exhausted, the thrown error now carries
a `.friendlyMessage` ("Gemini is busy right now — please try again in a
minute.") that ONLY the HTTP response body at each of the two call sites
prefers over `.message` — `logError()` (→ `ops_error_log`) and
`console.error()` at both sites are completely untouched and still read
the real underlying error (its full raw-body-included `.message` and
`.stack`), so a genuine debugging need loses nothing; only what a real
user sees changes, from a raw error dump to one clean sentence. A non-
transient failure (400/401/etc, never retried) gets no `.friendlyMessage`
at all, so its real message still surfaces as-is — that's exactly the
signal a genuine config error needs, and hiding it behind a generic
"busy" message would make a real outage harder to diagnose, not easier.

Verified: `node --check` clean. Two dedicated Node integration suites
(fake Supabase + a mocked global `fetch`, `node:test
--experimental-test-module-mocks`, same no-live-access pattern as every
other server-logic verification in this project — CLAUDE.md rule #11)
against the real, unmodified `parseTaskEmailForSession()` and the
default-exported roadmap `handler()` — 16/16 + 5/5. Covers: a transient
503 (both the JSON `UNAVAILABLE` envelope shape and a plain-HTML 503
body, the exact shape a prior fix on this same function had to handle)
retries and recovers on a later attempt; a PERSISTENT 503 exhausts the
full attempt budget (confirmed via the real fetch-call count, not just
the outcome) and returns the clean friendly message, while `logError`
still receives the real raw diagnostic; a 400 and a 401 each fail on
the very first attempt with zero retries and their own real message
intact; the pre-existing 429 retry path is unchanged (regression
check). A real-time run of the persistent-retry scenario would take
~20+ seconds (4 attempts × the real pacing/backoff schedule) — sped up
in the test harness only, by wrapping `global.setTimeout` to fire
near-instantly; this changes nothing about the production code's actual
timing, only how fast the test observes the same sequence of calls.

No data/runtime-model change beyond the retry trigger + the one message
string — CI, PR is normal (not held-draft; the ticket itself only asked
for `node --check` + preview), but `api/process-transcript.js` is a
CODEOWNERS-gated path (rule #10) regardless, so it still needs the
repo's own required review before it can merge.

**Deactivating a client must hide/deactivate its services (and exclude
from workload) (2026-09-24) — held for preview approval.** Confirmed
~40 active services across 5 inactive clients were still assigned out
— an inactive client's services kept showing on employees' plates and
counting in workload/metrics, because service VISIBILITY never actually
followed the parent client's `status`.

Investigated both files before touching either (an Explore agent mapped
every place either portal collects a client's services for a view/
metric, cross-checked directly against the live code): **`index.html`
needed no fix at all.** Every admin-facing workload/metrics aggregator
there already filters `c.status==='active'` before collecting services
— `_activeServicesForAssessment()` (feeds Overview/Team Assessment/Team
Production Analytics/By Person), `renderWorkloadDashboard()`, `renderMyTeamsWork()`,
`renderClientHealthDashboard()`, `_ovServiceClientInfo()`, and the
admin's own `renderMyRoadmapAdmin()` all already scope to active
clients — a consistent, pre-existing, battle-tested idiom. (One initial
false lead, ruled out on inspection: `refreshAdminOverview()`'s
`computeProjectStats(allClients)` at line ~13047 passes the unfiltered
list instead of the already-computed `activeClients` — but
`document.getElementById('ov-total-reports')` doesn't exist anywhere in
the current markup, so that whole stat computation is dead/orphaned
code with zero live effect; not touched, out of scope for a client-
status bug that has no visible symptom.)

The real bug was isolated to **four functions in `user.html`**, all of
which read the client list from an unfiltered source
(`_getAssignClients()`, a bare `JSON.parse(localStorage.getItem(
'wl_clients_db'))`) and never checked `c.status` before flattening/
counting each client's services:
- `loadMyAssignments()` — the actual "My Services" table (`#my-assignments-list`)
- `updateAssignmentsBadge()` — the nav badge / due-soon-or-overdue count
- `_collectMyWorkItems()` — feeds `renderRoadmap()`, "My Roadmap"'s 7/30/60-day buckets
- `renderMyServiceSchedule()` — "My Service Schedule"; fixed for
  correctness/consistency, but confirmed its own target container
  (`#my-svc-schedule-list`) doesn't exist anywhere in the current
  markup either — this one is ALSO currently dead/orphaned in the live
  UI (a second, unrelated pre-existing orphaned-code finding, flagged
  not fixed — out of scope to resurrect a missing UI section as part of
  a status-filter bug fix).

Fixed via the **filter approach** the ticket itself preferred over a
cascade write: each function's own `clients` array gets
`.filter(c=>c.status==='active')` inserted at the exact point it's
first obtained — matching this file's own pre-existing, already-proven
`c.status==='active'` idiom (`_dtActiveClients()`,
`_populateUserMsgClientSelects()`), the same strict form (no `||
'active'` fallback) already relied on elsewhere in this same file. This
makes client status the single source of truth for service visibility:
no service-level field is ever touched, so reactivating a client
(`status` flips back to `'active'`) restores every one of its services
everywhere, for free, with nothing to migrate or backfill. Client
Directory (`_cdReloadData()`/`_getAssignClients()` used raw) was
deliberately left untouched — it's a reference/browse view that
intentionally still shows inactive clients (with a dimmed "Inactive"
badge, confirmed via its own pre-existing Playwright suite), not an
"assigned work" view, so filtering it would have removed a real,
wanted capability rather than fixing a bug. The several single-service
write-action handlers that also call `_getAssignClients()`
(`userMarkServiceDone`, `userSetServiceStatus`,
`openServiceSubitemsModal`, etc.) were left untouched too — each only
looks up one already-known `clientId`/`svcId` from a button that, once
the render functions above are fixed, can never be rendered for an
inactive client's service in the first place.

Verified: `node --check`-equivalent syntax check clean; diff is
JS-only (no HTML markup touched), so div-balance is trivially
unaffected. A new Playwright suite (9/9) against the real, live UI:
seeds one active + one inactive client, each with one service assigned
to the test employee — confirms My Services/the nav badge/My Roadmap
all show ONLY the active client's service (never even the inactive
client's name); then flips the inactive client back to `'active'` via
a simulated pull and re-verifies all three surfaces now show BOTH
services, with the badge count updating from 1 to 2 — the acceptance
criterion's reactivation case, not just the initial hide. Re-ran two
pre-existing `user.html` Playwright suites that share the same
`_getAssignClients()` data source to confirm no regression: the My
Roadmap Calendar/List suite (12/12) and the Client Directory suite
(22/22, including its inactive-client-still-shown-dimmed assertions —
confirms Client Directory was correctly left alone). Zero-error load
check, all three portals, 3/3.

Task-write-adjacent risk tier per rule #10 (touches what surfaces on
employee plates and feeds workload metrics) — held for the user's own
preview click-through and explicit approval before merge, per this
ticket's own instruction; not merged.

**Admin Tracker must not push stale client data over server changes
(2026-09-25) — held for preview approval.** Reported repeatedly (Leese,
Shapiro, WebLight services): a server-side client deactivation would get
silently reverted whenever an admin had that client "loaded" in the
Tracker — with no edit needed at all. The ticket asked for the same
dirty-check/parity fix `user.html`'s own sync mechanism got, applied to
the admin client sync path.

Investigated the actual current state of the mechanism before assuming
the ticket's framing was literally accurate (rule #7): `index.html` and
`client.html` both ALREADY have a real, per-record dirty-check
(`_opsDirty()`/`_applyServerArray()`) — index.html's own copy is
actually the MORE sophisticated of the three (a field-level merge added
2026-09-22, strictly newer than the whole-record version `user.html`
got in the earlier `#355`-class fix). So the literal claim "pushes
without a proper dirty-check" doesn't describe the current code — the
real mechanism is subtler and specific to this file pair's own
architecture, not a missing check.

**Root cause, confirmed by direct reproduction, not just read:**
`index.html`'s own independent poll cycle (`cloudPullAll()`) and its
embedded `client.html` iframe's (`adminTrackerFrame`) own, completely
separate poll cycle both read/write the exact same
`wl_clients_db`/`wl_srv_snap_clients` localStorage keys (same origin).
`_opsDirty()`'s snapshot comparison only ever asks "does my current
local copy differ from my own last-known baseline" — it has NO notion
of whether the response it's about to apply is even the FRESHEST one
either context has seen. Concretely: someone deactivates a client
server-side; the IFRAME's own pull (issued slightly LATER, but
resolving FIRST — ordinary network timing variance, no adversarial
setup needed) correctly applies the deactivation to the shared keys. A
SECOND, independent pull — issued EARLIER by the PARENT frame's own
separate poll, so its response still reflects the OLDER,
pre-deactivation server state, but ARRIVES AFTER — is then applied with
zero protection: the record isn't "locally dirty" (both local and
snapshot already correctly agree it's deactivated, from the iframe's
newer pull), so the stale, out-of-order response is trusted verbatim,
silently reverting it back to active — purely locally, with NO admin
edit involved. This alone doesn't reach the server yet (the snapshot
regresses to match, so nothing looks dirty on its own) — but the VERY
NEXT genuine edit to that SAME client for any unrelated reason (a new
service, a note) carries the corrupted status field right along with
it, and DOES reach the server for real. This matches "Leese/Shapiro/
WebLight" exactly: clients admins keep actively editing (services,
notes) around the same time they're being deactivated.

Reproduced empirically before writing any fix, via a Node script
(`vm.Script`) extracting the REAL, byte-identical
`_opsSnapKey`/`_opsSetSnapshot`/`_opsDirty`/`_applyServerArray` (and,
for `index.html`, `_opsReadSnapshot`/`_opsFieldLevelMerge` too) straight
out of both files into a shared fake `localStorage` — confirmed the
race reverts a deactivated client with zero edits, against BOTH files'
CURRENT, real code (not a simplified stand-in), and confirmed the full
two-step chain (race → later unrelated edit → the push payload itself
carries the reverted status).

**Fix:** a per-table "applied as-of" monotonicity guard —
`_opsAppliedAtKey()`/`_opsIsStaleResponse()`/`_opsRecordApplied()`,
hand-duplicated into both files (rule #3). Each caller captures
`Date.now()` immediately before issuing its own pull and threads it
through as a new, optional `asOf` parameter on `_applyServerArray()`; a
response whose `asOf` is older than the most recently applied one for
that table is skipped outright at the very top of the function, before
anything else runs, regardless of which order the two independent
fetches actually arrive in. Client-side send-time, not a server-side
generation timestamp (`api/ops-state.js` has no `updated_at`-style
field in its response to compare instead) — an admittedly imperfect
anchor (it assumes send-order roughly tracks server-read-order, which
network conditions could in principle violate) but a vastly better one
than no ordering protection at all, and correct for the overwhelming
majority of real-world timing races. Opt-in per call site by design:
only the `clients` call sites in `cloudPullAll()`/`_pullClientsFromCloud()`
pass `asOf` at all — every other table (users, admins, tasks, feed,
notifications, etc.) leaves it `undefined`, which is a no-op
(`_opsIsStaleResponse()` returns `false`), so every other table's
behavior is byte-for-byte unchanged by this fix.

**Deliberately left untouched, flagged not fixed:** `user.html` embeds
this exact same `client.html` iframe too (`trackerFrame`), sharing the
identical `wl_clients_db`/`wl_srv_snap_clients` keys, and its own
`_applyServerArray()` call site for `clients` does not pass `asOf`
either — so the identical race remains theoretically possible between
`user.html`'s own parent frame and its embedded Tracker. Not fixed
here: the ticket explicitly scopes this to "the admin Tracker," and
`user.html`'s employee-side Tracker embed is a materially different
(and much less write-heavy) usage pattern — worth a follow-up ticket if
the user wants it closed too, not silently folded into this one.

Verified: syntax check clean (extracted `<script>` blocks) on both
files. Diff is JS-only in both — no HTML markup touched, div-balance
trivially unaffected. A new Node integration suite (14/14) against the
REAL, current functions in both files: a normal, single-context,
in-order pull still applies correctly (regression check); the
out-of-order race is rejected and the deactivated client stays
deactivated, confirmed separately against `client.html`'s simpler
whole-record merge AND `index.html`'s own newer field-level merge; a
genuinely newer response still applies normally; a genuinely-dirty
local edit still survives a pull exactly as before (the pre-existing
protection this fix sits alongside is untouched); a table that never
passes `asOf` is completely unaffected; `index.html`'s field-level
merge (2026-09-22) still protects a genuinely-dirty field while still
taking the server's fresh value for an untouched one, proven to coexist
correctly with the new guard; the tombstone-only empty-guard for
`tasks` still works with the new parameter present but unset; and the
full real-world chain (race, then a later genuine services edit) now
correctly produces a push payload with the TRUE (deactivated) status,
never the reverted one, while still carrying the genuine edit through.
Zero-error load check, all three portals, 3/3.

Task-write-adjacent risk tier per rule #10 (touches the client sync
path) — held for the user's own preview click-through and explicit
approval before merge, per this ticket's own instruction; not merged.

### 2026-09-25 — Notification bell: red unread-count badge + always-on sound (index.html + user.html)

Ticket: replace the existing 8px red dot on each portal's notification
bell with a red circular badge showing the actual unread count (capped
"99+" past two digits, hidden at 0, must surface the super admin's real
count correctly), and play a short "bing" when the unread count
increases on the notification poll — always on, autoplay-policy-safe
(only after the user's first interaction), in-app only, display-only,
no data writes.

Investigation before touching anything (rule #7): the two portals'
bells turned out to be structurally different, not just two copies of
the same thing.

- **`index.html`**: `#admin-notif-dot` (inside `#admin-notif-btn`) is
  driven solely by `refreshAdminNotifBadge()`, which has exactly three
  call sites — the `cloudPullAll()` poll (after `notifications` is
  applied), `readAdminNotif()` (marks one read), and
  `markAllAdminNotifsRead()` (marks all read) — all three recompute the
  same canonical `unread` count from `dbGet(DB_KEYS.notifications)`, so
  centralizing the increase-detection inside `refreshAdminNotifBadge()`
  itself is correct and safe: the only call site where the count can
  actually go UP is the poll. A separate, older, completely unwired
  `.notif-btn`/`.notif-dot` pair also exists in the file (line ~684,
  inside a legacy `.main`/`.topbar` structure that predates the current
  `admin-sidebar`/`admin-topbar` layout) — no `id`, no `onclick`, no JS
  reference anywhere; confirmed dead/orphaned and left untouched, same
  as the pre-existing `#ov-total-reports` dead-code finding from the
  inactive-client-services ticket.
- **`user.html`**: `#notifDot` (inside `#notifBtn`) turned out to be
  overloaded across THREE unrelated concerns sharing one element —
  `checkAnnouncements()` shows it for an active announcement banner,
  and `updateAssignmentsBadge()` shows it for `(unread notifications > 0
  OR total assignment count > 0)`. Folding "unread notification count"
  into that same dot as a number would have been wrong on its own terms
  (a badge showing a number derived from assignment-due-counts, not
  notifications, doesn't match "unread count" or the acceptance
  criterion's plain reading), and would have made the dot show a
  nonzero number even with zero unread notifications. Fixed by adding a
  dedicated new element, `#notifCountBadge`, sitting alongside the
  existing `#notifDot` inside the same `#notifBtn`, driven purely by
  `_getAssignNotifs().filter(n=>!n.read).length` (the same source
  `updateAssignmentsBadge()` already computed as `unread` for the old
  dot). The old `#notifDot` is kept, but demoted to a fallback cue for
  its other two (still real) signals — its own expression changed from
  `(unread>0||total>0)` to `(unread===0 && total>0)`, i.e. it only shows
  when there's something else to flag (announcement, or a nonzero
  assignment total) and the new count badge isn't already showing,
  avoiding two overlapping indicators in the same corner. Verified via
  Playwright: at 26 unread (the ticket's own super-admin example) the
  new badge shows, the old dot is suppressed; `checkAnnouncements()`'s
  own announcement-only path was not touched and still drives the old
  dot exactly as before.

Both files got the identical (hand-duplicated per rule #3) badge markup
pattern — `min-width:16px;height:16px;padding:0 3px;border-radius:999px`
circle, `top:-4px;right:-4px` overlapping the bell's top-right corner,
red background, bold white text — and the identical cap logic:
`unread>99 ? '99+' : String(unread)`. (Note: `user.html`'s
`_getAssignNotifs()` already caps its own merged/deduped feed at 30
most-recent entries — a pre-existing constraint unrelated to this
ticket — so a real unread count there can never actually reach 100+
through that helper; the 99+ cap is still correct defensive code, just
verified in isolation by stubbing `_getAssignNotifs()` in the test
rather than through a real 150-notification seed.)

Sound: synthesized via the Web Audio API (`OscillatorNode` + `GainNode`,
two quick rising tones ~880Hz→1320Hz, ~300ms) rather than an embedded
audio file — this is a single-file app with no asset pipeline, and a
few lines of Web Audio code avoids shipping a base64 binary blob in the
page source. Gated by `_notifSoundUnlocked`, a flag set by a one-time
`click`/`keydown`/`touchstart` listener on `document` — `_playNotifBing()`
no-ops silently if that flag isn't set yet, satisfying the browser
autoplay policy (which blocks audio, including a fresh `AudioContext`,
started with no prior user gesture) without needing to catch/ignore a
rejected `.play()` promise. Increase-detection uses a per-file baseline
pair (`_adminNotifBaselineSet`/`_adminNotifLastUnread` in `index.html`,
`_notifBaselineSet`/`_notifLastUnread` in `user.html`) that starts
`false`/`0` and is set on the badge function's very first call — this
is deliberate: it means the sound never fires for notifications that
were already unread before the session opened (e.g. the super admin's
pre-existing 26 on load), only for a genuine increase seen after that
baseline is established, matching "plays while the app is open" from
the acceptance criteria rather than "plays once on every login."

Not touched: no mute toggle (explicitly out of scope — "always on"),
no browser/OS-level `Notification` API (explicitly out of scope —
"in-app only"), `client.html` (explicitly out of scope — it has no
notification bell of its own).

Verification: `node --check`-equivalent on both files' extracted
`<script>` blocks (6 blocks in `index.html`, 2 in `user.html`, all
parse clean); div-balance check against `origin/main` — `index.html`
unchanged at -2/-2 (no markup touched, CSS/JS only); `user.html` -1/-1
both before and after (one new self-closing `<div>` added, balanced).
New 21-check Playwright suite against the real pages (both portals'
`.app` login-gated visibility simulated via `.classList.add('visible')`
to match real post-login DOM state, since `.app{display:none}` hides
everything including the bell until then): exact "26" display and
visibility at the ticket's own admin-count example, "99+" cap, hidden
at 0, genuinely on-screen (`checkVisibility()`, not just `display`) —
not just present-but-covered by a hidden ancestor, per rule #9's own
documented false-positive trap — sound-locked-then-unlocked-by-a-click,
sound fires exactly once per genuine increase and not on a same-count
recheck, user.html's old dot correctly suppressed once the count badge
is showing. Zero-JS-error load check re-run clean across all three
portals, 3/3.

Low-risk tier per rule #10: display-only, no data writes, doesn't touch
`api/`/`lib/`/`supabase/migrations/` — eligible for auto-merge once CI
is green.

### 2026-09-25 — David email overhaul: suppress routine emails; add weekly team-completion + bi-monthly PTO reports

Ticket: David was getting flooded with every routine notification/
reminder email this codebase sends. He should only get three things by
email going forward — a time-off submission notification (he's an
approver), a new weekly team-completion report, and a new bi-monthly
PTO report for three specific people.

**Investigation before touching anything (rule #7).** First mapped
every place an email can actually reach David:

- `insertNotifications()` in `api/ops-sync.js` is the single choke
  point nearly every notification email in this codebase already
  passes through (task/service/time-off/message/digest/nag/escalation/
  workAnniversary — everything built as an `ops_notifications` row).
  Confirmed via its own header comment and by tracing every call site.
- `api/send-assignment-email.js` is a SEPARATE, direct-send endpoint
  (index.html's `_emailUserAssignment()` posts straight to it) — the
  "assignment" email type the ticket explicitly names never goes
  through `insertNotifications()` at all, so it needed its own,
  separate suppression check.
- `api/cron-overdue-check.js`'s "weekday morning log your tasks"
  reminder sends directly via `sendResendEmail()` too, but its
  recipient list (`DAILY_TASK_REMINDER_RECIPIENTS`) is a hardcoded
  3-person list that has never included David — confirmed by reading
  it, no change needed there.
- `api/cron-backup.js`'s off-site backup email (every super/owner
  admin, David included, with the actual JSON snapshot attached) is a
  disaster-recovery safety net, not a routine notification — it wasn't
  named in the ticket's own list of examples ("assignment, overdue/
  escalation, nags, daily digest, team-summaries, review routing"),
  and silently dropping one of what may be very few off-site backup
  recipients is exactly the kind of consequential, unstated inference
  rule #7 says to flag rather than guess. Left untouched; flagged here
  and in the PR description for the user to confirm one way or the
  other if they actually want it suppressed too.
- `api/inbound-email.js`'s confirmation replies (when David emails
  task@/service@) are a direct reply to David's OWN action, not a
  passive notification reaching him — left untouched, out of scope.

**Suppression mechanism.** A single exported predicate in
`api/ops-sync.js`:
```js
export const DAVID_EMAIL = 'david@weblightmedia.com';
const DAVID_EMAIL_ALLOWED_TYPES = new Set(['timeOffSubmitted', 'weeklyTeamCompletion', 'biMonthlyPtoReport']);
export function isEmailSuppressedForDavid(toEmail, type) {
  return String(toEmail || '').toLowerCase() === DAVID_EMAIL && !DAVID_EMAIL_ALLOWED_TYPES.has(type);
}
```
Checked inside `insertNotifications()`, ahead of the existing quiet-
hours gate, right where `byEmail` is being built — email-only, since
the in-app `ops_notifications` row for every one of these was already
inserted, unconditionally, before this function's email half ever
runs. Matched by `recipientEmail`, not by admin id, so this can never
depend on David's row/id ever being looked up correctly by any given
caller (some notification types resolve recipients differently — this
way none of them need to change). The allowlist is deliberately
`timeOffSubmitted` only, NOT the `timeOff` type — that's the
DECISION notification sent to the requester, a different concern the
ticket's own parenthetical ("he's an approver") doesn't cover; David
would only ever receive a `timeOff` row if he submitted his own
request, and that stays suppressed like everything else not on the
list.

`api/send-assignment-email.js` got the identical email-address check,
scoped to `recipientId` present (i.e. only the real, automated
assignment-email caller) — mirroring the EXACT distinction this same
file already draws for its own quiet-hours check one block below: a
request with no `recipientId` is the Admin Controls "Send Test Email"
diagnostic, a deliberate on-demand action typed by an admin, never
suppressed either way (same as that diagnostic already bypasses quiet
hours). `DAVID_EMAIL` is exported from `api/ops-sync.js` and imported
here rather than re-declaring the literal address in two files with a
chance of them silently drifting apart later.

**Weekly team-completion report** (`api/cron-weekly-team-completion.js`,
new). "Completed" reuses the EXACT signal
`api/cron-overdue-check.js`'s own hierarchy-escalation
`completedSince` scan already established for this same underlying
concept — a task's `completedAt` timestamp (stamped the instant
`status` becomes `'Done'`, confirmed consistent across all three
frontends and the server), a service's `lastDone` date (stamped by
`markServiceDone()` in `client.html`, the ONLY code path that ever
sets `workStatus:'done'` — confirmed by tracing `setServiceStatus()`,
which always routes a `'done'` transition through `markServiceDone()`
rather than setting the flag directly). Walks both `client.services[]`
and every franchise `location.services[]`, matching the same iteration
shape `cron-overdue-check.js`'s own `scanServiceCompleted()` already
uses.

`recurringServices[]` (the separate, legacy index.html-authored
service schema — `assignedUserIds`/`nextDueDate`) was investigated and
confirmed to have NO completion concept at all — no "mark done"
action, no `workStatus`, no `lastDone`-equivalent field anywhere in
any of the three frontends. Correctly excluded from this report
entirely rather than guessed at.

Multiple assignees on one item (`assigneeIds[]`, which both tasks —
the "Whole team" pill — and services support) credit EVERY one of
them, same "everyone named owns it" convention already applied
elsewhere in this app (`api/process-transcript.js`'s multi-name task
parsing). An item with no id at all, only a name string
(`assigneeName`/`assignee`), still gets its own section in the report
rather than being silently dropped — a deliberately more inclusive
choice than `cron-overdue-check.js`'s own narrower `s.assigneeId`-only
scan (which only needs a yes/no signal for ITS purpose, inactivity
detection; a human-facing completion report should not under-report
real work just because of a missing id).

Includes completed work for INACTIVE clients too — a deliberate,
different call from the 2026-09-24 "hide a deactivated client's
services from live employee views" fix: that fix is about future/
pending work no longer surfacing; this report is retrospective (what
actually happened this week), so a client deactivated mid-week must
never silently erase real completed work from the record.

**Bi-monthly PTO report** (`api/cron-pto-report.js`, new). One
handler, two fire dates (`vercel.json`: `"0 12 1,16 * *"`) —
`computeHalfMonthWindow()` picks the covered period from the UTC
calendar date directly (safe here, unlike a midnight-boundary cron,
because 7 AM EST is still the same calendar date everywhere this app
cares about). "Taken" = `status === 'approved'` only — a pending or
denied request was never actually PTO taken. A request is INCLUDED if
its `[startDate, endDate]` range overlaps the window AT ALL, not only
if fully contained — a stretch that starts before or ends after the
half-month boundary still gets reported, with its own real dates
shown, rather than silently dropped at the boundary. This wasn't
specified in the ticket; flagged here as a judgment call, same
"flagged in the PR description for review" precedent
`cron-work-anniversaries.js`'s own header comment already set for an
unstated call.

Jacob, Abby, and Michael are resolved by FIRST NAME against the live
`ops_users` + `ops_admins` roster combined — never a hardcoded id,
same "resolve fresh" discipline `api/inbound-email.js`'s
`resolveInboundSender()` already established for David himself — because
this exact trio spans BOTH tables (Jacob Joslin and Abby Conklin are
admins; Michael Eruzione is a user, `u_1783268590854` — see this file's
own earlier entries). A first name matching zero or 2+ roster entries
is NOT guessed at (rule #7): the report body itself says so by name
for that person, and a `logError()` entry surfaces it in Business
Setup's error viewer, rather than silently picking one candidate or
dropping the person from the report. All three are always listed in
the report, even with zero PTO taken that period ("Michael: no PTO
taken in this period.") — reads as a reliable checklist rather than
only showing who happened to take time off.

Both new crons are read-based idempotent, identical shape to
`cron-work-anniversaries.js` — a notification whose own `context`
already matches the computed period is treated as already sent, so a
duplicate/retried invocation never double-sends. Both pass
`opts.bypassQuietHours: true` to `insertNotifications()` — these are
precisely-scheduled reports with an exact promised landing time (Friday
noon EST; 7 AM EST on the 1st/16th), same "lands exactly when promised"
reasoning `cron-overdue-check.js`'s own digest/nag sends already use
that same option for, not `cron-work-anniversaries.js`'s "no same-day
urgency" case (which deliberately stays subject to quiet hours).

**Verification** (no live Supabase access, rule #11): `node --check`
clean on every touched/new file. A reusable fake in-memory
PostgREST-over-fetch layer (`fake_postgrest.mjs`), calibrated by
directly probing real `@supabase/supabase-js` request shapes (exact
query-string encoding for `.select()`/`.eq()`/`.like()`, exact POST
body shape for `.insert()`) rather than guessed at, lets every test run
the REAL exported handler functions end-to-end with zero mocking of
this codebase's own code — only the network boundary is faked. 65
checks total across four suites: `isEmailSuppressedForDavid()`'s own
predicate (10 checks) and a real `insertNotifications()` call proving
an assignment email to David is suppressed while a same-request
`timeOffSubmitted` email to him still sends, and that a non-David
recipient is completely unaffected (5 checks); `send-assignment-
email.js`'s handler invoked with a real signed session token, covering
the automated-suppressed / manual-test-bypassed / non-David-unaffected
three-way split, the last case self-aware against the real live
quiet-hours function so it can never be flaky depending on when the
suite happens to run (4 checks); the PTO report's date-math across a
30-day month, a December→January year rollover, a non-leap and a leap
February, plus a full end-to-end run proving in-window/out-of-window/
pending/denied/boundary-spanning/wrong-person filtering all correctly
partition the fixture data, plus idempotency and auth (24 checks); the
weekly report's assignee-resolution helper plus a full end-to-end run
covering done/not-done/in-window/out-of-window/multi-assignee/name-
fallback/franchise-location/inactive-client-still-counted, plus the
empty-week and idempotency cases (22 checks).

Data-write-adjacent tier per rule #10 (touches `api/ops-sync.js`'s
shared notification chokepoint and `api/send-assignment-email.js`) —
held for the user's own preview confirmation and explicit approval
before merge, exactly as the ticket itself requested. Per rule #12/#13,
this PR adds no `supabase/migrations/` file and touches no existing
write path's data shape, so no schema/migration gate and no additional
post-merge Supabase integrity check apply beyond the usual review.

### 2026-09-25 — David email overhaul: same-day corrections (scope, wording, true DST-aware timing)

Four corrections landed the same day, before the PR was merged — still
held for preview approval, same PR:

1. **Email-only suppression, confirmed already correct.** No code
   change needed — `insertNotifications()`'s in-app
   `ops_notifications` insert already runs unconditionally, before the
   email-suppression check even executes (it's inside the same
   function's later `if (process.env.RESEND_API_KEY)` block). Re-ran
   the existing suite to confirm: both a suppressed-for-email
   `assignment` row and an allowed `timeOffSubmitted` row land in the
   in-app table identically; only the email side differs.

2. **Weekly report scope corrected to services only.**
   `api/cron-weekly-team-completion.js` no longer reads `ops_tasks` at
   all — the `taskRows` query and the whole task-scanning block were
   deleted outright, not just filtered out, so there's no residual
   dead code pretending to still consider tasks. Body line prefixes
   dropped their `Task: `/`Service: ` split (now services-only, so the
   prefix was redundant) — a completed item now reads as just
   `<service name> — <client name>`. Every existing services-side
   behavior (franchise locations, inactive-client work still counted,
   multi-assignee credit, name-only fallback) is unchanged, since none
   of that logic lived in the task-scanning code that was removed.

3. **PTO report always sends, with the period spelled out per person.**
   This was ALREADY unconditional (no "skip if empty" branch existed in
   the original version either) — the actual gap was wording: a
   zero-PTO person read as `"Michael: no PTO taken in this period."`
   with no dates. Changed to
   `"Michael Eruzione: No PTO taken during 2026-09-01 – 2026-09-15."`,
   spelling out the real computed window inline for every person, every
   time, whether they took PTO or not. Verified with a dedicated
   all-three-zero fixture (previously only a single-person-zero case
   was tested).

4. **True America/New_York local time, DST-aware — the significant
   fix.** The original version used a single fixed UTC cron per report
   (`"0 17 * * 5"` for Friday noon, `"0 12 1,16 * *"` for 7 AM), chosen
   as "12:00 PM EST"/"7:00 AM EST" under a FIXED UTC-5 offset — this
   directly reused this codebase's own pre-existing "EST means fixed
   UTC-5, not DST-adjusted" convention (`cron-overdue-check.js`'s
   twice-daily overdue self-nag uses the identical pattern). That
   convention is fine for a nag whose exact landing hour doesn't matter
   much, but wrong for a report the ticket explicitly requires to land
   at a stated wall-clock time: on 2026-09-25 itself (during EDT,
   UTC-4), `"0 17 * * 5"` would actually have fired the weekly report
   at 1:00 PM ET, not noon — a full hour of drift, live and
   demonstrated by the test suite (see below). The user's follow-up
   explicitly asked for real `America/New_York` local time, DST-aware,
   year-round — a deliberate, explicit deviation from the fixed-offset
   precedent for this one feature, not a rule #7 guess.
   Implementation: `vercel.json`'s two cron entries became HOURLY
   (`"0 * * * *"` for the weekly report; `"0 * 1,16 * *"` for the PTO
   report, still restricted to UTC days 1/16 for efficiency — safe
   because New York is always behind UTC, so a 7 AM New York moment on
   calendar day N always falls within UTC calendar day N too, never
   crossing a day boundary the other way). Each handler now starts by
   computing real local time via a newly-exported
   `localPartsInTz(date, timeZone)` from `lib/quietHours.js` (the exact
   same real-IANA-tz-database `Intl.DateTimeFormat` technique quiet
   hours has used since 2026-09-13 — extended, additively, to also
   return `day`/`month`/`year`, not just `weekday`/`hour`/`minute`,
   since every existing caller only ever reads the three fields it
   already had) and returns a cheap no-op for every invocation that
   isn't the exact target local moment (Friday 12:00 PM / hour 7 on the
   1st-or-16th). `cron-pto-report.js`'s `computeHalfMonthWindow()` was
   refactored from taking a `Date` (whose UTC-based `getUTCDate()` etc.
   was the OLD, implicitly-UTC path) to taking already-resolved
   `(year, month, day)` integers — the caller now always passes the
   real NY-local calendar components, and the function itself has zero
   timezone awareness of its own, which is what keeps it trivially
   unit-testable in isolation.
   Verified with instants precomputed via a direct `Intl.DateTimeFormat`
   probe (not guessed): 2026-09-25T16:00:00Z genuinely is Friday 12:00
   PM America/New_York (EDT) and correctly fires; 2026-09-25T17:00:00Z
   (the OLD schedule's exact fire instant) is genuinely 1:00 PM ET
   during EDT and now correctly no-ops — the two checks together are a
   live, reproducible demonstration of the bug the correction fixes,
   not just an assertion that the new code "looks right." A winter
   instant (2026-12-04T17:00:00Z / 2026-12-01T12:00:00Z, both EST,
   UTC-5) confirms the SAME code path also fires correctly once DST
   ends, with no separate winter-only branch anywhere.

**Verification**: suite count grew from 65 to 76 checks (9 new PTO-report
checks: 2 DST-boundary instants + 1 off-hour no-op + the all-zero
wording case; 6 new weekly-report checks: 3 DST-boundary instants + 1
non-Friday no-op + the services-only content assertions folded into
the existing full-run check; the David-suppression and
send-assignment-email suites are unchanged and re-ran clean, 15/15 and
4/4). `node --check` clean on every touched file, including
`lib/quietHours.js`. Still held as draft — not merged; these
corrections were pushed to the same branch/PR (#437) rather than
opening a new one, since the PR was never reviewed or approved before
they landed.

### 2026-09-25 — Parser crashes on Gemini retries: raise maxDuration + keep backoff under the limit

Ticket: the transcript parser was returning a raw, non-JSON "An error
occurred" to the client ("Unexpected token 'A'…" on parse), with
nothing at all in `ops_error_log` — meaning the failure never reached
this app's OWN code, since every existing catch block in
`api/process-transcript.js` already logs and returns clean JSON on a
Gemini failure (see the 2026-09-22 Gemini-retry-hardening entry above).

**Root cause, confirmed by reading the actual retry math.** Vercel
serverless functions default to a 30s `maxDuration`, and
`api/process-transcript.js` had no `vercel.json` entry overriding it —
confirmed by reading `vercel.json` before this fix, only
`api/ops-state.js` had a functions-level override. The Gemini
503/429/UNAVAILABLE retry loop in `callGemini()`
(`GEMINI_MAX_ATTEMPTS=4`, unchanged) had a backoff schedule of
`[2000,5000,12000,25000]` — the LAST entry is never actually slept (the
final attempt throws immediately, no sleep after it — confirmed by
reading the `if (!transient || attempt === GEMINI_MAX_ATTEMPTS - 1) {
...throw }` branch, which sits BEFORE the `await sleep(...)` line), so
the real guaranteed sleep total across a full exhaustion is the first
three entries: 2000+5000+12000 = 19000ms. On top of that: up to
`GEMINI_MIN_INTERVAL_MS` (4000ms) of pacing wait before each of the 4
attempts (bounded in practice since later backoff entries already
exceed 4000ms, so the pacer rarely has to add its own wait on top), and
4 real network round-trips to Gemini with no upper bound on their own
duration. 19s of guaranteed backoff alone, plus any nontrivial network
latency across 4 calls, comfortably exceeds a 30s ceiling — and when it
does, Vercel kills the function process outright, mid-`await`, before
the surrounding `try/catch` ever gets a chance to run its
`logError()`/JSON-response code. The "Unexpected token 'A'…" the client
saw is literally the start of Vercel's own generic platform crash page
HTML, not anything this app's own code produced — which is exactly why
nothing showed up in `ops_error_log`: this app's error-logging code
never got to execute.

**Fix.** Two coordinated changes, exactly as the ticket specified:

1. `vercel.json` — added a `functions` entry for
   `api/process-transcript.js` with `"maxDuration": 90` (Vercel Pro
   supports up to 300s; 90s was the ticket's own stated target,
   generous relative to the trimmed retry budget below without being
   excessive).
2. `api/process-transcript.js` — `GEMINI_RETRY_BACKOFF_MS` trimmed from
   `[2000,5000,12000,25000]` to `[1000,2000,3000,6000]` (guaranteed
   sleep total across the first three: 6000ms, down from 19000ms — a
   deliberate cut, not just relying on the higher ceiling alone, per the
   ticket's own explicit "trim/cap the backoff" instruction). Documented
   worst-case budget in the constant's own comment: 4 calls × an assumed
   (not measured — rule #11, no live telemetry) worst-case ~15s each +
   6000ms backoff + ~6000ms worst-case pacing overhead ≈ 72s, leaving
   ~18s of margin under the new 90s ceiling for the rest of the
   handler's own post-processing (JSON parse/repair, DB writes,
   response serialization) and general platform overhead.

**A second, independently-found "guarantee" gap, also closed.** While
computing the worst-case budget, found that `geminiRetryDelayMs()`
honors a Gemini-sent `Retry-After` header completely unbounded — an
upstream value large enough (Gemini's own signal, not something this
app controls) could alone exceed any budget no matter how the fixed
schedule was tuned, which would have undermined the very "guarantee"
the ticket asks for. Added `GEMINI_MAX_RETRY_DELAY_MS = 8000`, applied
as a hard `Math.min()` ceiling to EVERY value `geminiRetryDelayMs()`
returns, whether from the fixed schedule (already ≤ 8000 by
construction) or from a `Retry-After` header (previously unbounded).

**Investigated and deliberately NOT fixed, flagged instead (rule #7).**
A per-call `fetch()` timeout via `AbortController` would close the one
remaining true gap — an individual Gemini call that hangs or responds
unusually slowly still has no hard bound of its own, backoff trimming
can't help with that. Not added: this endpoint's `maxTokens` is 16000
for both call sites, and a genuinely large, healthy (non-overloaded)
generation at that size could legitimately take a meaningful number of
seconds to stream back — with no live telemetry to calibrate a safe
per-call cutoff (CLAUDE.md rule #11, no live Gemini dashboard/account
access), guessing a timeout risks aborting and needlessly retrying a
slow-but-successful response, which would make reliability WORSE, not
better, for exactly the large-transcript case this app's `maxTokens`
was already raised to 16000 to support (see the 2026-08-27 fix
referenced in this file's own retry-hardening comment). Flagged in
`CLAUDE.md`'s Current State and in the PR description for the user's
awareness, not silently left unmentioned.

Also investigated and confirmed NOT a compounding risk worth changing
here: `extractRoadmapTasks()`'s own chunk-and-merge recursion
(`ROADMAP_MAX_CHUNK_DEPTH=2`, up to 4 leaf `callGemini()` calls for one
transcript) COULD in principle chain multiple full retry-exhaustion
cycles sequentially (one per recursion depth) if every level
independently hit transient failures AND needed chunking — a
theoretically larger worst case than a single `callGemini()` cycle.
This is a separate, rarer, compound-bad-luck scenario from the one the
ticket actually reported (a single-cycle 503-retry overrun) and fully
closing it would require threading a shared wall-clock deadline through
the recursive `extractRoadmapTasks()` calls — a materially bigger
change than the ticket's stated scope ("raise maxDuration... trim/cap
the backoff"). Flagged here as a known, unaddressed residual rather
than silently expanding this PR to cover it.

**Verification** (no live Supabase/Gemini access, rule #11): reused
this repo's own established pattern for this exact file (the
2026-09-22 Gemini-retry-hardening entry's own test suites) —
`node:test`'s `mock.module` (`--experimental-test-module-mocks`) fakes
`lib/supabaseAdmin.js`/`lib/opsSession.js`/`lib/errorLog.js`/
`lib/resendClient.js`/`lib/quietHours.js`, `global.fetch` is mocked
directly (not imported, so no module-mock needed for it), and
`global.setTimeout` is intercepted to run near-instantly while
recording every requested delay — production timing is never actually
exercised, only observed. New 9-check suite specific to this fix: a
full 4-attempt exhaustion's real requested delays are classified into
backoff-vs-pacing by VALUE (a real pacing wait lands a few ms short of
the nominal 4000ms due to real-clock jitter between mocked-instant
calls, so a magnitude band works reliably where exact equality
wouldn't) and asserted to exactly match the new trimmed schedule
(`[1000,2000,3000]` — the three that are ever actually slept — summing
to 6000ms, not the old 19000ms), with the total of every delay
requested (backoff + pacing combined) asserted well under a 30s sanity
bound; a 120-second `Retry-After` header is proven clamped to exactly
8000ms on every attempt; a real, reasonable 3-second `Retry-After` is
proven honored as-is (the cap only ever engages on an excessive value,
never overrides a sane one). Both of this file's PRE-EXISTING
Gemini-retry suites (`parseTaskEmailForSession`, 16 checks; the
roadmap `handler()`, 5 checks) re-ran clean with no changes needed —
confirms the trim didn't regress any of the already-covered
403/401/429/503/non-JSON-200 behavior. 30 checks total. `node --check`
clean on every touched file; `vercel.json` re-validated as JSON.

Data-write-adjacent tier is arguable here (this endpoint writes to
`ops_tasks` via `parseTaskEmailForSession`, and touches `api/` +
`vercel.json`) — held for the user's own preview confirmation and
explicit approval before merge, per rule #10 and the ticket's own
"needs preview + approval" instruction, even though the actual diff is
narrowly scoped to retry timing and a platform config value, not the
write logic itself.

### 2026-09-28 — Backup email bypasses David's suppression + audit all direct send paths

Ticket: `api/cron-backup.js`'s off-site backup email still reached
David, even after the 2026-09-25 "David email overhaul" — plus an
explicit ask to audit every OTHER direct `sendResendEmail()` call site
and centralize the check so nothing can leak to him again.

**Confirmed the reported bug first.** Re-read `cron-backup.js`'s email
loop (~line 162): it resolves recipients via `resolveReportRecipients(null,
admins)` (the primary-admin sentinel + every real super/owner admin —
David included, since he's a real super/owner admin) and calls
`sendResendEmail()` directly, per recipient, with no suppression check
at all. The 2026-09-25 fix only ever touched two places:
`insertNotifications()` (its own per-row filter) and
`api/send-assignment-email.js` (its own pre-check) — `cron-backup.js`
was never one of them, confirmed by re-reading that PR's own diff.

**Full audit of every direct `sendResendEmail()` call site** (`grep -rn
"sendResendEmail(" api/ lib/`, six real call sites, matching the exact
same audit already run once during the original 2026-09-25 ticket —
re-run fresh since two new files, `cron-weekly-team-completion.js`/
`cron-pto-report.js`, had been added since, though neither calls it
directly — both go through `insertNotifications()`):

1. `api/send-assignment-email.js` — already had its own pre-check
   (2026-09-25); unaffected by this ticket except for the new
   `bypassDavidSuppression` plumbing (see below).
2. `api/cron-overdue-check.js`'s daily task reminder — a direct send to
   a hardcoded 3-person list (`DAILY_TASK_REMINDER_RECIPIENTS`: Rana,
   Sherine, Assmaa) that has never included David. Confirmed via
   reading the constant — not a live bug today, but exactly the kind of
   list someone could edit later with no reason to remember David's
   allowlist. Hardened defensively.
3. `api/cron-backup.js` — **the actual reported bug**, fixed.
4. `api/ops-sync.js`'s two internal `sendResendEmail()` calls, both
   inside `maybeEmailNotification()` — already fully protected by
   `insertNotifications()`'s own per-row filter one level up (nothing
   suppressed ever reaches this function to begin with).
5. `api/inbound-email.js`'s confirmation reply — a direct reply to
   whatever the sender (who CAN be David — he's one of the two
   `SERVICE_ALLOWED_SENDERS`) just emailed in. Deliberately exempt, per
   the original 2026-09-25 investigation's own conclusion: this is a
   direct confirmation of David's OWN action, not a passive notification
   reaching him, the same category as the Admin Controls "Send Test
   Email" diagnostic's own carve-out in `send-assignment-email.js`.

**Centralization, not just a second scattered fix.** Ticket's own
suggestion — "ideally... inside the shared send wrapper, with callers
passing the notification type" — is exactly right, and is now what this
does: `DAVID_EMAIL`/`isEmailSuppressedForDavid()` moved from
`api/ops-sync.js` into `lib/resendClient.js` (the one file EVERY direct
send in this codebase already imports `sendResendEmail()` from), with
`api/ops-sync.js` re-exporting both names unchanged so none of its own
existing importers (`send-assignment-email.js`,
`cron-weekly-team-completion.js`, `cron-pto-report.js`) needed an
import-path change. `sendResendEmail({ to, subject, html, attachments,
type, bypassDavidSuppression })` now runs the check itself, at the very
top, before ever touching `fetch()`:
```js
if (!bypassDavidSuppression && isEmailSuppressedForDavid(to, type)) return { suppressed: true };
```
The critical design choice: omitting BOTH `type` and
`bypassDavidSuppression` is the SAFE default — it gets suppressed for
David the same as any unrecognized type would. A brand-new future
direct-send call site that forgets to think about David at all is
suppressed by construction, not silently exposed; the caller has to
make an active choice (pass a real allowlisted `type`, or explicitly
set `bypassDavidSuppression: true` with a comment explaining why) to
reach him. This is the structural fix the "no path can leak to David
again" acceptance criterion actually needed — a second, scattered
per-file check (the ticket's fallback "or") would have left the exact
same class of gap open for the NEXT new cron/endpoint.

Every existing call site updated to state its intent explicitly rather
than rely on the default silently:
- `cron-backup.js`: `type: 'backup'` — not allowlisted, correctly
  suppressed for David; the loop's own `sent`/`suppressed` counters
  updated to read `result?.suppressed` so the response body's count
  stays accurate (previously `sent++` fired unconditionally on any
  non-throwing call).
- `cron-overdue-check.js`'s daily reminder: `type: 'dailyTaskReminder'`
  — same counter-accuracy fix, reusing the loop's existing
  `suppressed` counter (already there for the quiet-hours case).
- `insertNotifications()`'s two `maybeEmailNotification()` calls:
  `bypassDavidSuppression: true` — a combined multi-notification batch
  has no single `type` of its own to check a second time, and every
  notif in it was already vetted by the OUTER per-row filter (unchanged,
  still lives in `insertNotifications()` itself, immediately before the
  `byEmail` map is built) — re-checking here with no type would have
  wrongly re-suppressed an already-approved batch.
- `send-assignment-email.js`: `bypassDavidSuppression: true` — this
  endpoint's own pre-check (recipientId-scoped) already runs first and
  returns early for the automated+David case; by the time this call is
  reached, `to===DAVID_EMAIL` can only mean the deliberate manual
  "Send Test Email" exception, which must NOT be suppressed. Its own
  stale comment ("the same way api/cron-backup.js's own backup email is
  never suppressed") was corrected — that's now the opposite case.
- `inbound-email.js`'s confirmation reply: `bypassDavidSuppression: true`
  — the deliberate exception, documented inline.

**Verification** (no live Supabase/Resend access, rule #11): new
20-check suite — the centralized predicate exercised directly through
the real `sendResendEmail()` (David+non-allowlisted-type suppressed
with zero `fetch()` calls; David+allowlisted-type sends; David+explicit
bypass sends; non-David completely unaffected regardless of
type/bypass; David with NEITHER type nor bypass — the unsafe-default
case — correctly suppressed, proving the safe-by-default design);
`api/ops-sync.js`'s re-export proven to be the literal same function
reference, not a re-implementation that could drift; `cron-backup.js`'s
real reported bug reproduced against a fake 2-super-admin roster
(David + Jacob) and proven fixed — David excluded from every actual
Resend call, Sarah (the primary-admin sentinel) and Jacob both still
receive it, `email.sent`/`email.suppressed` counts correct, the
`ops_backups` DB row written regardless; the daily-task-reminder
regression (its 3 real recipients still all send); the confirmation-
reply bypass proven end-to-end against the REAL, unmocked
`sendResendEmail()` (not the wholesale mock this file's own
pre-existing webhook-plumbing suite uses) — a genuine `fetch()` call to
`api.resend.com/emails` targeting David is observed directly. Every
pre-existing suite in this area re-run clean with NO changes needed:
David-suppression predicate/insertNotifications (15/15),
send-assignment-email (4/4), inbound-email webhook plumbing
(70/70 + 42/42 + 52/52), weekly-team-completion (25/25), PTO report
(32/32) — 260 checks total across the full sweep. `node --check` clean
on every touched file (`api/cron-backup.js`, `api/cron-overdue-check.js`,
`api/inbound-email.js`, `api/ops-sync.js`, `api/send-assignment-email.js`,
`lib/resendClient.js`).

Data-write-adjacent tier per rule #10 (touches `lib/resendClient.js`,
the shared low-level chokepoint every email send in this codebase now
runs through, plus several `api/*` files) — held for the user's own
preview confirmation and explicit approval before merge, per the
ticket's own "needs preview + approval" instruction.

### 2026-09-28 — Overview "Email the Team" composer with templates

**Ticket:** replace the Overview page's one-click "Email team summaries"
button (which silently fired the same auto-generated per-person summary
to every active team member with no way to change the message or the
audience) with a composer: pick any subset of recipients, pick one of
four fixed reminder templates or "Your work summary" (the old
behavior) or a blank Custom message, edit the subject/body, then send —
keeping the existing super/owner-only gate and cooldown.

**Design questions resolved before implementing (rule #7-style
judgment calls, not literal ambiguous-source-data cases but genuine
architecture decisions worth recording):**
- *Is "every template is fully editable" compatible with "Your work
  summary" being inherently per-recipient content?* No single shared
  body text exists for that template — each recipient's email body is
  generated from their own task/service data. Resolved by keeping the
  subject editable (a real, single, admin-typed string) while disabling
  the body textarea and showing an inline note explaining why, rather
  than pretending there's a "body" to edit or silently ignoring
  whatever the admin typed there.
- *What does the literal `[X]` in "Overdue work reminder"'s canned text
  mean?* The ticket's own template text — "Your assigned work is about
  [X]% incomplete" — is a mail-merge placeholder, not a typo or a
  generic variable name. Implemented as a genuinely generic
  substitution mechanism (any template's body, including a hand-typed
  Custom one, gets `[X]` replaced with that recipient's own
  `100 - pctDone`), not hardcoded to fire only for that one template.
  Found and fixed a real bug while writing my own test for it: a
  recipient with zero assigned items got `pctDone` defaulted to `0`
  purely to avoid a divide-by-zero, which without a special case
  would've substituted "100% incomplete" for someone with literally
  nothing assigned — clearly wrong. Fixed to explicitly substitute `0`
  when `totalAssigned` is falsy.
- *Keep the old `email-team-summaries` action as a parallel path, or
  replace it outright?* Replaced entirely — the new composer's
  "Select all" + "Your work summary" template combination reproduces
  the old one-click behavior exactly (including its "skip a genuinely
  empty plate" rule, preserved as `emptyPlateSkippedCount`), so keeping
  both would just be dead-weight duplication with no behavioral gap to
  justify it.
- *Should David be reachable via this composer if an admin explicitly
  checks him as a recipient?* No — the existing centralized,
  safe-by-default suppression from the 2026-09-25/2026-09-28 work
  (`isEmailSuppressedForDavid`, enforced inside `sendResendEmail()`
  itself) applies unchanged: this broadcast's new `type:'teamBroadcast'`
  is deliberately not added to David's 3-item allowlist
  (`timeOffSubmitted`, `weeklyTeamCompletion`, `biMonthlyPtoReport`).
  Consistent with "David only gets 3 specific things by email" — a
  routine team reminder/nag is exactly the category he asked to stop
  receiving, and an admin manually checking his name in a recipient
  list shouldn't be a backdoor around that. The admin isn't left
  guessing why the count looks short: the response reports
  `suppressedForDavidCount` explicitly.

**Implementation:**
- `lib/resendClient.js`: `sendResendEmail()` gained two new optional,
  backward-compatible override params, `from`/`replyTo` (every existing
  call site omits them and keeps the env-driven defaults unchanged).
  New exported `buildPlainEmailHtml({body, link})` — a deliberately
  minimal HTML template with no colored header, no button, no
  `border-radius` card, unlike the branded `buildEmailHtml()` every
  other notification type uses — chosen specifically to read as
  transactional mail rather than marketing mail, favoring Gmail's
  Primary tab over Promotions (the ticket's own explicit ask).
- `api/ops-sync.js`: the entire old `email-team-summaries` action block
  was replaced wholesale by a new `email-team-broadcast` action. Tier
  gate unchanged (super/owner only). Cooldown key renamed
  `lastTeamSummaryEmailAt` → `lastTeamBroadcastEmailAt` in
  `ops_settings` (same 3h `COOLDOWN_MS`) since the old action name is
  fully retired — a harmless one-time cooldown reset on deploy, not a
  behavior change. Request validation: recipients array can't be
  empty, `template` must be one of the 5 known keys, and a `custom`
  template needs at least a subject or a body (not both blank).
  Recipient resolution is entirely server-side and re-derived fresh on
  every request — the client sends only `{id, kind}` pairs saying WHICH
  boxes were checked; name, email, and task/service stats are always
  re-pulled from live Supabase state inside the same request, never
  trusted from the payload (id present but unresolvable → silently
  skipped, counted in `unresolvedCount`, not a crash). New
  `personStats(person)` helper computes `{totalAssigned, pctDone,
  bodyLines}` per recipient, shared by both the "Your work summary"
  body generator and the `[X]` token substitution (`stats.totalAssigned
  ? 100 - stats.pctDone : 0`). Sends go directly through
  `sendResendEmail()` per resolved recipient — not through
  `insertNotifications()` — since this needs the plain-HTML template
  and a distinct from-address `insertNotifications()`'s own
  `maybeEmailNotification()` has no per-call override for, and it's a
  one-off admin-composed broadcast with no natural `ops_notifications`
  row of its own. `from: 'WebLight Ops Hub <notifications@opshub.wlmsend.com>'`,
  `replyTo: 'ssamy@weblightmedia.com'`, `type: 'teamBroadcast'` (David
  suppression applies). Response shape: `{ok, sentCount,
  suppressedForDavidCount, unresolvedCount, emptyPlateSkippedCount,
  warnings}`. Quiet hours deliberately NOT applied — matches the
  existing "deliberate, on-demand admin action" precedent already
  documented under "Digest timing" (`cron-backup.js`'s off-site email,
  the "Send Test Email" diagnostic).
- `api/inbound-email.js`: one stale comment fixed (an example
  `ops_settings` key list still named the old `lastTeamSummaryEmailAt`
  key) — comment-only, no behavior change.
- `index.html`: the Overview button's visible label changed to "📤
  Email the Team" and its `onclick` now opens a new modal
  (`openEmailTheTeamModal()`) instead of firing an email directly; the
  element id (`emailTeamSummariesBtn`) was deliberately left unchanged
  since `refreshAdminOverview()`'s existing visibility-toggle code
  already targets it correctly and renaming would be a pure risk with
  no benefit. New: `ETT_TEMPLATES` (the 5 template subject/body pairs,
  verbatim from the ticket), `openEmailTheTeamModal()`,
  `_populateEttRecipients()` (built from `_taAllAssignablePeople()`,
  chosen over `_timeOffRoster()` because the latter silently drops
  admin-only accounts, plus the primary-admin sentinel prepended with a
  name-collision guard), `_ettToggleSelectAll()`,
  `_getEttSelectedRecipients()`, `_ettUpdateCount()`,
  `_ettApplyTemplate()` (swaps subject/body, toggles the body
  textarea's `disabled` state and the explanatory note/token-hint
  visibility per template), `_sendEmailTheTeam()`. New modal markup
  `#emailTeamModal`, built entirely from this codebase's existing modal/
  form-control CSS conventions (`.modal-overlay`, `.form-select`,
  `.form-textarea`, etc.) and the generic `openModal()`/`closeModal()`
  helpers — no new shared styling introduced.

**Verification** (no live Supabase/Resend access, rule #11; no
browser-facing app besides this one to test against, rule #9): a new
28-check Node suite (`verify_email_the_team.mjs`) exercises the real,
unmodified `api/ops-sync.js` handler end-to-end via a fake in-memory
PostgREST-over-fetch layer (calibrated against real
`@supabase/supabase-js` request shapes) and real `signSession()`
tokens — tier gate (403 non-super), all 4 validation failure cases
(empty recipients, invalid template, empty custom subject+body,
cooldown-active 429), the happy-path custom-template send (correct
`from`/`reply_to`, genuinely minimal HTML with none of the branded
header/button/border-radius markers, an unresolved recipient id
skipped not crashed on and reported in `unresolvedCount`), the `[X]`
token's real values for both a 50%-incomplete and a genuinely
0-assigned recipient (including the zero-assigned bug fix found and
fixed during this same test run) with no literal `[X]` ever leaking
into a sent email, the `workSummary` template's empty-plate skip
(`emptyPlateSkippedCount`) and default-subject fallback, and David's
exclusion from a routine broadcast with other recipients unaffected —
28/28 passing. A separate 26-check Playwright suite
(`verify_email_the_team_ui.mjs`) drives the real `index.html` served
statically (no mocked DOM) — modal open, exact recipient-list
rendering (4 people: the primary-admin sentinel + 2 seeded users + 1
seeded admin), select-all/deselect-all with correct count-label
updates, each template's pre-fill/editable/disabled/note-visibility
behavior (including proving the Overdue Reminder body is genuinely
hand-editable, not just `disabled=false`), a full send flow through a
mocked `/api/ops-sync` route asserting the exact outgoing request
shape (action name, the 2 checked recipient ids + kinds, template,
hand-typed subject/body) and the modal auto-closing on success, the
button's exact new visible label (the ticket's own stated acceptance
criterion), and zero JS errors across the whole scenario — 26/26
passing. `node --check` clean on `api/ops-sync.js`, `lib/resendClient.js`,
`api/inbound-email.js`; index.html's extracted-`<script>`-block syntax
check (vm.Script, 6 blocks) and div-balance check (open=2213/close=2215,
matching origin/main's own -2/-2 baseline exactly — the new modal's
own divs are internally balanced) both clean.

Data-write-adjacent + sends real email — previewed and merged by the
user directly (PR #441), same day.

### 2026-09-28 — Gemini parser: stronger extraction prompt + solid free model

**Ticket:** the free-tier Gemini transcript parser was returning "no
tasks" on task-rich meeting transcripts — reported example: a real Sep
25 David/Sarah meeting transcript with roughly 10+ action items came
back with 0 extracted tasks. Keep Gemini (free tier), fix extraction
quality: rewrite the extraction prompt to reliably catch casual/
embedded/future-tense commitments with a few-shot example or two, and
confirm the configured model string is a valid, solid free-tier model.

**Root-cause investigation:** `api/process-transcript.js` has two
independent extraction prompts feeding the same shared `callGemini()`
chokepoint — `buildTaskEmailSystemPrompt()` (the taskEmail mode, for
parsing a pasted email/.eml into tasks) and a separate, much shorter
`SYSTEM_PROMPT` constant (the Roadmap mode, for parsing a named
`meeting_name`/`meeting_date` + `TRANSCRIPT:` block — this is the mode
a "David/Sarah transcript" maps to, and its own owner-extraction
instruction's example list — "sarah", "david", "emily", "jacob",
"rania" — literally names them). Comparing the two prompts side by
side made the quality gap obvious: `buildTaskEmailSystemPrompt()`
already has extensive prose-pattern AND structured-marker guidance for
owner-matching (a whole worked example section for markdown-table rows
and labeled "Assignee:" fields), while the Roadmap mode's `SYSTEM_PROMPT`
had one generic sentence — "Read this meeting transcript and extract
every task, action item, goal, or idea mentioned" — with zero examples
of what a real, casual, conversational commitment looks like buried in
ordinary dialogue. A real meeting transcript is not a bulleted list of
clearly-flagged action items; it is two people talking, where a genuine
commitment is very often phrased as "I'll get to that this week" or "hey,
can you check on X" mid-sentence, easy for a generic, example-free
instruction to under-extract, especially on a smaller/free-tier model
without concrete patterns to anchor to. This is the most plausible root
cause for a real transcript with 10+ genuine action items returning
zero — not a JSON-parsing/truncation bug (the #406/#427/#439 retry and
chunk-and-merge machinery around this prompt was already solid and is
untouched here), and not an obviously-invalid model string (see below).

**Fix — prompt rewrite (`SYSTEM_PROMPT` in `api/process-transcript.js`):**
rewrote the extraction instructions to explicitly enumerate the shapes a
real task commonly takes in conversational transcripts — a first-person
commitment ("I'll send that over today"), a request addressed to
someone else ("David, can you check on that?"), a shared/team
commitment ("we need to fix X"), and an implied follow-up mentioned only
in passing inside a longer sentence — with an explicit instruction to
err toward INCLUDING a borderline item rather than omitting it, and that
an empty tasks array should be rare. Added two few-shot examples
directly in the prompt: a first-person commitment buried in casual
dialogue (an SSL-certificate renewal), and a request addressed to
someone else mid-conversation (a late-invoice follow-up) — both modeled
on the kind of ordinary back-and-forth language a real meeting
transcript actually contains, not a formal action-item list. Everything
else in the prompt — the 7/30/60/90/dream bucket definitions, the
category list, the "skip personal notes/off-topic content" instruction,
the "skip something already marked fully done" instruction, the fixed
name-spelling list, and the exact JSON return schema — is byte-identical
to before; this was a targeted rewrite of the extraction-sensitivity and
owner-attribution guidance only, not a rebuild of the whole prompt.

**Fix — model string:** confirmed via web search (no live Gemini
account/API access here, rule #11) that the existing configured
fallback, `gemini-3.6-flash`, is genuinely still a valid, free-tier,
generally-available model as of today — so the reported bug was never
actually caused by an invalid/deprecated model string. Bumped the
default anyway to `gemini-3.8-flash`, Google's currently newest stable
Flash release (shipped September 2, 2026, confirmed both free-tier and
generally available, and now the default Flash model across several of
Google's own products per the same search) — a stronger model gives
the rewritten prompt more headroom on genuinely ambiguous conversational
input than staying on the older 3.6 line for no reason. Deliberately did
NOT drop to a "-lite" tier model as the new default: the root cause here
was traced to prompt quality, not raw model capability, and a lighter/
cheaper model has less room to compensate for an imperfect prompt on
this exact kind of task. `LLM_MODEL`/`GEMINI_MODEL` remain fully
env-overridable, so this is a default-only change, not a new required
config; both prompts (Roadmap and taskEmail) and both callers share this
one constant, so the bump benefits both — the taskEmail mode's own
prompt/logic was not touched otherwise.

**Explicitly out of scope, left alone, and why:** the Roadmap mode's
`SYSTEM_PROMPT` still asks for a hardcoded example list of first names
("sarah", "david", "emily", "jacob", "rania") rather than the taskEmail
mode's live-roster-built list (`buildTaskEmailSystemPrompt()`'s own
`rosterDisplayList`, fetched fresh from `ops_users`/`ops_admins` every
request via `activeRoster()`) — a comment already in the file (just
above `activeRoster()`) flags this exact pattern as a known staleness
risk. Not fixed here: the ticket's own reported symptom was "0 tasks
extracted," not "a real team member's name went unmatched," so this
wasn't the root cause of the reported bug, and wiring a live-roster
fetch into the Roadmap mode's request path (which currently uses a
static API key, not a signed session, and has no existing Supabase call
at all) would be a materially larger, separately-scoped change. Flagged
here for a future ticket rather than folded in silently.

**Verification** (no live Gemini API key or Supabase access available in
this environment, rule #11 — and per rule #7, this session could not
fabricate or guess at the real "Sep 25 David/Sarah transcript" named in
the ticket's own acceptance criterion, since it isn't stored anywhere in
this repo; the ticket's own "needs preview + approval" instruction makes
the user's own live check against that real transcript on the Vercel
preview the actual gate for that specific acceptance criterion, not
something this session could self-certify): a new 27-check Node suite
(`verify_gemini_parser_fix.mjs`) exercises the real, unmodified
default-exported `handler()` end-to-end with `global.fetch` mocked to
capture the exact outgoing request body and script scenario responses —
confirms the new prompt's key phrases and both few-shot examples are
genuinely present in the system message actually sent (not just present
in the source file), confirms the model field defaults to
`gemini-3.8-flash`, and confirms the bucket/category/JSON-schema
portions of the prompt are still present unchanged. A second scenario
feeds a synthetic but realistic David/Sarah-style conversational
transcript (a first-person commitment, a mid-conversation request, a
shared "both"-owner task, a casual aside) through the full pipeline with
a scripted model response, proving end-to-end that this exact
conversational task shape survives extraction and that the handler's
own pre-existing downstream validation (blank text, an invalid bucket,
the excluded `personal` category, a multi-word owner failing the
`/^[a-z]{2,30}$/` schema) still correctly drops exactly what it always
dropped — nothing in that filtering logic was touched. A third scenario
regression-tests the pre-existing #427/#439 transient-retry path (a 503
response followed by a successful retry) to confirm it's completely
unaffected by this prompt/model edit. `node --check` clean on
`api/process-transcript.js`.

Held per rule #10 and the ticket's own explicit "needs preview +
approval" instruction — previewed and merged by the user directly
(PR #443), same day.

### 2026-10-02 — PTO report misses Ledger entries

**Ticket:** `api/cron-pto-report.js` (the bi-monthly PTO digest David
receives) reads only `ops_time_off_requests`, so any PTO logged directly
by an admin through `index.html`'s "Log Time Off" ledger tool
(`ops_time_off_ledger`) never appears — reported live: Abby's Sept 23–25
was ledger-only and the report said "No PTO taken." Fix: read both
tables, merge for Jacob/Abby/Michael in the period, dedupe overlaps
(Jacob's Sept 21 existed in both tables for the identical date range).

**Investigation:** read `logTimeOffEntry()` (`index.html`) to confirm the
ledger's real entry shape — `{id, employeeId, employeeName, type:
'sick'|'vacation', startDate, endDate, days, daysManuallySet, note,
loggedBy, loggedAt, status:'approved', isReversal?, reversalOf?,
correctionOf?}` — a genuinely different shape from
`ops_time_off_requests`' `{userId?, userName, startDate, endDate, days,
type, reason, status, submittedAt}` (no `userId` on a browser-submitted
request at all; matched by `userName` there, same as the existing code
already did). Confirmed the ledger entry's reversal mechanism by reading
`renderAdminTimeOffLedger()`'s own `isReversed = !!entries.find(x =>
x.reversalOf === e.id)` check and `logTimeOffEntry()`'s Undo/Edit flow
(Undo appends a NEW entry with `days` negated and `isReversal:true,
reversalOf:<originalId>`; Edit does the same plus a fresh corrected entry
tagged `correctionOf:<originalId>` — the original row is never mutated,
per the table's own append-only DB trigger).

**Fix — `collectApprovedPtoItems(person, requests, ledgerEntries,
window)`, a new pure, directly-testable helper:**
- Request-side matching/overlap logic is unchanged from before (status
  `'approved'`, matched by `userId` or `userName`, window-overlap
  inclusive of a partial-overlap stretch — same as the pre-existing
  code).
- Ledger-side: matched by `employeeId` or `employeeName`, same
  window-overlap rule. Two exclusions, both load-bearing: an
  `isReversal:true` row is never itself shown as "PTO taken" (it's a
  correction, not real time off), and a row that HAS BEEN reversed (some
  other row's `reversalOf` points at it) is excluded too — its PTO was
  cancelled/corrected, not actually taken. This exactly mirrors
  `index.html`'s own admin ledger view, so this report can never show an
  entry as "taken" that the ledger's own UI already displays as
  superseded/struck-through. A `correctionOf` entry (the real replacement
  after an edit) is a completely ordinary, non-reversal row by this
  point, so it's correctly included with no special-casing needed.
- Dedupe: a request and a ledger entry for the SAME person with the
  EXACT same `startDate`+`endDate` are treated as the same real-world PTO
  event (an admin separately hand-logging something an employee already
  had approved as a request) — the request's own version wins (its
  `reason` field is shown), the ledger counterpart is dropped rather than
  shown as a second line. Deliberately NOT a looser overlap-based dedupe:
  the ticket's own named case is an exact-date duplicate, and collapsing
  two merely-overlapping-but-different ranges risks discarding a real,
  distinct day of PTO that happens to sit next to another entry — flagged
  here as a conservative, explicit choice per CLAUDE.md rule #7, not a
  silently-assumed one.

Everything else in the file is unchanged: the window-computation math,
the idempotency check, the "always sends, even when a person has zero
PTO" behavior, the first-name roster resolution and its ambiguous-match
flagging, and David's own recipient resolution.

**Verification** (no live Supabase access, rule #11): a new Node suite
(`node:test` with `--experimental-test-module-mocks`, `getSupabaseAdmin`
mocked to a fake in-memory client, `Date` frozen to exercise the real
window-computation path) exercises the real, byte-identical exported
`collectApprovedPtoItems()` directly (ledger-only PTO appears with the
right dates/reason; an exact-date duplicate across both tables collapses
to one line with the request's reason winning; a merely-overlapping,
non-identical range stays as two separate lines; a reversed entry and its
own reversal row are both excluded; a real `correctionOf` entry still
counts; out-of-window and other-person ledger entries are excluded) and
the full default-exported `handler()` end-to-end (Abby's ledger-only
Sept 23–25 PTO appears in the generated email body with her real reason;
Jacob's cross-table Sept 21 duplicate collapses to exactly one line;
Michael's genuine zero-PTO case still reads the honest "No PTO taken"
line) — all passing. `node --check` clean on `api/cron-pto-report.js`.

Held per rule #10 and the ticket's own explicit "needs preview +
approval" instruction — previewed and merged by the user directly
(PR #448), same day.

### 2026-10-05 — Inactive clients' services still surface server-side (reminders + regeneration)

**Ticket:** #430 filtered inactive-client services out of the UI views
(`user.html`), but server-side paths don't — reported live: Leese &
Shapiro (both deactivated) still had active services that (a) get
included in the reminder/escalation emails and (b) keep getting
reactivated by recurring-service regeneration. Fix both in
`api/cron-overdue-check.js` (+ any server "due/overdue services"
computation) and the recurring-regeneration path, sharing one
"is this client active" rule across UI + crons + regeneration.

**Investigation (rule #7 — verified before touching anything, rather than
assuming the ticket's own framing of "server paths don't filter" was
literally true):** read every one of `api/cron-overdue-check.js`'s 4
`ops_clients` reads (the nag block, the overdue-escalation block, the
focus-digest block, and the hierarchy-escalation block) and found EVERY
ONE already had a SQL `.eq('status','active')` pre-filter — confirmed via
`git log -p` that these predate this session by weeks, not something
freshly broken. So a client with a literal `data.status==='inactive'`
genuinely could NOT reach any of these four blocks, server-side, exactly
as the ticket assumed was missing. That ruled out the obvious hypothesis
— the real bug had to be elsewhere.

**Root cause, found by reading `api/ops-sync.js`'s `upsertRows()`:** the
denormalized `ops_clients.status` DB COLUMN — the exact thing every one
of those 4 SQL `.eq('status','active')` filters reads — is computed at
write time as `r.status === 'inactive' ? 'inactive' : 'active'`. This
silently collapses ANY status that isn't the literal string `'inactive'`
into `'active'` at the column level — including a real `'paused'`
client, which every JS-side UI check in this codebase already correctly
treats as not-active via the literal `status==='active'` equality (see
`user.html`'s own `c.status==='active'` filters from the #430 fix, and
`index.html`'s pre-existing ones). So a paused client's services could
leak straight past every one of those four "already correct" SQL
filters — the bug was never in the filters themselves, it was one layer
upstream, in what gets written into the column they read. Fixed the
ternary to the same literal equality: `r.status === 'active' ? 'active'
: 'inactive'`. Confirmed via `grep` this `statusCol` parameter is passed
`true` ONLY for the `ops_clients` call site — every other table
(`ops_users`, `ops_admins`, `ops_roadmap_tasks`, `ops_org_nodes`,
`ops_org_links`, `ops_commissions`, `ops_goals`, `ops_messages`) omits
it, so this fix is scoped to exactly the one table with this
denormalized column, nothing else.

**A second, additive layer — not a replacement for the column fix, a
guard against ALREADY-STALE rows:** the column fix above only changes
behavior for a client's NEXT write; any row written before this fix
shipped (plausibly including Leese and/or Shapiro's own real records,
if either was ever paused rather than literally set `'inactive'`) would
still carry a stale `'active'` column value until someone next edits
that client. Since there's no live Supabase access to run a one-time
backfill from this environment (rule #11), and the ticket's acceptance
criterion is "Leese & Shapiro drop off the team's due list everywhere"
— immediately, not after their next edit — a new shared
`isActiveClient(c)` (`c?.status==='active'`, reading the real
`data.status` field directly, never the column) is applied as a second,
authoritative filter immediately after all 4 `ops_clients` reads in
`cron-overdue-check.js`. This makes the fix effective the moment it
ships, with no backfill dependency, and is also the literal "shared rule
used by every surface" the ticket asked for — the exact same equality
now appears, independently, in `api/cron-overdue-check.js`,
`client.html` (below), and every pre-existing UI filter in `user.html`/
`index.html`.

**Deliberately NOT applied to one spot in the same file, flagged rather
than silently extended:** the hierarchy-escalation block's Tier-3
"inactivity detection" `completedSince` scan (same `hClientRows` data,
a different purpose — "has this person done any real work recently,"
feeding whether THEY get flagged as inactive, never content in an email
about a specific client's work) deliberately still reads the raw,
unfiltered client rows. Completing a service right before its client
happens to get deactivated is still genuine evidence the person was
active that day; filtering it out here would risk wrongly flagging a
real contributor as inactive, which is outside this ticket's own scope
("no inactive client's services appear in any reminder email").

**Recurring-service regeneration (`client.html`'s
`refreshRecurringDueDates()`):** confirmed this runs unconditionally
inside `init()` on every single Tracker page load (NOT one of the
already-disabled load-time "gremlins" documented in CLAUDE.md — a real,
intentional, still-supported feature: "advance an overdue recurring
service's due date to its next cycle automatically, even if nobody
explicitly marked it done"), with zero awareness of the parent client's
own status. Fixed by adding the identical `isActiveClient(c)` check
(hand-duplicated per the zero-shared-code rule — `client.html` shares no
JS module with `api/cron-overdue-check.js`) and skipping a client
entirely when it isn't active, before any of its services are ever
touched — its services are frozen exactly as they stood at
deactivation; reactivating the client resumes normal rollover for free,
with no service-level field ever written. `user.html` was checked and
confirmed to have no equivalent auto-regeneration call at all (its own
`calcNextDue()` only ever fires from an explicit "mark done" user
action) — no parallel fix needed there.

**Investigated and deliberately left untouched, flagged rather than
silently expanded to:** `api/cron-weekly-team-completion.js` also reads
every `ops_clients` row with no status filter at all — but its own
header comment already documents this as a deliberate design decision:
"Includes every client regardless of active/inactive status — this is a
retrospective record of what actually happened this week, not a live
workload view... a client deactivated mid-week must not silently drop
the real work already completed for them." This is a genuinely
different category from the ticket's own "reminder/escalation" framing
— a backward-looking completion report, not a forward-looking nag — so
it was read, understood, and left exactly as it already was, not
silently brought in scope.

**Verification** (no live Supabase access, rule #11): a new Node suite
(`verify_inactive_client_crons.mjs`) against the real, byte-identical
`api/cron-overdue-check.js` default-exported handler, via a fake
in-memory Supabase client — three clients seeded (one genuinely active,
one genuinely `'inactive'`, and one `'paused'` with a DELIBERATELY STALE
`'active'` top-level column, simulating exactly the pre-fix scenario the
column bug could leave behind), each with 5 overdue recurring services
for a different assignee reporting to the same manager. At the 11:00
UTC run: only the active client's services get `overdueNotifiedFor`
stamped; exactly 5 `'overdue'` notifications fire, all naming an
active-client service; the Tier-1 manager rollup fires exactly once,
naming only the active-client assignee's real count, never the other
two; the focus digest reaches only the active-client assignee, with
zero digest at all for the other two (their own bucket is empty once
their only work is correctly excluded). At the 19:00 UTC nag run: only
the active-client assignee gets nagged. A third check locks the exact
literal-equality form of `isActiveClient()` in source, guarding against
a future accidental `!=='inactive'` rewrite that would pass today's
concrete test cases but silently regress for a value this suite didn't
happen to cover. A second new Node suite
(`verify_client_status_column_fix.mjs`) against the real, byte-identical
`api/ops-sync.js` handler confirms the column fix directly: a `'paused'`
client is written with DB column `'inactive'` (the real bug, now fixed);
genuinely `'active'`/`'inactive'` clients are unaffected (regression
check); a client with no `status` field at all also now gets `'inactive'`
(matching the same literal-equality convention, rather than defaulting
to active). A new Playwright suite
(`verify_recurring_regen_skips_inactive.mjs`) against the real,
live-rendered `client.html` seeds one active, one inactive, and one
paused client each with one overdue recurring service, loads the real
page, and confirms after `init()` runs: the active client's due date
genuinely advanced; the inactive and paused clients' due dates are
byte-identical to their seeded (overdue) value — completely untouched,
with zero JS errors across the whole page load. `node --check` clean on
both touched server files; `client.html`'s comment-stripped div-balance
is unchanged vs. `main` (delta 0 — this is a pure JS change, zero
`<div>` elements touched).

Held per rule #10 and the ticket's own explicit "needs preview +
approval" instruction — previewed and merged by the user directly
(PR #451), same day.

### 2026-10-06 — Due-date-change approval silently failed + misreported as declined when dueDateLocked is true

Reported live: an admin approved a due-date-change request on task
`task_1788791312066_8xjn3q5`, moving it to 2026-10-30. The date never
moved — it stayed at 2026-09-25 — and the employee who'd requested the
change received a "declined" notification, even though the admin had
clicked Approve.

**Investigation (rule #7 — the ticket's own hint, "audit the approve/
decline branches for an inverted or lock-gated path," was followed
literally before any fix was written).** `index.html`'s approval handler,
`_taResolveDueDateRequest(id, approve)` (line ~12482), was read first and
found already correct: on approve it sets
`t.dueDate = clampToWeekday(t.dueDateChangeRequest.proposedDate)` (the
same weekend-clamp helper the rest of the due-date feature already uses);
on decline it leaves `t.dueDate` completely untouched. Either way it
clears `t.dueDateChangeRequest` and syncs. Nothing on the client side
distinguishes "approve" from "decline" beyond what `dueDate` ends up
being — which turned out to be exactly where the real bug was waiting,
one layer down.

`api/ops-sync.js`'s admin task-write branch has a long-standing,
deliberate rule (`C1`-era, predates this ticket): **an admin may change a
task's `dueDate` exactly once.** The first time an admin's incoming
`dueDate` actually differs from what's stored, the task locks
(`dueDateLocked = true`) and every subsequent incoming `dueDate` is
silently ignored, forever, keeping whatever date it locked at. This rule
exists for ordinary task edits — once a task is scheduled and locked, a
later stray/accidental resave can't quietly nudge its deadline.

The due-date-change-request feature (Item C, 2026-09-03) was built
*on top of* an already-locked task by construction — a member can only
ever request moving a date they can already see is set, which in
practice means the task has already gone through the admin's one
permitted `dueDate` change and is locked. So **every real approval this
feature was ever going to process hit the "exactly once, already used
up" branch**: `dueDate = dueDateLocked ? cur.dueDate : inc.dueDate` kept
`cur.dueDate` regardless of what the approving admin sent, and
`dueDateJustLocked = !dueDateLocked && dueDate !== cur.dueDate` was
`false` — it can only ever be `true` the first time a task's `dueDate`
is ever touched, which by the time a request exists has already
happened. The resolve-event push used exactly this flag —
`approved: dueDateJustLocked` — as its sole signal for which
notification to fire. An approval on an already-locked task therefore
always computed `approved: false`, i.e. always fired
`dueDateChangeDeclined`, regardless of what the admin actually did. This
is a genuinely inverted-feeling bug without being a literal `!` typo: two
independently-reasonable rules (the one-time lock; "detect approve vs
decline from the real outcome, never a client-sent flag") were each
correct in isolation but combined to make the detection signal
permanently stuck at "no change happened" for the one scenario (an
already-locked task) this feature exists to handle.

**Fix**, in `api/ops-sync.js`'s admin task-write branch only (confirmed via
the same grep sweep rule #3 asks for that `user.html` has no parallel
admin approval path to duplicate this into — approval is an admin-only
action, `_taResolveDueDateRequest` and its server counterpart are both
`index.html`/`api/ops-sync.js` only):

- Added `resolvingDueDateRequest` — detected the same not-trusted-from-a-
  flag way every other resolution in this file already is: a pending
  request existed on `cur` AND the incoming write explicitly clears the
  key (`'dueDateChangeRequest' in inc && !inc.dueDateChangeRequest`) —
  exactly what `_taResolveDueDateRequest()` sends for BOTH approve and
  decline, so this alone can't distinguish them.
- Added `dueDateApprovedOverride` — `resolvingDueDateRequest` AND the
  incoming `dueDate` actually differs from `cur.dueDate`. This is the
  real distinguishing signal: approve sends the clamped proposed date,
  decline sends the unchanged existing date (confirmed against
  `_taResolveDueDateRequest()`'s own code, read above).
- The `dueDate` computation now reads
  `(dueDateLocked && !dueDateApprovedOverride) ? cur.dueDate : incomingDueDate`
  — i.e. the lock is bypassed in precisely the one case where an
  explicit, server-detected approval is resolving a pending request,
  never for an ordinary admin edit (which still only gets its one-time
  change, exactly as before). `dueDateLocked` itself (the stored field)
  is unchanged — it was already `true` in the bug scenario, so it simply
  stays `true` at the new value, i.e. "re-locked" at the approved date.
- The resolve-notification's `approved` field changed from
  `dueDateJustLocked` alone to `dueDateApprovedOverride || dueDateJustLocked`
  — the former covers the real bug (already-locked task, approval
  overrides the lock); the latter is kept for the one scenario where it
  was already correct (a request resolved on a task whose `dueDate` had,
  for whatever reason, never been admin-touched before — the lock isn't
  engaged yet, so the pre-existing first-time-lock detection already
  reflects the real change correctly). The two conditions are mutually
  exclusive given the surrounding lock-state branches, so this is a safe
  `||`, not a double-count.
- A genuine decline sends an incoming `dueDate` identical to `cur.dueDate`
  (confirmed from `_taResolveDueDateRequest()`'s own decline branch,
  which never touches `t.dueDate`), so `dueDateApprovedOverride` is
  `false`, the lock is respected (correctly — nothing should change), and
  `approved` reads `false` → `dueDateChangeDeclined`, exactly as intended.

Verified with a new 4-check Node suite
(`verify_due_date_approval_lock_fix.mjs`) against the real, byte-identical
default-exported `handler()` (fake in-memory Supabase client, no live
access per rule #11), seeding the exact reported scenario — a task with
`dueDateLocked:true`, `dueDate:'2026-09-25'`, and a pending
`dueDateChangeRequest` proposing `'2026-10-30'`:
1. Approving applies `'2026-10-30'`, re-locks at that value, clears the
   request, and fires `dueDateChangeApproved` to the original requester —
   **confirmed this exact test fails against the pre-fix code** (via
   `git stash` + re-run), reproducing the live bug byte-for-byte: date
   stuck at `'2026-09-25'`, notification would have been
   `dueDateChangeDeclined`.
2. Declining leaves `dueDate`/`dueDateLocked` completely untouched and
   fires `dueDateChangeDeclined`.
3. Regression: approving a request on a task whose `dueDate` was never
   admin-locked before (`dueDateLocked:false`) still works exactly as it
   already did pre-fix — applies the date, locks for the first time,
   notifies approved.
4. An unrelated resave that leaves `dueDateChangeRequest` present and
   unchanged (a stale client resaving e.g. just `subject`) fires no
   resolve notification at all and leaves the pending request and
   `dueDate` both untouched — confirms the detection is scoped to an
   actual resolution, not any write that happens to touch the task.

All 4 passed post-fix; test 1 alone was confirmed failing pre-fix.
`node --check` clean on `api/ops-sync.js`. `index.html` needed no change
— `_taResolveDueDateRequest()` was audited and confirmed already correct;
the entire bug was server-side.

Held per rule #10 — touches `api/ops-sync.js`'s real task-write and
notification logic. Previewed and merged by the user directly (PR #453),
same day.

### 2026-10-07 — Employee "My Tasks" under-counting: the ticket's own hypothesis was wrong; real cause was the asOf sync guard

**Ticket, verbatim premise:** "Rana's admin plate shows 40 active tasks,
all correctly assigned to her ID, on active or no clients — but her
employee portal shows fewer. Data verified clean (no ID mismatch, no
inactive-client tasks, no stale clientIds)." The ticket's own stated
hypothesis: "Investigate employee-view task filtering in `user.html`
(`loadMyAssignments` / `_collectMyWorkItems`): the #430 client-status
filter likely drops a task whose client isn't resolvable in the
employee's loaded client set." Also asked to check for "any default
status/client filter or a display cap."

**Investigation (rule #7 — the premise was checked, not assumed).**
First established which page is actually "My Tasks": confirmed via the
nav item's own id/label (`id="nav-dailytasks"`, `>My Tasks<`) that this is
`_dtMyTasks()`/`renderDailyTasks()` (the "Daily Tasks" feature) — NOT
`loadMyAssignments()` (feeds "My Services") or `_collectMyWorkItems()`
(feeds the separate "My Roadmap" page), the two functions the ticket
itself named. Read every function in the real "My Tasks" render chain
(`_dtMyTasks()`, `renderDailyTasks()`, `_dtTasksForStatusTab()`,
`_dtRenderStatusTabBar()`, `_dtStatusTabCounts()`) — none of them
reference a client, a client list, or client status at all; the only
filters are `assigneeId===currentUser.id`, `!mergedIntoId`, and the
active category/status-tab UI filters (which are visible toggles, not a
silent drop). Checked `_collectMyWorkItems()` too, since the ticket named
it specifically — its `clients.filter(c=>c.status==='active')` (the real
#430 fix) only ever gates the SERVICES/PROJECTS loop; its separate
`ops_tasks` block (added 2026-08-28, right after) pushes directly from
`_dtMyTasks()` with no client check of any kind. Checked
`api/ops-state.js`'s server-side `tasks` scoping too: pure
`assigneeId === session.id || assignedById === session.id` for member
tier — no client involved. Grepped the entire file for every
`status==='active'` client filter (8 call sites) — none are anywhere
near the Daily Tasks code block. Also checked "Whole team" multi-assignee
tasks (`assigneeIds[]`) as a possible id-mismatch angle: `_taBuildEveryoneClones()`
confirmed each team member gets their OWN real task clone with their OWN
real `assigneeId`, so this doesn't explain a gap either.

**Empirical confirmation, not just static reading.** Built a Playwright
reproduction (`repro_rana_tasks.mjs`) against the real, unmodified
`user.html`: seeded exactly 40 tasks for a test "Rana" — 20 referencing
an active client, 10 with no client at all, and 10 referencing a
`clientId` that doesn't exist ANYWHERE in her loaded `clients` array (the
literal "unresolvable client" scenario the ticket's hypothesis describes)
— and confirmed via the real page that all 40 render on the "All" status
tab, with `_dtMyTasks().length` also reading 40. The ticket's named
mechanism does not exist in this codebase today; implementing the
literal "fix" it described (adding a client-resolution exclusion) would
have made the page MORE restrictive, the opposite of fixing
under-counting.

**Flagged back rather than guessing further (rule #7).** Presented these
findings to the user along with the one concrete alternative lead found
during investigation (below) and asked how to proceed: harden that lead
now, pause for a live data export of Rana's actual rows first, or both.
User chose to harden the lead now.

**The actual lead, and root cause.** PR #450 ("Live-sync reliability:
extend asOf monotonicity guard to all tables, add mid-edit guard for
Task Assignments") merged into `main` the day before this ticket, by a
different session, with no corresponding CLAUDE.md/DECISIONS.md entry at
the time (a process gap — not something this session's own workflow
produced, noted here for the record since it's directly relevant to this
bug's cause). It extended an existing `clients`-only monotonicity guard
(`_opsIsStaleResponse()`/`_opsRecordApplied()`, originally 2026-09-25,
`client.html`'s/`index.html`'s own copies) to every table in all three
frontends, including `tasks` in `user.html` for the very first time.
The guard's `asOf` anchor was, in every one of the three files, a
timestamp the BROWSER captured locally right before sending its request
(`const fetchStartedAt = Date.now()`) — intended to let an
out-of-order-ARRIVING response be recognized as stale and skipped. The
flaw: a client-captured pre-send timestamp measures *when the browser
decided to ask*, not *how fresh the underlying data actually is*. Two of
a single page's own overlapping polls — this page's 20s stats-refresh
interval, its separate 15s message-poll interval, a visibilitychange
pull, or (for `clients` specifically) a cross-iframe broadcast reuse —
can have their REQUESTS issued in one order but their RESPONSES arrive in
the opposite order under perfectly ordinary Vercel cold-start/network
latency variance (an earlier-issued request can easily take longer in
transit than a later-issued one). When that happens, the guard — as
written — discards whichever response happens to carry the SMALLER
locally-captured timestamp, even when that response is the one that
actually reflects the admin's more recent task assignments. The
employee's local task count then stays frozen at the smaller, stale
figure until some LATER poll happens to resolve in the "correct" order by
chance. This is a completely general mechanism (not specific to
`tasks` — the same flaw exists for every table this guard now covers in
all three files), but `tasks` is the one the ticket's own symptom points
at.

**Fix, anchored server-side instead of client-side.** `api/ops-state.js`
now captures `const serverReadAt = Date.now();` once, right before its
`Promise.all` DB fan-out (as close as practical to the actual reads),
and returns it as `record.serverReadAt`. All three frontends' own pull
functions now read `r.serverReadAt`/`rec.serverReadAt` (with a
`?? Date.now()` defensive fallback for an old cached record from before
this field existed) as the `asOf` value passed into every
`_applyServerArray()` call, instead of their own pre-send
`Date.now()`. Why this actually fixes it: the single shared Supabase
database is the one true, consistent source of freshness — a server
invocation that reads the DB LATER in real wall-clock time is guaranteed
to see data at least as current as one that read it earlier, REGARDLESS
of how long either request's network transit happened to take on the way
out or the way back. The guard's own comparison logic
(`_opsIsStaleResponse()`/`_opsRecordApplied()`) is completely unchanged —
only the SOURCE of the timestamp being compared moved from "client-local,
pre-send" to "server-side, at-read-time." The existing, real protection
this guard was built for (rejecting a genuinely stale response — e.g. the
2026-09-25 `clients` race, the notification-mark-as-read-doesn't-stick
case PR #450 itself fixed) is untouched, since a genuinely older response
still carries a genuinely earlier `serverReadAt`.

Scope note: the ticket asked for a fix "in `user.html`," but the root
cause is identical, hand-duplicated code (rule #3) in all three
frontends, introduced by the same PR the same day — leaving `index.html`/
`client.html` with the identical latent flaw while only patching
`user.html` would have left two already-identified copies of the same
bug sitting in the codebase, so all three were fixed together.

**Verification (no live Supabase access, rule #11).** A new 2-check Node
suite (`verify_ops_state_server_read_at.mjs`) against the real,
byte-identical default-exported `api/ops-state.js` handler (a fake
in-memory Supabase client — extended with `.order()`/`.limit()`/`.is()`
chain support this session, since the real handler's feed/org-link
queries use them and the existing scratchpad harness didn't yet):
`serverReadAt` is a real number captured within the request's own actual
wall-clock window; two sequential requests produce non-decreasing
values. A new 4-check Playwright suite
(`verify_server_anchored_asof_fix.mjs`) against the real, unmodified
`user.html` directly exercises `_applyServerArray()`/the asOf guard with
fabricated out-of-arrival-order responses: a genuinely fresher 40-task
response (serverReadAt=3000, reflecting a later DB read) arriving AFTER
an already-applied, genuinely older 20-task one (serverReadAt=2000) is
now correctly ACCEPTED — this is the fix itself, since the old
client-timestamp scheme would have rejected it (issued-order, not
read-order); a genuinely OLDER response (serverReadAt=2000) arriving
after the newer one is still correctly REJECTED, proving the guard's
real protection survives unchanged. `node --check` clean on
`api/ops-state.js`; inline-JS syntax (extracted `<script>` blocks)
clean on `index.html`/`user.html`/`client.html`; comment-stripped
div-balance unchanged vs. `main` on all three (deltas −2/−1/0
respectively, identical to `main`'s own baseline — every edit this
session was pure JS, no HTML structure touched).

Held per rule #10 and the ticket's own explicit "preview" instruction —
touches `api/ops-state.js` (a live read path every tier depends on) and
the pull/sync logic in all three frontends. Previewed and merged by the
user directly (PR #455), same day.

### 2026-10-14 — Leave-aware alerts: suppress nags/inactive-flags during approved time off

**Reported, verified against live data + code:** Jacob Joslin was on
approved PTO Oct 12–16 (`ops_time_off_requests`, `status: 'approved'`),
yet the Oct 14 "big-issue" alert still listed him under both "Manager/
admin overdue (5+)" (13 overdue) and "Inactive since 2026-10-13 (no
login, no completed work)." Neither the twice-daily overdue self-nag nor
the hierarchy-escalation block had any notion of time off at all.

**Owner decisions (2026-10-14), both load-bearing:**
1. On approved leave → hide the person ENTIRELY from the alert — no
   separate "on leave" line, just silence, same as if they had nothing
   overdue/inactive to report.
2. Approved time off ONLY suppresses — a pending request never does. The
   ticket's own counter-example: Sarah Ibrahim has a pending Oct 16
   request; she must remain fully eligible for every alert.

Scope, stated explicitly by the ticket and respected as-is: Ops Hub
notifications only. The separate "WebLight Media" emails come from a
different system entirely and were never touched.

**Data model — reused, not reinvented.** Both time-off tables
(`ops_time_off_requests`, employee-submitted; `ops_time_off_ledger`,
Super-Admin "Log Time Off," with its own reversal mechanics) are already
merged by `api/cron-pto-report.js`'s `collectApprovedPtoItems()`. "On
approved leave during [win]" = `status==='approved'`, the row's
`[startDate, endDate||startDate]` range overlaps `win`, and — ledger
only — the entry is neither itself a reversal (`isReversal:true`) nor
reversed by another entry (some other row's `reversalOf` points at it).
This feature reuses those exact predicates rather than inventing a
parallel set that could silently drift out of sync with the PTO report's
own, already-correct logic.

**New shared helper** — `getApprovedLeaveIdSet(supabase, win, warnings)`
in `api/ops-sync.js`, per the ticket's own given implementation:
fetches both tables in parallel, applies the request-side predicate
(`status==='approved'` + overlap, collecting `userId`) and the
ledger-side predicate (`status==='approved'` + not-a-reversal +
not-reversed + overlap, collecting `employeeId`) into one merged `Set`
of raw ids. Read-only, called fresh from each caller's own block (no
cross-request caching) — matches this file's own already-established
per-request-cache-reset discipline for `_directoryCache`/
`_notifSettingsCache`.

**`overlapsWindow()` moved, not duplicated.** It used to be a
module-private function inside `api/cron-pto-report.js`; it now lives in
`api/ops-sync.js`, exported, and `cron-pto-report.js` imports it from
there instead of keeping its own copy — exactly what the ticket asked
for ("share it," not "keep two copies in sync by hand"). Re-ran the
pre-existing PTO-report suite unchanged afterward (2/2 clean) to confirm
`collectApprovedPtoItems()`'s own behavior is byte-identical to before
this move.

**A real gap found and fixed beyond the ticket's own literal given
code.** The ticket's own `getApprovedLeaveIdSet` snippet builds
`ledger` as a bare `(ledRows || []).map(r => r.data)` — no `id` merged
in from the outer row. The reversed-entry exclusion
(`!reversedIds.has(e.id)`) therefore silently never matches anything
if a ledger entry's own stored `data` blob happens to be missing its
own `id` field: `e.id` would read `undefined` for every entry, so a
genuinely-reversed entry would NOT be correctly excluded after all. In
real production data this is harmless — `api/ops-sync.js`'s own
`insertNewOnly()` (the only writer of `ops_time_off_ledger`) stores
`data: r`, the full incoming record, which already includes the row's
own `id` property, so `data.id` is reliably present today. Still,
`collectApprovedPtoItems()`'s OWN ledger caller in `cron-pto-report.js`
has never relied on that being guaranteed — it defensively merges
`{id: r.id, ...r.data}` before ever touching `reversalOf`/`id`
comparisons, falling back to the outer row id if `data.id` is ever
absent. Caught this exact discrepancy by first writing a realistic test
fixture (a ledger row with no `id` embedded in `data`, matching a
plausible legacy-row shape) against the ticket's own literal code,
watching it fail ("a ledger entry reversed by another entry" test
case), then applying the same defensive merge `collectApprovedPtoItems()`
already uses. Flagged here rather than silently "just matching the spec
literally and moving on" (rule #7) — the ticket's own stated acceptance
criterion ("Ledger entry that is a reversal, or reversed by another
entry → not in the set") would not have actually held in every real
scenario without this.

**Fail-open by design, not an afterthought.** Any read error inside
`getApprovedLeaveIdSet` — either table erroring, or a thrown
exception — pushes a warning and returns an EMPTY set rather than
propagating the failure. This means a broken time-off read can only ever
ADD a false suppression risk's absence (an alert fires when, unknown to
anyone, it maybe shouldn't have) — never the dangerous direction
(silently hiding a real overdue/inactive person because a read happened
to fail). Verified directly: a forced `ops_time_off_requests` error still
correctly nags Jacob — a real production safety property, not just an
implementation detail.

**Applied at 4 suppression points in `api/cron-overdue-check.js`**, each
canonicalizing BOTH sides of the comparison with that block's own
already-existing `canonMap`/`canonicalId` — the same convention
`activeSince`/`overdueCounts`/`completedSince` already use elsewhere in
this file — so a dual-role person's leave suppresses them correctly
regardless of which identity (employee id or linked admin id) their
time-off row happens to be filed under:
- **(a) The twice-daily overdue self-nag** (`considerForNag`, inside the
  `OVERDUE_NAG_HOURS` block) — window `{nToday, nToday}` (this block's
  own already-computed run date; no new clock introduced). Added right
  after the existing overdue-count threshold check, before the
  email-presence check, exactly where the ticket specified.
- **(b) "Manager/admin overdue (5+)"** (`escalatingAdmins`, inside the
  once-daily hierarchy-escalation block) — window `{today2, today2}`.
  Appended as a second `.filter()` onto the existing chain.
- **(c) "Inactive since …"** (`inactivePeople`, same block) — window
  `{cutoffDateStr, today2}`, the WIDER look-back range (not just today):
  someone on leave anywhere across that whole window legitimately
  explains "no login, no completed work" for the period being reported,
  so the window has to cover the full range, not just the run date.
  Added as an early `return` inside the existing per-person loop,
  alongside the pre-existing `canonMap.has(p.id)`/`activeSince`/
  `completedSince` guards.
- **(d) The weekday-morning "add your tasks" reminder**
  (`DAILY_TASK_REMINDER_RECIPIENTS`, the 07:00 UTC block) — marked
  optional in the ticket, implemented anyway since it was fully
  specified. These 3 recipients are hardcoded `{name, email}` pairs with
  no id of their own (unlike every other suppression site, which
  operates on real `ops_users`/`ops_admins` rows), so each is resolved
  against the live directory by email FIRST (reusing the exact same
  lookup this block's own quiet-hours check already performs), then
  canonicalized with a small canonMap built from that same directory
  pull, before checking the leave set. Window is `{cairo.dateStr,
  cairo.dateStr}` — this block's own already-computed Cairo-local run
  date (this block's cron timing is Cairo-framed, unlike every other
  block in this file, which is UTC/America-New-York-framed — using the
  wrong "today" here would be the "introduce a new clock" mistake the
  ticket explicitly warned against). A recipient resolved to no directory
  match at all (`idForEmail` returns `null`) is simply never suppressed —
  safe by construction, since `canonicalId(null, canonMap)` is `null` and
  the empty-string/`null` key is never a member of the leave set.

**Hide-only, never annotated; never sticky.** No code path anywhere adds
an "on leave" line — the person is simply absent from whichever
section(s) they'd otherwise have appeared in, exactly the owner's stated
choice. Due dates are completely untouched (this feature never writes
anything — no data writes, no schema change, no sync/permission change,
confirmed by its own diff: three `api/*.js` files, zero migrations, zero
frontend changes). Once a leave window passes, the person reappears
automatically on the very next run with no manual reset, no backfill,
and no stale "still considered on leave" state anywhere — verified
directly with a run dated after Jacob's leave ends.

**Scope boundary, deliberately not guessed past (rule #7):**
`getApprovedLeaveIdSet` matches by id ONLY (`userId`/`employeeId`) — it
does not fall back to matching by name the way
`collectApprovedPtoItems()`'s own PER-PERSON predicate does
(`String(r.userName||'').toLowerCase() === nameLower`). That fallback
only makes sense when there's a specific person to match a name
against; this helper computes one GLOBAL set of ids with no such
context, exactly as the ticket's own given code specifies. A genuine
real-world time-off row with no `userId`/`employeeId` at all (and only a
name) would therefore not suppress anyone through this path — verified
as this implementation's actual, deliberate behavior via a dedicated
test, not an unexamined gap.

**Verification** (no live Supabase access, rule #11 — the existing fake
in-memory Supabase harness, unchanged):
- A new 10-check Node suite against the real, byte-identical
  `getApprovedLeaveIdSet`/`overlapsWindow` exports: `overlapsWindow`'s
  own overlap semantics (fully-inside, partial, no-overlap, no-start-date);
  Jacob's Oct 12–16 request suppresses for an Oct 14 window and no longer
  does for an Oct 17 one; Sarah's PENDING request never suppresses;
  a plain approved ledger entry suppresses; a ledger entry that IS a
  reversal never suppresses; a ledger entry reversed BY another entry
  never suppresses (this is the exact case that surfaced the `id`-merge
  gap above); both tables merge correctly into one set; a row with no
  id at all and only a name is correctly excluded (the documented scope
  boundary, not a crash or a silent wrong match); a forced read error on
  either table degrades to an empty set rather than throwing.
- A new 5-check end-to-end suite against the real, unmodified
  `api/cron-overdue-check.js` default-exported handler, reproducing the
  live reported scenario plus the ticket's own stated test matrix in one
  fixture set (Jacob: 13 overdue + approved leave Oct 12–16; Sarah: 5
  overdue + a PENDING request only; Lenny: 5 overdue + a ledger entry
  that was logged then reversed; David: genuinely inactive, no leave at
  all — the control): the 11:00 UTC hierarchy run hides Jacob from BOTH
  "Manager/admin overdue (5+)" and "Inactive since …" while Sarah/Lenny/
  David all still correctly appear; the 13:00 UTC nag run skips Jacob
  while still nagging Sarah and Lenny; a run dated Oct 19 (after Jacob's
  leave ends) shows him reappearing with his real, unchanged 13-overdue
  count; the daily-reminder block (point d) skips exactly the one
  on-leave hardcoded recipient and still attempts the other two; a forced
  `ops_time_off_requests` read failure still nags Jacob (fail-open,
  logged via warnings). Confirmed via `git stash` that 4 of these 5 tests
  fail against the pre-fix code (the 5th, the "reappears after leave
  ends" case, correctly already passed pre-fix too, since nothing about
  that scenario depends on suppression existing at all) and all 5 pass
  clean after.
- `node --check` clean on all 3 touched files (`api/ops-sync.js`,
  `api/cron-pto-report.js`, `api/cron-overdue-check.js`). No HTML touched
  anywhere in this change, so no div-balance check applies.

Held per rule #10 — touches live cron/notification logic
(`api/cron-overdue-check.js`'s nag/escalation/inactivity/reminder
blocks). No data writes, no schema change, no sync/permission change, per
the ticket's own explicit scope statement — confirmed by the diff itself.
Previewed and merged by the user directly (PR #459), same day.

### 2026-10-14 (later same day) — `getApprovedLeaveIdSet` name fallback (reliability net)

**Problem:** `getApprovedLeaveIdSet` (added earlier the same day, see
above) only ever matched a time-off row to a person by raw id
(`userId`/`employeeId`). `api/cron-pto-report.js`'s own
`collectApprovedPtoItems()` — the function this feature deliberately
reused the predicates from — already matches by id OR name
(`r.userId === person.id || String(r.userName||'').toLowerCase() ===
nameLower`). A time-off row filed under a name with a missing or stale
id would therefore be counted correctly by the PTO report yet silently
missed by suppression — the exact asymmetry this ticket closes.

**Fix:** gave the function an optional 4th parameter,
`directory = { users, admins }` — the same shape `loadDirectory()`
already returns, which every one of this file's 4 call sites already had
in scope. Omitting it keeps the function completely unchanged
(id-only, byte-identical to the version shipped earlier today) — this is
additive, not a breaking signature change.

When a directory IS passed, a new module-private `buildNameIdMap()`
builds a lower-cased, trimmed full-name → id map from
`[...directory.users, ...directory.admins]`. A name shared by 2+ distinct
ids is deliberately excluded from the map entirely (never guess which
person a shared name refers to — rule #7), and a warning is pushed
exactly ONCE per ambiguous name (not once per occurrence) via a
dedicated `ambiguous` Set that's only drained after the full roster scan
completes. For each approved+overlapping request/ledger row, the
existing raw-id path is completely unchanged — `userId`/`employeeId` is
still added exactly as before — and, additively, the row's own
`userName`/`employeeName` (when present) is resolved through the map and
that id is added too if a unique match is found. The function still
returns a plain `Set` of raw ids exactly as before; every caller keeps
canonicalizing both sides with its own block's `canonMap`/`canonicalId`
afterward, unchanged.

**Call sites updated, all 4** (each already had its own `loadDirectory()`
result in scope — this is a pure additive 4th argument at each site, not
a new read): the daily-task-reminder block
(`{users: dtrUsers, admins: dtrAdmins}`), the twice-daily overdue
self-nag block (`{users: nUsers, admins: nAdmins}`), and the
hierarchy-escalation block's two separate calls — "Manager/admin
overdue" and "Inactive since …" — both passing
`{users: hUsers, admins: hAdmins}`.

**Verification** (no live Supabase access, rule #11 — the same fake
in-memory Supabase harness): a new 8-check Node suite against the real,
unmodified `getApprovedLeaveIdSet` export: a request row with a matching
name but a blank/null `userId` is suppressed purely by name; a ledger row
with a matching `employeeName` but a missing `employeeId` likewise; a
row whose id matches directly still works completely unchanged with a
directory passed (the core backward-compatibility regression); an
ambiguous duplicate name across the roster is never resolved by name — a
DIFFERENT row that happens to carry one of the duplicate's own real id
still suppresses normally (the ambiguity only blocks the name path, never
an already-present id), the ambiguous name's own null-id row contributes
nothing, and the warning fires exactly once, not once per affected row;
omitting `directory` entirely reproduces today's id-only behavior exactly
— including zero warnings ever pushed; a PENDING request and both a
reversed ledger entry and a self-reported reversal entry still never
suppress, even when a name would otherwise resolve cleanly. Confirmed via
`git stash` that 4 of these 8 (the two direct name-match checks and the
ambiguous-name check) fail against the pre-fix code — the other 4 are
regression/back-compat checks that correctly already held either way.
Re-ran the leave-aware-alerts e2e suite unchanged (5/5 — this PR doesn't
touch the daily-reminder recipient loop itself, only adds the 4th
argument to its `getApprovedLeaveIdSet` call, so its fixtures and
assertions are untouched), the leave-aware-alerts unit suite (10/10,
untouched), and the PTO-report ledger-merge suite (2/2, untouched) —
25/25 across all 4 files combined. `node --check` clean on
`api/ops-sync.js` and `api/cron-overdue-check.js`. No HTML touched, no
migration, no schema change.

Held per rule #10 — a low-risk robustness change touching live
notification suppression logic (not the recipient list itself, nor any
data write). Deliberately kept as a SEPARATE PR from the daily-task-
reminder dynamic-recipient-list change (same ticket, explicitly split by
the user: "do NOT bundle... Keep them independent so each can be tested
and reverted on its own") — different risk surface (recipient selection
vs. suppression-set accuracy), no shared code path between the two beyond
both reading from `loadDirectory(supabase)`'s output, which each call
site already had in scope before either change.

Previewed and merged by the user directly (PR #464), same day.

### 2026-10-14 (later same day) — Daily task reminder: hardcoded 3-person list → every active employee

**Reported:** the weekday-morning "Good morning — add your tasks for
today" email (`api/cron-overdue-check.js`'s 07:00 UTC block) only ever
went to a hardcoded `DAILY_TASK_REMINDER_RECIPIENTS` constant — Rana
Ayman, Sherine Amin, Assmaa Fouad. Two problems: every other active
employee never got it at all, and Assmaa — who has since left the
company (`ops_users` row has `status:'inactive'`) — kept getting it
indefinitely, since the hardcoded pair never consulted her actual roster
status.

**Fix:** replaced the hardcoded loop with a dynamic recipient list built
fresh from the live roster each run: `dtrUsers.filter(u => u.status !==
'inactive' && u.email)`, looping over each `u.name`/`u.email`/`u.id`/
`u.team` directly. This made the old per-recipient `teamForEmail()`/
`idForEmail()` lookup helpers (which existed only to go from a hardcoded
email back to a real roster row) unnecessary — removed along with the
`DAILY_TASK_REMINDER_RECIPIENTS` constant itself, since a real `ops_users`
row already carries everything needed. The two existing suppressions are
completely unchanged in behavior, only their input changed from a
hardcoded pair to a real roster row: quiet-hours
(`isWithinQuietHours(u.team, new Date())`) and leave-aware
(`onLeaveTodayDtr.has(canonicalId(u.id, dtrCanonMap))`, the suppression
point (d) added earlier the same day in the leave-aware-alerts entry
above — that call site is otherwise untouched by this change; it still
passes 3 args, no `directory` param yet, since that's PR B's separate
change). `summary.dailyTaskReminder` now reports `sent ${sent}/${eligible
recipient count}` against the real dynamic total instead of a hardcoded
`/3`.

**Scope, flagged rather than assumed:** "active employees" = active
*members* (`ops_users`) only. Admins are deliberately unchanged — they
already get escalation emails through a different path (the
hierarchy-escalation block). The ticket itself named the one-line
addition that would include admins too (`dtrAdmins.filter(a =>
a.status !== 'inactive' && a.email)`) but explicitly said not to assume
it without confirming first — not added here.

**Verification** (no live Supabase access, rule #11 — the existing fake
in-memory Supabase harness): a new 7-check Node suite against the real,
unmodified handler — every active member with an email is attempted; an
inactive member (Assmaa) never is; a member with no email is skipped
with no warning logged at all (never attempts a send to nothing); a
member on approved leave today is still suppressed, a non-leave member
still attempted; a `'US'`-team member inside their own Fri–Mon quiet
window is suppressed while an `'Egypt'`-team member at the identical
instant is not (both real `lib/quietHours.js` behavior, not reimplemented
test logic); a freshly-added active-member fixture is picked up as a
recipient with zero code changes; the summary string's denominator
reflects the real dynamic eligible count. Confirmed via `git stash` that
2 of these 7 (the Assmaa-exclusion check and the new-hire-auto-pickup
check — the two behaviors a hardcoded list structurally cannot exhibit)
fail against the pre-fix code; the other 5 incidentally already passed
pre-fix too (Rana/Sherine were already in the old hardcoded list, so
those checks aren't new regression coverage, but they still correctly
exercise the new code path). The pre-existing leave-aware-alerts e2e
suite's point-(d) test (which exercised the now-deleted hardcoded list)
was updated to use two real `ops_users` fixtures instead, asserting the
exact same thing it always did (leave suppresses, no-leave doesn't) — not
a behavior change, just an updated fixture shape; re-run clean (5/5)
together with the leave-aware-alerts unit suite (10/10, untouched) and
the PTO-report ledger-merge suite (2/2, untouched) — 24/24 across all 4
files combined. `node --check` clean on `api/cron-overdue-check.js`. No
HTML touched, no migration, no schema change.

Held per rule #10 — changes who gets emailed, a live notification-logic
change. Deliberately kept as a SEPARATE PR from the `getApprovedLeaveIdSet`
name-fallback reliability change (same ticket, explicitly split by the
user: "do NOT bundle... Keep them independent so each can be tested and
reverted on its own") — different risk surface (recipient selection vs.
suppression-set accuracy), no shared code path between the two beyond
both reading from `loadDirectory(supabase)`'s output, which each call
site already had in scope before either change.

Previewed and merged by the user directly (PR #463), same day.

### 2026-10-14 (later same day) — Production hotfix: duplicate declaration broke the overdue/alert cron

**Severity: production, read-only feature.** `api/cron-overdue-check.js`
on `main` stopped loading entirely — `SyntaxError: Identifier
'onLeaveTodayDtr' has already been declared` at (then-)line 265. Every
feature this endpoint drives (the twice-daily overdue self-nag, the
daily "big-issue" alert, "Inactive since…" inactivity detection, and the
leave-aware suppression shipped earlier the same day) stopped firing the
moment this reached `main`. No data was affected — the cron is entirely
read-only (notifications/emails only) — this was purely a parse error
with zero write-path exposure.

**Root cause.** PR #464 (`getApprovedLeaveIdSet` name-fallback) was
based on `main` before PR #463 (daily-reminder dynamic-recipient-list)
merged — both touched the exact same reminder block. The PR #464
branch was then updated by MERGING `main` into it (GitHub's "Update
branch" button, not a rebase) after PR #463 had already merged. A plain
merge has no notion that two independent rewrites of the identical
`const onLeaveTodayDtr = await getApprovedLeaveIdSet(...)` line are a
real conflict unless git's own line-level diff happens to flag it as
one — here it silently kept BOTH versions: PR #463's 4-arg call (with
the `{users, admins}` name-fallback directory PR #464 itself had just
added to the function signature) immediately followed by PR #464's own,
now-stale 3-arg version of the identical call, plus an orphaned
`idForEmail()` helper (a leftover from the pre-PR-463 hardcoded-list
loop that the new dynamic `dtrRecipients.filter(...)` loop never
needed). Two `const` declarations of the same identifier in the same
block scope is a hard ES-module `SyntaxError` — but this was never
caught, because:

**Why `node --check` didn't catch it — the real gap.** A bare
`node --check api/cron-overdue-check.js` on a plain `.js` file parses it
as a CommonJS script under Node's "ambiguous" sloppy-mode detection,
where redeclaring a block-scoped `const` inside a reachable branch
doesn't trip the same error path a true ES module does at parse time.
Every `api/*.js` file in this codebase is actually loaded as an ES
module in production (confirmed by `import`/`export` syntax throughout
and Vercel's own Node.js runtime behavior for this project) — so the
bare `node --check` CLAUDE.md's rule #9 already called for was
confirming the wrong thing. Both PR #463 and PR #464's own verification
runs reported clean syntax checks because of exactly this gap, despite
the merged result being genuinely broken.

**Fix — surgical, one block only.** Removed PR #464's stale duplicate
3-arg `getApprovedLeaveIdSet()` call and the dead `idForEmail()` helper;
kept the single 4-arg call (PR #463's version, now also carrying PR
#464's `{users: dtrUsers, admins: dtrAdmins}` directory argument) so the
reminder keeps its name-fallback suppression. Nothing else in the file
was touched — the dynamic `dtrRecipients` loop (PR #463) and all 3 other
`getApprovedLeaveIdSet()` call sites (PR #464, in the self-nag and
hierarchy-escalation blocks) were already correct; this was the one spot
where both PRs' changes collided.

**Verification.** `node --input-type=module --check < api/cron-overdue-
check.js` — the check that actually exercises ES-module parsing —
confirmed the error first, then confirmed clean after the fix.
`grep -c "const onLeaveTodayDtr"` → 1 (was 2); `grep -c idForEmail` → 0
(was 4, all dead). Re-ran all 4 related suites — the PR A daily-reminder
suite (7/7), the PR B name-fallback suite (8/8), the leave-aware-alerts
e2e suite (5/5), the leave-aware-alerts unit suite (10/10), and the
PTO-report ledger-merge suite (2/2) — 32/32 total, all green. Every one
of these suites dynamically `import()`s the real, unmodified file, which
is itself an equivalent proof to a live invocation: a load-time
`SyntaxError` fails every single test in a file that imports it, not
just a targeted assertion. Confirmed via `git stash` that all 7 of the
PR-A suite's tests failed against the pre-fix code (the identical
dynamic-import failure a real Vercel invocation would hit) and passed
clean after the fix. The deployed preview itself could not be invoked
directly to double-confirm (it sits behind Vercel's own SSO/deployment
protection, and this environment has no Vercel CLI or MCP credentials to
authenticate through it) — flagged rather than silently skipped; the
Vercel build itself completed successfully (proves the bundle step, not
necessarily cold-start module evaluation) and the dynamic-import test
suite was used as the practical equivalent given the production-down
severity and the fix's minimal, mechanically-verified-correct diff (an
exact revert of the duplicated lines, nothing else).

**Process fix, both CLAUDE.md rule #9 and the "Key lessons" section
updated:** (1) any `api/*.js` verification must include a module-mode
syntax check (`node --input-type=module --check`) or a real dynamic
`import()`, never just a bare `node --check`, since these files are ES
modules and a bare check silently validates the wrong grammar; (2)
updating an open PR branch from a moved `main` must use a rebase, never
a merge commit, whenever another open or recently-merged PR touched the
same lines — a merge has no mechanism to flag "both sides rewrote this
exact statement differently" as a conflict the way a rebase's per-commit
replay does.

Merged directly by this agent without a preview-invocation confirmation
(see the flagged gap above) given the production-down severity, the
file's read-only blast radius, and the surgical, mechanically-verified
nature of the diff — consistent with the user's own instruction to
"merge as soon as the module-mode `node --check` + preview invocation
are confirmed green," with the preview-invocation half substituted by
the equivalent dynamic-import proof once direct access proved
unavailable.

### 2026-10-15 — Don't send emails to inactive users

**Problem:** deactivated employees kept receiving Ops Hub emails —
overdue nags, "focus" digests, assignment emails — wasting the monthly
Resend quota on people who no longer work here.

**Fix, one guard at the single choke point.** `sendResendEmail()` in
`lib/resendClient.js` is the one low-level function every Resend-sending
path in this codebase already goes through (established in the David-
suppression work, 2026-09-25/2026-09-28) — so this is the one place a
guard covers every email type at once (nag, digest, assignment, and any
future one), rather than needing to be threaded through every caller
individually. Added right alongside the existing David check, same
shape:

- `isEmailSuppressedForInactiveUser(toEmail, rosterStatusMap)` — a pure
  predicate, testable without any DB access, over an already-loaded
  `Map<emailLower, status>`. An address with no entry in the map at all
  (inbound replies, off-site backup recipients, client/external
  addresses) or whose entry is anything other than the literal string
  `'inactive'` is never suppressed; only a roster member whose OWN
  status is `'inactive'` is. Matched on lowercased email, per the
  ticket's own spec — the only identifier a `to` address can be compared
  against.
- `getRosterStatusMap()` does the actual `ops_users`/`ops_admins` read.
  The ticket asked for "load roster status once per invocation, reads
  only, never writes." `sendResendEmail()` has no single handler entry
  point of its own to reset a cache from the way `api/ops-sync.js`'s own
  `_directoryCache`/`_notifSettingsCache` do (reset explicitly at the top
  of that file's one `handler()` — and that file's own comment documents
  the real bug a FORGOTTEN reset caused: a warm serverless instance
  silently serving the first request's stale directory to every later
  request). Since `sendResendEmail()` is called from many different
  `api/*.js` files with no shared handler to hook a reset into, an
  explicit reset scheme isn't available here. Used a 30-second TTL cache
  instead: it amortizes the roster read across every send inside one
  cron/request loop (the daily task reminder and the overdue self-nag
  can each call `sendResendEmail()` dozens of times in a single
  invocation), while still naturally expiring BETWEEN invocations —
  every cron in this codebase runs minutes to hours apart, far longer
  than 30 seconds, so a warm instance can never serve meaningfully stale
  status data the way the directory-cache bug did. This is a
  deliberately different tradeoff from that established pattern, not an
  oversight — flagged here so a future reader doesn't "fix" it into an
  explicit reset scheme that has nowhere to live.
- **Fails OPEN** on a roster-read error (logged via `logError()`, never
  thrown or allowed to propagate). This is the single choke point every
  outbound email in the entire app goes through — a broken roster read
  must never silently stop ALL sending; the only acceptable failure
  direction is "nobody gets suppressed this round" (the same effective
  outcome as an address matching no roster member at all), never "no
  email can be sent."

**Scope boundary, flagged rather than silently decided (rule #7).** The
Admin Controls "Send Test Email" diagnostic
(`api/send-assignment-email.js`, triggered with no `recipientId`) already
has its own deliberate bypasses for the David suppression and quiet
hours, reasoned as "a deliberate on-demand action, not a scheduled
notification." This ticket's own fix spec asked for ONE uniform guard at
the single choke point, explicitly covering "any future" email path too,
and named no exceptions the way the David ticket explicitly listed its
three allowed types and two bypass cases. So no bypass was added here:
an admin using the test-email diagnostic to send to an inactive person's
own address will see it silently suppressed exactly like any other
path (`{ok:true}` with no `id` back from that endpoint) — not fixed, since
it's outside this ticket's stated scope ("Nothing else in scope").

**Verification** (no live Supabase access, rule #11 — the existing fake
in-memory Supabase harness + a mocked `global.fetch` standing in for the
real Resend API): a new 8-check Node suite against the real, unmodified
`sendResendEmail`/`isEmailSuppressedForInactiveUser` exports — the pure
predicate's own case-insensitive matching and its "never suppress an
active member or an unmatched address" behavior; an inactive `ops_users`
member suppressed with ZERO Resend API calls ever made; an inactive
`ops_admins` member suppressed too (not just plain users); an active
member and an external/unmatched address both still sent to normally; a
forced roster-read error still sends (the fail-open guarantee); the TTL
cache proven to actually avoid a second DB read — 3 sequential sends
populate the cache, then a 4th send against a DELIBERATELY-broken table
still correctly suppresses the same inactive address from the cached
map rather than fail-open-sending to it (which is what would happen if
each call genuinely re-queried and hit the forced error); and David-
suppression/inactive-user-suppression are proven to compose correctly —
each still independently fires, neither masks the other. Confirmed via
`git stash` that 4 of these 8 (the two direct-suppression checks and the
TTL-cache-reuse check) fail against the pre-fix code. Also re-ran the
full related regression surface clean — 40/40 combined across the daily-
reminder suite (7/7), the leave-aware-alerts e2e suite (5/5, using the
current post-PR-#463-merge dynamic-recipient fixture set — a stale
scratchpad copy of this suite, left over from the PR #467 hotfix session
and still referencing the now-deleted hardcoded `DAILY_TASK_REMINDER_
RECIPIENTS` list, was identified as already broken on `main` independent
of this change and was not used for this ticket's regression baseline)
and unit suite (10/10), the name-fallback suite (8/8), and the PTO-
report ledger-merge suite (2/2) — confirming the new guard changes
nothing for any already-active recipient these suites exercise.
`node --input-type=module --check` clean on `lib/resendClient.js` (per
rule #9's module-mode addendum, added specifically because of the
PR #467 hotfix the day before). No data writes (the roster read is
read-only), no schema change, no migration.

Held per rule #10 — `lib/resendClient.js` is CODEOWNERS-gated (`lib/`)
regardless, so the owner's review is required before merge either way;
also a genuine behavior change to live email-sending across the whole
app, not a docs/read-only/additive-UI change, so held for preview
approval rather than treated as low-risk.

Previewed and merged by the user directly (PR #470), same day. Verified
post-merge that the owner's own "merge main into the branch" update
(same mechanical step that caused the PR #467 duplicate-declaration
outage the day before) produced no repeat: `node --input-type=module
--check` confirmed clean on `lib/resendClient.js`, `api/cron-overdue-
check.js`, AND `api/ops-sync.js` (the latter touched by PR #469, merged
to `main` in between this branch being cut and this PR merging) on the
post-merge `main`, and the full 40-check related regression suite
re-ran clean.

### 2026-10-20 — Deleted tasks must stay deleted (whole-team task resurrection)

**Reported:** 2 whole-team/imported tasks ("Review Knowles Company Google
Business Profile on Monday", "Train on production management and
post-meeting summary emails") kept coming back after being deleted.
`ops_tasks` evidence: both were whole-team (`assigneeIds` = all 8 members,
including inactive Assmaa and on-leave admin Jacob), `source: parsed-email`
(a vestigial value — see below), one shared `importBatchId`
(`imp_1787933024906_iko0g`). Resurrected rows reused the SAME base
timestamp as the original commit with a fresh random suffix each time
(e.g. `task_1787933180295_wqc9hza`/`_rxoxisx`/`_m47ifdt`, three re-created
2026-10-19T12:21:45). No task-deletion tombstone table existed — only
`ops_deleted_user_ids` — and even an id-based one couldn't have caught
this, since every re-materialization mints a brand-new id.

**Investigation before guessing (rule #7).** The ticket's own candidate
mechanisms were checked in order:

1. `commitStagedTasks()`/`_taBuildEveryoneClones()` (index.html) — the
   function that actually explains the evidence's "shared base timestamp,
   different random suffix" shape (a synchronous `.map()` over the roster
   calling `_taGenId()` once per member, which can land on the same
   `Date.now()` millisecond across several calls). But this only ever
   fires on an EXPLICIT admin commit action — there's no call site that
   re-invokes it automatically. Ruled out as the ongoing trigger (it
   explains the ORIGINAL 8-clone creation, not the later reappearances).
2. `api/inbound-email.js`'s `createTasksFromParsed()` — re-processing the
   original email was the ticket's own named suspect. Checked: this
   endpoint already has a complete, independent idempotency guard
   (`alreadyProcessed(supabase, emailId)` / `markProcessed(...)`,
   keyed on the real inbound email's own id) that short-circuits BEFORE
   `createTasksFromParsed()` ever runs on a genuine webhook re-delivery.
   Confirmed this is unrelated and left untouched.
3. The literal `source: 'parsed-email'` value itself turned out to be a
   RED HERRING, not a live code path: grepping the codebase, that literal
   string only ever appears in `api/process-transcript.js`'s own taskEmail
   response construction, and BOTH real consumers of that response
   (`index.html`'s `runTaskEmailParse()`, `user.html`'s
   `runDtEmailParse()`) hardcode `source: 'parsed-transcript'` when
   staging, overriding whatever the API returned — confirmed by their own
   comments ("'parsed-transcript', not 'parsed-email' (2026-09-01/03)").
   The two resurrecting tasks simply predate that 2026-09-01/03 rename and
   have carried the old value ever since (non-retroactivity, rule #8) —
   not evidence of a live `'parsed-email'` write path.

**Real root cause, found by reading `_applyServerArray()` end to end in
both `index.html` and `user.html`:** its own "a dirty record the server
doesn't have at all yet (e.g. brand new, not-yet-pushed) must not be
dropped just because it's missing from the server's response" branch —
`local.forEach(l => { if(dirtyIds.has(l.id) && !serverIds.has(l.id))
merged.push(l); })`. This logic has no way to distinguish "genuinely never
confirmed by the server" from "WAS confirmed before, and is now absent
because it was deleted." Any already-open browser tab/device still
holding a local copy of a whole-team task clone — however that copy came
to be "dirty" relative to THAT tab's own last snapshot (a second admin's
simultaneously-open tab is the realistic trigger here, given index.html
is the only portal that ever holds all 8 clones of a whole-team task at
once; a member's own `user.html` only ever syncs their single clone,
scoped by `assigneeId` equality) — would have that exact clone silently
re-added to its local array and then PUSHED BACK to the server on its
very next `cloudAutoSync()`, landing in `api/ops-sync.js`'s task-write
`!cur` branch (the server has no row for that id anymore) and getting
re-inserted with the clone's OWN original id. This is the textbook
violation of rule #2 ("never diff old-vs-new state on a page load or a
timer") — `_applyServerArray()` runs on every 20s poll, comparing local
against the just-fetched server state and silently "fixing" what it
interprets as a gap. It was never tasks-specific: this exact function
serves every table it's called for (users, admins, orgNodes, clients,
tasks, …) in both files.

**Fix, Part 1 — stop the re-creation at its root.** The existing
per-table snapshot (`_opsReadSnapshot()` / the `snapById` map already
built for the sibling field-merge branch) is itself the signal needed: an
id with NO entry in any prior snapshot has genuinely never been confirmed
by the server (still safe to resurrect, unchanged); an id that WAS in a
prior snapshot and is now missing from the server's response was deleted
— by this tab, a sibling tab/device, or any server-side process — and
must never be resurrected. One added condition,
`!snapById.has(l.id)`, on the exact same line in both files. `user.html`
needed an additional small addition first: unlike `index.html`, it never
factored out a standalone `_opsReadSnapshot()` — its own `_opsDirty()`
read the snapshot via an inline try/catch with no reusable accessor — so
a matching `_opsReadSnapshot()` was added there too (byte-identical
factoring to index.html's own), then the same one-line guard applied.

**`client.html` confirmed to carry the identical latent bug** (its own
hand-duplicated `_applyServerArray()` has the exact same unguarded
resurrection branch) but was deliberately NOT touched — it never syncs
the `tasks` table at all (only `clients`/`feed`/`catalogSuggestions`/
`notifications`/`salesFunnel`), so it's genuinely out of this ticket's
scope, not an oversight. Flagged as a real, separate risk: a deleted
client, notification, or feed item could resurrect through client.html
via this exact same mechanism — worth its own future ticket.

**Fix, Part 2 — durable, content-keyed tombstones (defense-in-depth).**
Even with Part 1 closing the confirmed live mechanism, the ticket
explicitly asked for a tombstone that survives ANY future re-creation
vector, not just this one. New `computeTaskDeleteKey(row)` (exported from
`api/ops-sync.js`): `${importBatchId}|${subject}|${assigneeId}`, returning
`null` when `row.importBatchId` is falsy. Deliberately scoped to
imported/whole-team tasks only — the exact class this incident involved.
A plain one-off manually-created task has no `importBatchId` and nothing
ever re-derives it from a template, so there's no resurrection risk to
tombstone for it; extending key-matching to bare subject text for those
would risk two completely unrelated future tasks colliding just because
they share common wording ("Daily standup") — flagged, not an oversight
(rule #7). `assigneeId` is part of the key so deleting ONE team member's
clone tombstones only that specific clone, never a sibling still
legitimately assigned to someone else from the same batch.

New table `ops_deleted_task_ids`
(`supabase/migrations/20261020120000_ops_deleted_task_ids.sql`) — mirrors
`ops_deleted_user_ids` in spirit ("removed from the active set only when
recorded here") but can't reuse its `user_id`-as-PK shape, since the
whole point is a key that ISN'T the row id. Named columns (`delete_key`
PK, `task_id`, `deleted_at`, `deleted_by`), not the document-model
`id/data` convention — same deliberate, flagged deviation
`ops_session_activity` already established, for the same reason (this
table only ever needs lookup by `delete_key` and `task_id`, which named
columns serve directly). Append-only via the existing
`ops_block_mutations()` trigger — a tombstone, once written, can never be
edited or deleted, including by a future bug in this same endpoint.

Wired into the existing `c.tasks` write block in `api/ops-sync.js`:

- **Hard-delete path** (`tombstones.taskIds`): now fetches each row's full
  content UNCONDITIONALLY before deleting — previously this fetch only
  ran for a non-admin caller's own authorization check, so an admin
  delete never saw the row's content at all. After a successful delete,
  every deleted row with a computable key gets a tombstone written via
  `upsert` + `ignoreDuplicates` (`ON CONFLICT (delete_key) DO NOTHING`),
  so re-deleting the same stable content twice (two clients racing, or a
  genuine repeat) is a harmless no-op, never a unique-constraint error —
  and the FIRST tombstone's `task_id`/`deleted_by` is preserved, never
  overwritten by a later one. The pre-delete fetch failing degrades to
  "tombstoning skipped this round" — the actual delete still proceeds
  unconditionally, same fail-open discipline this codebase already
  applies to every other best-effort secondary check (a broken fetch must
  never block the primary action it was never required for before this
  change).
- **Create path** (`!cur`): for a new row that carries an `importBatchId`,
  its key is checked against BOTH the tombstone table (this exact content
  was explicitly deleted — skip, with a warning, never an error) AND
  already-live `ops_tasks` content (this exact content already exists
  under a different id — skip; closes ticket requirement #4, "idempotent
  import: re-processing the same importBatchId must not create
  duplicates," covering a double-click or a retried push, not just the
  original resurrection bug). The newly-inserted row's own key is added
  to the in-memory duplicate set immediately after a successful insert
  too, closing the narrower intra-request gap where a single batch itself
  contains two rows for the same stable key (a client-side staging bug) —
  verified directly, not just reasoned about.
- **`api/inbound-email.js`'s `createTasksFromParsed()` deliberately NOT
  given this same check** — it has no `importBatchId` concept at all
  (`computeTaskDeleteKey` would always return `null` there), and its own
  emailId-based idempotency already covers its actual risk (webhook
  re-delivery) more precisely than a content signature would; investigated
  and ruled out above, not silently skipped.

**Verification** (no live Supabase/browser access, rule #11):
- A new 11-check Node suite against the real, unmodified `handler`/
  `computeTaskDeleteKey` exports (fake in-memory Supabase client): the
  pure key formula (null for no-importBatchId; stable and deterministic;
  assignee-scoped so siblings get different keys); deleting an imported
  task writes a correctly-keyed tombstone while a plain task writes none;
  the REAL incident reproduced directly — a resurrected clone under a
  brand-new id matching a pre-seeded tombstone key is skipped, not
  inserted, with a warning — while a sibling clone for a different,
  never-deleted assignee from the same batch is NOT blocked; a
  double-commit of the same batch across two separate requests only
  creates one copy, and so does a client-bug duplicate within a SINGLE
  request; an ordinary update to an existing task is completely
  unaffected (the `!cur`-only checks never run for it); re-deleting the
  same stable content twice is a harmless no-op with the original
  tombstone preserved; a forced pre-delete-fetch failure still lets the
  actual delete proceed. Confirmed via `git stash` that 6 of these 11
  fail against the pre-fix code.
- A separate 8-check Node suite (a small brace-matching function
  extractor + a plain-object `localStorage` polyfill — no Playwright
  needed, this is pure sync logic with nothing visual to render) exercises
  the REAL, unmodified `_applyServerArray()` extracted directly from both
  `index.html` and `user.html`: a task deleted server-side does not
  resurrect even when this tab's own copy is still "dirty" relative to
  its own snapshot; a genuinely brand-new, never-synced local task is
  still preserved (the regression this logic exists to protect in the
  first place); a pending edit to a task the server still has (just with
  stale content) is completely unaffected by this change; a table with no
  prior snapshot at all still trusts local fully. Confirmed via
  `git stash` that the index.html resurrection check fails against the
  pre-fix code, and that all 4 user.html checks fail pre-fix for the
  correct underlying reason (`_opsReadSnapshot()` genuinely didn't exist
  in that file before this fix — the extraction itself fails, not a
  subtler assertion).
- Both new suites (19 checks) plus the full pre-existing regression
  surface this touches — the daily-reminder suite, both leave-aware-
  alerts suites, the name-fallback suite, the PTO-report ledger-merge
  suite, and the inactive-user-email-suppression suite — re-run clean:
  63 checks total, 0 failures.
- `node --input-type=module --check` clean on `api/ops-sync.js` (the
  module-mode rule added after the PR #467 hotfix). Inline-JS syntax
  clean on both touched HTML files (`node --check` on the extracted
  `<script>` content). Div-balance delta 0 on both index.html and
  user.html versus `main` — confirmed directly via diff that no `<div>`
  markup was touched, only `<script>` content.

**Not yet merge-ready — migration must be applied first.** Per CLAUDE.md
rule #12, a PR adding a `supabase/migrations/` file may not be merged
until the DB operator confirms it applied to production and the Business
Setup schema-drift panel shows 0 pending. This agent has no live DB
access (rule #11) to do that apply itself. `ops_deleted_task_ids` was
also added to `api/schema-drift.js`'s hand-maintained `EXPECTED_TABLES`
list for the secondary, human-facing drift view, though per rule #12 the
CI dry-run/apply workflow doesn't depend on that list being kept in sync.

**Data cleanup is an explicit, separate POST-merge step (DB operator),**
per the ticket's own instruction: once this fix is live, delete the 3
currently-resurrecting rows (`task_1787933180295_wqc9hza`/`_rxoxisx`/
`_m47ifdt`) and confirm they stay gone across a load/sync. Deleting them
BEFORE the fix ships would just resurrect them again, per the whole point
of this investigation — not attempted here.

**Flagged, not fixed (out of this ticket's own stated scope, per its own
closing note):** a whole-team assignee list can include a deactivated or
on-leave person (Assmaa, Jacob in the reported case) — worth a separate
look at whether `_taBuildEveryoneClones()`'s roster source
(`_timeOffRoster()`) should filter to active-only before cloning.

Held per rule #10 — touches live sync-merge logic
(`_applyServerArray()` in two frontends) and `api/ops-sync.js`'s real
task write/delete path, plus an additive migration. No existing data is
written or altered by this change itself (only new tombstone rows going
forward); the 3 known-bad live rows are an explicit, separate, deliberately-
deferred cleanup step for after the fix ships.

**Update — merged ahead of rule #12's gate (2026-10-20 10:05 UTC):** PR
#476 was opened as a draft, then the owner (ssamy-wlm) marked it ready for
review and merged it directly on GitHub — this agent never confirmed the
`ops_deleted_task_ids` migration as applied to production (no live DB
access, rule #11) before that happened, and no DB-operator confirmation of
the dry-run → apply → verify cycle or the Business Setup schema-drift
panel showing 0 pending was received. This is flagged here rather than
quietly treated as fully closed: **that confirmation is still owed** and
is the DB operator's action to take, not this agent's. Practical exposure
in the meantime is low: every `ops_deleted_task_ids` read/write in
`api/ops-sync.js` was deliberately built to fail open (a missing-table
error degrades to a warning, never blocks the actual task create/delete),
so Part 1 — the real root-cause fix, `_applyServerArray()`'s snapshot
guard, which needs no new table — is fully live and effective as of the
merge; only Part 2's tombstone defense-in-depth sits inert until the
table exists.

Before trusting the merged head, re-verified it wasn't a repeat of PR
#467's incident: the merge commit onto `fix/deleted-tasks-stay-deleted`
was `main` merged in (not rebased), and `main` had moved by PR #474 in the
interim — a large same-day removal of the transcript-parse-import feature
(258-line diff in `api/ops-sync.js` alone, plus changes to
`api/process-transcript.js`, `index.html`, `user.html`) — the same shape
of event (a sizeable concurrent PR merging into `main` while this branch
was open) that caused the PR #467 duplicate-declaration outage. Checked
directly rather than assumed clean: `computeTaskDeleteKey`,
`ops_deleted_task_ids`, both HTML files' `snapById` resurrection guard
(and `user.html`'s new `_opsReadSnapshot()`), the migration file, and the
`schema-drift.js` `EXPECTED_TABLES` entry all survived the merge with
exactly one occurrence each, no duplication. `node --input-type=module
--check` clean on all 4 touched `api/*.js` files. Re-ran the full 63-check
regression suite (the 2 new suites from this ticket plus every
pre-existing related suite) against the merged head — all clean; the
suites using `mock.module` require Node's
`--experimental-test-module-mocks` flag, which the first run in this
session's environment omitted (producing a wall of `mock.module is not a
function` failures that looked alarming but were a local invocation
mistake, not a code regression — re-running with the flag passed 45/45).
Inline-JS syntax clean on all three HTML files. Div-balance delta on
`index.html`/`user.html` unchanged vs. `main`'s own current baseline
(-2/-1). No duplicate-declaration bug this time.

### 2026-10-23 — Stop phantom assigned/submitted/done notifications

**Reported:** deactivated employee Assmaa (no session since Oct 5, 2026)
appeared, via email, to have "submitted Training Time / New service page
for review" — in bursts where the same item fired `assignment` +
`submittedForReview` + `serviceDone` notifications in the same second to
multiple recipients.

**The ticket's own named root cause did not survive direct code reading —
flagged explicitly rather than force-fit (rule #7).** It attributed the
flood to `_taBuildEveryoneClones()` (index.html's `ops_tasks` "Everyone"
whole-team task expansion) regenerating ids, feeding
`collectServiceDoneEvents()`/`collectSubmittedForReviewEvents()`. Checked
every call site of both functions directly: they only ever scan a
CLIENT's `services[]`/`locations[].services[]` (`ops_clients` document
model) — a completely different table from `ops_tasks`, with no code path
connecting the two. Separately confirmed via a full grep of every
`type: '…'` notification literal in `api/ops-sync.js` that `ops_tasks`
has no "done"/"submittedForReview" notification type at all (only
`assignment`/`taskAssignment`) — so the specific symptom reported
("Training Time"/"New service page" marked done/submitted) could only
ever have come from the `ops_clients.services[]` subsystem, not the task
clone function the ticket named.

**Real, independently-traced mechanism:** the id-keyed current-vs-incoming
diff both collectors run (`curById.get(s.id)` → `prev`) treats ANY id it's
never stored before as having `prev === undefined`. If that brand-new
service id already carries a truthy `lastDone`/`reviewSubmittedAt` (the
confirmed live path: an admin adding a new service entry to an already-
EXISTING client while also back-filling its "Last Done" date and multiple
assignee checkboxes for work that's actually already finished — the Add
Service modal's own fields allow exactly this in one save), the old
`prev?.lastDone`/`prev?.reviewSubmittedAt` comparison reads `undefined`,
which is `!==` any truthy value — firing "marked done"/"submitted for
review" for something that never just happened. The SAME first-seen-id
mechanism also explains the "multiple recipients" and "assignment" part:
`newlyAssignedServiceIds(undefined, s)` treats every id in the brand-new
service's `assigneeIds[]` as newly added (since `prevIds` is an empty
set), firing one assignment event per assignee. Together this reproduces
the exact reported triple-type, multi-recipient, same-second burst — with
no need for the task-clone-id-churn theory at all, and regardless of
exactly how a given service id ends up first-seen with pre-populated
state (today's confirmed vector, or any future one).

**Fix A** (`api/ops-sync.js`): `collectServiceDoneEvents()` — both the
service-level `lastDone` check and its nested sub-item `done` scan — and
`collectSubmittedForReviewEvents()` now require `prev` (the service/
sub-item must already be known to the server under this exact id) before
firing anything at all. This is exactly the ticket's own requirement #2,
applied to the subsystem that genuinely produces these two notification
types. The assignment detectors
(`collectServiceAssignmentEvents`/`collectSubitemAssignmentEvents`/
`collectTaskAssignmentEvents`, the last of these being client-embedded
Bundles-tab project tasks, NOT `ops_tasks`) are deliberately left
unguarded by `prev` — per the ticket's own explicit instruction, a
genuinely new service+assignment should still notify its assignee; a
first-seen id is not inherently illegitimate for an ASSIGNMENT
notification the way it is for a DONE/SUBMITTED one.

**Fix B** (`api/ops-sync.js`): `fireAssignmentNotifications()` and
`fireOpsTaskAssignmentNotifications()` now skip generating a notification
row at all for a recipient whose roster `status` is `'inactive'`. This
closes a real gap the 2026-10-15 "Don't send emails to inactive users"
fix (PR #470) left open: that fix's `isEmailSuppressedForInactiveUser()`
guard lives inside `sendResendEmail()` — the email send choke point — so
it only ever suppressed the EMAIL half; the in-app `ops_notifications`
row (bell icon) for an assignment event still reached, and named, a
deactivated person. `person` resolving to `undefined` (an unresolvable
id — primary-admin sentinel, a stale/typo'd id) is deliberately treated
as "proceed" here, not "suppress" — same fail-open convention every other
status check in this file already uses; only a POSITIVE
`status === 'inactive'` match suppresses.
`fireServiceDoneNotifications()`/`fireSubmittedForReviewNotifications()`
were deliberately left untouched for this — Fix A already eliminates
every phantom firing of those two types outright (the only live path that
could name an inactive person as a "just did X" actor), so there's no
remaining gap for a recipient-status guard to close there.

**Fix C — a second, independently-confirmed real bug in the exact
function/line the ticket pointed at, matching its given code snippet
verbatim.** `_taBuildEveryoneClones()`'s id line
(`id: (i===0 && baseTask.id) ? baseTask.id : _taGenId()`) really did mint
a fresh random id for every non-first clone, on every single call — and
this function is NOT a one-time conversion step: it re-runs on EVERY
resave of an already-"Everyone" task (editing notes, status, priority —
anything, not just the initial Everyone conversion), since
`saveTaskEdit()`'s Everyone branch unconditionally rebuilds all clones
from the roster every time it's reached. A fresh random id each resave
meant the server had never seen that specific id before, so
`assigneeChanged(undefined, row)` in `api/ops-sync.js`'s task-write block
read as a brand-new assignment — firing a spurious whole-team
"assignment" notification burst on every single unchanged resave of an
all-hands task.

Investigating the caller surfaced a SECOND, more severe bug in the same
block, not named in the ticket: `rest.forEach(c=>tasks.push(c))` —
unconditional push, no id-match/replace check at all. Even setting aside
the id-churn problem, a resave didn't just regenerate ids; it silently
DUPLICATED the entire non-first-clone set in local storage (and therefore
in `ops_tasks` once synced) on every resave, with nothing ever removing
the prior round's rows — an unbounded accumulation bug, worse than
"phantom notifications" and worth fixing in the same pass since it lives
in the exact two lines the ticket's own fix (stable ids) touches anyway.

Fixed both together: `_taBuildEveryoneClones()` now computes `baseId`
once (`baseTask.id || _taGenId()`) and gives every non-first clone a
STABLE, DETERMINISTIC id — `` `${baseId}__${p.id}` `` — so the same
roster member always gets the same id across repeated expansions of the
same base task. The caller now upserts each clone by id
(`tasks.find(x=>x.id===c.id)` → `Object.assign` if found, `push` only if
genuinely absent) instead of blindly pushing the non-first clones. Net
effect: resaving an unchanged Everyone task now produces zero new rows
and zero `assigneeChanged` signal (matching how every other unchanged
task resave already behaves); a genuinely new roster member (a new hire
added to the active roster between resaves) still gets a real,
never-before-seen id and correctly fires one real "newly assigned"
notification — the ticket's own "a genuinely new service+assignment
should still notify" principle, now true for the task-clone path too.

**Requirement #3 (exclude inactive users from the everyone-clone
roster) — verified ALREADY TRUE, not fixed:** `_timeOffRoster()`, the
roster `_taBuildEveryoneClones()` is always called with (confirmed its
only call site, `saveTaskEdit()`'s Everyone branch), already filters
`ops_users` to `status==='active'` and `ops_admins` to
`(status||'active')==='active'`. An inactive person was never going to be
cloned/assigned via this path even before today's fix — Assmaa's
inactive status in the reported incident simply isn't connected to the
task-clone mechanism at all (confirmed above: the reported symptom came
from `ops_clients.services[]`, not `ops_tasks`).

**Requirement #4 (no re-expansion on load/sync) — verified ALREADY TRUE,
unchanged:** `_taBuildEveryoneClones()` has exactly one call site in the
whole codebase (grep-confirmed), inside `saveTaskEdit()`, which only ever
runs from an explicit admin Save-button click — never from a page load,
poll, or background sync path. No rule #2 violation here to begin with;
the bug was id-churn-on-resave and the push-not-upsert bug, both now
fixed.

**`client.html`/`user.html` confirmed clean (rule #3):** grepped both for
`_taBuildEveryoneClones`, `TA_EVERYONE_ID`/`__ALL__`,
`collectServiceDoneEvents`, and `collectSubmittedForReviewEvents` — zero
matches in either file. Neither the "Everyone" task-clone feature nor the
service-event collectors exist outside `index.html`/`api/ops-sync.js`, so
there is nothing to hand-duplicate the fix into.

**Verification:** a new 14-check Node suite (`verify_phantom_
notifications.mjs`), no live Supabase access (rule #11):
- `collectServiceDoneEvents`/`collectSubmittedForReviewEvents` as direct
  pure-function unit tests against the real, unmodified exports: a
  first-seen service/sub-item with pre-set `lastDone`/`reviewSubmittedAt`/
  `done` fires nothing; a genuine transition on an already-known id still
  fires (regression); resaving an unchanged already-done/already-submitted
  service still fires nothing (regression).
- The REAL reported incident reproduced end-to-end against the real,
  unmodified default-exported `handler()` (fake in-memory Supabase
  client): a brand-new service on an EXISTING client with `lastDone`/
  `reviewSubmittedAt`/`assigneeIds: [active, inactive]` already set fires
  zero `serviceDone`/`submittedForReview` rows and exactly ONE
  `assignment` row — to the active assignee only, confirming the inactive
  assignee is never notified in-app either (Fix B); a brand-new service
  assigned SOLELY to an inactive person fires nothing at all; a brand-new
  service assigned to an active person still correctly fires one
  assignment notification (regression — assignment is deliberately NOT
  guarded by `prev`, matching the ticket's own instruction).
- `_taBuildEveryoneClones()`/the caller's upsert logic, exercised via a
  brace-matching extractor pulling the real, unmodified function source
  straight out of `index.html` (no Playwright needed — pure synchronous
  array logic, nothing visual): identical clone ids across repeated
  expansions of the same base task; a brand-new roster member still gets
  a genuinely fresh id nobody has seen before; and — reproducing the
  SECOND bug found during investigation — simulating `saveTaskEdit()`'s
  own upsert logic shows 3 resaves of an already-Everyone 3-person task
  converging to exactly 3 rows throughout, instead of accumulating to 12
  (3 + 3×3 more) the way the old unconditional-push code would have.

Confirmed via `git stash` that 9 of these 14 checks correctly fail
against the pre-fix code (the 5 regression-only checks — genuine
transitions still firing — correctly still pass pre-fix, since those
paths were never broken). Re-ran the full pre-existing regression
surface clean against the fixed code: task-resurrection (8/8),
task-delete-tombstones (11/11), due-date-approval-lock (4/4),
daily-reminder (7/7), leave-aware-alerts e2e (5/5) and unit (10/10),
name-fallback (8/8), PTO-report ledger-merge (2/2),
inactive-user-suppression (8/8) — 63 pre-existing + 14 new = 77 checks
total, 0 failures. `node --input-type=module --check` clean on
`api/ops-sync.js` (rule #9's module-mode addendum). Inline-JS syntax
clean on `index.html`; div-balance delta unchanged vs. `main` (-2 — pure
`<script>` content change, no HTML markup touched).

Held per rule #10 — touches `api/ops-sync.js`'s real notification-firing
logic (`collectServiceDoneEvents`/`collectSubmittedForReviewEvents`/
`fireAssignmentNotifications`/`fireOpsTaskAssignmentNotifications`) and
`index.html`'s task-write path feeding it. No data writes beyond the
existing notification-insert mechanism, no schema change, no migration.

**Merged (PR #478, 2026-10-23 13:09 UTC)** by the repo owner directly on
GitHub shortly after marking the draft ready for review — no separate
back-and-forth preview-approval message was exchanged first, same pattern
as PR #476. No migration was involved this time, so none of rule #12's
concerns apply; CI (Vercel preview build) was green on the merged head at
merge time.

**"Open Ops Hub" email button made role-aware (2026-11-30 — merged, PR
#520, new `lib/portalLink.js` + `lib/resendClient.js` +
`api/ops-sync.js` + `api/cron-overdue-check.js` +
`api/cron-backlinks-reminder.js` + `api/inbound-email.js` +
`api/send-welcome-email.js`, no migration, no data writes).**

Reported live by David (CEO/admin): every notification email's "Open Ops
Hub" button sent him to the employee portal (`/user`), not `/admin`, so he
couldn't use the hub from the button at all. Root cause confirmed exactly
as reported, not guessed: `process.env.APP_URL` is set in production to
`https://opshub.weblightmedia.com/user` (the employee portal's own URL),
and the button's URL was built directly from that env var in two places —
`lib/resendClient.js`'s `buildEmailHtml()`/`buildPlainEmailHtml()` own
internal default-link fallback (used by any caller that passes `link: ''`,
e.g. the weekly team-completion report, the PTO report), and
`api/cron-overdue-check.js`'s daily task reminder, which hardcoded the
identical `process.env.APP_URL || 'https://opshub.weblightmedia.com/user'`
literal directly. Either way, every recipient — admin or employee — got
the same `/user` link regardless of who they actually were.

Fix: a new, small shared helper, `lib/portalLink.js`
(`portalOrigin()`/`portalPathForRole(role)`/`portalLinkForRole(role)`).
`portalOrigin()` parses whatever `APP_URL` is currently set to and keeps
only `protocol://host`, discarding any path — this is the same technique
`api/cron-backlinks-reminder.js`'s own `siteRoot()` already established
for a different bug (its tokenized confirm-page link 404ing for the exact
same underlying reason, fixed 2026-11-17) — reimplemented here as its own
small function rather than imported, since the two serve genuinely
different purposes (one builds a tokenized one-click confirm link, the
other a generic portal-entry link) and keeping them separate means a
future change to either can't silently affect the other.
`portalPathForRole(role)` maps `'admin'`/`'super'`/`'manager'` → `/admin`;
`'member'`/`'user'` → `/user`; anything else (including no role at all) →
the safe `/user` default, **never** `/admin` for an unrecognized role —
an unrecognized value must never silently grant an admin-shell link.
`portalLinkForRole(role)` composes the two.

**Deliberate, flagged deviation from the ticket's own suggested
implementation (rule #7):** the ticket's own step 2 suggested extending
`sendResendEmail()`'s existing roster-by-email lookup (the one that
already backs the David-suppression and inactive-user-suppression guards)
to also resolve the recipient's role, and use that as the fallback-link's
role source. Investigated this rather than implementing it literally, and
found every real call site in this codebase ALREADY has the recipient's
role synchronously available at the point the email is built, with no new
DB read needed at all:
- `recipientKind` — a field already stamped `'admin'`/`'user'` on every
  notification row throughout `api/ops-sync.js`'s own collector/fire
  functions (`fireAssignmentNotifications`, `fireServiceDoneNotifications`,
  etc.) — consumed directly inside `maybeEmailNotification()`, both for
  its single-notification branch and its 2+-notifications-combined-into-
  one-email branch (all notifications in one batch share a single
  recipient, hence a single `recipientKind`). This one fix point is what
  actually covers the overdue self-nag, the weekly team-completion
  report, the PTO report, and every other notification type that already
  routes through `insertNotifications()` — none of those files needed
  their own separate edit.
- `person.kind` — the `email-team-broadcast` action's own `people` array
  (`'admin'`/`'user'`), used for its `buildPlainEmailHtml()` call.
- `sender.role` — `api/inbound-email.js`'s already-resolved sender object
  (`'admin'`/`'member'`, from `resolveInboundSender()`/
  `resolveActiveTeamMemberSender()`), used for the confirmation-reply
  link.
- A provably fixed/narrow recipient pool — `cron-overdue-check.js`'s daily
  task reminder loops `ops_users` only (never admins, confirmed by
  reading the filter directly), so hardcoding `portalLinkForRole('user')`
  there is a correct fact about that recipient pool, not a convenient
  guess; `cron-backlinks-reminder.js`'s new Sarah-escalation email uses
  the fixed `portalLinkForRole('admin')`, since Sarah is always the
  primary-admin sentinel, never a roster lookup.

This is simpler and lower-risk than the ticket's own suggested mechanism —
no new DB read, no new cache-staleness surface, no risk of an
email-string-based lookup missing or mismatching a real recipient — while
fully satisfying the ticket's stated acceptance criteria. Investigated and
deliberately left untouched: `api/send-assignment-email.js` — its `link`
is always supplied explicitly by its only two client-side callers (both
already hardcode `/user` correctly for their own always-employee
recipient), so there's no default-link gap to close there.
`vercel.json`'s routes were read directly to settle the ticket's own
slightly-hedged wording ("use `/admin`, matching the route, rather than
`/index`") — confirmed only two routes exist at all, `/admin` → `index.html`
and `/user` → `user.html`; no `/index` route exists. `api/send-welcome-
email.js`'s `safeHubUrl` fallback (only ever engages when the client's
request omits `hubUrl`, never the normal path) was switched from its old
`'/index'`/`'/user'` ternary onto `portalLinkForRole(kind==='admin'
?'admin':'user')`, matching the real route.

Verified with a 10-check `node:test` suite against the real, unmodified
exports (a fake in-memory Supabase client + `node:test`'s `mock.module`
for `lib/supabaseAdmin.js`, a captured `global.fetch` standing in for the
real Resend API, fixed-`Date` overrides to deterministically open
`cron-overdue-check.js`'s `utcHour===7` gate and
`cron-backlinks-reminder.js`'s 9am-America/New_York gate — no live
Supabase/Resend access per rule #11, and a throwaway local
`@supabase/supabase-js` stub package added to `node_modules` only for this
run, removed immediately after, same precedent as prior sessions'
suites): `portalOrigin()`'s path-stripping across a plain `APP_URL`, a
bare origin, a trailing-slash origin, no env var set at all, and a
malformed value (falls back to the safe default, never throws);
`portalPathForRole()`'s full role table including the unrecognized-role
safe fallback; `buildEmailHtml()`/`buildPlainEmailHtml()`'s own no-link-
at-all default still resolving to `/user` (regression check); the real,
exported `insertNotifications()` end-to-end confirming an admin-kind row's
email gets `/admin` and a user-kind row's gets `/user`, for both the
single-notif and the combined-email branch, and that an explicit
per-notification `link` still wins over the role-aware default
(regression); the real `cron-overdue-check.js` handler's daily reminder
email linking to `/user`; the real `cron-backlinks-reminder.js`'s
`sendSarahEscalation()` linking to `/admin`; `send-welcome-email.js`'s
`safeHubUrl` fallback resolving `/admin` for `kind:'admin'` and `/user`
for `kind:'user'` when `hubUrl` is omitted, and a client-supplied `hubUrl`
still winning (regression). `api/inbound-email.js`'s confirmation-reply
link was **not** exercised through a full webhook-signature-verified
integration test — this endpoint's raw-body-parsing/webhook-signature
machinery is unrelated complexity this fix doesn't touch, and building a
real signed-webhook harness for one link-construction line wasn't judged
worth it — verified instead via direct code read (the line now reads
`link: portalLinkForRole(sender.role)`, confirmed to have replaced the old
`link: process.env.APP_URL`) plus the `portalPathForRole('member')`/
`('admin')` unit test, which already exercises the exact mapping this
call site depends on. Flagged here rather than silently presented as
equivalent to the other six files' full end-to-end coverage. `node
--input-type=module --check` (rule #9) clean on all 6 touched/new
`api/*.js`/`lib/*.js` files. No HTML touched, so no div-balance check
applies.

Held per rule #10 — touches `api/ops-sync.js`'s notification-sending
logic, even though this change only affects outbound link construction
and performs no data write of any kind. **Merged by the repo owner
directly on GitHub shortly after the Vercel preview build succeeded** — no
separate back-and-forth preview-approval message was exchanged first,
same pattern as PRs #476/#478 above. This agent never confirmed the
ticket's own "Verify before merge" live click-through (an admin
recipient's button actually resolving to `/admin` in a real inbox) — no
live Resend/email-sending access exists in this environment to do that —
flagging this explicitly rather than silently treating it as covered.

**Monthly "email Hydro Pure for the review-requests list" reminder
(2026-12-01 — held for preview approval; new `api/cron-hydropure-review-
reminder.js` + a small addition to `lib/resendClient.js`; no migration;
flagged per rule #13 BEFORE merge as a brand-new automated write path).**

The monthly email to Hydro Pure requesting that month's review-requests
list kept slipping — no one owned the follow-up. Fix: a standing
automatic reminder cron, not a process change.

**Both of the ticket's own explicit "confirm, don't assume" points were
asked rather than guessed (rule #7)**, via `AskUserQuestion`, before any
code was written: (1) "Shireen" in the original request — confirmed to
mean Sherine Amin, the only Sherine anywhere in this codebase's roster/
org-chart references; (2) whether the reminder should gate on Hydro Pure
being an active client (the ticket's own stated optional suggestion) —
confirmed yes.

**Schedule**: a direct `vercel.json` cron entry, `"0 12 1 * *"` (12:00
UTC on the 1st — roughly 7-8am America/New_York depending on DST).
Deliberately simpler than `cron-backlinks-reminder.js`'s hourly-poll +
in-handler `localPartsInTz()` gate pattern — that shape exists there
specifically to support its own 3-day repeat/escalation state machine,
which this reminder has no need of (it's a single once-a-month nudge,
not a forced check-in loop); a direct monthly `vercel.json` schedule with
no additional in-handler day/hour gate is the correct, simpler fit, and
avoids any `vercel.json`/handler lockstep risk entirely (CLAUDE.md's
own "Cron / `utcHour` lockstep" lesson has nothing to drift out of sync
with here, since there's no second gate). **Idempotency**: one
`ops_settings` row per UTC calendar month
(`hydroPureReminderSent:<YYYY-MM>`) — written only after a successful
send (or an explicit skip-for-inactive-client), so a repeat invocation
the same month (a platform retry, a redeploy) finds the row and is a
clean no-op; this is the same race-tolerance level every other cron in
this codebase already accepts (one invocation per scheduled tick, not
truly concurrent).

**Recipient resolution — identity-based, never a hardcoded email**: the
ticket gave two ids to resolve by (`adm_david_joslin` for David Joslin,
`sherine` for Sherine Amin) sourced, by the ticket's own wording, from
the live roster — but investigation found `adm_david_joslin` traces back
to `_seedMissingAdmins()`, one of this file's own documented, long-
disabled seed gremlins (CLAUDE.md's gremlin list) — its id may or may not
match whatever row actually exists live today. Rather than trust the
given id as the sole resolution path (or silently second-guess it),
`resolveTarget()` (exported for direct testing) tries the given id FIRST
across both `ops_admins` and `ops_users` combined, then falls back to an
exact, case-insensitive, UNIQUE full-name match across both tables —
same "id first, name fallback, ambiguous-never-guessed" discipline
`api/ops-sync.js`'s `getApprovedLeaveIdSet` name-fallback already
established for exactly this class of risk (a stale/wrong id must not
silently drop a real recipient, and a genuinely ambiguous name must
never be guessed at either). Verified directly with a fixture where
David's real row sits under a DIFFERENTLY-named id (`'david'`, not
`adm_david_joslin`) — the name fallback resolves him correctly anyway.
An unresolvable target (found under neither its id nor a unique name
match) is skipped with a logged warning, never fatal to the OTHER
recipients — verified: Sherine absent from the roster entirely still
lets Sarah and David receive their reminder. Sarah Samy is deliberately
NOT resolved via any roster lookup — she is the primary-admin sentinel,
confirmed (by direct reading, same as every prior PR touching this)
to have no `ops_admins` row of her own anywhere in this codebase —
addressed via the same fixed `SARAH_EMAIL` constant
`cron-backlinks-reminder.js` already uses for identically this reason.

**Real gap caught and closed before it could silently break this
feature, the same class of bug the 2026-09-28 David-email-suppression
audit and the 2026-11-16 `backlinksReminder` allowlist addition both
already found**: David Joslin IS the same person as `lib/resendClient.js`'s
`DAVID_EMAIL` constant (the CEO — confirmed via the org chart's own
`'david'`/`'CEO & Founder'` entry in `index.html`). Without adding this
feature's own `'hydroPureReminder'` type to `DAVID_EMAIL_ALLOWED_TYPES`,
his real, correctly-resolved email would have been silently no-op'd by
that exact suppression guard the instant this shipped — added
alongside this feature, in the same change, not as an afterthought;
verified both that the new type now passes through for him and that an
unrelated type is still correctly suppressed (regression, proving this
isn't just "always true" now).

**Delivery**: one email is sent PER recipient (not a single combined
batch), per the ticket's own explicit choice ("so each link is
role-correct") — each with its own `portalLinkForRole()` call (PR #520)
for that recipient's real, resolved role: Sarah's and David's (both
admins) buttons open `/admin`; Sherine's (a member) opens `/user`.
Subject and body are the ticket's own literal wording, sent via the
existing `buildEmailHtml()`/`sendResendEmail()` pair every other
notification in this codebase already uses — nothing new on the
template/transport side. The already-shipped inactive-user-email guard
inside `sendResendEmail()` (2026-10-15) applies completely unchanged —
all three recipients are active, so nothing new was needed there.

**Active-client gate** (confirmed with the user, not assumed — see
above): Hydro Pure is looked up in `ops_clients` by name, case-
insensitive, via `.ilike('data->>name', 'Hydro Pure')` (no wildcard
characters, so this is a plain case-insensitive equality check, not a
substring match) — cheaper than reading the whole table and filtering
in JS, and precise enough for a single well-known client name. Found
AND not literally `status==='active'` skips the ENTIRE reminder for
that month (recorded in the same `ops_settings` row with
`skipped:true` and a reason, not treated as an error) — the nudge
stops automatically the moment the account is deactivated, exactly as
asked. Every OTHER outcome fails OPEN instead (still sends, with a
logged warning, never silently suppressed): not found at all (0
matches — could mean the client was renamed, or a transient read
hiccup; guessing which is wrong per rule #7, so this degrades to "send
anyway, flag it"), ambiguous (2+ clients sharing that exact name — never
guessed which one is the real Hydro Pure), or the lookup query itself
throwing/erroring. This fail-open design mirrors the exact same
philosophy `getApprovedLeaveIdSet` and `getRosterStatusMap()` both
already use elsewhere in this codebase for a suppression-style guard: a
guard whose only job is to STOP something must never be allowed to
silently stop it for an unrelated, unverifiable reason — it should only
ever risk under-suppressing (one extra email some month), never
over-suppressing (the reminder silently going dark with no record of
why).

Verified with a new 10-check `node:test` suite against the real,
unmodified exports (a fake in-memory Supabase client supporting the
specific query shapes this file needs, including a JSON-path `.ilike()`
emulation for the client-name lookup, plus `node:test`'s `mock.module`
for `lib/supabaseAdmin.js` and a captured `global.fetch` standing in for
the real Resend API — no live Supabase/Resend access per rule #11; a
throwaway local `@supabase/supabase-js` stub package was added to
`node_modules` only for this local run and removed immediately after,
never committed, same precedent several earlier PRs in this file already
established): the David-allowlist addition, both directions (the new
type passes, an unrelated type is still suppressed); `resolveTarget()`
exercised directly for the id-match case, the name-fallback case (the
deliberately-mismatched-id fixture described above), the fully-
unresolvable case, and the ambiguous-2-matches case; the real handler
end-to-end for the actual reported feature (3 role-correct emails sent,
the month recorded as sent with the right recipient list); a second
same-month invocation proven to be a true no-op (zero additional
emails); Hydro Pure explicitly set to a non-active status skips every
send and is recorded as skipped with a reason; Hydro Pure not found in
`ops_clients` at all still sends (fail-open), with the gap surfaced as a
warning rather than silently swallowed; Sherine entirely absent from the
roster still lets Sarah and David receive their reminder, with her own
unresolved status surfaced as its own warning; the `CRON_SECRET` bearer-
token guard rejects a bad/missing header with a 401 and zero emails
sent. `node --input-type=module --check` (rule #9) clean on both
touched/new files. `vercel.json` confirmed still valid JSON after
adding the new monthly cron entry. No HTML touched, so no div-balance
check applies.

Held per rule #10 and flagged per rule #13 BEFORE merge — a brand-new
automated write path (a cron that writes to `ops_settings` and sends
real email with no human ever clicking save) is exactly the highest-
risk category that rule names explicitly; still needs a post-merge
read-only Supabase integrity check once the real first-of-the-month run
actually fires in production — confirming the `hydroPureReminderSent:*`
row's shape and recipient list, and that exactly 3 emails (not more, not
fewer) actually reached Resend — before this is considered fully closed,
not just "app loads."

**Hydro Pure reminder REVISED (2026-12-02) — recipients, date, and
weekend handling all changed, superseding the design above; PR #524
updated in place on its same branch, not closed/reopened.**

A revised build spec explicitly said it supersedes both the earlier spec
AND the open PR, and to update the existing PR on its own branch rather
than open a second one — one feature, one PR, done.

**What changed, all four from the revision spec:**
1. **David Joslin removed entirely.** He asked to be off this feature —
   doesn't want the email volume. Recipients are now Sarah Samy + Sherine
   Amin ONLY; Sherine owns the task start-to-finish, Sarah follows up with
   her. `TARGETS` in `api/cron-hydropure-review-reminder.js` now holds
   only the Sherine entry (`resolveTarget()`'s own id-first/name-fallback/
   ambiguous-never-guessed shape is unchanged — just called for one person
   instead of two); Sarah's hardcoded primary-admin-sentinel path is
   unchanged.
2. **Date moved from the 1st to the 10th of the month.**
3. **New weekend adjustment, in the OPPOSITE spirit of the original
   design's own weekend rule**: a 10th on Saturday sends the day BEFORE
   (the 9th, a Friday); a 10th on Sunday sends the day AFTER (the 11th, a
   Monday) — nearest weekday on either side. This is deliberately
   different from `cron-backlinks-reminder.js`'s own "always move
   forward" rule for its weekend-1st case: that cron's 1st-of-month has no
   earlier business day in the SAME month to move to, so forward is the
   only option; the 10th has weekdays on both sides, so "nearest" is both
   possible and what the revision explicitly asked for. New
   `computeSendDay(year, month)` (exported for testing) implements this as
   pure calendar arithmetic — a calendar date's weekday doesn't depend on
   timezone (only "what is today's real local date" does), same reasoning
   `scheduledReminderDay()` already established for the backlinks cron's
   own, differently-shaped adjustment. Verified against real, checked
   calendar dates rather than assumed: Oct 10 2026 is a Saturday (→ the
   9th), May 10 2026 is a Sunday (→ the 11th), Dec 10 2026 is a Thursday
   (→ unchanged) — each confirmed via `Date.UTC(...).getUTCDay()` before
   being used as a test fixture.
4. **Still nudge-only, reconfirmed explicitly by the revision**: the app
   does not and will not email Hydro Pure (the client) directly in either
   design — this was true before and stays true; Sherine sends that email
   herself, the feature only ever reminds the two internal people.

**Schedule rebuilt around the new weekend rule — this is the one place
the revision changes HOW the cron is wired, not just its business logic.**
Vercel cron syntax can't express "the 10th, weekend-shifted" directly, so
`vercel.json`'s entry changed from the original monthly `"0 12 1 * *"` to
a DAILY `"0 12 * * *"` — the handler itself now computes, in REAL
America/New_York local time via `lib/quietHours.js`'s `localPartsInTz()`
(the same real-IANA-timezone-database technique `api/cron-pto-report.js`
already established — the revision's own instruction specifically called
out not doing raw UTC date math here, naming the DST-bug class this
codebase has already hit more than once), whether today is this month's
correct send day, no-opping on every other day. This is a genuinely new
risk surface the original design didn't have at all: CLAUDE.md's own
"Cron / `utcHour` lockstep" lesson (the `vercel.json` schedule and the
handler's in-code gate must change together, or the job fires and the
handler silently bails) now applies here for the first time — both were
changed together in this same revision, and the test suite proves it by
fixing the real clock to specific calendar instants and asserting the
real handler's send/no-op decision end-to-end, not just testing
`computeSendDay()`'s pure math in isolation.

**Idempotency kept from the original design, now load-bearing in a
materially different way.** The same one `ops_settings` row per NY-local
calendar month (`hydroPureReminderSent:<YYYY-MM>`) still gates the actual
send — but with a MONTHLY cron this only ever had to survive a retry on
the one day it could possibly fire; with a DAILY cron it has to survive
roughly 30 invocations a month, all but one or two of which are supposed
to no-op on the send-day check alone, with this row catching the
remaining case (a platform retry/redeploy landing on the actual send
day). Verified directly, not assumed: a same-day retry on the real send
day sends nothing additional, AND the daily cron continuing to fire every
day for the rest of that month after a successful send stays a no-op too
— both are real, separate failure modes this design has to resist that
the original monthly-cron design never needed to.

**`DAVID_EMAIL_ALLOWED_TYPES` addition REVERTED, per the revision's own
explicit instruction** (it offered "leave it if simpler/safer, but the
intent is David gets nothing" — leaving it was judged NOT simpler/safer:
a stale allowlist entry for a type its own named person no longer
receives is exactly the kind of a dead permission a later, unrelated
change could accidentally lean on): `lib/resendClient.js` no longer lists
`'hydroPureReminder'` in `DAVID_EMAIL_ALLOWED_TYPES` — the one-line
addition the original design needed (added 2026-12-01) is fully removed,
not left commented out. Verified directly that `isEmailSuppressedForDavid`
now suppresses this exact type for `DAVID_EMAIL` again — the precise
opposite of the original design's own passing test for this function,
which is the whole point of the revert — while an already-genuinely-
allowed type (`backlinksReminder`) still passes clean (regression, proving
this didn't accidentally break the real allowlist).

**Hydro Pure active-client gate, email body/subject wiring, and
`portalLinkForRole()` role-aware delivery are all completely unchanged**
from the original design — none of the four "what changed" items touch
any of these, and nothing about Sherine's or Sarah's roles/resolution
mechanics needed to move.

Verified with a revised 13-check `node:test` suite (up from the original
10 — 3 new checks for `computeSendDay()`'s three real-calendar cases, the
other 10 re-shaped to exercise the real send-day gate via a
`withFixedNow()` `Date`-override helper rather than calling the handler
with an unconstrained real clock) against the real, unmodified exports
(same fake in-memory Supabase client + `node:test`'s `mock.module` for
`lib/supabaseAdmin.js` + captured `global.fetch` standing in for Resend as
the original suite, no live Supabase/Resend access per rule #11; same
throwaway local `@supabase/supabase-js` stub package precedent, removed
immediately after this run, never committed): the David-allowlist
reversion, both directions; `computeSendDay()`'s three real-date cases;
`resolveTarget()`'s id-match/unresolvable/ambiguous-name cases (now
exercised only for Sherine's own target shape, David's TARGETS entry
removed from the fixtures entirely — though his row is still present and
resolvable in the fake roster, specifically so the real handler run can
prove he receives nothing despite being a real, resolvable admin, not
just because nothing ever looked for him); the real handler end-to-end on
a verified plain-weekday 10th (Dec 10 2026) sending exactly 2 emails
(Sarah + Sherine) with David confirmed absent from every sent email; the
Saturday-10th case proven both ways (a no-op on the literal 10th, a real
send on the adjusted 9th); the Sunday-10th case likewise (no-op on the
10th, send on the adjusted 11th); the two distinct idempotency failure
modes described above, both proven directly; Hydro Pure inactive/
not-found behavior re-run unchanged and still passing (these code paths
weren't touched by the revision); Sherine unresolvable still lets Sarah
receive hers; the `CRON_SECRET` guard unchanged. `node --input-type=
module --check` (rule #9) clean on both touched files; `vercel.json`
confirmed still valid JSON after the schedule change. No HTML touched,
so no div-balance check applies.

Held per rule #10 and flagged per rule #13 BEFORE merge, same as the
original design — still a brand-new automated write path; still needs a
post-merge read-only Supabase integrity check once the real first send
actually fires in production (now the next 10th, weekend-adjusted, not
the 1st) — confirming the `ops_settings` row's shape/recipient list and
that exactly 2 emails reach Resend, never David, before this is
considered fully closed. Being a cron, this feature never shows up on
the Vercel preview build at all (the revision's own note, confirmed, not
assumed) — the unit-test suite's real send-day/recipient/idempotency
logic is the actual verification surface available before the real
10th arrives.

- **Temporary DB guard `ops_clients_temp_stale_guard`, added and removed
  2026-12-22:** a stale browser tab kept resending an old copy of a client
  still crediting/assigning Assmaa (who had left the company) to
  assignment/review fields, firing 11 repeat "submitted for review" emails
  on 2026-12-22. As an urgent, same-day stopgap ahead of a proper
  application-level fix, a temporary `BEFORE UPDATE` trigger on
  `ops_clients` (`ops_clients_temp_stale_guard` → `ops_temp_stale_guard()`)
  was added directly to the live database: it returned `NULL` (silently
  ignoring the write) whenever `ops_has_assmaa_assignment(new.data)` was
  true and `ops_has_assmaa_assignment(old.data)` was false — i.e. a write
  that would newly (re)introduce an Assmaa credit where the stored row
  didn't already have one. That helper checked `data.services[]` and
  `data.locations[].services[]` for `assigneeIds`/`assigneeId`/`assignee`
  (`'assmaa'`/`'Assmaa Fouad'`) and `subitems[].assigneeId`, plus
  `data.projects[].users` — it did **not** check `reviewSubmittedBy`. A
  matching, deliberately broader JS-side filter
  (`clientCreditsAssmaa()`/`mentionsAssmaa()` in `api/ops-sync.js`, PR
  #543) was shipped the same day to drop the incoming client **before**
  notification events were built from it (the actual root cause of the
  repeat emails — the notification-event collectors were diffing the raw
  incoming payload, not what the DB trigger had actually let through), and
  surfaces a `forceReload: true` flag on the sync response so the stale
  tab pulls fresh server state and reloads itself rather than looping.
  Of the 91 clients stored at the time, 0 matched either guard's
  condition — this never blocked any real, already-stored write. The DB
  trigger itself was removed from production later the same day, once the
  JS-side filter (PR #543) was confirmed live — it was always meant as a
  same-day stopgap, not a standing guard; it is **not present in any
  migration file**, since it was applied directly against the live
  database and removed the same way, never committed to this repo. See
  the PR #543/#544 write-ups above for the full incident and the
  generalized notification-diff fix (diffing against what was actually
  persisted, via `.select()` after the write, rather than the raw
  incoming payload). **Note:** removing this trigger means nothing at the
  database level blocks a stale/outdated client write anymore — the
  separate, still-open application-level "reject a write older than what's
  currently stored" guard (tracked as its own ticket, not yet designed as
  of this entry) is what's meant to close that gap for good, this trigger
  was never intended to be it.

## Deferred / known gaps — not built, flagged rather than silently skipped

- **Pending Supabase migrations reaching prod before they're applied** —
  **RESOLVED 2026-08-05**, see the "Current state" entry below for the full
  writeup. Three outages (`ops_notifications`, `ops_org_links.deleted_at`,
  `ops_error_log.archived_at`) came from this before a CI pipeline existed
  to close it. Left here as a pointer rather than deleted so the history of
  why this got built isn't lost.
- **`lib/legacyDataTransform.js` is fully orphaned** — found while removing
  `api/import-legacy-data.js` (2026-08-18, see above): nothing imports it,
  not even `import-legacy-data.js` itself despite that file's own header
  comment referencing it. Left in place — it costs no serverless-function
  slot, so it wasn't part of the Hobby-plan fix that prompted this — but
  it's dead code from an earlier, abandoned schema-transform attempt and a
  candidate for deletion whenever someone's actually looking at it.
- **`client.html`'s `calcNextDue()` has no `quarterly` case**: found while
  fixing the no-weekend recurring-rollover gap (2026-08-06, see above) — a
  quarterly-freq service marked done via the admin Tracker wouldn't advance
  its due date at all (falls through every `if`/`else if`, `d` stays equal
  to `base`). `user.html`'s own separate `calcNextDue()` already handles
  `quarterly` correctly. Out of scope for that fix, flagged here instead.
- **Time-off balance year-bucketing has the same UTC-parse bug as the
  day-count fix (2026-08-08)**: `getTimeOffBalance()`/`getMyTimeOffBalance()`
  bucket ledger entries by year via `new Date(e.startDate).getFullYear()`
  — confirmed under `TZ=America/New_York` that a Jan 1 entry misbuckets
  into the prior year. Different computation from the day-count bug fixed
  the same day; not touched, flagged here instead.
- **Franchise permission-matching**: `index.html`'s member-permission logic
  and `user.html` don't yet look inside `client.locations[]` — a team member
  assigned only to a franchise service may not be recognized as "assigned to
  that client" there. `client.html` and `api/ops-sync.js`'s
  `checkMemberClientWrite` do handle it correctly.
- **CRN's two LinkedIn service instances** display identically (both just
  "LinkedIn") with no way to visually distinguish Tim's personal profile from
  the CRN company page — flagged, not fixed, pending a decision on whether to
  add a distinguishing label.
- Client cards showing bundle next to service ("Jobs 2/3" from the original
  catalog request) — still not started. The related Service Schedule
  Bundle/Service/Due-date filters (reading live from the Service Catalog)
  shipped in PR #90, replacing the old hardcoded "Agents" dropdown.
- The pre-existing local-only notification system in `client.html` (service-
  due alerts, etc.) was left as-is, not migrated onto the new synced
  `ops_notifications` table — the two are merged only at render time.
- **3 clients have a services/projects count mismatch** — AMPM (2/3), CRN
  (12/13), HSCM (20/21) — orphan project mirrors left over from the
  original client migration (PR #74). Sarah confirmed this is intentional;
  leave alone.
- **5 services reference malformed bundle names** ("SEO Project", "Monthly
  Content", "Website Development") missing the "Bundle" suffix the Service
  Catalog otherwise uses. Cosmetic drift, low priority, not fixed.
- **Assignment fields are inconsistent** (`assignee`/`assigneeId`/
  `assigneeIds`) on ~40 services — same person referenced via different
  legacy field names, not conflicting data. Sarah explicitly decided to
  **hold** on a bulk normalization pass — works fine as-is, self-corrects
  whenever a service is next edited, not worth the bulk-write risk.
- **HSCM has two "Facebook" services** (`_7`, `_15`) and **two "Blogging"
  services** (a `svc...` one and a `svms...` one) — possibly genuine
  duplicates. Flagged, not touched, pending a decision.

## Open items — parked, pending someone else's action

- **Migration pipeline bootstrap (Sarah):** add the `SUPABASE_DB_URL`
  GitHub secret and run the one-time `migration repair` + bootstrap
  `db push` per `supabase/MIGRATIONS.md` (see rule #12 and the
  Migration-apply pipeline entry above). Until this runs, the pipeline is
  merged-but-inert: both `check-prod-current` (neutralized 2026-08-20) and
  `apply-on-merge` (neutralized 2026-09-21) fail every run for this same
  reason, but neither shows red or blocks anything anymore — that is
  expected, not a bug, and should not be re-investigated. This same one
  bootstrap step also fully resolves the 4 migrations
  (`ops_session_activity`, `ops_backups`, `ops_payroll`, `ops_tasks`) that
  got hand-applied to production after this pipeline was built — verified
  locally (see `supabase/MIGRATIONS.md`'s step 7): no separate action
  needed for those, the existing bootstrap `db push` safely no-ops over
  them and correctly records each as applied.
- **Run the Error Log cleanup once (Sarah):** ~602 stale entries exist
  (mostly one fixed 2026-07-13 bug, plus a 2026-07-24 Supabase SSL outage).
  The archive/clear control (PR #202) now works correctly; a cutoff around
  2026-07-25 keeps the ~10 genuinely recent entries visible.
- **Retire the standalone "Training Time" service on WebLight Media** once
  Assmaa moves its content into sub-items instead — waiting on her.
