// Replaces GET /api/cloud-data. Assembles the shared record from the ops_*
// Supabase tables and returns it in the same shape the app already consumes
// (users/admins/clients/goals/... ), so the client-side rendering code barely
// changes. The response is filtered by the caller's TIER (see
// lib/opsSession.js tierOf()), taken from the signed session token (never
// trusted from the request body/query):
//   - 'super' (Super Admin/CEO — super/owner levels): sees everything,
//     including payroll/pay rates, admin accounts, business settings, org
//     chart, and roadmap.
//   - 'manager' (every other admin level, restriction project — see
//     CLAUDE.md): client/tracker management, full user records for display,
//     summaries, archive/tombstones — but NOT the payroll ledger/pay rates,
//     NOT other people's time-off requests (own only), NOT business
//     settings/org chart/roadmap, and view-only (no edit) on user/admin
//     records — see api/ops-sync.js's canEditUsers() write gate. Also loses
//     payroll-save/time-off events from the Live Feed (see
//     stripSensitiveFeed()).
//   - 'member': clients (read-only visibility), own time-off only, minimal
//     user/admin fields for display, Live Feed with the same
//     payroll/time-off events stripped, nothing else.
import { getSupabaseAdmin } from '../lib/supabaseAdmin.js';
import { verifySession, isSessionRevoked, tierOf } from '../lib/opsSession.js';
import { logError } from '../lib/errorLog.js';
import { isHashed } from '../lib/passwordHash.js';

// Kept identical to (but deliberately not imported from) api/ops-sync.js's
// own copy — each Vercel serverless function bundles independently, and
// every other shared-shape default in this file (notificationSettings
// below) already follows the same duplicate-not-cross-import convention.
const DEFAULT_TEAM_NOTIF_PREFS = { assigned: false, done: true, comment: false, overdue: true, broadcastAll: false };

function rows(data) { return (data || []).map(r => ({ id: r.id, ...r.data })); }

