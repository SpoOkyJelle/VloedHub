// ── Stookefficiëntie: labels op dagen ──
// Beheer van herbruikbare labels (bijv. "thuiswerkdag") en het plakken ervan op losse dagen, plus een
// vergelijking van het gasverbruik per label t.o.v. de ongelabelde dagen. De gasdata komt uit de
// bestaande efficiency-API; de labels en dag-koppelingen uit /api/heating/labels.

var heatLabels = { labels: [], days: {} };
var heatDays = [];   // rijen uit /api/heating/efficiency, nieuwste eerst

var NL_WD = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
var NL_MO = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
function heatDateLabel(iso) {
  var p = iso.split('-');
  var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  return NL_WD[d.getDay()] + ' ' + Number(p[2]) + ' ' + NL_MO[Number(p[1]) - 1];
}

function loadHeatingLabels() {
  if (!document.getElementById('heat-label-list')) return;
  Promise.all([
    fetch('/api/heating/labels').then(function (r) { return r.json(); }),
    fetch('/api/heating/efficiency?days=60').then(function (r) { return r.json(); })
  ]).then(function (res) {
    heatLabels = (res[0] && Array.isArray(res[0].labels) && res[0].days) ? res[0] : { labels: [], days: {} };
    var rows = (res[1] && res[1].days) || [];
    heatDays = rows.slice().sort(function (a, b) { return a.day < b.day ? 1 : -1; });
    renderHeatLabelList();
    renderHeatCompare();
    renderHeatDays();
  }).catch(function () {});
}

function renderHeatLabelList() {
  var el = document.getElementById('heat-label-list');
  if (!el) return;
  if (!heatLabels.labels.length) { el.innerHTML = '<div class="empty-note">Nog geen labels. Maak er hieronder een aan.</div>'; return; }
  el.innerHTML = heatLabels.labels.map(function (l) {
    return '<span class="heat-chip" style="--chip:' + l.color + '"><span class="heat-dot"></span>' + escHtml(l.name) +
      '<button class="heat-chip-x" onclick="deleteHeatLabel(\'' + l.id + '\')" aria-label="Verwijder label ' + escHtml(l.name) + '"><i class="fa-solid fa-xmark"></i></button></span>';
  }).join('');
}

function createHeatLabel(e) {
  if (e) e.preventDefault();
  var input = document.getElementById('heat-label-name');
  var name = (input && input.value || '').trim();
  if (!name) return false;
  fetch('/api/heating/labels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name }) })
    .then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.ok) { input.value = ''; loadHeatingLabels(); }
    }).catch(function () {});
  return false;
}

function deleteHeatLabel(id) {
  fetch('/api/heating/labels/' + encodeURIComponent(id), { method: 'DELETE' })
    .then(function (r) { return r.json(); }).then(function () { loadHeatingLabels(); }).catch(function () {});
}

function toggleHeatDayLabel(day, id) {
  var cur = (heatLabels.days[day] || []).slice();
  var i = cur.indexOf(id);
  if (i === -1) cur.push(id); else cur.splice(i, 1);
  // meteen bijwerken zodat de chip direct reageert; de server bevestigt daarna
  if (cur.length) heatLabels.days[day] = cur; else delete heatLabels.days[day];
  renderHeatDays();
  renderHeatCompare();
  fetch('/api/heating/labels/day', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ day: day, ids: cur }) })
    .then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.ok && d.days) { heatLabels.days = d.days; renderHeatDays(); renderHeatCompare(); }
    }).catch(function () {});
}

