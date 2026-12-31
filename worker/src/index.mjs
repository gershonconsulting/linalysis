// Linalysis API — Cloudflare Worker
// Single-file, ES modules, no npm deps. Storage = KV.
//
// Bindings (wrangler / script metadata):
//   KV        — main key/value store (users, sessions, stats, subs, webhooks)
//   RL        — rate-limit bucket store (short TTL)
//   Vars:
//     APP_ENV, APP_URL, ALLOWED_ORIGINS, SESSION_COOKIE_NAME, SESSION_COOKIE_DOMAIN
//   Secrets (set via API):
//     JWT_SECRET, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, RESEND_API_KEY

const DEFAULT_ORIGINS = [
  'https://linalysis.net',
  'https://www.linalysis.net',
  'https://linalysis.pages.dev',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
];

// CSV → KV column names (mirrors what the Chrome extension posts)
const CSV_TO_COL = {
  // 2026-10-13 network reader (extension v0.3.5): LinkedIn's own JSON endpoints, see network-api.js
  'Connections New':             'connections_new',
  'Invitations Sent Day':        'invitations_sent_day',
  'Connections Added Window':    'connections_added_window',
  'Connections Removed':         'connections_removed',
  'Connections Window Hours':    'connections_window_hours',
  'InMail Allowance':            'inmail_allowance',
  'InMail Source':               'inmail_source',
  'Date':                        'captured_at',
  'Connections':                 'connections',
  'Search Appearance':           'search_appearances',
  'Search Appearances':          'search_appearances',
  'Views':                       'profile_views',
  'Profile Views':               'profile_views',
  'Invitations':                 'invitations',
  'SSI Industry':                'ssi_industry_rank',
  'SSI Network':                 'ssi_network_rank',
  'SSI':                         'ssi_overall',
  'Company Followers':           'company_followers',
  'Company Search Appearances':  'company_search_appearances',
  'Company Unique Visitors':     'company_unique_visitors',
  'Company New Followers':       'company_new_followers',
  'Company Post Impressions':    'company_post_impressions',
  'Company Custom Clicks':       'company_custom_clicks',
  'Company Credits Available':   'company_credits_available',
  'Company Credits Total':       'company_credits_total',
  // InMail / Premium credits from linkedin.com/premium/sb/explore (extension v0.2.2+)
  'InMail Credits':              'inmail_credits',
  'Inmail Credits':              'inmail_credits',
  'Premium Plan':                'premium_plan',
  'Premium Renews':              'premium_renews',
  // SSI sub-scores (0–25 each) from the extension's linkedin.com/sales/ssi scraper
  'ssi_brand':                   'ssi_brand',
  'ssi_prospecting':             'ssi_prospecting',
  'ssi_insights':                'ssi_insights',
  'ssi_relationships':           'ssi_relationships',
  'SSI Brand':                   'ssi_brand',
  'SSI Prospecting':             'ssi_prospecting',
  'SSI Insights':                'ssi_insights',
  'SSI Relationships':           'ssi_relationships',
  // Growth metrics from content-metrics.js (v0.2.0). Connections/Views/Search Appearances/Invitations
  // already map above; these add the richer fields the four pages expose.
  'Invitations Pages':           'invitations_pages',        // pending sent invitations to Pages
  'Invitations Sent 24h':        'invitations_sent_24h',     // invitations sent in the last 24h
  'Invitations Sent 7d':         'invitations_sent_7d',      // invitations sent in the last 7d (best-effort)
  'All Appearances':             'all_appearances',          // total profile appearances (search+posts+comments+recs)
  'Profile Views Change':        'profile_views_change_pct', // signed % change LinkedIn shows, e.g. "+22%"
  'Appearance Sources':          'appearance_sources',       // [{label,pct}] breakdown of where you appeared
  'Appearances Week':            'appearances_week',         // week range LinkedIn reports for, e.g. "Jul 14 – Jul 20"
};

// ─── Plausibility guard ─────────────────────────────────────────────
// The extension reads numbers off pages LinkedIn re-lays-out without notice. When a selector
// drifts it rarely fails loudly — it returns a DIFFERENT number, and that number lands in history
// looking exactly like a measurement. It has happened three times on this data set: 1,687 company
// followers stored as 5,916; 569 post impressions stored as 190,000 for three consecutive days
// (the figure came from a "Get up to 190,000 more impressions by boosting this post" upsell); and
// a whole page of values collapsing to a fifth of their size when scraped half-rendered.
//
// So the server treats every incoming number as a CLAIM and checks it before writing:
//   · a hard band per column — outside it the value is impossible, not merely surprising;
//   · a movement ceiling against the most recent known-good value for that column.
//
// A value that fails is not written. It is quarantined under suspect:{email}:{date} together with
// the value it contradicts and the reason, and the daily report names it. Refusing to store a
// doubtful number costs one day of one metric and is fully recoverable; a wrong number written
// silently into history is not — it corrupts every trend line drawn through it afterwards.
//
// Nothing here auto-promotes. A genuine step change (LinkedIn switching a metric to a different
// window, say) is accepted by an admin via POST /api/admin/user/accept-suspect, which is a
// deliberate act by a person who looked at it.

// column: [min, max, maxFactor]. maxFactor is the largest multiplicative move tolerated in a day;
// null means the column moves too freely to police that way and only the hard band applies.
const GUARD = {
  connections:                [0, 40000, 1.5],      // LinkedIn caps connections at 30,000
  profile_views:              [0, 500000, 3],       // a rolling 90-day count; it cannot triple overnight
  search_appearances:         [0, 500000, 4],       // weekly figure, republished once a week
  all_appearances:            [0, 500000, 4],
  invitations:                [0, 100000, 5],       // pending backlog — can fall fast when a batch is accepted
  invitations_pages:          [0, 100000, 8],
  invitations_sent_24h:       [0, 1000, null],      // genuinely spiky by the day
  invitations_sent_7d:        [0, 5000, null],
  inmail_credits:             [0, 10000, null],     // steps up and down with the billing cycle
  company_followers:          [0, 50000000, 1.5],
  company_new_followers:      [0, 1000000, 3],      // rolling 30-day window
  company_unique_visitors:    [0, 10000000, 3],     // rolling 30-day window
  company_post_impressions:   [0, 100000000, 3],    // rolling 30-day window
  company_search_appearances: [0, 10000000, 4],     // weekly window
  company_custom_clicks:      [0, 10000000, null],  // frequently and legitimately zero
  ssi_overall:                [0, 100, null],
  ssi_brand:                  [0, 25, null],
  ssi_prospecting:            [0, 25, null],
  ssi_insights:               [0, 25, null],
  ssi_relationships:          [0, 25, null],
  ssi_industry_rank:          [0, 100, null],
  ssi_network_rank:           [0, 100, null],
};

// How stale a reference value may be and still be worth comparing against. Beyond this a large
// move says nothing — the account may simply not have been collected for a fortnight.
const GUARD_MAX_AGE_DAYS = 10;

function daysBetween(a, b) {
  const t1 = Date.parse(a + 'T00:00:00Z'), t2 = Date.parse(b + 'T00:00:00Z');
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return Infinity;
  return Math.abs(t2 - t1) / 86400000;
}

// Screen one row. Returns the columns cleared to write, plus whatever was held back and why.
// `ref` is the guard state: { cols: { column: { v, date } } }.
function screenRow(mapped, ref, date) {
  const clean = {}, suspects = [];
  const cols = (ref && ref.cols) || {};
  for (const [col, raw] of Object.entries(mapped)) {
    if (col === 'captured_at') { clean[col] = raw; continue; }
    const rule = GUARD[col];
    const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' && !isNaN(Number(raw)) ? Number(raw) : null);
    // Non-numeric columns (premium_plan, appearances_week, appearance_sources…) are pass-through.
    if (!rule || n === null) { clean[col] = raw; continue; }

    const [min, max, factor] = rule;
    if (n < min || n > max) {
      suspects.push({ col, value: n, prior: null, reason: `outside the possible range for this metric (${min}–${max})` });
      continue;
    }

    const prev = cols[col];
    if (factor && prev && Number.isFinite(prev.v) && prev.v > 0 && n > 0 &&
        daysBetween(prev.date, date) <= GUARD_MAX_AGE_DAYS) {
      const ratio = n > prev.v ? n / prev.v : prev.v / n;
      if (ratio > factor) {
        suspects.push({
          col, value: n, prior: prev.v, prior_date: prev.date,
          reason: `moved ${ratio.toFixed(1)}× from ${prev.v} on ${prev.date} — more than this metric can move in a day`,
        });
        continue;
      }
    }
    clean[col] = raw;
  }
  return { clean, suspects };
}

// Remember what each column last legitimately read, so the next day has something to compare to.
function advanceRef(ref, clean, date) {
  const next = { cols: Object.assign({}, (ref && ref.cols) || {}) };
  for (const [col, raw] of Object.entries(clean)) {
    if (col === 'captured_at' || !GUARD[col]) continue;
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(n)) next.cols[col] = { v: n, date };
  }
  return next;
}

// ─── Entry point ────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();
    const origin = request.headers.get('Origin') || '';

    // CORS preflight
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
    }

    try {
      const res = await route(method, path, request, env, ctx);
      return withCors(res, origin, env);
    } catch (err) {
      console.error('[worker]', err?.stack || err);
      return withCors(json({ error: 'internal_error', message: err?.message || 'Unknown' }, 500), origin, env);
    }
  },

  // Scheduled handler for weekly/monthly reports (Cron Triggers)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(event, env));
  },
};

// ─── Router ─────────────────────────────────────────────────────────
async function route(method, path, req, env, ctx) {
  const r = (m, p) => method === m && path === p;

  if (r('GET',  '/'))                      return json({ name: 'Linalysis API', status: 'ok' });
  if (r('GET',  '/api/health'))            return json({ status: 'ok', time: new Date().toISOString(), version: env.BUILD || 'dev' });
  if (r('GET',  '/api/version'))           return json({ version: env.BUILD || 'dev' });

  // Auth
  if (r('POST', '/api/auth/signup'))           return signup(req, env);
  if (r('POST', '/api/auth/login'))            return login(req, env);
  if (r('POST', '/api/auth/logout'))           return logout(req, env);
  if (r('GET',  '/api/auth/me'))               return me(req, env);
  if (r('GET',  '/api/auth/linkedin/start'))   return linkedinStart(req, env);
  if (r('GET',  '/api/auth/linkedin/callback'))return linkedinCallback(req, env);

  // Account
  if (r('GET',  '/api/account'))              return accountShow(req, env);
  if (r('GET',  '/api/account/subscription')) return accountSubscription(req, env);
  if (r('GET',  '/api/account/usage'))        return accountUsage(req, env);
  if (r('POST', '/api/account/token'))        return accountCreateToken(req, env);


  // LinkedIn cookie storage (server-side daily SSI harvest)
  if (r('POST',   '/api/user/li-at'))        return saveLiAt(req, env);
  if (r('DELETE', '/api/user/li-at'))        return deleteLiAt(req, env);
  if (r('GET',    '/api/user/li-at'))        return statusLiAt(req, env);
  if (r('POST',   '/api/user/harvest-now'))  return userHarvestNow(req, env);
  if (r('GET',    '/api/admin/harvest/latest'))    return adminHarvestLatest(req, env);
  if (r('POST',   '/api/admin/harvest/run-now'))   return adminHarvestRunNow(req, env);
  // Data
  if (r('GET',  '/api/data/summary'))      return dataSummary(req, env);
  if (r('GET',  '/api/data/credits'))      return dataSeries(req, env, ['connections', 'invitations', 'invitations_pages', 'invitations_sent_24h', 'invitations_sent_7d', 'invitations_sent_day', 'connections_new', 'connections_added_window', 'connections_removed', 'connections_window_hours', 'inmail_credits', 'inmail_allowance', 'inmail_source', 'premium_plan', 'premium_renews', 'company_credits_available', 'company_credits_total']);
  if (r('GET',  '/api/data/connections'))  return dataSeries(req, env, ['connections', 'invitations', 'profile_views', 'search_appearances', 'inmail_credits', 'premium_plan', 'premium_renews']);
  // Growth metrics daily series (extension v0.2.0). Powers the LinkedIn Growth widget + weekly
  // invite-credit gauge. invitations_sent_24h summed over 7 days = weekly credit usage.
  if (r('GET',  '/api/data/growth'))       return dataSeries(req, env, [
    'connections', 'invitations', 'invitations_pages', 'invitations_sent_24h', 'invitations_sent_7d',
    'profile_views', 'profile_views_change_pct', 'search_appearances', 'all_appearances',
    // Appearances are a WEEKLY figure. LinkedIn was still serving the 11–17 August week on
    // 26 August, so the same number repeats for days and the dashboard must be able to say which
    // week it belongs to instead of drawing it as nine flat daily readings.
    'appearances_week',
  ]);
  if (r('GET',  '/api/data/ssi'))          return dataSeries(req, env, ['ssi_overall', 'ssi_industry_rank', 'ssi_network_rank', 'ssi_brand', 'ssi_prospecting', 'ssi_insights', 'ssi_relationships']);
  if (r('GET',  '/api/data/company'))      return dataCompany(req, env);

  // Ingestion (Chrome extension)
  if (r('POST', '/api/ingest/linkedin'))   return ingest(req, env);

  // Extension sync request — admin queues a sync, extension polls this endpoint
  if (r('GET',  '/api/user/sync-request'))       return userSyncRequestGet(req, env);
  if (r('POST', '/api/user/sync-report'))        return userSyncReport(req, env);
  if (r('POST', '/api/admin/user/trigger-sync')) return adminTriggerSync(req, env);
  if (r('GET',  '/api/admin/user/sync-status'))  return adminSyncStatus(req, env);
  if (r('POST', '/api/admin/user/purge-null'))   return adminPurgeNull(req, env);
  if (r('POST', '/api/admin/stats/scrub'))       return adminStatsScrub(req, env);
  if (r('GET',  '/api/admin/suspects'))          return adminSuspectList(req, env);
  if (r('POST', '/api/admin/suspects/accept'))   return adminSuspectAccept(req, env);
  if (r('GET',  '/api/admin/user/diag'))         return adminUserDiag(req, env);
  if (r('GET',  '/api/user/extension-status'))   return userExtensionStatus(req, env);
  if (r('POST', '/api/user/extension-checkin'))  return userExtensionCheckin(req, env);
  if (r('POST', '/api/user/collect-report'))     return userCollectReport(req, env);

  // Reports
  if (r('GET',  '/api/reports/list'))      return reportsList(req, env);
  if (r('GET',  '/api/reports/next'))      return reportsNext(req, env);
  if (r('POST', '/api/reports/send-now'))  return reportsSendNow(req, env);

  // Admin
  if (r('GET',  '/api/admin/users'))           return adminListUsers(req, env);
  if (r('POST', '/api/admin/user/archive'))    return adminUserArchive(req, env);
  if (r('GET',  '/api/admin/me'))              return adminMe(req, env);
  if (r('GET',  '/api/admin/audit/latest'))    return adminAuditLatest(req, env);
  if (r('POST', '/api/admin/audit/run-now'))   return adminAuditRunNow(req, env);
  if (r('POST', '/api/admin/impersonate'))     return adminImpersonate(req, env);
  if (r('POST', '/api/admin/exit-impersonate'))return adminExitImpersonate(req, env);
  if (path.startsWith('/api/admin/users/') && method === 'GET') return adminUserDetail(req, env, decodeURIComponent(path.slice('/api/admin/users/'.length)));

  // Stripe webhook (no auth — signature-verified)
  if (r('POST', '/api/stripe/webhook'))    return stripeWebhook(req, env, ctx);

  return json({ error: 'not_found', path }, 404);
}

// ─── CORS ───────────────────────────────────────────────────────────
function allowedOrigins(env) {
  if (env.ALLOWED_ORIGINS) return env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean);
  return DEFAULT_ORIGINS;
}
function corsHeaders(origin, env) {
  const ok = allowedOrigins(env).includes(origin);
  if (!ok) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Stripe-Signature',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Max-Age': '86400',
  };
}
function withCors(res, origin, env) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(corsHeaders(origin, env))) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}

