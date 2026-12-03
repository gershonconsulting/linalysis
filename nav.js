// Shared sidebar navigation for Linalysis — injects into <aside id="sidebar" data-active="{key}"></aside>
// Also injects: bottom-right build badge + health score badge next to avatar + auth chip + plan-aware nav.
const LINALYSIS_BUILD = '2026-10-18.0815-ext-0.3.7';
console.log('%cLinalysis build ' + LINALYSIS_BUILD, 'color:#FE1B04;font-weight:700');

// ── "Collecting session" mode, per COMPUTER (per browser profile) ──────────
// One Linalysis account is opened from several machines: the computer that
// actually runs the Chrome extension and collects from LinkedIn, plus viewers
// (a second laptop, the client). A viewer has no reason to install the
// extension, so the red "extension not installed" bar is noise there.
//
// The choice therefore cannot live on the ACCOUNT — it would follow the login
// to every machine and one viewer would silence the collecting computer. It is
// kept in localStorage, which is per browser profile == per computer.
//   'on'  (default) → this computer collects; extension required and policed.
//   'off'           → viewing only; no extension needed, no extension warnings.
// OFF never claims an extension IS installed: it only stops requiring one here.
// The install-proof policy (local proof only, stale == red) is untouched on any
// computer left ON. Set from My Account → This computer.
(function (w) {
  var KEY = 'linalysis_collecting_session';
  function read() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function stamp(on) { try { document.documentElement.setAttribute('data-linalysis-collecting', on ? 'on' : 'off'); } catch (e) {} }
  var API = {
    KEY: KEY,
    isOn:     function () { return read() !== 'off'; },
    isViewer: function () { return read() === 'off'; },
    isSet:    function () { var v = read(); return v === 'on' || v === 'off'; },
    set: function (on) {
      on = !!on;
      try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch (e) {}
      stamp(on);
      try { w.dispatchEvent(new CustomEvent('linalysis-collecting-changed', { detail: { on: on } })); } catch (e) {}
      return on;
    },
    label: function () { return API.isOn() ? 'Collecting session' : 'Viewing only'; },
    deviceLabel: function () {
      var ua = navigator.userAgent || '', b = 'this browser', o = '';
      if (/Edg\//.test(ua)) b = 'Edge';
      else if (/OPR\//.test(ua)) b = 'Opera';
      else if (/Chrome\//.test(ua)) b = 'Chrome';
      else if (/Firefox\//.test(ua)) b = 'Firefox';
      else if (/Safari\//.test(ua)) b = 'Safari';
      if (/Windows/.test(ua)) o = 'Windows';
      else if (/Mac OS X/.test(ua)) o = 'macOS';
      else if (/Android/.test(ua)) o = 'Android';
      else if (/iPhone|iPad/.test(ua)) o = 'iOS';
      else if (/Linux/.test(ua)) o = 'Linux';
      return b + (o ? ' on ' + o : '');
    }
  };
  w.LinalysisCollecting = API;
  stamp(API.isOn());
})(window);

// ── Extension status banner (cross-app policy: Pulse / Radar / Linalysis) ──
// One red bar, on every app page, whenever the extension is NOT installed in
// THIS browser or is NOT the latest version. Nothing else in the product may
// imply the extension is present: account-level pairing proves it exists on
// some machine, never on this one. A fresh computer must go red immediately.
//
// The extension's content-pair.js stamps data-linalysis-ext-version on <html>
// at document_idle, so we poll for ~4s before declaring it missing (no red
// flash for people who do have it). Latest version comes from the update
// manifest so it can never drift from what actually shipped.
const LINALYSIS_LATEST_EXT_VERSION = '0.3.7'; // fallback only if updates.xml is unreachable
(function extStatusBanner() {
  // Cloudflare Pages serves these extensionless (/troubleshooting, not
  // /troubleshooting.html) -- normalise before comparing or the list never matches.
  var SUPPRESS = ['/troubleshooting', '/pricing'];
  var here = location.pathname.replace(/\/$/, '').replace(/\.html$/, '');
  for (var i = 0; i < SUPPRESS.length; i++) if (here === SUPPRESS[i]) return;

  // Per-computer setting (My Account -> This computer). A machine set to
  // "Viewing only" is not expected to run the extension, so the missing/stale
  // extension warning is not shown here. It is silenced, never faked: the
  // topbar carries a "Viewing only" chip so nobody mistakes this for collecting.
  var COLLECTING = !(window.LinalysisCollecting && window.LinalysisCollecting.isViewer());
  if (!COLLECTING) return;

  function cmpVer(a, b) {
    var A = String(a).split('.').map(Number), B = String(b).split('.').map(Number);
    for (var i = 0; i < Math.max(A.length, B.length); i++) {
      var x = A[i] || 0, y = B[i] || 0;
      if (x < y) return -1;
      if (x > y) return 1;
    }
    return 0;
  }
  function zipUrl() { return '/linalysis-extension-' + latest + '.zip'; }
  function installed() { return document.documentElement.getAttribute('data-linalysis-ext-version'); }
  function present() { return !!installed() || document.documentElement.getAttribute('data-linalysis-ext') === 'installed'; }

  function show(html) {
    if (document.getElementById('lin-ext-banner')) return;
    var b = document.createElement('div');
    b.id = 'lin-ext-banner';
    b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;background:#cc1016;color:#fff;padding:11px 20px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:13px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:12px;box-shadow:0 2px 8px rgba(0,0,0,0.2);flex-wrap:wrap;text-align:center';
    b.innerHTML = html;
    document.body.insertBefore(b, document.body.firstChild);
    document.body.style.paddingTop = '48px'; // keep the banner off the content
  }

  var latest = LINALYSIS_LATEST_EXT_VERSION;
  var latestReady = fetch('/extension/updates.xml?cb=' + Date.now(), { cache: 'no-store' })
    .then(function (r) { return r.ok ? r.text() : ''; })
    .then(function (xml) { var m = xml.match(/updatecheck[^>]*version="([0-9.]+)"/); if (m) latest = m[1]; })
    .catch(function () {});

  async function decide() {
    // Poll for the sentinel: content scripts inject late.
    for (var i = 0; i < 10 && !present(); i++) await new Promise(function (r) { setTimeout(r, 400); });
    await latestReady;
    var v = installed();

    if (!present()) {
      // NOT INSTALLED HERE — red, permanent, no dismiss.
      // Straight to the file -- the button downloads the zip, it does not send
      // people off to another page to hunt for a download button.
      show(
        '<span style="font-size:16px">🧩</span>' +
        '<span>The Linalysis Chrome extension <u>is not installed in this browser</u> — nothing is being collected from this computer.</span>' +
        '<a href="' + zipUrl() + '" download style="background:#fff;color:#cc1016;padding:6px 14px;border-radius:6px;text-decoration:none;font-weight:800;margin-left:8px">Download it →</a>' +
        '<a href="/troubleshooting.html" style="color:#fff;text-decoration:underline;font-weight:600;font-size:12px;margin-left:4px">install steps</a>' +
        '<a href="/account.html#collecting" style="color:#fff;text-decoration:underline;font-weight:600;font-size:12px;margin-left:10px;opacity:.85">this computer only views →</a>'
      );
      return;
    }
    if (v && cmpVer(v, latest) < 0) {
      // INSTALLED BUT STALE — also red: an old build can stop collecting silently.
      show(
        '<span style="font-size:16px">⬆</span>' +
        '<span>Your Linalysis extension is <u>out of date</u> (v' + v + ' installed, v' + latest + ' available). Older builds can stop collecting without warning.</span>' +
        '<a href="' + zipUrl() + '" download style="background:#fff;color:#cc1016;padding:6px 14px;border-radius:6px;text-decoration:none;font-weight:800;margin-left:8px">Download v' + latest + ' →</a>' +
        '<a href="/troubleshooting.html" style="color:#fff;text-decoration:underline;font-weight:600;font-size:12px;margin-left:4px">update steps</a>'
      );
      return;
    }
    // Installed and current. One more thing can still have stopped collection dead, and it is the
    // one the product cannot fix for them: the browser being signed out of LinkedIn. The extension
    // raises a desktop notification on the machine itself, but that only reaches whoever is sitting
    // at it — someone checking their dashboard from a phone or a second laptop would otherwise see
    // stats quietly stop with no explanation anywhere.
    var b = document.getElementById('lin-ext-banner');
    if (b) { b.remove(); document.body.style.paddingTop = ''; }
    checkLinkedInConnection();
  }

  async function checkLinkedInConnection() {
    if (typeof LinalysisAPI === 'undefined') return;
    try {
      var st = await LinalysisAPI.get('/api/user/linkedin-status');
      if (!st || st.connected !== false) return;
      var since = st.since ? new Date(st.since) : null;
      var ago = since ? Math.max(0, Math.round((Date.now() - since.getTime()) / 3600000)) : null;
      show(
        '<span style="font-size:16px">\u{1F517}</span>' +
        '<span>This browser is <u>signed out of LinkedIn</u>' +
        (ago != null ? ' (since ' + (ago < 24 ? ago + 'h ago' : Math.round(ago / 24) + ' day(s) ago') + ')' : '') +
        ' — Linalysis has stopped collecting your stats.</span>' +
        '<a href="https://www.linkedin.com/feed/" target="_blank" rel="noopener" style="background:#fff;color:#cc1016;padding:6px 14px;border-radius:6px;text-decoration:none;font-weight:800;margin-left:8px">Sign in to LinkedIn →</a>' +
        '<a href="/troubleshooting.html" style="color:#fff;text-decoration:underline;font-weight:600;font-size:12px;margin-left:4px">what this means</a>'
      );
    } catch (e) { /* never block the page on this */ }
  }

  if (document.readyState !== 'loading') decide();
  else document.addEventListener('DOMContentLoaded', decide);
})();

(function () {
  var NAV = [
    { key: 'dashboard',  label: 'My Dashboard', href: '/dashboard.html',  icon: '<rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/>' },
    { key: 'summary',    label: 'My Summary',   href: '/summary.html',    icon: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>' },
    { key: 'my-ssi',     label: 'My SSI',       href: '/my-ssi.html',     icon: '<circle cx="12" cy="12" r="9"/><path d="M12 3v18M3 12h18"/>' },
    { key: 'growth',     label: 'My Growth',    href: '/growth.html',     icon: '<path d="M3 17l6-6 4 4 8-8"/><path d="M17 7h4v4"/>' },
    { key: 'campaigns',  label: 'My Campaigns', href: '/campaigns.html',  icon: '<path d="M3 11l18-8-8 18-2-8-8-2z"/>', arrow: true },
    { key: 'my-data',    label: 'My Data',      href: '/my-data.html',    icon: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/>' },
    { key: 'log',        label: 'Collection Log', href: '/log.html',      icon: '<path d="M4 4h16v16H4z"/><path d="M8 8h8M8 12h8M8 16h5"/>' },
    { key: 'company',    label: 'My Company',   href: '/company.html',    icon: '<path d="M3 21h18"/><path d="M5 21V7l7-4 7 4v14"/>', arrow: true },
    { key: 'goals',      label: 'My Goals',     href: '/goals.html',      icon: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>' },
    { key: 'credits',    label: 'My Credits',   href: '/credits.html',    icon: '<rect x="2" y="6" width="20" height="13" rx="2"/><path d="M2 11h20"/><path d="M7 15h2M11 15h2"/>' },
    { key: 'account',    label: 'My Account',   href: '/account.html',    icon: '<circle cx="12" cy="7" r="4"/><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>' },
    { key: 'settings',   label: 'My Settings',  href: '/settings.html',   icon: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>' },
    { key: 'insights',   label: 'Intelligence', href: '/insights.html',   icon: '<path d="M12 2a7 7 0 0 0-4 12.7V17a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2v-2.3A7 7 0 0 0 12 2z"/><path d="M9 22h6"/>', tier: 'gold' }
  ];
  var SECONDARY = [
    { key: 'milestones',      label: 'Milestones',      href: '/milestones.html' },
    { key: 'benchmarks',      label: 'Benchmarks',      href: '/benchmarks.html' },
    { key: 'pricing',         label: 'Pricing',         href: '/pricing.html' },
    { key: 'troubleshooting', label: 'Troubleshooting', href: '/troubleshooting.html' },
    { key: 'logout',          label: 'Logout',          href: '/' }
  ];
  var BRAND_SVG = '<img src="/logo-mark.png" alt="Linalysis" style="width:28px;height:28px;object-fit:contain;vertical-align:middle" />';

  function renderSidebar() {
    var el = document.getElementById('sidebar');
    if (!el) return;
    var active = el.dataset.active || '';
    var brand = '<a class="brand" href="/">' + BRAND_SVG + 'Linalysis</a>';
    var curPlan = (window.Plan && window.Plan.current()) || 'gold';
    var rank = { silver: 1, gold: 2, platinum: 3 };
    var primary = NAV.map(function (i) {
      var lock = '';
      if (i.tier && rank[curPlan] < rank[i.tier]) {
        lock = '<span title="' + i.tier + ' feature" style="font-size:11px;margin-left:auto;margin-right:4px;opacity:0.7">\u{1F512}</span>';
      }
      var arrowHTML = i.arrow ? '<span style="color:var(--text-muted);font-size:14px">&rsaquo;</span>' : '';
      return '<a class="nav-item' + (i.key === active ? ' active' : '') + '" href="' + i.href + '">' +
        '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' + i.icon + '</svg>' +
        '<span style="flex:1">' + i.label + '</span>' + lock + arrowHTML +
        '</a>';
    }).join('');
    var secondary = SECONDARY.map(function (i) {
      var style = i.key === 'logout' ? ' style="color:var(--text-muted)"' : '';
      return '<a class="nav-item' + (i.key === active ? ' active' : '') + '" href="' + i.href + '"' + style + '>' + i.label + '</a>';
    }).join('');
    var footer = '<div class="nav-spacer"></div><div style="padding:0 4px 8px">' + secondary + '</div><div class="sidebar-footer"><div>&copy; 2026 Linalysis <span class="nav-site-version"></span></div></div>';
    el.innerHTML = brand + '<div class="nav-group">' + primary + '</div>' + footer;
    // 2026-11-19 (v0.3.9): visible version line, same value as /version.txt and /api/health.
    try {
      fetch('/version.txt', { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (t) {
        var v = String(t || '').trim(), s = el.querySelector('.nav-site-version');
        if (s && /^\d+\.\d+\.\d+$/.test(v)) s.textContent = '· v' + v;
      }).catch(function () {});
    } catch (e) {}
  }

  function addBuildBadge() {
    if (document.getElementById('linalysis-build-badge')) return;
    var el = document.createElement('div');
    el.id = 'linalysis-build-badge';
    el.style.cssText = 'position:fixed;bottom:10px;right:12px;z-index:200;font-family:SFMono-Regular,Consolas,monospace;font-size:11px;font-weight:600;color:#fff;background:#FE1B04;padding:6px 12px;border-radius:8px;cursor:pointer;user-select:none;box-shadow:0 4px 12px rgba(254,27,4,0.35);letter-spacing:0.02em';
    el.textContent = 'Build ' + LINALYSIS_BUILD;
    el.title = 'Click to copy build stamp';
    el.onclick = function () {
      try { navigator.clipboard && navigator.clipboard.writeText(LINALYSIS_BUILD); el.style.color = '#FE1B04'; setTimeout(function(){ el.style.color='#6e6e73'; }, 1200); } catch (e) {}
    };
    document.body.appendChild(el);
  }

  function addHealthBadge() {
    var avatar = document.querySelector('.topbar .topbar-right .avatar');
    if (!avatar) return;
    if (avatar.parentElement.querySelector('.linalysis-health')) return;
    var score = null;
    try { score = localStorage.getItem('linalysis_health_score'); } catch (e) {}
    var badge = document.createElement('a');
    badge.className = 'linalysis-health';
    badge.href = '/troubleshooting.html';
    badge.style.cssText = 'padding:5px 11px;border-radius:999px;font-size:12px;font-weight:700;text-decoration:none;margin-right:2px;display:inline-flex;align-items:center;gap:4px';
    badge.title = 'Troubleshooting health';
    if (score === null || score === '') {
      badge.style.background = '#e5e7eb'; badge.style.color = '#6e6e73';
      badge.textContent = 'Run check';
    } else {
      var pct = parseInt(score, 10);
      if (pct >= 90) { badge.style.background = '#e6f4ea'; badge.style.color = '#057642'; }
      else if (pct >= 70) { badge.style.background = '#fff4e5'; badge.style.color = '#b76b00'; }
      else { badge.style.background = '#fdecea'; badge.style.color = '#cc1016'; }
      badge.textContent = pct + '%';
    }
    avatar.parentElement.insertBefore(badge, avatar);
  }

  function addPlanChip() {
    var avatar = document.querySelector('.topbar .topbar-right .avatar');
    if (!avatar) return;
    if (avatar.parentElement.querySelector('.linalysis-plan-chip')) return;
    if (!window.Plan) return;
    var plan = window.Plan.current();
    var info = window.Plan.PLANS[plan];
    var chip = document.createElement('span');
    chip.className = 'linalysis-plan-chip';
    chip.style.cssText = 'padding:4px 9px;border-radius:999px;font-size:11px;font-weight:700;margin-right:6px;border:1px solid ' + info.color + '33;background:' + info.color + '14;color:' + info.color;
    chip.textContent = info.label;
    chip.title = info.label + ' plan — switch via the chip at bottom-left';
    avatar.parentElement.insertBefore(chip, avatar);
  }

  function addViewerChip() {
    var avatar = document.querySelector('.topbar .topbar-right .avatar');
    if (!avatar) return;
    var existing = avatar.parentElement.querySelector('.linalysis-viewer-chip');
    var viewer = !!(window.LinalysisCollecting && window.LinalysisCollecting.isViewer());
    if (!viewer) { if (existing) existing.remove(); return; }
    if (existing) return;
    var chip = document.createElement('a');
    chip.className = 'linalysis-viewer-chip';
    chip.href = '/account.html#collecting';
    chip.style.cssText = 'padding:4px 9px;border-radius:999px;font-size:11px;font-weight:700;margin-right:6px;text-decoration:none;border:1px solid #d4d4d8;background:#f4f4f5;color:#52525b;display:inline-flex;align-items:center;gap:4px';
    chip.textContent = '\u{1F441} Viewing only';
    chip.title = 'This computer does not collect — no Chrome extension needed here. Click to change.';
    avatar.parentElement.insertBefore(chip, avatar);
  }

  function addAuthChip() {
    var avatar = document.querySelector('.topbar .topbar-right .avatar');
    if (!avatar) return;
    if (avatar.parentElement.querySelector('.linalysis-auth')) return;
    if (typeof LinalysisAPI === 'undefined') return;
    var chip = document.createElement('span');
    chip.className = 'linalysis-auth';
    chip.style.cssText = 'font-size:12px;color:#6e6e73;margin-right:8px;display:inline-flex;align-items:center;gap:6px';
    chip.innerHTML = '<span style="opacity:.6">Checking...</span>';
    avatar.parentElement.insertBefore(chip, avatar);
    LinalysisAPI.me().then(function (d) {
      // Impersonation banner — show on every page when this session is impersonated
      if (d.user.impersonator_email && !document.getElementById('linalysis-impersonate-banner')) {
        var banner = document.createElement('div');
        banner.id = 'linalysis-impersonate-banner';
        banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:300;background:#FE1B04;color:#fff;padding:8px 16px;display:flex;justify-content:space-between;align-items:center;font-size:13px;font-weight:700;box-shadow:0 2px 8px rgba(0,0,0,0.15)';
        banner.innerHTML = '<span>👁 Impersonating <strong>' + d.user.email + '</strong> as admin <strong>' + d.user.impersonator_email + '</strong></span><button id="exit-impersonate-btn" style="background:#fff;color:#FE1B04;border:none;padding:5px 12px;border-radius:6px;font-weight:700;cursor:pointer;font-size:12px">Exit impersonation</button>';
        document.body.insertBefore(banner, document.body.firstChild);
        document.body.style.paddingTop = banner.offsetHeight + 'px';
        document.getElementById('exit-impersonate-btn').onclick = function(){
          LinalysisAPI.post('/api/admin/exit-impersonate', {}).finally(function(){ location.href = '/admin.html'; });
        };
      }
      // Admin link — only visible to admins (insert after sidebar render)
      if (d.user.is_admin) {
        var sidebar = document.getElementById('sidebar');
        if (sidebar && !sidebar.querySelector('[href="/admin.html"]')) {
          var ng = sidebar.querySelector('.nav-group');
          if (ng) {
            var a = document.createElement('a');
            a.className = 'nav-item';
            a.href = '/admin.html';
            a.style.cssText = 'border-top:1px solid var(--border);margin-top:6px;padding-top:10px;color:var(--brand);font-weight:700';
            a.innerHTML = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 1l9 4v6c0 5.5-3.8 10.7-9 12-5.2-1.3-9-6.5-9-12V5l9-4z"/></svg><span style="flex:1">Admin</span>';
            ng.appendChild(a);
          }
        }
      }
      // The round avatar in every page's topbar was hardcoded markup ("O", title="Olivier"),
      // so every signed-in user saw the owner's initial. Paint it from the session instead.
      try {
        var who = d.user.full_name || (d.user.email || '').split('@')[0] || '';
        avatar.title = d.user.email || 'Your account';
        if (d.user.linkedin_picture) {
          avatar.textContent = '';
          avatar.style.overflow = 'hidden';
          var pic = document.createElement('img');
          pic.src = d.user.linkedin_picture; pic.alt = ''; pic.referrerPolicy = 'no-referrer';
          pic.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block';
          avatar.appendChild(pic);
        } else {
          avatar.textContent = (who.trim()[0] || '·').toUpperCase();
        }
      } catch (e) {}
      var liBadge = d.user.linkedin_sub
        ? '<span title="Signed in via LinkedIn" style="display:inline-flex;align-items:center;gap:3px;padding:2px 6px;background:#e7f0fa;color:#0a66c2;border-radius:999px;font-size:10px;font-weight:700"><svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor"><path d="M20.45 20.45h-3.55v-5.57c0-1.33-.03-3.04-1.85-3.04-1.85 0-2.14 1.45-2.14 2.94v5.67H9.35V9h3.41v1.56h.05c.48-.9 1.64-1.85 3.37-1.85 3.6 0 4.27 2.37 4.27 5.46v6.28zM5.34 7.43a2.06 2.06 0 1 1 0-4.13 2.06 2.06 0 0 1 0 4.13zM7.12 20.45H3.56V9h3.56v11.45zM22.23 0H1.77C.79 0 0 .77 0 1.73v20.54C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.73V1.73C24 .77 23.2 0 22.22 0z"/></svg>LinkedIn</span>'
        : '';
      chip.innerHTML = '<span style="color:#057642">●</span> <span style="font-size:1.05rem;font-weight:700;line-height:1.25;color:#1d1d1f;display:inline-block;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + d.user.email + '</span>' + liBadge + '<a href="#" data-logout style="color:#6e6e73;text-decoration:none;margin-left:6px">Logout</a>';
      chip.querySelector('[data-logout]').onclick = function (e) {
        e.preventDefault();
        LinalysisAPI.logout().finally(function () { location.href = '/'; });
      };
    }).catch(function (err) {
      if (err && err.status === 401) {
        chip.innerHTML = '<a href="/login.html" style="color:#FE1B04;text-decoration:none;font-weight:600">Sign in</a>';
      } else {
        chip.innerHTML = '<span style="opacity:.5" title="API unreachable">demo</span>';
      }
    });
  }

  function render() {
    try { renderSidebar(); } catch (e) { console.error('renderSidebar', e); }
    try { addBuildBadge(); } catch (e) { console.error('addBuildBadge', e); }
    try { addHealthBadge(); } catch (e) { console.error('addHealthBadge', e); }
    try { addPlanChip(); } catch (e) { console.error('addPlanChip', e); }
    try { addViewerChip(); } catch (e) { console.error('addViewerChip', e); }
    try { addAuthChip(); } catch (e) { console.error('addAuthChip', e); }
  }

  function ensureScript(src, id, cb) {
    if (document.getElementById(id)) { cb && cb(); return; }
    var s = document.createElement('script');
    s.id = id; s.src = src;
    s.onload = cb || null;
    s.onerror = cb || null;
    document.head.appendChild(s);
  }

  function boot() { ensureScript('/plan.js', 'linalysis-plan-js', render); }

  if (document.readyState !== 'loading') boot();
  else document.addEventListener('DOMContentLoaded', boot);

  // Flipping the radio on My Account repaints the chip and clears the banner
  // without a reload.
  window.addEventListener('linalysis-collecting-changed', function (e) {
    try { addViewerChip(); } catch (err) {}
    if (e && e.detail && e.detail.on === false) {
      var b = document.getElementById('lin-ext-banner');
      if (b) { b.remove(); document.body.style.paddingTop = ''; }
    }
  });
})();

// build-stamp 1777420658
// build-stamp 1777423605
// admin-build 1777513846