function renderHeatDays() {
  var el = document.getElementById('heat-label-days');
  if (!el) return;
  if (!heatLabels.labels.length) { el.innerHTML = '<div class="empty-note">Maak eerst een label aan, dan kun je het hier op dagen plakken.</div>'; return; }
  if (!heatDays.length) { el.innerHTML = '<div class="empty-note">Nog geen stookdagen met data.</div>'; return; }
  el.innerHTML = heatDays.map(function (row) {
    var day = row.day;
    var ids = heatLabels.days[day] || [];
    var val = row.m3_per_hdd != null ? nlNum(row.m3_per_hdd, 3) + ' m³/graaddag'
            : (row.gas != null ? nlNum(row.gas, 2) + ' m³ gas' : 'geen data');
    var chips = heatLabels.labels.map(function (l) {
      var on = ids.indexOf(l.id) !== -1;
      return '<button class="heat-chip heat-chip-toggle' + (on ? ' on' : '') + '" style="--chip:' + l.color + '" aria-pressed="' + on +
        '" onclick="toggleHeatDayLabel(\'' + day + '\',\'' + l.id + '\')"><span class="heat-dot"></span>' + escHtml(l.name) + '</button>';
    }).join('');
    return '<div class="heat-day"><div class="heat-day-head"><span class="heat-day-date">' + heatDateLabel(day) +
      '</span><span class="heat-day-val">' + val + '</span></div><div class="heat-day-chips">' + chips + '</div></div>';
  }).join('');
}

function renderHeatCompare() {
  var el = document.getElementById('heat-label-compare');
  if (!el) return;
  if (!heatLabels.labels.length) { el.innerHTML = '<div class="empty-note">Nog geen labels om te vergelijken.</div>'; return; }

  function stats(keep) {
    var effVals = [], gasVals = [];
    heatDays.forEach(function (row) {
      if (!keep(row.day)) return;
      if (row.m3_per_hdd != null) effVals.push(Number(row.m3_per_hdd));
      if (row.gas != null) gasVals.push(Number(row.gas));
    });
    function avg(a) { return a.length ? a.reduce(function (x, y) { return x + y; }, 0) / a.length : null; }
    return { n: gasVals.length, eff: avg(effVals), gas: avg(gasVals) };
  }

  var base = stats(function (day) { return !(heatLabels.days[day] && heatLabels.days[day].length); });
  var rows = heatLabels.labels.map(function (l) {
    return { label: l, s: stats(function (day) { return (heatLabels.days[day] || []).indexOf(l.id) !== -1; }) };
  }).filter(function (r) { return r.s.n > 0; });

  if (!rows.length) { el.innerHTML = '<div class="empty-note">Plak labels op dagen (hieronder) om de vergelijking te vullen.</div>'; return; }

  function fmtGas(v) { return v != null ? nlNum(v, 2) + ' m³' : '—'; }
  function fmtEff(v) { return v != null ? nlNum(v, 3) : '—'; }
  function delta(v) {
    if (v == null || base.eff == null || !base.eff) return '';
    var pct = Math.round((v / base.eff - 1) * 100);
    if (pct === 0) return '<span class="heat-delta heat-delta-flat">gelijk</span>';
    return '<span class="heat-delta ' + (pct > 0 ? 'heat-delta-up' : 'heat-delta-down') + '">' + (pct > 0 ? '+' : '') + pct + '%</span>';
  }

  var head = '<div class="heat-cmp-row heat-cmp-head"><span>Label</span><span>Dagen</span><span>Gas/dag</span><span>m³/graaddag</span></div>';
  var body = rows.map(function (r) {
    return '<div class="heat-cmp-row"><span class="heat-cmp-name"><span class="heat-dot" style="--chip:' + r.label.color + '"></span>' +
      escHtml(r.label.name) + '</span><span>' + r.s.n + '</span><span>' + fmtGas(r.s.gas) + '</span><span>' + fmtEff(r.s.eff) + delta(r.s.eff) + '</span></div>';
  }).join('');
  var baseRow = base.n > 0 ? '<div class="heat-cmp-row heat-cmp-base"><span class="heat-cmp-name">Overige dagen</span><span>' +
    base.n + '</span><span>' + fmtGas(base.gas) + '</span><span>' + fmtEff(base.eff) + '</span></div>' : '';

  el.innerHTML = '<div class="heat-cmp">' + head + body + baseRow + '</div>' +
    '<div class="power-sub heat-cmp-note">m³/graaddag is weer-gecorrigeerd — lager is zuiniger. Het percentage vergelijkt met de overige (ongelabelde) dagen.</div>';
}