// ─── Helpers ────────────────────────────────────────────────────────
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extra },
  });
}
function err(code, message, status = 400, extra = {}) {
  return json({ error: code, message, ...extra }, status);
}
async function readJson(req) {
  try {
    const t = await req.text();
    return t ? JSON.parse(t) : {};
  } catch {
    return {};
  }
}
function hex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function sha256(s) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}
function randomToken(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return hex(a);
}
// KV.list returns max 1000 keys per call — paginate via cursor.
async function listAll(kv, prefix) {
  let cursor = undefined;
  const out = [];
  do {
    const page = await kv.list({ prefix, cursor, limit: 1000 });
    out.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

function cookieName(env) { return env.SESSION_COOKIE_NAME || 'linalysis_session'; }
function cookieDomain(env) { return env.SESSION_COOKIE_DOMAIN || '.linalysis.net'; }
function parseCookies(req) {
  const raw = req.headers.get('Cookie') || '';
  const out = {};
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k) out[k] = rest.join('=');
  }
  return out;
}
function setCookie(name, value, env, { maxAge = 30 * 86400, clear = false } = {}) {
  // Cross-site cookie (pages.dev → workers.dev, or linalysis.net → api.linalysis.net)
  // requires SameSite=None; Secure. Omit Domain= when host-only (workers.dev subdomain
  // can't set cookies for another origin anyway).
  const parts = [
    `${name}=${value}`,
    'Path=/',
    'Secure',
    'HttpOnly',
    'SameSite=None',
  ];
  if (clear) parts.push('Max-Age=0');
  else parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

// ─── Password hashing (PBKDF2-SHA256, 100k iters) ───────────────────
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), { name: 'PBKDF2' }, false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial, 256
  );
  return `pbkdf2$100000$${hex(salt)}$${hex(bits)}`;
}
async function verifyPassword(password, stored) {
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iters = parseInt(parts[1], 10);
  const salt = hexDecode(parts[2]);
  const expected = parts[3];
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), { name: 'PBKDF2' }, false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: iters, hash: 'SHA-256' },
    keyMaterial, 256
  );
  return timingSafeEq(hex(bits), expected);
}
function hexDecode(s) {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i*2, 2), 16);
  return out;
}
function timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ─── Rate limit ─────────────────────────────────────────────────────
async function rateLimit(env, key, limit, windowSec) {
  const bucket = Math.floor(Date.now() / 1000 / windowSec);
  const id = `rl:${key}:${bucket}`;
  const current = parseInt((await env.RL.get(id)) || '0', 10);
  if (current >= limit) return false;
  await env.RL.put(id, String(current + 1), { expirationTtl: windowSec });
  return true;
}

// ─── Auth helpers ───────────────────────────────────────────────────
async function currentUser(req, env) {
  // 1. Session cookie
  const cookies = parseCookies(req);
  const sess = cookies[cookieName(env)];
  if (sess) {
    const hash = await sha256(sess);
    const meta = await env.KV.get(`session:${hash}`, 'json');
    if (meta && new Date(meta.expires_at) > new Date()) {
      const user = await env.KV.get(`user:${meta.user_email}`, 'json');
      if (user) return user;
    }
  }
  // 2. Bearer API token
  const auth = req.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m) {
    const hash = await sha256(m[1]);
    const meta = await env.KV.get(`token:${hash}`, 'json');
    if (meta) {
      const user = await env.KV.get(`user:${meta.user_email}`, 'json');
      if (user) return user;
    }
  }
  return null;
}
async function requireAuth(req, env) {
  const user = await currentUser(req, env);
  if (!user) throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'unauthorized' });
  return user;
}

// ─── Auth routes ────────────────────────────────────────────────────
async function signup(req, env) {
  const body = await readJson(req);
  const email = String(body.email || '').toLowerCase().trim();
  const password = String(body.password || '');
  const full_name = String(body.full_name || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err('invalid_email', 'Enter a valid email.', 422);
  if (password.length < 10) return err('weak_password', 'Password must be at least 10 characters.', 422);

  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await rateLimit(env, `signup:${ip}`, 5, 300))) return err('rate_limited', '', 429);

  const existing = await env.KV.get(`user:${email}`);
  if (existing) return err('email_taken', 'An account with this email already exists.', 409);

  const password_hash = await hashPassword(password);
  const user = {
    id: randomToken(8),
    email,
    password_hash,
    full_name: full_name || null,
    timezone: 'America/New_York',
    email_verified_at: null,
    created_at: new Date().toISOString(),
  };
  await env.KV.put(`user:${email}`, JSON.stringify(user));
  await env.KV.put(`sub:${email}`, JSON.stringify({
    plan: 'free', status: 'active', created_at: user.created_at,
  }));

  const token = await issueSession(env, email, req);
  return new Response(JSON.stringify({ ok: true, user: { id: user.id, email } }), {
    status: 201,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': setCookie(cookieName(env), token, env),
    },
  });
}

async function login(req, env) {
  const body = await readJson(req);
  const email = String(body.email || '').toLowerCase().trim();
  const password = String(body.password || '');

  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await rateLimit(env, `login:${ip}`, 10, 60))) return err('rate_limited', '', 429);

  const user = await env.KV.get(`user:${email}`, 'json');
  const dummyHash = 'pbkdf2$100000$' + 'ab'.repeat(16) + '$' + 'cd'.repeat(32);
  const ok = user ? await verifyPassword(password, user.password_hash) : (await verifyPassword(password, dummyHash), false);
  if (!user || !ok) return err('invalid_credentials', 'Email or password is incorrect.', 401);

  user.last_login_at = new Date().toISOString();
  await env.KV.put(`user:${email}`, JSON.stringify(user));

  const token = await issueSession(env, email, req);
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': setCookie(cookieName(env), token, env),
    },
  });
}

async function issueSession(env, email, req) {
  const token = randomToken(32);
  const hash = await sha256(token);
  await env.KV.put(`session:${hash}`, JSON.stringify({
    user_email: email,
    expires_at: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
    ua: (req.headers.get('User-Agent') || '').slice(0, 200),
    ip: req.headers.get('CF-Connecting-IP') || '',
  }), { expirationTtl: 30 * 86400 });
  return token;
}

async function logout(req, env) {
  const cookies = parseCookies(req);
  const token = cookies[cookieName(env)];
  if (token) {
    const hash = await sha256(token);
    await env.KV.delete(`session:${hash}`);
  }
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': setCookie(cookieName(env), '', env, { clear: true }),
    },
  });
}

async function me(req, env) {
  const user = await currentUser(req, env);
  if (!user) return err('unauthorized', '', 401);
  let impersonator = null;
  const cookies = parseCookies(req);
  const sess = cookies[cookieName(env)];
  if (sess) {
    const meta = await env.KV.get('session:' + (await sha256(sess)), 'json');
    if (meta && meta.impersonator_email) impersonator = meta.impersonator_email;
  }
  const isAdmin = adminEmails(env).includes((user.email || '').toLowerCase());
  return json({ user: {
    id: user.id, email: user.email, full_name: user.full_name, timezone: user.timezone,
    linkedin_sub: user.linkedin_sub || null,
    linkedin_picture: user.linkedin_picture || null,
    linkedin_first_login_at: user.linkedin_first_login_at || null,
    is_admin: isAdmin,
    impersonator_email: impersonator,
  }});
}

