// Factual report model shared by previews and exports. No synthetic observations.
(function () {
  function build(type, now) {
    var S = window.Stats;
    if (!S || !S.dates().length) return null;
    var days = type === 'weekly' ? 7 : 30;
    var to = (now || new Date()).toISOString().slice(0, 10);
    var from = new Date(Date.parse(to) - days * 86400000).toISOString().slice(0, 10);
    var keys = Object.keys(S.METRICS);
    var metrics = keys.map(function (key) {
      var points = S.observations(key).filter(function (p) { return p.date >= from && p.date <= to; });
      var first = points[0], last = points[points.length-1];
      var all = S.observations(key).filter(function (p) { return p.date <= to; });
      var latest = all[all.length-1];
      return {
        key: key, label: S.METRICS[key].label, higherIsBetter: S.METRICS[key].higher_is_better,
        value: last ? last.value : null, first: first ? first.value : null,
        change: points.length > 1 ? last.value-first.value : null,
        from: first ? first.date : null, to: last ? last.date : null,
        count: points.length, points: points.map(function (p) { return { date: p.date, value: p.value }; }),
        lastCapture: latest ? latest.date : null,
        status: !points.length ? (latest ? 'stale' : 'missing') : points.length === 1 ? 'single' : 'measured'
      };
    });
    var measured = metrics.filter(function (m) { return m.count; });
    var captureDays = S.dates().filter(function (d) { return d >= from && d <= to; });
    var missing = metrics.filter(function (m) { return !m.count; });
    var actions = [];
    if (missing.length) actions.push({ title: 'Restore missing collection', body: missing.map(function (m) { return m.label; }).join(', ') + ': no capture in this period. Check collection status and LinkedIn sign-in in My Account. For company metrics, verify the selected Page and admin access.' });
    if (measured.some(function (m) { return m.count === 1; })) actions.push({ title: 'Build a comparison baseline', body: 'Some metrics have one snapshot. Keep daily collection running; a change requires at least two dated observations.' });
    var name = (window.LINALYSIS_DATA.meta || {}).company_name || (window.LINALYSIS_DATA.meta || {}).full_name || 'Your account';
    var narrative = [captureDays.length + ' capture dates between ' + from + ' and ' + to + '. Changes compare each metric’s first and last actual observation within this window.'];
    ['connections', 'co_followers', 'views', 'co_impressions'].forEach(function (key) {
      var m = metrics.find(function (m) { return m.key === key; });
      if (m.change != null) narrative.push(m.label + ': ' + m.first.toLocaleString('en-US') + ' → ' + m.value.toLocaleString('en-US') + ' (' + (m.change > 0 ? '+' : '') + m.change.toLocaleString('en-US') + '), measured from ' + m.from + ' to ' + m.to + ' across ' + m.count + ' captures.');
    });
    narrative.push('Visitors, impressions, searches and new followers are snapshots of LinkedIn’s displayed reporting windows. They are not daily totals and are not added together.');
    return {
      type: type, title: (type === 'weekly' ? 'Weekly recap' : 'Monthly deep-dive') + ' — ' + name + ' — ' + to,
      generatedAt: (now || new Date()).toISOString(), period: { from: from, to: to, days: days },
      full_name: name, metrics: metrics, captureDays: captureDays.length,
      headline: measured.length + ' of ' + metrics.length + ' metrics captured in this period',
      narrative: narrative,
      tips: actions, anomalies: [], streak: null,
      kpis: ['connections', 'views', 'ssi', 'co_followers', 'co_visitors', 'co_impressions'].map(function (key) {
        var m = metrics.find(function (m) { return m.key === key; });
        return { label: m.label, value: m.value == null ? '—' : m.value.toLocaleString('en-US'), delta: m.change,
          dir: m.change == null || m.change === 0 ? 'flat' : ((m.change > 0) === m.higherIsBetter ? 'up' : 'down') };
      })
    };
  }
  window.ReportData = { build: build };
})();