// PostgREST (Supabase's REST layer) caps a single response at 1,000 rows
// regardless of how many rows actually match — a plain .select() with no
// .range() silently returns only the first 1,000, with no error, no
// Content-Range warning surfaced to this code, nothing. ops_tasks crossed
// that line (1,409 live rows, confirmed 2026-11-18) and the ~409 newest
// rows were silently dropped from every client's snapshot app-wide, with
// no way for a hard refresh to fix it since the server itself never had
// them. Fixed generically, not with a raised hardcoded limit (which just
// moves the same cliff further out) — this pages through .range() in
// PAGE_SIZE chunks until a page comes back shorter than PAGE_SIZE, which
// is the one terminal condition that's correct both for an exact multiple
// of PAGE_SIZE (the final page is legitimately empty) and otherwise.
// `applyOrder` is required, not optional — pagination with no deterministic
// ordering can skip or duplicate rows if the table is written to between
// page fetches, so every call site below orders by that table's own
// primary key (or, for ops_summaries, its composite key — the stable,
// never-changing identity columns per CLAUDE.md's document-model
// convention), never by an unspecified/default order.
const PAGE_SIZE = 1000;
async function fetchAllRows(makeQuery, applyOrder) {
  let offset = 0;
  const allRows = [];
  for (;;) {
    const { data, error } = await applyOrder(makeQuery()).range(offset, offset + PAGE_SIZE - 1);
    if (error) return { data: null, error };
    allRows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return { data: allRows, error: null };
}

// Live Feed entries are free-text (see logActivity() in index.html) — the
// sensitive ones aren't a separate field to strip, the entire event IS the
// sensitive content (e.g. a payroll save logs the literal dollar total as
// its "detail" string). 'admin' covers user/admin account CRUD and the
// payroll-save event; 'timeoff' covers individual time-off decisions/dates.
// Dropped entirely (not redacted) for member tier and the three restricted
// manager levels — 'admin' level and super/owner see the full feed.
const SENSITIVE_FEED_TYPES = new Set(['admin', 'timeoff']);
function stripSensitiveFeed(feed) {
  return (feed || []).filter(e => !SENSITIVE_FEED_TYPES.has(e.type));
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  // Token verification (signature/expiry — no DB call) stays a synchronous,
  // sequential gate: an invalid token means there's nothing worth fetching at
  // all, so there's no latency to save by parallelizing this part.
  let session;
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  try { session = verifySession(token); }
  catch (err) { await logError({ endpoint: 'ops-state', error: err }); return res.status(500).json({ error: err.message }); }
  if (!session) return res.status(401).json({ error: 'Missing or invalid session' });

  const tier = tierOf(session); // 'super' | 'manager' | 'member'
  let supabase;
  try { supabase = getSupabaseAdmin(); }
  catch (err) { await logError({ endpoint: 'ops-state', error: err, session }); return res.status(500).json({ error: err.message }); }

  try {
    // serverReadAt (2026-10-07, live-sync reliability follow-up): captured
    // HERE, server-side, right before the DB fan-out below, instead of the
    // client stamping its own pre-send Date.now() as the asOf/monotonicity
    // anchor (see index.html/user.html/client.html's own _opsIsStaleResponse()/
    // _opsRecordApplied()). That client-side timestamp measures "when did
    // this browser decide to ask," not "how fresh is this data" — two
    // concurrent polls from the same page (its own 20s/15s intervals, a
    // visibilitychange pull) can have their REQUESTS issued in one order but
    // their RESPONSES reflect the opposite order if the earlier-issued one
    // happens to hit a slower Vercel cold start/network leg, which is
    // ordinary, expected latency variance, not a rare edge case. The old
    // guard would then silently discard the genuinely newer, more-complete
    // response as "stale" purely because it was asked for first — exactly
    // the mechanism behind a real report (an employee's My Tasks page
    // showing fewer tasks than the admin's view after a recent
    // assignment — see DECISIONS.md). Stamping the anchor HERE instead,
    // once per request, and echoing it back as `serverReadAt` below, fixes
    // this at the root: every reader (including a background poll that
    // reuses a cached/broadcast response instead of making its own request)
    // now anchors on the moment the DATA was actually read from the single
    // shared Supabase source of truth, which is the one timestamp that's
    // actually guaranteed to correlate with real freshness, regardless of
    // how long any individual request/response happened to spend in
    // transit on either leg.
    const serverReadAt = Date.now();
    // Revocation check (2026-09-12 latency fix): this used to be awaited
    // sequentially inside requireSession() BEFORE any of the 21 queries below
    // even started — a full extra Supabase round trip serialized in front of
    // everything else, on every single request. It now runs CONCURRENTLY
    // with that fan-out instead, via the same Promise.all — same end result
    // (a revoked session still gets 401 below, before any of the fetched
    // data is ever assembled or returned to the caller), just without paying
    // for two round trips back-to-back. isSessionRevoked() itself, and
    // requireSession()'s own (unchanged, sequential) use of it for every
    // OTHER endpoint, are both completely untouched by this.
    const [
      revoked,
      [
        usersQ, adminsQ, clientsQ, goalsQ, feedQ, recentClientFeedQ, messagesQ, roadmapQ,
        timeOffReqQ, timeOffLedgerQ, payrollQ, summariesQ, settingsQ, deletedQ,
        orgNodesQ, orgLinksQ, catalogSuggestionsQ, notificationsQ, salesFunnelQ,
        tasksQ, commissionsQ,
      ],
    ] = await Promise.all([
      isSessionRevoked(session),
      Promise.all([
        supabase.from('ops_users').select('id, data'),
        supabase.from('ops_admins').select('id, data'),
        fetchAllRows(() => supabase.from('ops_clients').select('id, status, data, updated_at'), q => q.order('id', { ascending: true })),
        supabase.from('ops_goals').select('id, data'),
        supabase.from('ops_feed').select('id, data').order('created_at', { ascending: false }).limit(300),
        // Overview's "Recent Activity" needs client-service events specifically
        // (type:'client') — the general feed query above is shared with Live
        // Feed, which needs the OPPOSITE (user-activity types only), and its
        // 300-row cap is by recency across ALL types. With enough login/nav
        // volume, that cap can be entirely consumed by non-client events,
        // leaving Recent Activity with nothing even when plenty of client
        // events exist further back — a dedicated, type-scoped query is the
        // only way to guarantee Recent Activity actually sees them.
        // .neq('data->>user','System') (2026-09-02) — excludes the automated
        // due-date reminder alerts client.html's runScheduledAlerts() pushes
        // (title "[OVERDUE]"/"[Due TODAY]"/"[Upcoming] <service>", always
        // fromUser:'System', i.e. data.user==='System') at the QUERY level,
        // not just at render time. index.html's own renderer already
        // filtered these out (`.filter(e=>e.user!=='System')`), but that
        // filter ran AFTER this query's 50-row cap — with enough System
        // volume (1000+ auto events is the real reported case), the 50 most
        // recent type:'client' rows were ALL System noise, leaving nothing
        // for the render-time filter to keep. Excluding it here instead
        // means the 50-row window is always real team activity.
        supabase.from('ops_feed').select('id, data').eq('data->>type', 'client').neq('data->>user', 'System').order('created_at', { ascending: false }).limit(50),
        fetchAllRows(() => supabase.from('ops_messages').select('id, data'), q => q.order('id', { ascending: true })),
        fetchAllRows(() => supabase.from('ops_roadmap_tasks').select('id, data'), q => q.order('id', { ascending: true })),
        supabase.from('ops_time_off_requests').select('id, data'),
        fetchAllRows(() => supabase.from('ops_time_off_ledger').select('id, data'), q => q.order('id', { ascending: true })),
        fetchAllRows(() => supabase.from('ops_payroll').select('id, data'), q => q.order('id', { ascending: true })),
        fetchAllRows(() => supabase.from('ops_summaries').select('client_id, kind, period_key, data'), q => q.order('client_id', { ascending: true }).order('kind', { ascending: true }).order('period_key', { ascending: true })),
        supabase.from('ops_settings').select('key, data'),
        supabase.from('ops_deleted_user_ids').select('user_id'),
        supabase.from('ops_org_nodes').select('id, data').is('deleted_at', null),
        supabase.from('ops_org_links').select('id, data').is('deleted_at', null),
        supabase.from('ops_catalog_suggestions').select('id, data').is('deleted_at', null),
        supabase.from('ops_notifications').select('id, data').order('created_at', { ascending: false }).limit(200),
        fetchAllRows(() => supabase.from('ops_sales_funnel').select('id, data'), q => q.order('id', { ascending: true })),
        // ops_tasks — the urgent fix: 1,409 live rows (2026-11-18), well
        // past PostgREST's 1,000-row cap; see fetchAllRows()'s own comment.
        fetchAllRows(() => supabase.from('ops_tasks').select('id, data'), q => q.order('id', { ascending: true })),
        fetchAllRows(() => supabase.from('ops_commissions').select('id, data'), q => q.order('id', { ascending: true })),
      ]),
    ]);

    if (revoked) return res.status(401).json({ error: 'Missing or invalid session' });

    // A single table's query failing (e.g. a column a newer deploy expects
    // but a pending migration hasn't been applied for yet — see CLAUDE.md's
    // ops_org_links.deleted_at outage) must never take down every OTHER
    // table, and above all must never block tier/session resolution — that
    // outage pinned every admin, including the primary admin, to the
    // fail-closed member/view-only default because the whole endpoint
    // 500'd over one missing column. Log the specific failure and degrade
    // just that one section to empty/absent; everything else — and
    // viewerTier/viewerLevel above, which don't depend on any of these
    // queries at all — still resolves normally. Every consumer of `.data`
    // below already falls back to `[]`/`{}` on null/undefined, so simply
    // clearing a failed query's `.data` is enough; nothing else changes.
    const namedQueries = [
      ['users', usersQ], ['admins', adminsQ], ['clients', clientsQ], ['goals', goalsQ],
      ['feed', feedQ], ['recentClientFeed', recentClientFeedQ], ['messages', messagesQ], ['roadmapTasks', roadmapQ],
      ['timeOffRequests', timeOffReqQ], ['timeOffLedger', timeOffLedgerQ], ['payroll', payrollQ], ['summaries', summariesQ],
      ['settings', settingsQ], ['deletedUserIds', deletedQ], ['orgNodes', orgNodesQ],
      ['orgLinks', orgLinksQ], ['catalogSuggestions', catalogSuggestionsQ], ['notifications', notificationsQ],
      ['salesFunnel', salesFunnelQ], ['tasks', tasksQ], ['commissions', commissionsQ],
    ];
    for (const [table, q] of namedQueries) {
      if (q.error) {
        await logError({ endpoint: 'ops-state', error: q.error, session, extra: { table } });
        q.data = null;
      }
    }

    const deletedIds = new Set((deletedQ.data || []).map(r => r.user_id));
    const settingsMap = {};
    (settingsQ.data || []).forEach(r => { settingsMap[r.key] = r.data; });

    let users = rows(usersQ.data).filter(u => !deletedIds.has(u.id));
    let admins = rows(adminsQ.data);
    // _srvUpdatedAt (2026-12-22, "reject stale client writes"): round-trips
    // ops_clients' own `updated_at` column (auto-bumped by the existing
    // `ops_clients_set_updated_at` BEFORE UPDATE trigger — see
    // supabase/migrations/20260629130000_ops_hub_core_schema.sql) back to
    // the frontend as a plain property on each client. Every write sends
    // the whole client object, so this travels back unchanged on the next
    // push with no extra plumbing — api/ops-sync.js compares it against
    // the row's current updated_at, in the same request, to detect a write
    // based on an older copy than what's actually stored. Appended AFTER
    // the `...r.data` spread so a (non-existent, but just in case) same-
    // named field inside data could never shadow it.
    const clients = (clientsQ.data || []).map(r => ({ id: r.id, status: r.status, ...r.data, _srvUpdatedAt: r.updated_at }));
    let goals = rows(goalsQ.data);
    let feed = rows(feedQ.data);
    // Never a sensitive type by construction (SENSITIVE_FEED_TYPES only ever
    // covers 'admin'/'timeoff', and this query is scoped to type:'client'
    // at the SQL level) — no stripSensitiveFeed() call needed for any tier.
    let recentClientFeed = rows(recentClientFeedQ.data);
    let messages = rows(messagesQ.data);
    let roadmapTasks = rows(roadmapQ.data);
    let timeOffRequests = rows(timeOffReqQ.data);
    let timeOffLedger = rows(timeOffLedgerQ.data);
    let payroll = rows(payrollQ.data);
    let summaries = (summariesQ.data || []).map(r => ({ clientId: r.client_id, kind: r.kind, periodKey: r.period_key, ...r.data }));
    let orgNodes = rows(orgNodesQ.data);
    let orgLinks = rows(orgLinksQ.data);
    let catalogSuggestions = rows(catalogSuggestionsQ.data);
    // Notifications are inherently personal — scoped to the caller's own id
    // regardless of tier (unlike every other field below, which is scoped by
    // tier). A super admin does not see anyone else's notifications either.
    let notifications = rows(notificationsQ.data).filter(n => n.recipientId === session.id);
    const salesFunnel = rows(salesFunnelQ.data);
    // Task Assignments (admin) / Daily Tasks (employee) — a member sees only
    // tasks assigned to them OR created by them (covers a self-authored
    // Daily Tasks entry before/without any admin ever touching it); every
    // admin tier sees every task, same super-sees-everyone convention as
    // clients/users below. Scoped here, unconditionally on tier, same as
    // notifications above — never a client-side filter.
    const tasks = rows(tasksQ.data).filter(
      t => tier !== 'member' || t.assigneeId === session.id || t.assignedById === session.id
    );
    // Commissions (Phase 1) — Super Admin/Owner sees every recipient's
    // rows; anyone else sees only their OWN, matched by recipientId,
    // mirroring the timeOffLedger employeeId filter below exactly (both
    // are "a person's own record of something an admin logs about them").
    let commissions = rows(commissionsQ.data);
    if (tier !== 'super') commissions = commissions.filter(r => r.recipientId === session.id);

    // Sales Funnel access — three levels (viewer/editor/owner). Super
    // Admin/CEO (this row's own level is 'super'/'owner') always resolves to
    // 'owner' regardless of any stored field. An explicit salesFunnelLevel
    // always wins; a legacy salesFunnelAccess:true (from before this 3-tier
    // upgrade) falls back to 'editor' — exactly what that flag already let
    // someone do — so nobody's access silently changes on deploy. This
    // fallback is read-only by construction: it's recomputed fresh on every
    // request and never writes anything back, so there's no migration step
    // to run and nothing to go stale. Kept identical to (but deliberately
    // not imported from) api/ops-sync.js's own copy, same convention as
    // DEFAULT_TEAM_NOTIF_PREFS above.
    const SUPER_CEO_LEVELS = new Set(['super', 'owner']);
    function _funnelLevelOf(row) {
      if (SUPER_CEO_LEVELS.has(row?.level)) return 'owner';
      if (row?.salesFunnelLevel) return row.salesFunnelLevel;
      if (row?.salesFunnelAccess === true) return 'editor';
      return null;
    }
    // Checked against whichever table session.role says the caller's
    // identity lives in — dual-role accounts are scoped to their PRIMARY
    // identity for this session, same as every other per-session field in
    // this file. tier==='super' is checked directly (not just via
    // _funnelLevelOf(callerOwnRow)) because the primary-admin sentinel has
    // no real ops_admins row to look up at all.
    const callerOwnRow = session.role === 'admin'
      ? admins.find(a => a.id === session.id)
      : users.find(u => u.id === session.id);
    const funnelLevel = tier === 'super' ? 'owner' : _funnelLevelOf(callerOwnRow);

    // Password-hash migration progress (Super Admin/CEO only, see rule #6 in
    // the migration plan) — a read-only count of accounts still on the
    // legacy plaintext path, computed from the RAW rows here, before
    // record.users strips the password field below. Never triggers or
    // performs any migration itself — every account only ever upgrades
    // lazily, on its own next successful login (see api/ops-auth.js).
    const pwValues = [...users.map(u => u.password), ...admins.map(a => a.password), settingsMap.primaryAdminPw]
      .filter(v => v !== undefined && v !== null && v !== '');
    const passwordMigrationStatus = {
      hashed: pwValues.filter(isHashed).length,
      legacy: pwValues.filter(v => !isHashed(v)).length,
      total: pwValues.length,
    };

    const record = {
      // See serverReadAt's own comment above — the authoritative freshness
      // anchor every frontend's asOf monotonicity guard now reads instead of
      // its own locally-captured pre-send timestamp.
      serverReadAt,
      // Server-verified identity — the ONLY legitimate source of tier/role for
      // every frontend's UI gating. Never derive admin capability from a
      // client-cached session object (that's the whole bug this fixes): a
      // stale/leftover localStorage key from a different login on the same
      // browser must never grant anything. viewerLevel is the specific admin
      // level string (e.g. 'super', 'owner', 'creative_manager') and is only
      // ever present for admin-role sessions — always null for members, since
      // signSession() never puts a level on a member token.
      viewerTier: tier, // 'super' | 'manager' | 'member'
      viewerLevel: session.level ?? null,
      // Temporary diagnostic (added while investigating a report that the
      // primary admin sees view-only on the Tracker despite tierOf()
      // resolving her sentinel token to 'super' in every test we can
      // reproduce) — echoes the caller's OWN token id back, so the browser
      // console can show definitively whether a given session actually
      // resolved via the 'primary-admin' sentinel or via some other row.
      // Harmless to expose: it's only ever the caller's own identity, never
      // anyone else's. Remove once the discrepancy is resolved.
      viewerId: session.id ?? null,
      // Dual-mode account model (see CLAUDE.md, api/ops-auth.js): present
      // only when the signed session actually carries them — undefined on
      // the token becomes null here, exactly like viewerLevel above. Lets
      // each portal detect a dual-role account (both fields set) on every
      // load/reload, not just at the moment of a fresh login, so the mode
      // switcher control can stay correctly shown/hidden across sessions.
      viewerEmployeeId: session.employeeId ?? null,
      viewerAdminId: session.adminId ?? null,
      users, admins, clients, goals, feed, recentClientFeed, messages, roadmapTasks,
      timeOffRequests, timeOffLedger, payroll, summaries,
      deletedUserIds: [...deletedIds],
      announcement: settingsMap.announcement ?? null,
      coc: settingsMap.coc ?? null,
      settings: settingsMap.appSettings ?? null,
      otPolicy: settingsMap.otPolicy ?? null,
      orgNodes, orgLinks,
      orgExcluded: settingsMap.orgExcluded ?? '[]',
      orgLayoutVersion: settingsMap.orgLayoutVersion ?? null,
      primaryAdminPw: settingsMap.primaryAdminPw ?? null,
      // Service Catalog: visible to every tier (members need it to see options
      // and submit suggestions), unlike the other settings keys below.
      serviceCatalog: settingsMap.serviceCatalog ?? null,
      catalogSuggestions,
      notifications,
      tasks,
      // Onboarding tour/tips flags: personal to the caller, same scoping as
      // notifications above — every tier, including the primary-admin
      // sentinel (which has no ops_users/ops_admins row), gets only its OWN
      // key back, never another user's. Stored under a per-user key in the
      // existing ops_settings table (see api/ops-sync.js) rather than a new
      // table or a field on a row that may not exist for every account.
      tourFlags: settingsMap['tourFlags_' + session.id] ?? { tourSeen: {}, dismissedTips: [] },
      // "N new assigned" fix (2026-10-12) — server-verified, same self-
      // scoped-key pattern as tourFlags right above (so it works uniformly
      // for the primary-admin sentinel too). Written by api/ops-sync.js's
      // markTasksViewed action, the moment the caller actually opens My
      // Tasks — never re-derived or trusted from the client. null until the
      // caller has ever opened My Tasks at all (a brand-new account, or one
      // that predates this fix), which both portals treat as "nothing has
      // been viewed yet," not "everything is new."
      viewerLastViewedTasksAt: settingsMap['lastViewedTasksAt_' + session.id] ?? null,
      // Weekly backup-download reminder state (2026-09-13) — Super Admin/
      // Owner only (nulled for every other tier below, same visibility as
      // commissions/payRate), keyed by the caller's own ADMIN identity —
      // identical self-scoped-key pattern as teamNotifPrefs just below,
      // including the session.adminId fallback for a dual-role account and
      // the literal 'primary-admin' sentinel for Sarah (no ops_admins row
      // of her own for a field to live on otherwise).
      backupReminder: settingsMap['backupReminder_' + (session.adminId || session.id)] ?? { lastBackupDownloadAt: null, lastBackupReminderDismissedAt: null },
      // Notification on/off toggles: same Super Admin/CEO-only visibility as
      // otPolicy/coc below — everyone still GETS notified server-side
      // regardless (the toggle is read directly from ops_settings inside
      // api/ops-sync.js, not from this tier-filtered response), this only
      // controls who can see/change the toggle in the Settings UI.
      notificationSettings: settingsMap.notificationSettings ?? { assignment: true, timeOff: true, message: true, serviceUpdate: true, done: true, overdue: true },
      // Team-activity notification prefs: personal to the CALLER'S OWN admin
      // identity, same self-scoped-key pattern as tourFlags above (keyed by
      // session.adminId falling back to session.id, matching how
      // api/ops-sync.js derives the write-side key) — every admin tier gets
      // only their own prefs back, never another admin's. Nulled for member
      // tier below (members don't manage a team).
      teamNotifPrefs: settingsMap['teamNotifPrefs_' + (session.adminId || session.id)] ?? DEFAULT_TEAM_NOTIF_PREFS,
      passwordMigrationStatus,
      // Server-verified, same convention as viewerTier above — the frontend
      // must never re-derive this client-side. Omit the salesFunnel key
      // entirely (not just an empty array) when access isn't granted, so a
      // caller without it can't see the data even by inspecting the raw
      // response.
      viewerSalesFunnelLevel: funnelLevel,
      ...(funnelLevel ? { salesFunnel } : {}),
      commissions,
      // Server-verified, same convention as viewerSalesFunnelLevel above —
      // the ONE flag either portal needs to decide whether to show a "My
      // Commissions" nav item at all. Computed from the caller's own row
      // only (never another person's), same identity resolution
      // callerOwnRow already uses for funnelLevel just above.
      viewerEarnsCommission: !!callerOwnRow?.earnsCommission,
    };

    // Password (hash today, legacy plaintext for any not-yet-upgraded
    // account): never leave this endpoint, for any tier or table — no admin
    // UI ever needs it, and stripping it doesn't affect what an admin can
    // edit (saveEditUser()/saveEditAdmin() only ever send a NEW password,
    // never round-trip the existing value — see preserveMissingPasswordField
    // in api/ops-sync.js, which restores it server-side when one isn't
    // supplied). mustChangePassword is NOT a credential — it's the
    // non-sensitive status flag the admin UI's "awaiting first login" badge
    // needs, so it stays in the response.
    //
    // record.admins gets the identical strip — for tier==='super' this is
    // the ONLY place it's ever removed (the member/manager branches below
    // happen to exclude it too, but only as a side effect of allow-listing
    // a few display fields; super-tier previously returned every admin row,
    // password field included, completely unfiltered).
    //
    // primaryAdminPw is the same credential, one row over — the CEO's own
    // login secret, held in ops_settings rather than a users/admins row.
    // It was previously nulled ONLY inside the member/manager tier branches
    // below, so every super-tier caller (every level:'owner' admin, not
    // just the primary-admin sentinel herself — see tierOf() in
    // lib/opsSession.js) received it unfiltered on every pull: a real
    // credential (hash today, or literal plaintext for an account that
    // hasn't logged in since the hashing migration shipped) disclosed to a
    // different principal than the one it belongs to. Nothing client-side
    // has read this field since the primaryAdminPw-revert fix above removed
    // index.html's only consumer, so it's stripped unconditionally now,
    // exactly like the two lines above — the tier branches below no longer
    // need their own copy of this line.
    record.users = record.users.map(u => { const { password, ...rest } = u; return rest; });
    record.admins = record.admins.map(a => { const { password, ...rest } = a; return rest; });
    record.primaryAdminPw = null;

    // Payroll/pay-rate fields (payRate, hours): member tier ONLY — every
    // admin tier (manager and super) manages the team and needs to see and
    // edit these, not just literal Super Admin/CEO. This used to also strip
    // them for manager-tier admins, which meant a manager-tier admin's local
    // cache never had a real payRate to begin with — the confirmed root
    // cause of a real incident where saving an unrelated field on a user's
    // record silently zeroed their payRate (see saveEditUser() fix,
    // index.html). Applied to every OTHER user's record only, matching the
    // member-tier-safe-fields carve-out below for the caller's own record.
    if (tier === 'member') {
      // Members: minimal admin/user display fields only for every OTHER
      // person — this used to only apply to admins; the users table carried
      // near-full records (phone, emergencyContact, probationStart/End,
      // personalEmail, resumeUrl, adminNotes, and even platform `credentials`
      // — plaintext third-party logins) to every tier, for every teammate.
      // The caller's OWN record is left otherwise intact (minus the
      // credential fields already stripped above for everyone) — user.html's
      // Credentials tab and profile display legitimately need a person's own
      // phone/credentials/etc.; nobody else's business to see them, though.
      const MEMBER_SAFE_OTHER_USER_FIELDS = ['id', 'name', 'email', 'title', 'role', 'resp', 'status'];
      record.users = record.users.map(u => {
        if (u.id === session.id) return u;
        const safe = {};
        MEMBER_SAFE_OTHER_USER_FIELDS.forEach(f => { if (f in u) safe[f] = u[f]; });
        // funnelLevel is the RESOLVED level (never the raw stored fields) —
        // a low-sensitivity permission indicator, same exposure as the
        // other display fields above. Included so a granted Sales Funnel
        // Owner who isn't tier-super can still see everyone else's current
        // level to render the grant picker (index.html) — there is no
        // other route to that information for a non-super viewer.
        safe.funnelLevel = _funnelLevelOf(u);
        return safe;
      });
      // Time-off is scoped to their own records — matched by userName (time-off
      // requests) / employeeId (ledger entries), the actual fields the app
      // writes (see user.html submitTimeOffRequest() / index.html
      // logTimeOffEntry()) — NOT userId, which never exists on either record shape.
      record.admins = record.admins.map(a => ({ id: a.id, name: a.name, title: a.title, funnelLevel: _funnelLevelOf(a) }));
      record.roadmapTasks = [];
      record.summaries = [];
      const myName = String(session.name || '').toLowerCase();
      record.timeOffRequests = record.timeOffRequests.filter(r => String(r.userName || '').toLowerCase() === myName);
      record.timeOffLedger = record.timeOffLedger.filter(r => r.employeeId === session.id);
      // Payroll saved-week records: Super Admin/CEO exclusive, same as the
      // time-off ledger above and every other payroll/pay-rate field — a
      // member has no legitimate reason to see anyone's payroll totals.
      record.payroll = [];
      record.deletedUserIds = [];
      // orgNodes/orgLinks: unlike everything else stripped in this branch,
      // this is intentionally NOT redacted for member tier — it's just a
      // diagram of names/titles/positions (see ORG_NODES_DEFAULT in
      // index.html), no sensitive fields at all, and the read-only Company
      // Overview chart in user.html needs the exact same data the admin
      // chart renders from. Members still have no write path to either
      // table — ops-sync.js gates admins/orgNodes/orgLinks writes to
      // tier==='super' regardless of what this read returns.
      record.coc = null;
      record.settings = null;
      record.otPolicy = null;
      record.orgExcluded = '[]';
      record.orgLayoutVersion = null;
      // primaryAdminPw already stripped unconditionally above, for every tier.
      record.notificationSettings = null;
      record.teamNotifPrefs = null;
      record.passwordMigrationStatus = null;
      record.backupReminder = null;
      // Payroll saves and time-off decisions are stripped out of the Live
      // Feed for members too — same leak, same fix (see the permission
      // project's Insights follow-up) — never gated by tier before this.
      record.feed = stripSensitiveFeed(record.feed);
      // announcement, goals, messages, clients, notifications stay visible to everyone.
    } else if (tier === 'manager') {
      // Every other admin level: client/tracker management, but — per the
      // restriction project (see CLAUDE.md) — NOT payroll/pay rates, NOT
      // other people's time-off requests/ledger, and NOT edit access to user
      // records (view-only; see api/ops-sync.js's canEditUsers() gate).
      // Business settings/org chart/roadmap stay Super Admin/CEO exclusive
      // as before. Since canEditUsers(session) is now defined as exactly
      // tier==='super' (lib/opsSession.js), it is ALWAYS false for every
      // caller reaching this branch — the payRate/hours/time-off scoping
      // below applies unconditionally to every manager-tier admin, not just
      // the three specialized levels this used to single out.
      // managedUserIds is exposed ONLY on the caller's own row here (not
      // every other admin's) — "My Team's Work" needs to know who ITS OWN
      // viewer manages; a manager-tier admin has no legitimate reason to see
      // who a DIFFERENT manager manages. Super Admin (tier==='super') gets
      // every admin's managedUserIds unfiltered, same as the rest of the
      // admin record, since editing the field is already Super-Admin-only.
      const callerAdminId = session.adminId || session.id;
      record.admins = record.admins.map(a => {
        // funnelLevel: RESOLVED level only, same low-sensitivity exposure
        // reasoning as the member branch above — needed so a Sales Funnel
        // Owner who isn't tier-super can see everyone's current level.
        const safe = { id: a.id, name: a.name, title: a.title, level: a.level, status: a.status, funnelLevel: _funnelLevelOf(a) };
        if (a.id === callerAdminId) safe.managedUserIds = a.managedUserIds || [];
        return safe;
      });
      record.roadmapTasks = [];
      record.timeOffLedger = [];
      record.payroll = [];
      record.orgNodes = [];
      record.orgLinks = [];
      record.coc = null;
      record.settings = null;
      record.otPolicy = null;
      record.orgExcluded = '[]';
      record.orgLayoutVersion = null;
      // primaryAdminPw already stripped unconditionally above, for every tier.
      record.notificationSettings = null;
      record.passwordMigrationStatus = null;
      // Backup-download reminder is Super Admin/Owner only — same
      // visibility as commissions/payRate, unlike teamNotifPrefs just above
      // (kept for manager tier, since any admin managing a team can
      // legitimately want team-event notifications; the backup reminder is
      // specifically about who owns the once-a-week download task).
      record.backupReminder = null;
      // Every non-super admin loses visibility into OTHER people's
      // payRate/hours — the caller's own record is left intact, same
      // carve-out already used for member tier above. This is a read-only
      // transform of the in-memory response array — it never writes
      // anything back to ops_users, on purpose: an earlier stripping pass
      // here that also touched writes is what caused a real incident where
      // a user's payRate got silently zeroed (see saveEditUser() in
      // index.html) — this strips on OUTPUT only, every request, fresh.
      record.users = record.users.map(u => {
        if (u.id === session.id) return u;
        const { payRate, hours, ...rest } = u;
        return rest;
      });
      // Same Live Feed leak as member tier above — payroll saves and
      // time-off decisions dropped entirely for non-super admins too.
      record.feed = stripSensitiveFeed(record.feed);
      // Restriction project (see CLAUDE.md): a non-super admin no longer
      // sees or manages anyone ELSE's time-off requests here — scoped to
      // their own, matched by userName exactly like the member branch above
      // (same field the app writes; userId never exists on this record).
      // api/ops-sync.js's own write-side gate (tier==='super' for the
      // team-management branch) is the real enforcement — this read scoping
      // just keeps the UI from ever rendering data a crafted write would
      // already be rejected for.
      const myName = String(session.name || '').toLowerCase();
      record.timeOffRequests = record.timeOffRequests.filter(r => String(r.userName || '').toLowerCase() === myName);
      // deletedUserIds, summaries stay full — team/client management.
    }
    // tier === 'super': record is returned exactly as assembled above.

    return res.status(200).json({ record });
  } catch (err) {
    await logError({ endpoint: 'ops-state', error: err, session });
    return res.status(500).json({ error: err.message || 'Failed to read state' });
  }
}