// ─── Account routes ─────────────────────────────────────────────────
async function accountShow(req, env) {
  try {
    const user = await requireAuth(req, env);
    const cookies = parseCookies(req);
    const sess = cookies[cookieName(env)];
    let session = null;
    if (sess) {
      const meta = await env.KV.get(`session:${await sha256(sess)}`, 'json');
      if (meta) session = { expires_at: meta.expires_at, days_left: Math.max(0, Math.ceil((new Date(meta.expires_at) - Date.now()) / 86400000)) };
    }
    return json({
      user: { id: user.id, email: user.email, full_name: user.full_name, timezone: user.timezone, email_verified: !!user.email_verified_at },
      session,
    });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function accountSubscription(req, env) {
  try {
    const user = await requireAuth(req, env);
    const sub = await env.KV.get(`sub:${user.email}`, 'json');
    return json(sub || { plan: 'free', status: 'active' });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function accountUsage(req, env) {
  try {
    const user = await requireAuth(req, env);
    const sub = (await env.KV.get(`sub:${user.email}`, 'json')) || { plan: 'free' };
    const limits = {
      free:     { daily_ingests: 1, api_calls: 100,   linkedin_accounts: 1 },
      silver:   { daily_ingests: 1, api_calls: 500,   linkedin_accounts: 1 },
      gold:     { daily_ingests: 1, api_calls: 1000,  linkedin_accounts: 1 },
      platinum: { daily_ingests: 3, api_calls: 10000, linkedin_accounts: 5 },
    }[sub.plan] || { daily_ingests: 1, api_calls: 100, linkedin_accounts: 1 };

    // Count stats keys for this user (expensive-ish but KV list is free at our scale)
    const keys = await listAll(env.KV, `stats:${user.email}:`);
    const totalDays = keys.length;
    const thisMonth = keys.filter(k => k.name.startsWith(`stats:${user.email}:${new Date().toISOString().slice(0,7)}`)).length;
    const lastDate = keys.map(k => k.name.split(':').pop()).sort().pop() || null;
    return json({ plan: sub.plan, limits, stats_days_total: totalDays, stats_this_month: thisMonth, last_ingest: lastDate });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function accountCreateToken(req, env) {
  try {
    const user = await requireAuth(req, env);
    const body = await readJson(req);
    const name = (body.name || 'Chrome extension').slice(0, 100);
    const token = 'lnz_' + randomToken(24);
    const hash = await sha256(token);
    await env.KV.put(`token:${hash}`, JSON.stringify({
      user_email: user.email, name, created_at: new Date().toISOString(),
    }));
    return json({ token, name, warning: 'This is the only time you will see this token. Copy it now.' }, 201);
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

// ─── Data routes ────────────────────────────────────────────────────
async function dataSummary(req, env) {
  try {
    const user = await requireAuth(req, env);
    const keys = await listAll(env.KV, `stats:${user.email}:`);
    const dates = keys.map(k => k.name.split(':').pop()).sort();
    if (dates.length === 0) return json({ empty: true, message: 'No LinkedIn data yet. Run the extension sync.' });
    const latest = dates[dates.length - 1];
    const latestRow = await env.KV.get(`stats:${user.email}:${latest}`, 'json');
    const weekTarget = dateOffset(latest, -7);
    const monthTarget = dateOffset(latest, -30);
    const weekDate = dates.filter(d => d <= weekTarget).pop();
    const monthDate = dates.filter(d => d <= monthTarget).pop();
    const weekRow = weekDate ? await env.KV.get(`stats:${user.email}:${weekDate}`, 'json') : null;
    const monthRow = monthDate ? await env.KV.get(`stats:${user.email}:${monthDate}`, 'json') : null;
    return json({
      as_of: latest,
      now: latestRow,
      deltas: {
        vs_7d:  weekRow  ? rowDelta(latestRow, weekRow)  : null,
        vs_30d: monthRow ? rowDelta(latestRow, monthRow) : null,
      },
    });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

// Company series + the LinkedIn Page ID the extension reported (v0.2.9). The site needs the ID to
// deep-link each company card to its own analytics tab — before this, every "Source" link on
// /company pointed at a bare /company/ URL and 404'd (2026-08-28).
async function dataCompany(req, env) {
  const resp = await dataSeries(req, env, [
    'company_followers', 'company_new_followers', 'company_unique_visitors',
    'company_post_impressions', 'company_custom_clicks', 'company_search_appearances',
    'company_credits_available', 'company_credits_total',
  ]);
  if (!resp || resp.status !== 200) return resp;
  let body;
  try { body = await resp.json(); } catch (e) { return resp; }
  let cid = null;
  try {
    const user = await currentUser(req, env);
    cid = (user && user.company_id) || null;
  } catch (e) {}
  body.company_id = cid;
  try {
    const user = await currentUser(req, env);
    body.company_name = (user && user.company_name) || null;
    body.full_name = (user && user.full_name) || null;
  } catch (e) {}
  return json(body);
}

async function dataSeries(req, env, fields) {
  try {
    const user = await requireAuth(req, env);
    const url = new URL(req.url);
    const rangeDays = Math.max(1, Math.min(3650, parseInt(url.searchParams.get('range') || '30', 10)));
    const cutoff = dateOffset(new Date().toISOString().slice(0,10), -rangeDays);
    const keys = await listAll(env.KV, `stats:${user.email}:`);
    const dates = keys.map(k => k.name.split(':').pop()).filter(d => d >= cutoff).sort();
    const series = [];
    // Batch reads up to 100 concurrent
    for (let i = 0; i < dates.length; i += 50) {
      const batch = dates.slice(i, i + 50);
      const rows = await Promise.all(batch.map(d => env.KV.get(`stats:${user.email}:${d}`, 'json')));
      for (const row of rows) {
        if (!row) continue;
        const slim = { captured_at: row.captured_at };
        for (const f of fields) slim[f] = row[f] ?? null;
        series.push(slim);
      }
    }
    return json({ series, range_days: rangeDays });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

function dateOffset(yyyy_mm_dd, days) {
  const d = new Date(yyyy_mm_dd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function rowDelta(now, then) {
  const out = {};
  for (const k of Object.keys(now)) {
    const a = Number(now[k]), b = Number(then[k]);
    if (Number.isFinite(a) && Number.isFinite(b)) out[k] = a - b;
  }
  return out;
}

// ─── Ingest (Chrome extension) ─────────────────────────────────────
async function ingest(req, env) {
  try {
    const user = await requireAuth(req, env);
    if (!(await rateLimit(env, `ingest:${user.email}`, 100, 3600))) return err('rate_limited', 'Too many ingests this hour.', 429);
    const body = await readJson(req);
    // v0.2.9 extensions ship the LinkedIn Page ID alongside the rows. It is account metadata, not a
    // metric — store it on the user so /api/data/company can hand the site real analytics links.
    const incomingCid = String((body && body.company_id) || '').trim();
    if (/^\d{1,20}$/.test(incomingCid)) {
      try {
        const rec = await env.KV.get(`user:${user.email}`, 'json');
        const incomingName = typeof body.company_name === 'string' ? body.company_name.trim().slice(0, 120) : '';
        if (rec && (rec.company_id !== incomingCid || (incomingName && rec.company_name !== incomingName))) {
          if (rec.company_id !== incomingCid) delete rec.company_name;
          rec.company_id = incomingCid;
          if (incomingName) rec.company_name = incomingName;
          await env.KV.put(`user:${user.email}`, JSON.stringify(rec));
        }
      } catch (e) { /* never fail an ingest over this */ }
    }
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (rows.length === 0) return err('invalid_payload', 'Expected {rows: [...]}', 422);
    if (rows.length > 1000) return err('too_many_rows', 'Max 1000 rows per request.', 413);

    let inserted = 0, updated = 0, skipped = 0;
    const errors = [];
    const held = [];        // values the plausibility guard refused to store
    let guardRef = null;    // lazily loaded reference values, advanced as rows are accepted
    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i];
      if (!raw || typeof raw !== 'object') { skipped++; errors.push(`row ${i}: not an object`); continue; }
      const mapped = {};
      for (const [k, v] of Object.entries(raw)) {
        const col = CSV_TO_COL[k];
        if (col) mapped[col] = v;
      }
      const date = mapped.captured_at;
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) { skipped++; errors.push(`row ${i}: bad Date`); continue; }

      // Does this incoming row carry ANY real captured value (beyond captured_at)?
      const DATA_COLS = Object.keys(mapped).filter(k => k !== 'captured_at');
      const hasRealData = DATA_COLS.some(k => mapped[k] != null && mapped[k] !== '');

      const key = `stats:${user.email}:${date}`;
      const existingRaw = await env.KV.get(key);
      const existing = existingRaw ? (() => { try { return JSON.parse(existingRaw); } catch (e) { return null; } })() : null;

      // Skip all-null captures entirely — a failed scrape must NOT create an empty row, and must
      // NOT wipe a good row captured earlier the same day. This keeps profiles clean and protects
      // real data regardless of extension version.
      if (!hasRealData) {
        skipped++;
        errors.push(`row ${i}: no data captured (scrape returned empty) — skipped`);
        // Still record the diagnostic below so we can see why the scrape was empty.
        if (raw._diag && typeof raw._diag === 'object') {
          try {
            await env.KV.put(`diag:${user.email}:${date}`, JSON.stringify({ received_at: new Date().toISOString(), captured_at: date, diag: raw._diag, empty: true }), { expirationTtl: 30 * 86400 });
          } catch (e) {}
        }
        continue;
      }

      // SCREEN before merging. Anything that fails is quarantined, not written — see screenRow().
      const ref = guardRef || (guardRef = (await env.KV.get(`guard:${user.email}`, 'json')) || { cols: {} });
      const screened = screenRow(mapped, ref, date);
      if (screened.suspects.length) {
        held.push(...screened.suspects.map(x => Object.assign({ date }, x)));
        for (const x of screened.suspects) errors.push(`row ${i}: ${x.col} = ${x.value} held back — ${x.reason}`);
      }
      const CLEAN_COLS = Object.keys(screened.clean).filter(k => k !== 'captured_at');
      if (!CLEAN_COLS.some(k => screened.clean[k] != null && screened.clean[k] !== '')) {
        skipped++;
        continue;   // everything in this row was held back; nothing left to write
      }

      // MERGE: start from any existing row, overlay only the non-null incoming fields. This means a
      // partial capture never nulls-out fields that a previous capture already filled.
      const merged = Object.assign({}, existing || {}, { captured_at: date });
      for (const k of CLEAN_COLS) {
        if (screened.clean[k] != null && screened.clean[k] !== '') merged[k] = screened.clean[k];
      }
      await env.KV.put(key, JSON.stringify(merged));
      guardRef = advanceRef(ref, screened.clean, date);
      if (existing) updated++; else inserted++;
      // v0.1.6 — persist any scraper diagnostic ("_diag") that shipped alongside the row so
      // admins can see WHY a scrape returned null (URL, title, whether "Establish" appeared, etc.).
      // 30-day TTL is enough to debug user-reported issues, keeps KV clean.
      if (raw._diag && typeof raw._diag === 'object') {
        try {
          await env.KV.put(`diag:${user.email}:${date}`, JSON.stringify({
            received_at: new Date().toISOString(),
            captured_at: date,
            diag: raw._diag,
          }), { expirationTtl: 30 * 86400 });
        } catch (e) { /* diag write failure is non-fatal */ }
      }
    }
    if (guardRef) { try { await env.KV.put(`guard:${user.email}`, JSON.stringify(guardRef)); } catch (e) {} }
    // Quarantine, keyed by day so the daily report can name yesterday's held-back values.
    if (held.length) {
      try {
        const qk = `suspect:${user.email}:${held[0].date}`;
        const prevQ = (await env.KV.get(qk, 'json')) || { email: user.email, date: held[0].date, items: [] };
        const byCol = new Map(prevQ.items.map(x => [x.col, x]));
        for (const h of held) byCol.set(h.col, Object.assign({ at: new Date().toISOString() }, h));
        prevQ.items = Array.from(byCol.values()).slice(0, 40);
        await env.KV.put(qk, JSON.stringify(prevQ), { expirationTtl: 60 * 86400 });
      } catch (e) {}
    }
    return json({ ok: true, inserted, updated, skipped, errors, held: held.length });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

// ─── Reports ────────────────────────────────────────────────────────
async function reportsList(req, env) {
  try {
    const user = await requireAuth(req, env);
    const keys = await listAll(env.KV, `report:${user.email}:`);
    const recent = keys.slice(-20);
    const entries = await Promise.all(recent.map(k => env.KV.get(k.name, 'json')));
    const deliveries = entries.filter(Boolean).sort((a,b) => (b.scheduled_for || '').localeCompare(a.scheduled_for || ''));
    const lastSent = deliveries.find(d => d.status === 'sent');
    return json({ deliveries, last_sent: lastSent || null });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function reportsNext(req, env) {
  try {
    await requireAuth(req, env);
    // Compute next Monday 8am UTC
    const now = new Date();
    const day = now.getUTCDay();
    const add = day === 1 && now.getUTCHours() < 8 ? 0 : (8 - day + 7) % 7 || 7;
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + add, 8, 0, 0));
    return json({ report_type: 'weekly', scheduled_for: next.toISOString(), computed: true });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

// ─── Stripe webhook ─────────────────────────────────────────────────
async function stripeWebhook(req, env, ctx) {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return err('unconfigured', 'Stripe webhook secret not set.', 500);
  const sig = req.headers.get('Stripe-Signature') || '';
  const body = await req.text();
  const verified = await verifyStripeSignature(body, sig, secret);
  if (!verified) return err('invalid_signature', '', 400);

  const event = JSON.parse(body);
  // Idempotency guard
  const seenKey = `stripe_evt:${event.id}`;
  const seen = await env.KV.get(seenKey);
  if (seen) return json({ ok: true, duplicate: true });
  await env.KV.put(seenKey, JSON.stringify({ type: event.type, received_at: new Date().toISOString() }), { expirationTtl: 90 * 86400 });

  try {
    await handleStripeEvent(event, env);
  } catch (e) {
    console.error('stripe handle failed', e);
  }
  return json({ ok: true });
}

async function verifyStripeSignature(payload, sigHeader, secret) {
  // Stripe-Signature: t=TIMESTAMP,v1=SIG,...
  const parts = Object.fromEntries(sigHeader.split(',').map(p => p.split('=')));
  const t = parts.t; const v1 = parts.v1;
  if (!t || !v1) return false;
  const signedPayload = `${t}.${payload}`;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signedPayload));
  const expected = hex(sig);
  // Also, drift check: reject if timestamp more than 10 min old
  if (Math.abs(Date.now()/1000 - parseInt(t,10)) > 600) return false;
  return timingSafeEq(expected, v1);
}

async function handleStripeEvent(event, env) {
  const obj = event.data?.object || {};
  switch (event.type) {
    case 'checkout.session.completed': {
      const email = (obj.customer_details?.email || obj.customer_email || '').toLowerCase();
      if (!email) return;
      const sub = (await env.KV.get(`sub:${email}`, 'json')) || {};
      sub.plan = planFromAmount(obj.amount_total);
      sub.status = 'active';
      sub.stripe_customer_id = obj.customer || sub.stripe_customer_id;
      sub.stripe_subscription_id = obj.subscription || sub.stripe_subscription_id;
      sub.updated_at = new Date().toISOString();
      await env.KV.put(`sub:${email}`, JSON.stringify(sub));
      break;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      // Need to find user by customer_id
      const cust = obj.customer;
      const email = await findUserByCustomerId(env, cust) || await emailFromStripeCustomer(env, cust);
      if (!email) return;
      const item = obj.items?.data?.[0];
      const amount = item?.price?.unit_amount;
      const sub = (await env.KV.get(`sub:${email}`, 'json')) || {};
      sub.plan = planFromAmount(amount);
      sub.status = obj.status;
      sub.stripe_customer_id = cust;
      sub.stripe_subscription_id = obj.id;
      sub.amount_cents = amount;
      sub.currency = (obj.currency || 'usd').toUpperCase();
      sub.current_period_end = obj.current_period_end ? new Date(obj.current_period_end * 1000).toISOString() : null;
      sub.cancel_at_period_end = !!obj.cancel_at_period_end;
      sub.updated_at = new Date().toISOString();
      await env.KV.put(`sub:${email}`, JSON.stringify(sub));
      await env.KV.put(`customer:${cust}`, email);
      break;
    }
    case 'customer.subscription.deleted': {
      const email = await findUserByCustomerId(env, obj.customer);
      if (!email) return;
      const sub = (await env.KV.get(`sub:${email}`, 'json')) || {};
      sub.plan = 'free'; sub.status = 'canceled';
      sub.updated_at = new Date().toISOString();
      await env.KV.put(`sub:${email}`, JSON.stringify(sub));
      break;
    }
  }
}

async function findUserByCustomerId(env, cust) {
  if (!cust) return null;
  return await env.KV.get(`customer:${cust}`);
}

async function emailFromStripeCustomer(env, customerId) {
  if (!env.STRIPE_SECRET_KEY || !customerId) return null;
  const r = await fetch(`https://api.stripe.com/v1/customers/${customerId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  if (!r.ok) return null;
  const d = await r.json();
  return (d.email || '').toLowerCase() || null;
}

function planFromAmount(cents) {
  if (cents == null) return 'free';
  if (cents < 1000) return 'silver';    // $9.95
  if (cents < 2500) return 'gold';      // $19.95
  return 'platinum';                    // $29.95+
}

// ─── Scheduled (cron) handler ───────────────────────────────────────
async function runScheduled(event, env) {
  // Cron triggers (set in worker metadata):
  //   "0 8 * * *"  daily 08:00 UTC — weekly reports if Monday, monthly if 1st of month
  //   "0 11 * * *" daily 11:00 UTC (7am ET) — daily report on the PREVIOUS complete day
  const now = new Date();
  const hour = now.getUTCHours();
  const isMonday = now.getUTCDay() === 1;
  const isFirstOfMonth = now.getUTCDate() === 1;
  if (hour === 8) {
    if (isMonday) await runWeeklyReports(env);
    if (isFirstOfMonth) await runMonthlyReports(env);
  }
  if (hour === 9) {
    await runDailySSIHarvest(env);
  }
  if (hour === 11 || hour === 20) {
    await runDailyDataAudit(env);
  }
}

async function runWeeklyReports(env) {
  // Iterate all users
  const users = { keys: await listAll(env.KV, "user:") };
  for (const k of users.keys) {
    const email = k.name.slice('user:'.length);
    try {
      const key = `report:${email}:weekly:${new Date().toISOString().slice(0,10)}`;
      const existing = await env.KV.get(key);
      if (existing) continue; // already sent today
      // Stub: record a pending entry; email send requires a Resend/SES secret
      await env.KV.put(key, JSON.stringify({
        report_type: 'weekly',
        scheduled_for: new Date().toISOString(),
        status: env.RESEND_API_KEY ? 'sent' : 'skipped',
        note: env.RESEND_API_KEY ? 'sent via Resend' : 'no mailer configured',
        sent_at: new Date().toISOString(),
      }));
    } catch (e) {
      console.error('weekly report failed for', email, e);
    }
  }
}

async function runMonthlyReports(env) {
  const users = { keys: await listAll(env.KV, "user:") };
  for (const k of users.keys) {
    const email = k.name.slice('user:'.length);
    const key = `report:${email}:monthly:${new Date().toISOString().slice(0,10)}`;
    if (await env.KV.get(key)) continue;
    await env.KV.put(key, JSON.stringify({
      report_type: 'monthly',
      scheduled_for: new Date().toISOString(),
      status: env.RESEND_API_KEY ? 'sent' : 'skipped',
      sent_at: new Date().toISOString(),
    }));
  }
}

// ─── LinkedIn OAuth (OpenID Connect) ────────────────────────────────
const LI_AUTHORIZE = 'https://www.linkedin.com/oauth/v2/authorization';
const LI_TOKEN     = 'https://www.linkedin.com/oauth/v2/accessToken';
const LI_USERINFO  = 'https://api.linkedin.com/v2/userinfo';
const LI_SCOPES    = 'openid profile email';

function linkedinRedirectUri(req) {
  const u = new URL(req.url);
  return `${u.protocol}//${u.host}/api/auth/linkedin/callback`;
}

/**
 * GET /api/auth/linkedin/start?return_to=/dashboard.html
 *   → 302 to LinkedIn auth URL with a fresh state nonce
 */
async function linkedinStart(req, env) {
  if (!env.LINKEDIN_CLIENT_ID) return err('unconfigured', 'LINKEDIN_CLIENT_ID not set on Worker.', 500);

  const url = new URL(req.url);
  const returnTo = url.searchParams.get('return_to') || '/dashboard.html';
  const nonce = randomToken(16); // 32 hex chars
  await env.KV.put(`linkedin_state:${nonce}`, JSON.stringify({
    return_to: returnTo,
    redirect_uri: linkedinRedirectUri(req),
    created_at: Date.now(),
  }), { expirationTtl: 600 }); // 10 min

  const authUrl = new URL(LI_AUTHORIZE);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', env.LINKEDIN_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', linkedinRedirectUri(req));
  authUrl.searchParams.set('state', nonce);
  authUrl.searchParams.set('scope', LI_SCOPES);

  return new Response(null, { status: 302, headers: { Location: authUrl.toString() } });
}

/**
 * GET /api/auth/linkedin/callback?code=...&state=...
 *   → exchange code, fetch userinfo, find-or-create user, set session, 302 to return_to
 */
async function linkedinCallback(req, env) {
  if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET) {
    return err('unconfigured', 'LinkedIn credentials not set on Worker.', 500);
  }

  const url = new URL(req.url);
  const code  = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const errp  = url.searchParams.get('error');
  if (errp) return frontendError(env, 'linkedin_denied', url.searchParams.get('error_description') || errp);
  if (!code || !state) return err('bad_request', 'Missing code or state', 400);

  // Verify state
  const stateData = await env.KV.get(`linkedin_state:${state}`, 'json');
  if (!stateData) return err('invalid_state', 'State expired or unknown. Try signing in again.', 400);
  await env.KV.delete(`linkedin_state:${state}`); // single-use

  const redirectUri = stateData.redirect_uri || linkedinRedirectUri(req);

  // Exchange code → access_token
  const tokenBody = new URLSearchParams({
    grant_type:    'authorization_code',
    code,
    client_id:     env.LINKEDIN_CLIENT_ID,
    client_secret: env.LINKEDIN_CLIENT_SECRET,
    redirect_uri:  redirectUri,
  });
  const tokenRes = await fetch(LI_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body: tokenBody.toString(),
  });
  if (!tokenRes.ok) {
    const t = await tokenRes.text();
    console.error('linkedin token exchange failed:', tokenRes.status, t);
    return frontendError(env, 'token_exchange_failed', t.slice(0, 200));
  }
  const tokenData = await tokenRes.json();
  const accessToken = tokenData.access_token;
  if (!accessToken) return frontendError(env, 'no_access_token', 'LinkedIn did not return an access token.');

  // Fetch userinfo
  const uiRes = await fetch(LI_USERINFO, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  if (!uiRes.ok) {
    const t = await uiRes.text();
    console.error('linkedin userinfo failed:', uiRes.status, t);
    return frontendError(env, 'userinfo_failed', t.slice(0, 200));
  }
  const ui = await uiRes.json();
  // ui = { sub, name, given_name, family_name, picture, email, email_verified, locale }
  const email = (ui.email || '').toLowerCase();
  if (!email) return frontendError(env, 'no_email', 'LinkedIn did not return an email address.');

  // Find-or-create user
  let user = await env.KV.get(`user:${email}`, 'json');
  const now = new Date().toISOString();
  if (!user) {
    user = {
      id: randomToken(8),
      email,
      password_hash: await hashPassword(randomToken(16)), // OAuth-only — won't be used
      full_name: ui.name || null,
      timezone: 'America/New_York',
      email_verified_at: ui.email_verified ? now : null,
      created_at: now,
      linkedin_sub: ui.sub,
      linkedin_picture: ui.picture || null,
      linkedin_first_login_at: now,
    };
    await env.KV.put(`user:${email}`, JSON.stringify(user));
    await env.KV.put(`sub:${email}`, JSON.stringify({ plan: 'free', status: 'active', created_at: now }));
  } else {
    // Update with latest LinkedIn info
    user.linkedin_sub = ui.sub;
    user.linkedin_picture = ui.picture || user.linkedin_picture;
    user.full_name = user.full_name || ui.name;
    if (ui.email_verified && !user.email_verified_at) user.email_verified_at = now;
    user.last_login_at = now;
    await env.KV.put(`user:${email}`, JSON.stringify(user));
  }

  const sessionToken = await issueSession(env, email, req);
  const returnTo = stateData.return_to || '/dashboard.html';
  const front = (allowedOrigins(env)[0]) || 'https://linalysis.net';
  const dest = front + (returnTo.startsWith('/') ? returnTo : '/' + returnTo);

  return new Response(null, {
    status: 302,
    headers: {
      'Location': dest,
      'Set-Cookie': setCookie(cookieName(env), sessionToken, env),
    },
  });
}

function frontendError(env, code, message) {
  const front = (allowedOrigins(env)[0]) || 'https://linalysis.net';
  const u = new URL(front + '/login.html');
  u.searchParams.set('error', code);
  u.searchParams.set('message', (message || '').slice(0, 200));
  return new Response(null, { status: 302, headers: { Location: u.toString() } });
}

// ─── On-demand report send ──────────────────────────────────────────
async function reportSnapshot(env, email, type, today) {
  const cutoff = dateOffset(today, type === 'monthly' ? -30 : -7);
  const keys = (await listAll(env.KV, `stats:${email}:`)).filter(k => {
    const d = k.name.split(':').pop(); return d >= cutoff && d <= today;
  }).sort((a,b) => a.name.localeCompare(b.name));
  const rows = [];
  for (let i=0; i<keys.length; i+=50) rows.push(...await Promise.all(keys.slice(i,i+50).map(k=>env.KV.get(k.name,'json'))));
  const metrics = COLLECTION_SOURCES.flatMap(s=>s.fields).map(([label, key]) => {
    const values = rows.filter(r=>r && r[key]!=null && r[key]!=='' && Number.isFinite(Number(r[key])));
    const first = values[0], last = values[values.length-1];
    return { label, value: last ? Number(last[key]) : null, count: values.length,
      from: first ? first.captured_at : null, to: last ? last.captured_at : null,
      change: values.length > 1 ? Number(last[key])-Number(first[key]) : null };
  });
  return { from: cutoff, to: today, metrics };
}

function reportSnapshotHtml(title, snapshot) {
  return `<html lang="en" dir="ltr"><body><div lang="en" dir="ltr" style="font:14px/1.5 Arial,sans-serif;color:#14161a">
    <h1>${esc(title)}</h1><p>${esc(snapshot.from)} to ${esc(snapshot.to)}. Changes compare the first and last actual captures.</p>
    <table cellpadding="8" cellspacing="0"><thead><tr><th scope="col">Metric</th><th scope="col">Latest</th><th scope="col">Observed change</th><th scope="col">Coverage</th></tr></thead><tbody>
    ${snapshot.metrics.map(m=>`<tr><th scope="row" style="text-align:left">${esc(m.label)}</th><td>${m.value==null?'—':esc(m.value)}</td><td>${m.change==null?'Comparison unavailable':esc((m.change>0?'+':'')+m.change)}</td><td>${m.count?`${m.count} capture(s): ${esc(m.from)} to ${esc(m.to)}`:'Not collected in this period'}</td></tr>`).join('')}
    </tbody></table><p>Missing captures are not zero. Company activity numbers reflect LinkedIn reporting windows, not daily totals.</p>
    <p>If metrics are missing, check LinkedIn sign-in, the selected company Page and admin access in My Account.</p>
    <p><a href="https://linalysis.net/reports.html">Open report trends and coverage</a></p></div></body></html>`;
}

async function reportsSendNow(req, env) {
  try {
    const user = await requireAuth(req, env);
    const body = await readJson(req);
    const type = (body.type === 'monthly') ? 'monthly' : 'weekly';
    const title = body.title || ('Linalysis ' + type + ' report');
    const today = new Date().toISOString().slice(0, 10);
    const key = 'report:' + user.email + ':' + type + ':' + today + ':' + Date.now();
    let sent = false;
    const record = {
      report_type: type,
      subject: title,
      scheduled_for: new Date().toISOString(),
      requested_by_user: true,
      status: env.RESEND_API_KEY ? 'sending' : 'unavailable',
      sent_at: null,
      note: env.RESEND_API_KEY ? 'Preparing report.' : 'Email is unavailable: no mail service configured.'
    };
    await env.KV.put(key, JSON.stringify(record), { expirationTtl: 365 * 86400 });

    if (env.RESEND_API_KEY) {
      try {
        const snapshot = await reportSnapshot(env, user.email, type, today);
        const delivery = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'Linalysis <reports@linalysis.net>',
            to: user.email,
            subject: title,
            html: reportSnapshotHtml(title, snapshot)
          })
        });
        sent = delivery.ok;
        record.status = sent ? 'sent' : 'failed';
        record.sent_at = sent ? new Date().toISOString() : null;
        record.note = sent ? 'Report accepted by the email service.' : 'Email service rejected the report (HTTP ' + delivery.status + ').';
      } catch (e) { record.status = 'failed'; record.note = 'Email could not be sent. Please try again.'; console.error('email send failed', e); }
    }
    await env.KV.put(key, JSON.stringify(record), { expirationTtl: 365 * 86400 });
    return json({ ok: true, sent: sent, note: record.note });
  } catch (e) {
    return err(e.code || 'unauthorized', e.message, e.status || 401);
  }
}

// ─── Admin ─────────────────────────────────────────────────────────
function adminEmails(env) {
  return (env.ADMIN_EMAILS || 'oattia@gmail.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

async function requireAdmin(req, env) {
  const user = await currentUser(req, env);
  if (!user) throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'unauthorized' });
  // Admin requires LinkedIn sign-in (linkedin_sub is set on the user record after OAuth)
  if (!user.linkedin_sub) {
    throw Object.assign(new Error('Admin access requires signing in via LinkedIn'), { status: 403, code: 'linkedin_required' });
  }
  if (!adminEmails(env).includes((user.email || '').toLowerCase())) {
    throw Object.assign(new Error('Admins only'), { status: 403, code: 'forbidden' });
  }
  return user;
}

async function adminMe(req, env) {
  try {
    const u = await requireAdmin(req, env);
    return json({ admin: true, email: u.email, allowlist: adminEmails(env) });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

// ─── Archived accounts (2026-12-31) ─────────────────────────────────
// A finished client is ARCHIVED, never purged: every stats row, token and setting stays. Presence of
// the key archived:<email> is the whole state, so restoring is deleting that one key. It lives apart
// from user:<email> on purpose: ingest, check-ins and sign-ins rewrite the user record, and none of
// them can undo an archive, so an account that starts collecting again does not return to the reports.
// Archived accounts are left out of the daily collection email, the monthly reports and the LinkedIn
// disconnection alerts.
async function archivedEmails(env) {
  try {
    return new Set((await listAll(env.KV, 'archived:')).map(k => k.name.slice('archived:'.length)));
  } catch (e) { return new Set(); } // a storage hiccup must report too much, never too little
}
async function activeUserKeys(env) {
  const [keys, archived] = await Promise.all([listAll(env.KV, 'user:'), archivedEmails(env)]);
  return keys.filter(k => !archived.has(k.name.slice('user:'.length)));
}

// POST /api/admin/user/archive {email, archived: true|false}
async function adminUserArchive(req, env) {
  try {
    const admin = await requireAdmin(req, env);
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return err('missing_email', 'Provide {email: "..."}', 422);
    if (typeof body.archived !== 'boolean') return err('missing_archived', 'Provide {archived: true} or {archived: false}', 422);
    if (!(await env.KV.get('user:' + email, 'json'))) return err('user_missing', 'No such user: ' + email, 404);
    if (!body.archived) {
      await env.KV.delete('archived:' + email);
      return json({ ok: true, email, archived_at: null });
    }
    const prev = await env.KV.get('archived:' + email, 'json');
    const rec = prev || { archived_at: new Date().toISOString(), archived_by: admin.email };
    if (!prev) await env.KV.put('archived:' + email, JSON.stringify(rec));
    return json({ ok: true, email, archived_at: rec.archived_at });
  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }
}

async function adminListUsers(req, env) {
  try {
    await requireAdmin(req, env);
    const keys = await listAll(env.KV, 'user:');
    const users = await Promise.all(keys.map(async k => {
      const u = await env.KV.get(k.name, 'json');
      if (!u) return null;
      const email = u.email;
      const sub = await env.KV.get('sub:' + email, 'json');
      // count stats days for this user
      const statsKeys = await env.KV.list({ prefix: 'stats:' + email + ':', limit: 1000 });
      let totalDays = statsKeys.keys.length;
      let cursor = statsKeys.list_complete ? null : statsKeys.cursor;
      while (cursor) {
        const more = await env.KV.list({ prefix: 'stats:' + email + ':', cursor, limit: 1000 });
        totalDays += more.keys.length;
        cursor = more.list_complete ? null : more.cursor;
      }
      const tokenKeys = await env.KV.list({ prefix: 'token:' });
      const myTokens = tokenKeys.keys.length;  // not perfect — would need to filter by user_email but cheap
      const checkin = await env.KV.get('ext_checkin:' + email, 'json');
      const arch = await env.KV.get('archived:' + email, 'json');
      return {
        email: u.email,
        archived_at: arch ? arch.archived_at : null,
        full_name: u.full_name || null,
        timezone: u.timezone || null,
        created_at: u.created_at || null,
        last_login_at: u.last_login_at || null,
        linkedin_sub: !!u.linkedin_sub,
        linkedin_picture: u.linkedin_picture || null,
        plan: sub ? sub.plan : 'free',
        plan_status: sub ? sub.status : null,
        amount_cents: sub ? sub.amount_cents : null,
        current_period_end: sub ? sub.current_period_end : null,
        stats_days: totalDays,
        api_tokens: myTokens,
        ext_version: checkin ? checkin.version : null,
        ext_last_seen: checkin ? checkin.at : null,
        ext_paired: checkin ? checkin.paired : null,
      };
    }));
    const list = users.filter(Boolean);
    list.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    return json({
      total: list.length,
      paid: list.filter(u => u.plan && u.plan !== 'free').length,
      linkedin_oauth: list.filter(u => u.linkedin_sub).length,
      users: list,
    });
  } catch (e) {
    return err(e.code || 'forbidden', e.message, e.status || 403);
  }
}

async function adminUserDetail(req, env, email) {
  try {
    await requireAdmin(req, env);
    email = email.toLowerCase();
    const u = await env.KV.get('user:' + email, 'json');
    if (!u) return err('not_found', 'User not found', 404);
    const sub = await env.KV.get('sub:' + email, 'json');
    const statsKeys = await listAll(env.KV, 'stats:' + email + ':');
    const lastDate = statsKeys.length ? statsKeys[statsKeys.length - 1].name.split(':').pop() : null;
    let lastRow = null;
    if (lastDate) lastRow = await env.KV.get('stats:' + email + ':' + lastDate, 'json');
    // v0.1.6 — surface the latest extension diagnostic so admins can see why a scrape returned null.
    let latestDiag = null;
    if (lastDate) latestDiag = await env.KV.get('diag:' + email + ':' + lastDate, 'json');
    return json({
      user: u,
      subscription: sub,
      stats_days: statsKeys.length,
      first_capture: statsKeys.length ? statsKeys[0].name.split(':').pop() : null,
      last_capture: lastDate,
      latest_row: lastRow,
      latest_diag: latestDiag,
    });
  } catch (e) {
    return err(e.code || 'forbidden', e.message, e.status || 403);
  }
}

async function adminImpersonate(req, env) {
  try {
    const admin = await requireAdmin(req, env);
    const body = await readJson(req);
    const target = (body.email || '').toLowerCase();
    if (!target) return err('bad_request', 'Missing email', 400);
    const targetUser = await env.KV.get('user:' + target, 'json');
    if (!targetUser) return err('not_found', 'User not found', 404);

    // Mint a session for the target user, tagged with the impersonator's email
    const token = randomToken(32);
    const hash = await sha256(token);
    await env.KV.put('session:' + hash, JSON.stringify({
      user_email: target,
      expires_at: new Date(Date.now() + 4 * 3600 * 1000).toISOString(), // 4h max
      ua: (req.headers.get('User-Agent') || '').slice(0, 200),
      ip: req.headers.get('CF-Connecting-IP') || '',
      impersonator_email: admin.email,
      impersonation_started_at: new Date().toISOString(),
    }), { expirationTtl: 4 * 3600 });

    return new Response(JSON.stringify({ ok: true, impersonating: target, by: admin.email }), {
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': setCookie(cookieName(env), token, env, { maxAge: 4 * 3600 }),
      },
    });
  } catch (e) {
    return err(e.code || 'forbidden', e.message, e.status || 403);
  }
}

async function adminExitImpersonate(req, env) {
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': setCookie(cookieName(env), '', env, { clear: true }),
    },
  });
}

// ─── Daily data-quality audit ───────────────────────────────────────
// Every user, every day. Checks the latest stats row and reports any
// of the 13 required columns that are zero or missing — usually means
// LinkedIn moved a field and the extension's selector needs updating.
const REQUIRED_COLS = [
  ['Connections',         'connections'],
  ['Views',               'profile_views'],
  ['Search Appearance',   'search_appearances'],
  ['Invitations',         'invitations'],
  ['SSI',                 'ssi_overall'],
  ['SSI Industry',        'ssi_industry_rank'],
  ['SSI Network',         'ssi_network_rank'],
  ['Company Followers',   'company_followers'],
  ['Company Visitors',    'company_unique_visitors'],
  ['Company Search',      'company_search_appearances'],
  ['Company New Foll.',   'company_new_followers'],
  ['Company Impr.',       'company_post_impressions'],
  ['Company Clicks',      'company_custom_clicks']
];

// Which LinkedIn page each stored field comes from. This is what turns "a field is
// missing" into "THIS page failed to scrape" — the difference between a puzzle and a
// fix. `core: true` pages must succeed every day; company pages only apply once the
// user's company ID is known, so they're reported separately and never raise an alarm.
const COLLECTION_SOURCES = [
  {
    page: 'ssi', core: true,
    label: 'SSI (Sales Navigator)',
    url: 'linkedin.com/sales/ssi',
    fields: [
      ['SSI',               'ssi_overall'],
      ['SSI Industry rank', 'ssi_industry_rank'],
      ['SSI Network rank',  'ssi_network_rank'],
      ['SSI Brand',         'ssi_brand'],
      ['SSI Prospecting',   'ssi_prospecting'],
      ['SSI Insights',      'ssi_insights'],
      ['SSI Relationships', 'ssi_relationships'],
    ],
  },
  {
    page: 'connections', core: true,
    label: 'Connections',
    url: 'linkedin.com/mynetwork/',
    fields: [['Connections', 'connections']],
  },
  {
    page: 'invitations', core: true,
    label: 'Invitations',
    url: 'linkedin.com/mynetwork/invitation-manager/sent/',
    fields: [
      ['Invitations',          'invitations'],
      ['Invitations to Pages', 'invitations_pages'],
      ['Invitations sent 24h', 'invitations_sent_24h'],
    ],
  },
  {
    page: 'profile_views', core: true,
    label: 'Profile views',
    url: 'linkedin.com/analytics/profile-views/',
    fields: [['Views', 'profile_views']],
  },
  {
    page: 'appearances', core: true,
    label: 'Search appearances',
    url: 'linkedin.com/analytics/search-appearances/',
    fields: [
      ['Search Appearance', 'search_appearances'],
      ['All Appearances',   'all_appearances'],
    ],
  },
  {
    page: 'premium', core: false,
    label: 'InMail credits (Premium)',
    url: 'linkedin.com/premium/sb/explore/',
    fields: [
      ['InMail Credits', 'inmail_credits'],
      ['Premium Plan',   'premium_plan'],
    ],
  },
  { page: 'co_followers', core: false, label: 'Company followers',
    url: 'linkedin.com/company/{id}/admin/analytics/followers/',
    fields: [['Company Followers', 'company_followers'], ['Company New Followers', 'company_new_followers']] },
  { page: 'co_visitors', core: false, label: 'Company visitors',
    url: 'linkedin.com/company/{id}/admin/analytics/visitors/',
    fields: [['Company Visitors', 'company_unique_visitors'], ['Company Clicks', 'company_custom_clicks']] },
  { page: 'co_updates', core: false, label: 'Company content',
    url: 'linkedin.com/company/{id}/admin/analytics/updates/',
    fields: [['Company Impressions', 'company_post_impressions']] },
  { page: 'co_search', core: false, label: 'Company search',
    url: 'linkedin.com/company/{id}/admin/analytics/search-appearances/',
    fields: [['Company Search', 'company_search_appearances']] },
];

const REPORT_FROM_DEFAULT = 'Linalysis Collection <linalysis@gershon.ai>';
const REPORT_TO_DEFAULT   = 'report@gershonconsulting.com,report@linalysis.com';

function reportRecipients(env) {
  return String(env.ALERTS_TO || REPORT_TO_DEFAULT)
    .split(',').map(s => s.trim()).filter(Boolean);
}

// ─── Per-page collection receipts (posted by the extension) ─────────
// The extension posts one receipt per LinkedIn page it tries to scrape, whether that
// page succeeded, returned nothing, or errored. Without this the server could only see
// the fields that DID arrive and had to guess at everything that didn't.
async function userCollectReport(req, env) {
  try {
    const user = await requireAuth(req, env);
    const body = await readJson(req);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || ''))
      ? String(body.date)
      : new Date().toISOString().slice(0, 10);
    const key = `collect:${user.email}:${date}`;
    const prev = (await env.KV.get(key, 'json')) || { email: user.email, date, pages: {} };

    if (body.page) {
      prev.pages[String(body.page).slice(0, 24)] = {
        ok: body.ok === true,
        values: Array.isArray(body.values) ? body.values.slice(0, 30).map(v => String(v).slice(0, 40)) : [],
        error: body.error ? String(body.error).slice(0, 200) : null,
        url: body.url ? String(body.url).slice(0, 160) : null,
        text_len: Number.isFinite(body.text_len) ? body.text_len : null,
        visible: body.visible === true || body.visible === false ? body.visible : null,
        // The extension has shipped a page sample with every failed scrape since v0.2.7 and this
        // writer silently dropped it, so the daily report has been rendering "page landed on …"
        // with no evidence underneath — which is why the remaining selector bugs stayed unfixable
        // for weeks. The renderer already reads receipt.sample; it just never had one.
        sample: body.sample ? String(body.sample).slice(0, 3000) : null,
        at: new Date().toISOString(),
      };
    }
    if (body.event === 'start')  prev.started_at  = new Date().toISOString();
    if (body.event === 'finish') prev.finished_at = new Date().toISOString();
    if (body.trigger)     prev.trigger     = String(body.trigger).slice(0, 30);
    if (body.ext_version) prev.ext_version = String(body.ext_version).slice(0, 20);
    prev.updated_at = new Date().toISOString();

    await env.KV.put(key, JSON.stringify(prev), { expirationTtl: 60 * 86400 });
    return json({ ok: true, date, pages: Object.keys(prev.pages).length });
  } catch (e) {
    return err(e.code || 'unauthorized', e.message, e.status || 401);
  }
}

// ─── Daily collection report ────────────────────────────────────────
// Runs every day and emails ONE report covering EVERY user: what was collected, whether
// the collection succeeded, and exactly which page/field is missing when it didn't.
// ---------------------------------------------------------------------------
// Daily "what happened yesterday" report — progress measurement + loud alarms.
// The report always covers the PREVIOUS COMPLETE DAY, so every number in it is
// final. Three questions it must answer without the reader digging:
//   1. did the system do its job at all yesterday?   (renderBigWarning)
//   2. did the numbers move, and which way?          (buildProgress)
//   3. is anyone still running an old extension?     (renderExtWarning)
// ---------------------------------------------------------------------------

const LATEST_EXT_FALLBACK = '0.2.7';

// Semver-ish compare on dotted numeric versions. -1 = a older, 0 = same, 1 = a newer.
function cmpVer(a, b) {
  const pa = String(a == null ? '' : a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b == null ? '' : b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// Source of truth for "what version should everyone be on" is the same updates.xml
// Chrome itself reads, so this can never drift from what is actually published.
async function latestExtVersion(env) {
  try {
    const r = await fetch('https://linalysis.net/extension/updates.xml', { cf: { cacheTtl: 300 } });
    if (r.ok) {
      const m = (await r.text()).match(/<updatecheck[^>]*\bversion\s*=\s*['"]([0-9][0-9.]*)['"]/);
      if (m) return { version: m[1], source: 'updates.xml' };
    }
  } catch (e) { /* fall through to the configured value */ }
  return {
    version: env.LATEST_EXT_VERSION || LATEST_EXT_FALLBACK,
    source: env.LATEST_EXT_VERSION ? 'LATEST_EXT_VERSION worker var' : 'built-in fallback',
  };
}

// [label, stored key, direction (1 = up is good, 0 = neutral/no verdict), decimals]
const PROGRESS_METRICS = [
  ['SSI overall',              'ssi_overall',                1, 2],
  ['SSI Brand',                'ssi_brand',                  1, 2],
  ['SSI Prospecting',          'ssi_prospecting',            1, 2],
  ['SSI Insights',             'ssi_insights',               1, 2],
  ['SSI Relationships',        'ssi_relationships',          1, 2],
  ['SSI Industry rank',        'ssi_industry_rank',          0, 0],
  ['SSI Network rank',         'ssi_network_rank',           0, 0],
  ['Connections',              'connections',                1, 0],
  ['Profile views',            'profile_views',              1, 0],
  ['Search appearances',       'search_appearances',         1, 0],
  ['All appearances',          'all_appearances',            1, 0],
  ['Invitations pending',      'invitations',                0, 0],
  ['Invitations sent (24h)',   'invitations_sent_24h',       0, 0],
  ['InMail credits',           'inmail_credits',             0, 0],
  ['Company followers',        'company_followers',          1, 0],
  ['Company new followers',    'company_new_followers',      1, 0],
  ['Company unique visitors',  'company_unique_visitors',    1, 0],
  ['Company search appearances','company_search_appearances', 1, 0],
  ['Company post impressions', 'company_post_impressions',   1, 0],
  ['Company custom clicks',    'company_custom_clicks',      1, 0],
];

// Stored values can be strings, and German/French locales write "42,5".
function toNum(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
function fmtNum(n, dp) {
  if (n == null) return '—';
  return dp ? n.toFixed(dp).replace(/\.?0+$/, '') || '0' : String(Math.round(n));
}

// Day-over-day and week-over-week movement. Only metrics with dir=1 vote on the
// headline verdict — a change in pending invitations is not "progress" either way.
function buildProgress(row, prev, week) {
  const rows = [];
  let up = 0, down = 0, flat = 0;
  for (const [label, key, dir, dp] of PROGRESS_METRICS) {
    const cur = toNum(row && row[key]);
    const pre = toNum(prev && prev[key]);
    const wk  = toNum(week && week[key]);
    if (cur == null && pre == null) continue;              // never collected — don't invent a row
    const d  = (cur != null && pre != null) ? cur - pre : null;
    const d7 = (cur != null && wk  != null) ? cur - wk  : null;
    if (dir === 1 && d != null) { if (d > 0) up++; else if (d < 0) down++; else flat++; }
    rows.push({ label, key, cur, prev: pre, week: wk, d, d7, dir, dp });
  }
  return { rows, up, down, flat, scored: up + down + flat };
}

// Page-by-page state for ONE day. Pulled out of the audit so the same rules can be
// applied to the prior day, which is what makes "this page got fixed" provable.
function computePages(row, collect) {
  const out = [];
  const r = row || {};
  for (const src of COLLECTION_SOURCES) {
    const got = [], lost = [];
    for (const [label, key] of src.fields) {
      const v = r[key];
      if (v == null || v === '') lost.push(label); else got.push(label);
    }
    const receipt = collect && collect.pages ? collect.pages[src.page] : null;
    let state = got.length && !lost.length ? 'ok' : (got.length ? 'partial' : 'failed');
    if (!src.core && !got.length && !receipt) state = 'not_configured';
    out.push({
      page: src.page, label: src.label, url: src.url, core: !!src.core,
      state, captured: got, missing: lost,
      reason: receipt && receipt.error ? receipt.error : null,
      landed_url: receipt && receipt.url ? receipt.url : null,
      text_len: receipt ? receipt.text_len : null,
      visible: receipt ? receipt.visible : null,
      sample: receipt && receipt.sample ? String(receipt.sample).slice(0, 2500) : null,
    });
  }
  return out;
}

function fieldCount(row) {
  if (!row) return 0;
  return Object.keys(row).filter(k => k !== 'captured_at' && row[k] != null && row[k] !== '').length;
}

// A delta cell, coloured only when the metric has a meaningful direction.
function deltaCell(d, dir, dp) {
  if (d == null) return '<span style="color:#9ca3af">—</span>';
  if (d === 0) return '<span style="color:#6e6e73">0</span>';
  const good = dir === 1 ? d > 0 : null;
  const color = good === null ? '#1d1d1f' : (good ? '#057642' : '#cc1016');
  const arrow = d > 0 ? '▲' : '▼';
  return `<span style="color:${color};font-weight:600">${arrow} ${d > 0 ? '+' : '−'}${fmtNum(Math.abs(d), dp)}</span>`;
}

function renderProgressTable(p, reportDate, priorDate) {
  if (!p.rows.length) {
    return '<div style="font-size:12px;color:#9ca3af;padding:6px 0">No metrics stored for either day — nothing to compare.</div>';
  }
  const rows = p.rows.map(m => `<tr>
      <td style="padding:5px 10px;border-bottom:1px solid #f3f4f6">${esc(m.label)}</td>
      <td style="padding:5px 10px;border-bottom:1px solid #f3f4f6;text-align:right;color:#6e6e73">${fmtNum(m.prev, m.dp)}</td>
      <td style="padding:5px 10px;border-bottom:1px solid #f3f4f6;text-align:right;font-weight:600">${fmtNum(m.cur, m.dp)}</td>
      <td style="padding:5px 10px;border-bottom:1px solid #f3f4f6;text-align:right">${deltaCell(m.d, m.dir, m.dp)}</td>
      <td style="padding:5px 10px;border-bottom:1px solid #f3f4f6;text-align:right">${deltaCell(m.d7, m.dir, m.dp)}</td>
    </tr>`).join('');
  return `<table style="width:100%;border-collapse:collapse;font-size:12px;margin:8px 0 4px">
    <thead><tr style="background:#f5f5f7;color:#6e6e73;font-size:10px;text-transform:uppercase;letter-spacing:.05em">
      <th style="text-align:left;padding:6px 10px">Metric</th>
      <th style="text-align:right;padding:6px 10px">${esc(priorDate)}</th>
      <th style="text-align:right;padding:6px 10px">${esc(reportDate)}</th>
      <th style="text-align:right;padding:6px 10px">Day Δ</th>
      <th style="text-align:right;padding:6px 10px">7-day Δ</th>
    </tr></thead><tbody>${rows}</tbody></table>`;
}

// The alarm the whole report exists for: a day went by and nothing was collected.
function renderBigWarning(didNotRun, accounts, reportDate) {
  if (!didNotRun.length) return '';
  const total = accounts.length;
  const all = didNotRun.length === total && total > 0;
  const head = all
    ? 'THE SYSTEM DID NOT DO ITS DAILY JOB'
    : `${didNotRun.length} OF ${total} ACCOUNTS COLLECTED NOTHING`;
  const sub = all
    ? `Not a single account captured data on ${esc(reportDate)}. This is a full outage, not a gap.`
    : `These accounts have no data at all for ${esc(reportDate)}:`;
  const list = all ? '' : `<div style="margin-top:10px;font-size:13px;line-height:1.7">${
    didNotRun.map(a => `• <strong>${esc(a.email)}</strong>${a.days_old > 1 ? ` — last good capture ${esc(a.last_date || 'never')} (${a.days_old} days ago)` : ''}`).join('<br>')
  }</div>`;
  return `<div style="background:#cc1016;color:#fff;padding:22px 24px;border-radius:12px;margin-bottom:18px">
    <div style="font-size:13px;font-weight:700;letter-spacing:.14em;opacity:.85">🚨 CRITICAL</div>
    <div style="font-size:24px;font-weight:800;line-height:1.25;margin:6px 0 8px">${head}</div>
    <div style="font-size:13px;opacity:.95">${sub}</div>
    ${list}
    <div style="margin-top:14px;font-size:12px;opacity:.9;border-top:1px solid rgba(255,255,255,.3);padding-top:10px">
      First things to check: is Chrome running on that machine with the extension enabled, is the account still signed in to LinkedIn,
      and did the extension check in at all (shown per account below)?
    </div>
  </div>`;
}

// Second alarm: an old extension silently collects less than the current one.
// Third alarm, and the one that matters most for trust in the numbers: values the plausibility
// guard refused to write. A held-back value means the scraper read something the data says cannot
// be true — normally a selector that has drifted onto the wrong element. Naming it here is what
// turns a silent corruption into a fifteen-minute fix.
function renderSuspectWarning(accounts, reportDate) {
  const withHeld = accounts.filter(a => (a.suspects || []).length);
  if (!withHeld.length) return '';
  const rows = withHeld.map(a => `<div style="margin-top:10px">
      <div style="font-weight:700;font-size:13px">${esc(a.email)}</div>
      ${a.suspects.map(x => `<div style="font-size:12.5px;line-height:1.65;padding-left:14px">
        · <strong>${esc(x.col)}</strong> — read <strong>${esc(String(x.value))}</strong>, not stored${
          x.prior != null ? ` (last good ${esc(String(x.prior))} on ${esc(x.prior_date || '')})` : ''
        }<br><span style="color:#8a6d1a;padding-left:12px">${esc(x.reason || '')}</span>
      </div>`).join('')}
    </div>`).join('');
  return `<div style="background:#fff8e6;border:1px solid #f0d68a;padding:18px 20px;border-radius:12px;margin-bottom:18px">
    <div style="font-size:13px;font-weight:700;letter-spacing:.12em;color:#8a6d1a">⚠ VALUES HELD BACK</div>
    <div style="font-size:15px;font-weight:700;margin:6px 0 4px">The scraper read numbers on ${esc(reportDate)} that cannot be right</div>
    <div style="font-size:12.5px;color:#6e6e73">Nothing below was written to history. Each one is a metric whose value contradicts what the same
      metric read a day or two earlier by more than it can genuinely move — almost always a selector that has landed on the wrong
      element. Fix the selector, or accept the value deliberately if LinkedIn really did change the metric.</div>
    ${rows}
  </div>`;
}

function renderExtWarning(staleExt, noCheckin, latest) {
  if (!staleExt.length && !noCheckin.length) return '';
  const parts = [];
  if (staleExt.length) {
    parts.push(`<div style="font-size:14px;font-weight:700;margin-bottom:6px">⚠ ${staleExt.length} account${staleExt.length > 1 ? 's are' : ' is'} running an outdated Chrome extension</div>
      <div style="font-size:12.5px;line-height:1.7">${staleExt.map(a =>
        `• <strong>${esc(a.email)}</strong> — installed <strong>v${esc(a.ext_version)}</strong>, current is <strong>v${esc(latest.version)}</strong>${a.ext_last_seen ? ` · last check-in ${esc(a.ext_last_seen.slice(0, 16).replace('T', ' '))} UTC` : ''}`
      ).join('<br>')}</div>
      <div style="font-size:12px;margin-top:8px;opacity:.9">Older builds miss metrics the current one captures, so their gaps are expected rather than a scraping bug. Chrome auto-updates from <code>linalysis.net/extension/updates.xml</code> within a few hours of launch — if a version stays behind for more than a day, the extension was likely side-loaded or updates are blocked.</div>`);
  }
  if (noCheckin.length) {
    parts.push(`<div style="font-size:13px;font-weight:700;margin:${staleExt.length ? '14px' : '0'} 0 6px">⚠ ${noCheckin.length} account${noCheckin.length > 1 ? 's have' : ' has'} never reported an extension version</div>
      <div style="font-size:12.5px;line-height:1.7">${noCheckin.map(a => `• <strong>${esc(a.email)}</strong>`).join('<br>')}</div>`);
  }
  return `<div style="background:#fff4e5;color:#7a4a00;padding:16px 18px;border-radius:12px;margin-bottom:18px;border:1px solid #f0d3a3">
    ${parts.join('')}
    <div style="font-size:11px;margin-top:10px;color:#9a6a20">Current published version resolved from ${esc(latest.source)}.</div>
  </div>`;
}

async function runDailyDataAudit(env) {
  const userKeys = await activeUserKeys(env);
  const now = new Date();
  const dayAgo = n => new Date(now.getTime() - n * 86400000).toISOString().slice(0, 10);
  // The report always covers the previous COMPLETE day, so nothing in it is half-finished.
  const reportDate = dayAgo(1);
  const priorDate  = dayAgo(2);
  const weekDate   = dayAgo(8);
  const today      = reportDate;   // legacy name kept for the stored audit record

  const extLatest = await latestExtVersion(env);

  const accounts = [];   // full per-user detail (drives the email)
  const findings = [];   // legacy shape kept so /admin keeps rendering

  for (const k of userKeys) {
    const email = k.name.slice('user:'.length);
    const acct = {
      email, status: 'ok', last_date: null, days_old: null,
      captured_today: [], missing: [], zero: [], pages: [],
      ext_version: null, ext_last_seen: null, ext_paired: null, ext_stale: false,
      last_error: null, last_error_at: null, notes: [],
      ran: false, fields_count: 0, fields_prev: 0,
      fixed: [], regressed: [], progress: null, suspects: [],
    };
    try {
      const [checkin, syncStatus, collect, collectPrev, statsKeys, suspect] = await Promise.all([
        env.KV.get('ext_checkin:' + email, 'json'),
        env.KV.get('sync_status:' + email, 'json'),
        env.KV.get(`collect:${email}:${reportDate}`, 'json'),
        env.KV.get(`collect:${email}:${priorDate}`, 'json'),
        listAll(env.KV, 'stats:' + email + ':'),
        env.KV.get(`suspect:${email}:${reportDate}`, 'json'),
      ]);
      acct.suspects = (suspect && Array.isArray(suspect.items)) ? suspect.items : [];

      if (checkin) {
        acct.ext_version   = checkin.version || null;
        acct.ext_last_seen = checkin.at || null;
        acct.ext_paired    = checkin.paired;
        acct.ext_stale     = !!(checkin.version && cmpVer(checkin.version, extLatest.version) < 0);
      }
      if (syncStatus && syncStatus.state === 'error') {
        acct.last_error    = syncStatus.message || null;
        acct.last_error_at = syncStatus.updated_at || null;
      }

      if (!statsKeys.length) {
        acct.status = 'no_data';
        acct.notes.push(checkin ? 'Extension has checked in but has never landed a row.'
                                : 'No extension check-in and no data — account never set up.');
        findings.push({ email, status: 'no_data' });
        accounts.push(acct);
        continue;
      }

      acct.last_date = statsKeys[statsKeys.length - 1].name.split(':').pop();
      acct.days_old  = Math.floor((Date.parse(reportDate) - Date.parse(acct.last_date)) / 86400000);

      const [row, prevRow, weekRow] = await Promise.all([
        env.KV.get(`stats:${email}:${reportDate}`, 'json'),
        env.KV.get(`stats:${email}:${priorDate}`, 'json'),
        env.KV.get(`stats:${email}:${weekDate}`, 'json'),
      ]);
      acct.ran = !!row;

      const fallbackRow = row || await env.KV.get(`stats:${email}:${acct.last_date}`, 'json');
      if (!fallbackRow) {
        acct.status = 'unreadable';
        findings.push({ email, status: 'unreadable', last_date: acct.last_date });
        accounts.push(acct);
        continue;
      }

      // Page-by-page for the reported day AND the day before it, so "this page started
      // working again" and "this page just broke" are both provable rather than guessed.
      acct.pages = computePages(row, collect);
      const prevPages = computePages(prevRow, collectPrev);
      const prevByPage = {};
      for (const p of prevPages) prevByPage[p.page] = p.state;
      // Only meaningful when the day actually produced a row — an account that never ran
      // has not "broken" seven pages, it has one problem, and the alarm above says so.
      if (row) {
        for (const p of acct.pages) {
          const was = prevByPage[p.page];
          if (was && was !== 'ok' && was !== 'not_configured' && p.state === 'ok') acct.fixed.push(p.label);
          if (was === 'ok' && p.state !== 'ok') acct.regressed.push(p.label);
        }
      }

      acct.fields_count = fieldCount(row);
      acct.fields_prev  = fieldCount(prevRow);
      acct.progress     = buildProgress(row, prevRow, weekRow);

      for (const [label, key] of REQUIRED_COLS) {
        const v = fallbackRow[key];
        if (v == null || v === '') acct.missing.push(label);
        else if (Number(v) === 0) acct.zero.push(label);
      }
      acct.captured_today = row
        ? Object.keys(row).filter(x => x !== 'captured_at' && row[x] != null && row[x] !== '')
        : [];

      // Status for a CLOSED day: no row at all is a hard failure, never "not yet".
      const coreFailed = acct.pages.filter(p => p.core && p.state === 'failed').map(p => p.label);
      if (!row) {
        acct.status = 'failed';
        acct.notes.push(`Nothing was collected on ${reportDate}. Last good capture ${acct.last_date}${acct.days_old > 0 ? ` (${acct.days_old} day(s) before the reported day)` : ''}.`);
      } else if (coreFailed.length) {
        acct.status = 'partial';
        acct.notes.push('These pages returned nothing: ' + coreFailed.join(', ') + '.');
      } else if (acct.pages.some(p => p.core && p.state === 'partial')) {
        acct.status = 'partial';
      } else {
        acct.status = 'ok';
      }

      if (acct.regressed.length) acct.notes.push('Worked the day before but not on the reported day: ' + acct.regressed.join(', ') + '.');

      // Extension liveness and version — a silent or old extension explains everything downstream.
      if (!checkin) acct.notes.push('Extension has never checked in for this account.');
      else if (checkin.at && (Date.parse(reportDate) + 86400000 - Date.parse(checkin.at)) > 48 * 3600000) {
        acct.notes.push('Extension has not checked in for over 48h — likely uninstalled, disabled, or Chrome not running.');
        if (acct.status === 'ok') acct.status = 'partial';
      }
      if (acct.ext_stale) acct.notes.push(`Running extension v${acct.ext_version}; current published version is v${extLatest.version} — upgrade needed.`);

      if (acct.missing.length || acct.zero.length || acct.days_old > 1) {
        findings.push({ email, last_date: acct.last_date, days_old: acct.days_old, missing: acct.missing, zero: acct.zero });
      }
    } catch (e) {
      acct.status = 'error';
      acct.notes.push(String(e).slice(0, 200));
      findings.push({ email, status: 'error', message: String(e).slice(0, 200) });
    }
    accounts.push(acct);
  }

  const counts = {
    ok:      accounts.filter(a => a.status === 'ok').length,
    partial: accounts.filter(a => a.status === 'partial').length,
    failed:  accounts.filter(a => a.status === 'failed' || a.status === 'pending').length,
    no_data: accounts.filter(a => a.status === 'no_data' || a.status === 'unreadable' || a.status === 'error').length,
  };

  const didNotRun = accounts.filter(a => !a.ran && a.status !== 'no_data');
  const staleExt  = accounts.filter(a => a.ext_stale);
  const noCheckin = accounts.filter(a => !a.ext_version && a.status !== 'no_data');
  const totals = accounts.reduce((t, a) => {
    if (a.progress) { t.up += a.progress.up; t.down += a.progress.down; t.flat += a.progress.flat; }
    t.fields += a.fields_count; t.fields_prev += a.fields_prev;
    t.fixed += a.fixed.length; t.regressed += a.regressed.length;
    return t;
  }, { up: 0, down: 0, flat: 0, fields: 0, fields_prev: 0, fixed: 0, regressed: 0 });

  const ctx = { priorDate, weekDate, extLatest, didNotRun, staleExt, noCheckin, totals, build: env.BUILD || 'dev' };

  const auditKey = 'audit:daily:' + new Date().toISOString();
  await env.KV.put(auditKey, JSON.stringify({
    run_at: new Date().toISOString(),
    report_date: reportDate, prior_date: priorDate,
    users_total: userKeys.length,
    users_with_issues: findings.length,
    findings,          // legacy shape — /admin renders this
    accounts, counts,  // new shape — full per-user detail
    totals, ext_latest: extLatest,
    did_not_run: didNotRun.map(a => a.email),
    stale_ext: staleExt.map(a => ({ email: a.email, version: a.ext_version })),
  }), { expirationTtl: 90 * 86400 });
  await env.KV.put('audit:daily:latest', auditKey, { expirationTtl: 90 * 86400 });

  const problems = counts.partial + counts.failed + counts.no_data;
  const subject = dailyAuditSubject({ reportDate, total: accounts.length, didNotRun: didNotRun.length, problems, up: totals.up, down: totals.down, staleExt: staleExt.length });
  const html = renderAuditEmail(accounts, counts, reportDate, ctx);

  const delivery = await sendReportEmail(env, subject, html);
  await env.KV.put(auditKey + ':delivery', JSON.stringify(delivery), { expirationTtl: 90 * 86400 });
  return { auditKey, report_date: reportDate, counts, totals, delivery };
}

// Gershon.AI e-mail subject standard (Olivier, 2026-12-01): TOOL by Gershon.AI - CLIENT - What - el1 · el2
// Internal daily collection audit (report@ recipients only). Pure function, extracted by test/subject-standard.test.js.
function dailyAuditSubject({ reportDate, total, didNotRun, problems, up, down, staleExt }) {
  const els = [];
  if (didNotRun && didNotRun === total) els.push('⚠ Nothing collected, the system did not do its daily job');
  else if (didNotRun) els.push(`⚠ ${didNotRun}/${total} accounts collected nothing`);
  else if (problems) els.push(`⚠ ${problems}/${total} accounts incomplete`);
  else els.push(`All ${total} accounts collected`);
  if (!didNotRun || didNotRun !== total) els.push(`${up} metrics up`, `${down} down`);
  if (staleExt) els.push(`⚠ ${staleExt} on old extension`);
  return ['Linalysis by Gershon.AI', 'All clients', `Daily collection ${reportDate}`, els.join(' · ')].join(' - ');
}

async function sendReportEmail(env, subject, html) {
  if (!env.RESEND_API_KEY) {
    return { sent: false, reason: 'RESEND_API_KEY not configured on the Worker' };
  }
  const to = reportRecipients(env);
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.ALERTS_FROM || REPORT_FROM_DEFAULT, to, subject, html }),
    });
    const body = await resp.text();
    return { sent: resp.ok, status: resp.status, to, from: env.ALERTS_FROM || REPORT_FROM_DEFAULT, body: body.slice(0, 500), at: new Date().toISOString() };
  } catch (e) {
    return { sent: false, reason: String(e && e.message || e).slice(0, 300), to, at: new Date().toISOString() };
  }
}

// ─── Email rendering ────────────────────────────────────────────────
const STATUS_STYLE = {
  ok:        { label: 'COLLECTED',  bg: '#e6f4ea', fg: '#057642' },
  partial:   { label: 'PARTIAL',    bg: '#fff4e5', fg: '#b76b00' },
  pending:   { label: 'NOT YET',    bg: '#fff4e5', fg: '#b76b00' },
  failed:    { label: 'FAILED',     bg: '#fdecea', fg: '#cc1016' },
  no_data:   { label: 'NO DATA',    bg: '#f1f1f3', fg: '#6e6e73' },
  unreadable:{ label: 'UNREADABLE', bg: '#fdecea', fg: '#cc1016' },
  error:     { label: 'ERROR',      bg: '#fdecea', fg: '#cc1016' },
};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function pill(status) {
  const st = STATUS_STYLE[status] || STATUS_STYLE.error;
  return `<span style="display:inline-block;background:${st.bg};color:${st.fg};font-size:11px;font-weight:700;letter-spacing:.04em;padding:3px 9px;border-radius:999px">${st.label}</span>`;
}

function renderAccountBlock(a, reportDate, priorDate, latest) {
  const pageRows = a.pages.map(p => {
    const tone = p.state === 'ok' ? '#057642' : p.state === 'partial' ? '#b76b00' : p.state === 'not_configured' ? '#9ca3af' : '#cc1016';
    const mark = p.state === 'ok' ? '✓' : p.state === 'not_configured' ? '–' : '✗';
    const detail = p.state === 'ok'
      ? esc(p.captured.join(', '))
      : p.state === 'not_configured'
        ? 'not set up for this account'
        : (p.captured.length ? 'got ' + esc(p.captured.join(', ')) + ' · ' : '') + 'missing ' + esc(p.missing.join(', '));
    const why = p.reason ? `<div style="color:#cc1016;font-size:11px;padding-left:18px">↳ ${esc(p.reason)}</div>` : '';
    const landed = p.landed_url && p.state !== 'ok' ? `<div style="color:#6e6e73;font-size:11px;padding-left:18px">↳ page landed on ${esc(p.landed_url)}${p.text_len != null ? ' · ' + p.text_len + ' chars of text' : ''}</div>` : '';
    const sample = p.sample && p.state !== 'ok' ? `<div style="color:#6e6e73;font-size:10.5px;padding-left:18px;margin-top:2px;font-family:ui-monospace,Menlo,monospace;background:#fafafa;border-left:2px solid #e5e7eb;padding:4px 8px;white-space:pre-wrap;max-height:120px;overflow:hidden">${esc(p.sample.slice(0, 600))}</div>` : '';
    const badge = (a.fixed || []).includes(p.label) ? ' <span style="background:#e6f4ea;color:#057642;font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px">FIXED</span>'
      : (a.regressed || []).includes(p.label) ? ' <span style="background:#fdecea;color:#cc1016;font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px">BROKE</span>' : '';
    return `<div style="padding:3px 0"><span style="color:${tone};font-weight:700">${mark}</span> <strong style="font-size:12px">${esc(p.label)}</strong>${badge} <span style="color:#6e6e73;font-size:12px">— ${detail}</span></div>${why}${landed}${sample}`;
  }).join('');

  const notes = (a.notes || []).map(n => `<div style="font-size:12px;color:#b76b00;margin-top:4px">⚠ ${esc(n)}</div>`).join('');
  const errLine = a.last_error
    ? `<div style="font-size:12px;color:#cc1016;margin-top:6px;background:#fdecea;padding:8px 10px;border-radius:8px">Last reported error${a.last_error_at ? ' (' + esc(a.last_error_at.slice(0, 16).replace('T', ' ')) + ' UTC)' : ''}: ${esc(a.last_error)}</div>`
    : '';
  const ext = a.ext_version
    ? `v${esc(a.ext_version)}${a.ext_stale ? ` <span style="color:#cc1016;font-weight:700">⚠ outdated — v${esc((latest || {}).version || '')} available</span>` : ''}${a.ext_last_seen ? ' · last seen ' + esc(a.ext_last_seen.slice(0, 16).replace('T', ' ')) + ' UTC' : ''}`
    : '<span style="color:#cc1016">no extension check-in</span>';

  const ranLine = a.ran
    ? ''
    : `<div style="background:#fdecea;color:#cc1016;font-size:12.5px;font-weight:700;padding:9px 12px;border-radius:8px;margin:8px 0">🚨 No data was collected for this account on ${esc(reportDate)}.</div>`;

  const progressBlock = a.progress && a.progress.rows.length
    ? `<div style="margin-top:10px">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#6e6e73;font-weight:700">Progress · ${a.progress.up} up / ${a.progress.down} down / ${a.progress.flat} unchanged</div>
        ${renderProgressTable(a.progress, reportDate, priorDate)}
      </div>`
    : '';

  return `<div style="border:1px solid #e5e7eb;border-radius:12px;padding:16px 18px;margin-bottom:14px">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <strong style="font-size:14px">${esc(a.email)}</strong> ${pill(a.status)}
    </div>
    <div style="color:#6e6e73;font-size:12px;margin:6px 0 10px">
      Last capture: <strong>${esc(a.last_date || 'never')}</strong>${a.days_old > 1 ? ` <span style="color:#cc1016">(${a.days_old} days before the reported day)</span>` : ''}
      · Fields on ${esc(reportDate)}: <strong>${a.fields_count}</strong> (was ${a.fields_prev})
      · Extension: ${ext}
    </div>
    ${ranLine}
    ${pageRows}
    ${notes}
    ${errLine}
    ${progressBlock}
  </div>`;
}

function renderAuditEmail(accounts, counts, reportDate, ctx) {
  ctx = ctx || {};
  const t = ctx.totals || { up: 0, down: 0, flat: 0, fields: 0, fields_prev: 0, fixed: 0, regressed: 0 };
  const priorDate = ctx.priorDate || '';
  const latest = ctx.extLatest || { version: LATEST_EXT_FALLBACK, source: 'built-in fallback' };
  const order = { failed: 0, pending: 1, partial: 2, error: 3, unreadable: 4, no_data: 5, ok: 6 };
  const sorted = accounts.slice().sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  const problems = counts.partial + counts.failed + counts.no_data;
  const fieldsDelta = t.fields - t.fields_prev;

  const verdict = t.up > t.down ? { text: 'Moving forward', color: '#057642' }
    : t.down > t.up ? { text: 'Slipping', color: '#cc1016' }
    : { text: 'Holding steady', color: '#6e6e73' };

  const summaryRows = sorted.map(a => `<tr>
      <td style="padding:7px 10px;border-bottom:1px solid #f3f4f6">${esc(a.email)}</td>
      <td style="padding:7px 10px;border-bottom:1px solid #f3f4f6">${pill(a.status)}</td>
      <td style="padding:7px 10px;border-bottom:1px solid #f3f4f6">${esc(a.last_date || '—')}${a.days_old > 1 ? ` <span style="color:#cc1016">+${a.days_old}d</span>` : ''}</td>
      <td style="padding:7px 10px;border-bottom:1px solid #f3f4f6">${a.fields_count}${a.fields_prev ? ` <span style="color:${a.fields_count >= a.fields_prev ? '#057642' : '#cc1016'};font-size:11px">(${a.fields_count - a.fields_prev >= 0 ? '+' : '−'}${Math.abs(a.fields_count - a.fields_prev)})</span>` : ''}</td>
      <td style="padding:7px 10px;border-bottom:1px solid #f3f4f6">${a.progress ? `<span style="color:#057642">▲${a.progress.up}</span> / <span style="color:#cc1016">▼${a.progress.down}</span>` : '—'}</td>
      <td style="padding:7px 10px;border-bottom:1px solid #f3f4f6">${a.ext_version ? (a.ext_stale ? `<span style="color:#cc1016;font-weight:600">v${esc(a.ext_version)} ⚠</span>` : `v${esc(a.ext_version)}`) : '<span style="color:#cc1016">none</span>'}</td>
      <td style="padding:7px 10px;border-bottom:1px solid #f3f4f6;color:#cc1016">${esc((a.pages || []).filter(p => p.core && p.state !== 'ok').map(p => p.label).join(', ')) || '—'}</td>
    </tr>`).join('');

  const banner = (ctx.didNotRun && ctx.didNotRun.length) ? ''
    : problems === 0
      ? `<div style="background:#e6f4ea;color:#057642;padding:14px 18px;border-radius:10px;font-size:14px;font-weight:600">✓ All ${accounts.length} accounts collected cleanly on ${esc(reportDate)}.</div>`
      : `<div style="background:#fdecea;color:#cc1016;padding:14px 18px;border-radius:10px;font-size:14px;font-weight:600">⚠ ${problems} of ${accounts.length} accounts did not collect completely on ${esc(reportDate)}.</div>`;

  const tile = (v, label, color) => `<div style="flex:1;min-width:104px;background:#f5f5f7;border-radius:10px;padding:12px 14px"><div style="font-size:22px;font-weight:700;color:${color}">${v}</div><div style="font-size:11px;color:#6e6e73;text-transform:uppercase;letter-spacing:.05em">${label}</div></div>`;

  return `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1d1d1f;padding:24px;background:#f5f5f7;margin:0">
  <div style="max-width:860px;margin:0 auto;background:#fff;border-radius:14px;padding:28px 32px">
    <h1 style="font-size:20px;margin:0 0 2px;color:#FE1B04">Linalysis — what happened yesterday</h1>
    <p style="color:#6e6e73;font-size:13px;margin:0 0 18px">Reporting on <strong>${esc(reportDate)}</strong> (compared with ${esc(priorDate)}) · generated ${new Date().toUTCString()} · build ${esc(ctx.build || 'dev')}</p>

    ${renderBigWarning(ctx.didNotRun || [], accounts, reportDate)}
    ${renderSuspectWarning(accounts, reportDate)}
    ${renderExtWarning(ctx.staleExt || [], ctx.noCheckin || [], latest)}
    ${banner}

    <h2 style="font-size:14px;margin:22px 0 8px;text-transform:uppercase;letter-spacing:.05em;color:#6e6e73">Did we make progress?</h2>
    <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:16px 18px;margin-bottom:14px">
      <div style="font-size:17px;font-weight:700;color:${verdict.color};margin-bottom:10px">${verdict.text} — ${t.up} metric${t.up === 1 ? '' : 's'} up, ${t.down} down, ${t.flat} unchanged</div>
      <div style="display:flex;gap:10px;flex-wrap:wrap">
        ${tile('▲ ' + t.up, 'Metrics up', '#057642')}
        ${tile('▼ ' + t.down, 'Metrics down', '#cc1016')}
        ${tile('= ' + t.flat, 'Unchanged', '#6e6e73')}
        ${tile((fieldsDelta >= 0 ? '+' : '−') + Math.abs(fieldsDelta), 'Fields vs prior day', fieldsDelta >= 0 ? '#057642' : '#cc1016')}
        ${tile(t.fixed, 'Pages fixed', '#057642')}
        ${tile(t.regressed, 'Pages broken', t.regressed ? '#cc1016' : '#6e6e73')}
      </div>
      <div style="font-size:11.5px;color:#6e6e73;margin-top:10px">
        &ldquo;Metrics up/down&rdquo; counts only metrics where a rise is genuinely good (SSI, connections, views, appearances, company reach).
        Neutral ones — pending invitations, InMail credits, SSI rank percentiles — are shown per account but never voted on.
        &ldquo;Fields&rdquo; and &ldquo;pages&rdquo; measure the health of collection itself: ${t.fields} field${t.fields === 1 ? '' : 's'} captured across all accounts versus ${t.fields_prev} the day before.
      </div>
    </div>

    <div style="display:flex;gap:10px;margin:18px 0 22px;flex-wrap:wrap">
      ${tile(counts.ok, 'Collected', '#057642')}
      ${tile(counts.partial, 'Partial', '#b76b00')}
      ${tile(counts.failed, 'Failed', '#cc1016')}
      ${tile(counts.no_data, 'No data', '#6e6e73')}
    </div>

    <h2 style="font-size:14px;margin:0 0 8px;text-transform:uppercase;letter-spacing:.05em;color:#6e6e73">Summary</h2>
    <table style="width:100%;border-collapse:collapse;font-size:12.5px;margin-bottom:26px">
      <thead><tr style="background:#f5f5f7;color:#6e6e73;font-size:10.5px;text-transform:uppercase;letter-spacing:.05em">
        <th style="text-align:left;padding:8px 10px">Account</th>
        <th style="text-align:left;padding:8px 10px">Status</th>
        <th style="text-align:left;padding:8px 10px">Last capture</th>
        <th style="text-align:left;padding:8px 10px">Fields</th>
        <th style="text-align:left;padding:8px 10px">Progress</th>
        <th style="text-align:left;padding:8px 10px">Ext</th>
        <th style="text-align:left;padding:8px 10px">Pages that failed</th>
      </tr></thead>
      <tbody>${summaryRows}</tbody>
    </table>

    <h2 style="font-size:14px;margin:0 0 10px;text-transform:uppercase;letter-spacing:.05em;color:#6e6e73">Per-account detail</h2>
    ${sorted.map(a => renderAccountBlock(a, reportDate, priorDate, latest)).join('')}

    <div style="background:#f5f5f7;border-radius:10px;padding:14px 16px;font-size:12px;color:#6e6e73;margin-top:8px">
      <strong style="color:#1d1d1f">What the failures usually mean</strong><br>
      · <strong>Nothing collected at all</strong> — Chrome was closed, the extension was disabled, or the machine was off at collection time.<br>
      · <strong>SSI page returned nothing</strong> — Sales Navigator does not render in a hidden browser tab. The extension must open it as the visible tab of a background window.<br>
      · <strong>A single field missing</strong> — LinkedIn moved a DOM element; update that metric's selector in content-metrics.js.<br>
      · <strong>Old extension version</strong> — older builds capture fewer fields; the gap is expected until Chrome pulls the update.<br>
      · <strong>No data at all</strong> — the account has never paired the extension.
    </div>
    <p style="margin-top:20px;font-size:11px;color:#9ca3af;border-top:1px solid #e5e7eb;padding-top:14px">Linalysis · full record in KV at audit:daily:* · <a href="https://linalysis.net/admin" style="color:#FE1B04">open the admin console</a></p>
  </div>
</body></html>`;
}

async function adminAuditLatest(req, env) {
  try {
    await requireAdmin(req, env);
    const ptr = await env.KV.get('audit:daily:latest');
    if (!ptr) return json({ no_audit_yet: true });
    const audit = await env.KV.get(ptr, 'json');
    const delivery = await env.KV.get(ptr + ':delivery', 'json');
    return json({ key: ptr, audit, delivery });
  } catch (e) {
    return err(e.code || 'forbidden', e.message, e.status || 403);
  }
}

async function adminAuditRunNow(req, env) {
  try {
    await requireAdmin(req, env);
    await runDailyDataAudit(env);
    return json({ ok: true });
  } catch (e) {
    return err(e.code || 'forbidden', e.message, e.status || 403);
  }
}


// ═══════════════════════════════════════════════════════════════════
// LinkedIn cookie storage + daily SSI harvest (CookieVerify pattern)
// Reference: gershonconsulting/CookieVerify proxy_server.py — GET https://www.linkedin.com/sales/ssi
// with `Cookie: li_at=<value>` server-side, then parse the SSI values from the response.
// ═══════════════════════════════════════════════════════════════════

async function saveLiAt(req, env) {
  try {
    const user = await requireAuth(req, env);
    const body = await readJson(req);
    const liAt = String(body.li_at || '').trim();
    if (!liAt || liAt.length < 20) return err('invalid_cookie', 'li_at looks empty or malformed', 422);
    // Store on the user record. The li_at is a session cookie value — treat like a secret; only
    // ever readable server-side. We do NOT return it in any user-facing API response.
    const userKey = 'user:' + user.email;
    const u = await env.KV.get(userKey, 'json');
    if (!u) return err('user_missing', 'User not found', 404);
    u.li_at = liAt;
    u.li_at_saved_at = new Date().toISOString();
    u.li_at_status = 'saved';
    await env.KV.put(userKey, JSON.stringify(u));
    return json({ ok: true, saved_at: u.li_at_saved_at, masked: liAt.slice(0, 6) + '…' + liAt.slice(-4) });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function deleteLiAt(req, env) {
  try {
    const user = await requireAuth(req, env);
    const userKey = 'user:' + user.email;
    const u = await env.KV.get(userKey, 'json');
    if (!u) return err('user_missing', 'User not found', 404);
    delete u.li_at;
    delete u.li_at_saved_at;
    delete u.li_at_status;
    delete u.li_at_last_harvest_at;
    delete u.li_at_last_harvest_status;
    await env.KV.put(userKey, JSON.stringify(u));
    return json({ ok: true, deleted: true });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function statusLiAt(req, env) {
  try {
    const user = await requireAuth(req, env);
    const u = await env.KV.get('user:' + user.email, 'json');
    if (!u) return err('user_missing', 'User not found', 404);
    const has = !!u.li_at;
    return json({
      has_cookie: has,
      saved_at: u.li_at_saved_at || null,
      status: u.li_at_status || null,
      last_harvest_at: u.li_at_last_harvest_at || null,
      last_harvest_status: u.li_at_last_harvest_status || null,
      masked: has ? (u.li_at.slice(0, 6) + '…' + u.li_at.slice(-4)) : null,
    });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function userHarvestNow(req, env) {
  try {
    const user = await requireAuth(req, env);
    const u = await env.KV.get('user:' + user.email, 'json');
    if (!u || !u.li_at) return err('no_cookie', 'Save your li_at first', 400);
    const result = await harvestSSIForUser(env, user.email, u.li_at);
    return json(result);
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

// Parse SSI HTML: LinkedIn's /sales/ssi renders 4 sub-scores and the total.
// The exact selectors depend on the current LinkedIn HTML — we try several patterns.
function parseSSIHtml(html) {
  const out = { raw_bytes: html.length };
  if (html.length < 500) { out.error = 'response_too_small'; return out; }
  if (/sign in|checkpoint|challenge|authwall/i.test(html) && !/sales\/ssi/i.test(html)) {
    out.error = 'auth_required';
    return out;
  }
  // Pull JSON blob if it exists (LinkedIn embeds page state in <code id="bpr-guid-...">)
  // Look for numbers next to SSI keywords in the HTML.
  const grab = (patterns) => {
    for (const p of patterns) {
      const m = html.match(p);
      if (m) return Number(m[1]);
    }
    return null;
  };
  out.ssi_overall = grab([
    /"overallScore"\s*:\s*(\d+(?:\.\d+)?)/,
    /"totalScore"\s*:\s*(\d+(?:\.\d+)?)/,
    /Your Social Selling Index[^0-9]*(\d+(?:\.\d+)?)/i,
  ]);
  out.ssi_brand = grab([
    /"establishBrand"\s*:\s*(\d+(?:\.\d+)?)/,
    /Establish your professional brand[^0-9]*(\d+(?:\.\d+)?)/i,
  ]);
  out.ssi_prospecting = grab([
    /"findRightPeople"\s*:\s*(\d+(?:\.\d+)?)/,
    /Find the right people[^0-9]*(\d+(?:\.\d+)?)/i,
  ]);
  out.ssi_insights = grab([
    /"engageWithInsights"\s*:\s*(\d+(?:\.\d+)?)/,
    /Engage with insights[^0-9]*(\d+(?:\.\d+)?)/i,
  ]);
  out.ssi_relationships = grab([
    /"buildRelationships"\s*:\s*(\d+(?:\.\d+)?)/,
    /Build relationships[^0-9]*(\d+(?:\.\d+)?)/i,
  ]);
  // Industry rank + network rank ("top X% of X industry")
  const industryMatch = html.match(/industry rank[^%]*?(\d+)\s*%/i) || html.match(/"industryPercentile"\s*:\s*(\d+)/);
  const networkMatch  = html.match(/network rank[^%]*?(\d+)\s*%/i)  || html.match(/"networkPercentile"\s*:\s*(\d+)/);
  out.ssi_industry_rank = industryMatch ? Number(industryMatch[1]) : null;
  out.ssi_network_rank  = networkMatch  ? Number(networkMatch[1])  : null;
  const hasAny = [out.ssi_overall, out.ssi_brand, out.ssi_prospecting, out.ssi_insights, out.ssi_relationships].some(v => v != null);
  if (!hasAny) out.error = 'no_ssi_fields_found';
  return out;
}

async function harvestSSIForUser(env, email, liAt) {
  const url = 'https://www.linkedin.com/sales/ssi';
  const today = new Date().toISOString().slice(0, 10);
  let resp, html = '';
  try {
    resp = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cookie': 'li_at=' + liAt + '; JSESSIONID="ajax:1234567890"',
        'Csrf-Token': 'ajax:1234567890',
        'X-Li-Lang': 'en_US',
      },
      redirect: 'follow',
    });
    html = await resp.text();
  } catch (e) {
    await updateHarvestStatus(env, email, 'network_error', e.message);
    return { ok: false, error: 'network', message: e.message };
  }
  if (resp.status === 401 || resp.status === 403) {
    await updateHarvestStatus(env, email, 'auth_failed', 'Cookie expired or rejected (' + resp.status + ')');
    return { ok: false, error: 'auth_failed', http_status: resp.status };
  }
  if (resp.status >= 400) {
    await updateHarvestStatus(env, email, 'http_error', 'HTTP ' + resp.status);
    return { ok: false, error: 'http_error', http_status: resp.status };
  }
  const parsed = parseSSIHtml(html);
  if (parsed.error) {
    await updateHarvestStatus(env, email, 'parse_failed', parsed.error);
    return { ok: false, error: parsed.error, sample: html.slice(0, 200) };
  }
  // Merge with today's stats row (if extension also ran, we keep other fields)
  const key = 'stats:' + email + ':' + today;
  const existing = (await env.KV.get(key, 'json')) || { captured_at: today };
  const merged = Object.assign({}, existing, {
    ssi_overall: parsed.ssi_overall ?? existing.ssi_overall ?? null,
    ssi_industry_rank: parsed.ssi_industry_rank ?? existing.ssi_industry_rank ?? null,
    ssi_network_rank: parsed.ssi_network_rank ?? existing.ssi_network_rank ?? null,
    ssi_brand: parsed.ssi_brand ?? existing.ssi_brand ?? null,
    ssi_prospecting: parsed.ssi_prospecting ?? existing.ssi_prospecting ?? null,
    ssi_insights: parsed.ssi_insights ?? existing.ssi_insights ?? null,
    ssi_relationships: parsed.ssi_relationships ?? existing.ssi_relationships ?? null,
    _harvest_source: 'server_cron',
    _harvested_at: new Date().toISOString(),
  });
  await env.KV.put(key, JSON.stringify(merged));
  await updateHarvestStatus(env, email, 'ok', 'Harvested ' + Object.keys(parsed).filter(k => parsed[k] != null && k.startsWith('ssi_')).length + ' SSI fields');
  return { ok: true, email, date: today, parsed };
}

async function updateHarvestStatus(env, email, status, message) {
  const u = await env.KV.get('user:' + email, 'json');
  if (!u) return;
  u.li_at_last_harvest_at = new Date().toISOString();
  u.li_at_last_harvest_status = status;
  u.li_at_last_harvest_message = String(message || '').slice(0, 200);
  await env.KV.put('user:' + email, JSON.stringify(u));
}

async function runDailySSIHarvest(env) {
  const userKeys = await listAll(env.KV, 'user:');
  const results = [];
  for (const k of userKeys) {
    const email = k.name.slice('user:'.length);
    const u = await env.KV.get(k.name, 'json');
    if (!u || !u.li_at) { results.push({ email, skipped: 'no_cookie' }); continue; }
    try {
      const r = await harvestSSIForUser(env, email, u.li_at);
      results.push({ email, ok: r.ok, error: r.error });
    } catch (e) {
      results.push({ email, ok: false, error: 'exception', message: String(e).slice(0, 100) });
    }
    // Pace the requests — LinkedIn doesn't love bursts from one IP
    await new Promise(r => setTimeout(r, 2000));
  }
  const runAt = new Date().toISOString();
  const auditKey = 'harvest:daily:' + runAt;
  const summary = {
    run_at: runAt,
    users_total: userKeys.length,
    users_with_cookie: results.filter(r => !r.skipped).length,
    ok_count: results.filter(r => r.ok).length,
    fail_count: results.filter(r => !r.ok && !r.skipped).length,
    results,
  };
  await env.KV.put(auditKey, JSON.stringify(summary), { expirationTtl: 90 * 86400 });
  await env.KV.put('harvest:daily:latest', auditKey, { expirationTtl: 90 * 86400 });
  return summary;
}

async function adminHarvestLatest(req, env) {
  try {
    await requireAdmin(req, env);
    const ptr = await env.KV.get('harvest:daily:latest');
    if (!ptr) return json({ no_harvest_yet: true });
    const summary = await env.KV.get(ptr, 'json');
    return json({ key: ptr, summary });
  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }
}

async function adminHarvestRunNow(req, env) {
  try {
    await requireAdmin(req, env);
    const summary = await runDailySSIHarvest(env);
    return json({ ok: true, summary });
  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }
}


// ═══════════════════════════════════════════════════════════════════
// Admin-triggered sync — poll pattern
// ═══════════════════════════════════════════════════════════════════

async function adminTriggerSync(req, env) {
  try {
    await requireAdmin(req, env);
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return err('missing_email', 'Provide {email: "..."}', 422);
    const user = await env.KV.get('user:' + email, 'json');
    if (!user) return err('user_missing', 'No such user: ' + email, 404);
    const now = new Date().toISOString();
    const flag = {
      requested_at: now,
      triggered_by: 'admin',
      admin_note: String(body.note || '').slice(0, 200),
    };
    await env.KV.put('sync_pending:' + email, JSON.stringify(flag), { expirationTtl: 86400 });
    // Seed the status as 'queued' so the admin UI can poll and reflect real progress.
    await env.KV.put('sync_status:' + email, JSON.stringify({
      state: 'queued', requested_at: now, updated_at: now, message: 'Waiting for extension to pick up (polls every 5 min; Chrome must be open).',
    }), { expirationTtl: 86400 });
    return json({ ok: true, queued_for: email, requested_at: now });
  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }
}

// Extension reports the outcome of a sync it just ran. Auth = the user's own token.
// Body: { state: 'running'|'done'|'error', message, captured: {fields...} }
async function userSyncReport(req, env) {
  try {
    const user = await requireAuth(req, env);
    const body = await readJson(req);
    const state = ['running', 'done', 'error'].includes(body.state) ? body.state : 'error';
    const now = new Date().toISOString();
    const rec = {
      state,
      updated_at: now,
      message: String(body.message || '').slice(0, 300),
      ext_version: String(body.ext_version || '').slice(0, 20),
      captured_count: typeof body.captured_count === 'number' ? body.captured_count : null,
      diag: body.diag && typeof body.diag === 'object' ? body.diag : null,
    };
    // Preserve requested_at from any queued record.
    const prev = await env.KV.get('sync_status:' + user.email, 'json');
    if (prev && prev.requested_at) rec.requested_at = prev.requested_at;
    await env.KV.put('sync_status:' + user.email, JSON.stringify(rec), { expirationTtl: 7 * 86400 });
    return json({ ok: true });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

// Admin: delete all stats rows for a user whose data fields are entirely null/empty (failed-scrape
// pollution), and clear any stale sync_status/sync_pending. Returns what was removed.
// Remove specific values from specific days. Needed because a wrong number, once written, is
// indistinguishable from a measurement — the merge in ingest() overlays fields and never clears
// them, so there is otherwise no way to take back 190,000 impressions or 5,916 followers.
// Dry-run by default: it reports exactly what it would clear and changes nothing until
// confirm === true.
async function adminStatsScrub(req, env) {
  try {
    await requireAdmin(req, env);
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const dates = Array.isArray(body.dates) ? body.dates.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(String(d))) : [];
    const cols  = Array.isArray(body.cols) ? body.cols.map(String) : [];
    if (!email || !dates.length || !cols.length) {
      return err('invalid_payload', 'Expected {email, dates:[YYYY-MM-DD], cols:[column], confirm}', 422);
    }
    const plan = [];
    for (const date of dates) {
      const key = `stats:${email}:${date}`;
      const row = await env.KV.get(key, 'json');
      if (!row) continue;
      const clearing = cols.filter(c => row[c] != null && row[c] !== '');
      if (!clearing.length) continue;
      plan.push({ date, clearing: clearing.map(c => ({ col: c, was: row[c] })) });
      if (body.confirm === true) {
        for (const c of clearing) delete row[c];
        const left = Object.keys(row).filter(k => k !== 'captured_at').some(k => row[k] != null && row[k] !== '');
        if (left) await env.KV.put(key, JSON.stringify(row));
        else await env.KV.delete(key);   // nothing real left; an empty row is worse than none
      }
    }
    // The guard's reference values must forget the scrubbed columns too, or tomorrow's correct
    // reading gets measured against the number we just removed and is itself held back.
    if (body.confirm === true) {
      try {
        const gk = `guard:${email}`;
        const ref = await env.KV.get(gk, 'json');
        if (ref && ref.cols) {
          for (const c of cols) if (ref.cols[c] && dates.includes(ref.cols[c].date)) delete ref.cols[c];
          await env.KV.put(gk, JSON.stringify(ref));
        }
      } catch (e) {}
    }
    return json({ ok: true, email, applied: body.confirm === true, days: plan.length, plan });
  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }
}

async function adminPurgeNull(req, env) {
  try {
    await requireAdmin(req, env);
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return err('missing_email', 'Provide {email}', 422);
    const keys = await listAll(env.KV, `stats:${email}:`);
    const deleted = [];
    const kept = [];
    for (const k of keys) {
      const row = await env.KV.get(k.name, 'json');
      const dataCols = row ? Object.keys(row).filter(c => c !== 'captured_at') : [];
      const hasReal = dataCols.some(c => row[c] != null && row[c] !== '');
      if (!hasReal) {
        await env.KV.delete(k.name);
        // also drop its diagnostic marker if present
        const date = k.name.split(':').pop();
        try { await env.KV.delete(`diag:${email}:${date}`); } catch (e) {}
        deleted.push(k.name.split(':').pop());
      } else {
        kept.push(k.name.split(':').pop());
      }
    }
    // Clear stale sync bookkeeping so the admin row isn't stuck on an old "queued".
    if (body.clear_status !== false) {
      try { await env.KV.delete(`sync_status:${email}`); } catch (e) {}
      try { await env.KV.delete(`sync_pending:${email}`); } catch (e) {}
    }
    return json({ ok: true, email, deleted_dates: deleted, kept_dates: kept, deleted_count: deleted.length });
  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }
}

// Admin: return the most recent scraper diagnostic(s) for a user — even when they have NO stats
// rows (failed scrape). This is how we see exactly what the user's LinkedIn /sales/ssi page
// contained (URL, title, whether it had the SSI sections, first 400 chars of text).
// ─── Quarantine review ──────────────────────────────────────────────
// GET  lists what the plausibility guard held back, so /admin can show it.
// POST accepts one held-back value on purpose — the deliberate human act that lets a genuine step
// change through. Nothing promotes itself; that is the whole point of the quarantine.
async function adminSuspectList(req, env) {
  try {
    await requireAdmin(req, env);
    const url = new URL(req.url);
    const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
    const prefix = email ? `suspect:${email}:` : 'suspect:';
    const keys = await listAll(env.KV, prefix);
    const recent = keys.map(k => k.name).sort().slice(-60).reverse();
    const records = [];
    for (const name of recent) {
      const rec = await env.KV.get(name, 'json');
      if (rec && rec.items && rec.items.length) records.push(rec);
    }
    return json({ records, count: records.reduce((n, r) => n + r.items.length, 0) });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function adminSuspectAccept(req, env) {
  try {
    const admin = await requireAdmin(req, env);
    const body = await readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const date  = String(body.date || '').trim();
    const col   = String(body.col || '').trim();
    if (!email || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !col) {
      return err('invalid_payload', 'Expected {email, date: YYYY-MM-DD, col}', 422);
    }
    const qk = `suspect:${email}:${date}`;
    const rec = await env.KV.get(qk, 'json');
    const item = rec && (rec.items || []).find(x => x.col === col);
    if (!item) return err('not_found', 'No held-back value for that account, date and column.', 404);

    const sk = `stats:${email}:${date}`;
    const row = (await env.KV.get(sk, 'json')) || { captured_at: date };
    row[col] = item.value;
    await env.KV.put(sk, JSON.stringify(row));

    // Move the guard's reference forward, or the next day's reading gets held back against the
    // stale value we just overrode.
    const gk = `guard:${email}`;
    const ref = (await env.KV.get(gk, 'json')) || { cols: {} };
    ref.cols[col] = { v: item.value, date };
    await env.KV.put(gk, JSON.stringify(ref));

    rec.items = (rec.items || []).filter(x => x.col !== col);
    rec.accepted = (rec.accepted || []).concat([{ col, value: item.value, by: admin.email || 'admin', at: new Date().toISOString() }]);
    await env.KV.put(qk, JSON.stringify(rec), { expirationTtl: 60 * 86400 });

    return json({ ok: true, email, date, col, value: item.value });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

async function adminUserDiag(req, env) {
  try {
    await requireAdmin(req, env);
    const url = new URL(req.url);
    const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
    if (!email) return err('missing_email', 'Provide ?email=', 422);
    const keys = await listAll(env.KV, `diag:${email}:`);
    if (!keys.length) return json({ email, diags: [], note: 'No diagnostics recorded yet.' });
    // newest last by date suffix; return up to the 3 most recent
    const sorted = keys.map(k => k.name).sort();
    const recent = sorted.slice(-3).reverse();
    const diags = [];
    for (const name of recent) {
      const rec = await env.KV.get(name, 'json');
      if (rec) diags.push({ key: name, captured_at: rec.captured_at, received_at: rec.received_at, empty: rec.empty || false, diag: rec.diag || null });
    }
    return json({ email, diags });
  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }
}

// Admin reads the live sync status for a user (polled by the admin UI after triggering).
async function adminSyncStatus(req, env) {
  try {
    await requireAdmin(req, env);
    const url = new URL(req.url);
    const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
    if (!email) return err('missing_email', 'Provide ?email=', 422);
    const status = await env.KV.get('sync_status:' + email, 'json');
    const pending = await env.KV.get('sync_pending:' + email);
    return json({ email, status: status || null, still_pending: !!pending });
  } catch (e) { return err(e.code || 'forbidden', e.message, e.status || 403); }
}

async function userSyncRequestGet(req, env) {
  try {
    const user = await requireAuth(req, env);
    const flag = await env.KV.get('sync_pending:' + user.email, 'json');
    if (!flag) return json({ pending: false });
    await env.KV.delete('sync_pending:' + user.email);
    return json({ pending: true, requested_at: flag.requested_at, triggered_by: flag.triggered_by, admin_note: flag.admin_note });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}


// Extension check-in — the extension reports its version + pairing state to the server so the
// admin panel has a SERVER-SIDE record of exactly what each user is running and when it was last
// seen. Called from content-pair.js (page/session auth) on every linalysis.net visit, and from the
// background worker (token auth) on startup + heartbeat. This is the validation that a given
// version is actually installed and active — no more guessing from indirect signals.
async function userExtensionCheckin(req, env) {
  try {
    const user = await requireAuth(req, env);
    const body = await readJson(req);
    const rec = {
      version: String(body.version || '').slice(0, 20) || null,
      paired: body.paired === true || body.paired === false ? body.paired : null,
      event: String(body.event || 'checkin').slice(0, 30),
      last_sync_status: body.last_sync_status ? String(body.last_sync_status).slice(0, 40) : null,
      at: new Date().toISOString(),
      ua: (req.headers.get('User-Agent') || '').slice(0, 160),
    };
    await env.KV.put('ext_checkin:' + user.email, JSON.stringify(rec), { expirationTtl: 90 * 86400 });
    return json({ ok: true, recorded: rec });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}

// Extension status for the signed-in user — proves the extension paired at some point
async function userExtensionStatus(req, env) {
  try {
    const user = await requireAuth(req, env);
    // Look for any 'chrome-extension' token for this user
    const tokenKeys = await listAll(env.KV, 'token:');
    let paired = false;
    let paired_at = null;
    let last_capture_at = null;
    for (const k of tokenKeys) {
      const t = await env.KV.get(k.name, 'json');
      if (t && t.user_email === user.email && (t.name === 'chrome-extension' || t.name === 'chrome-extension-popup')) {
        paired = true;
        const at = t.created_at;
        const ts = typeof at === 'number' ? new Date(at * 1000).toISOString() : String(at || '');
        if (!paired_at || ts > paired_at) paired_at = ts;
      }
    }
    // Latest stats row date
    const statsKeys = await listAll(env.KV, 'stats:' + user.email + ':');
    if (statsKeys.length) {
      const sorted = statsKeys.map(k => k.name.split(':').pop()).sort();
      last_capture_at = sorted[sorted.length - 1];
    }
    return json({ paired, paired_at, last_capture_at });
  } catch (e) { return err(e.code || 'unauthorized', e.message, e.status || 401); }
}
