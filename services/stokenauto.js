// Automatisch stookdagen labelen op basis van aanwezigheid.
//
// Elke minuut wordt gekeken wie er thuis is (services/presence.homeNames: netwerk + tado-geofencing).
// Per kalenderdag houden we bij:
//   - seen: wie er die dag op enig moment thuis is geweest (voor "wie was er welke dag thuis")
//   - work: minuten thuis binnen het werkvenster (ma–vr, 09:00–17:00), per persoon
//   - day:  minuten thuis binnen het dagvenster (09:00–23:00), per persoon — voor het weekend
//
// Zodra iemand de drempel haalt, krijgt die dag éénmalig een label:
//   - doordeweeks: ≥ WORK_MIN minuten in het werkvenster  → het thuiswerk-label
//   - weekend:     ≥ WEEKEND_MIN minuten in het dagvenster → het weekend-label ("hele dag thuis")
// Eénmalig: is een label eenmaal gezet, dan plakken we het niet opnieuw als je het handmatig weghaalt.
//
// Opslag in data/stoken-auto.json (niet in git). Dagtijden zijn Amsterdam-lokaal, net als received_at in de
// database, zodat de dag-indeling gelijkloopt met /api/heating/efficiency (date(received_at)).

var fs = require("fs");
var path = require("path");
var time = require("../utils/time");
var presence = require("./presence");
var heatingLabels = require("./heatinglabels");

var FILE = path.join(__dirname, "../data/stoken-auto.json");

var SAMPLE_MS = 60 * 1000;                 // elke minuut kijken wie er thuis is
var WORK_START = 9, WORK_END = 17;         // werkdag-venster (ma–vr) voor een thuiswerkdag
var WORK_MIN = 120;                        // ≥ 2 u thuis in dat venster → thuiswerkdag
var DAY_START = 9, DAY_END = 23;           // dagvenster voor "hele dag thuis" (weekend)
var WEEKEND_MIN = 360;                     // ≥ 6 u thuis in dat venster → hele dag thuis
var MAX_STEP_MIN = 2 * (SAMPLE_MS / 60000);// na een hapering of herstart nooit meer dan dit per tik bijtellen
var KEEP_DAYS = 120;                       // zo veel dagen historie bewaren (efficiëntie toont er max 90)

var cfg = load();
var timer = null, lastTick = 0;

function load() {
  var d = {};
  try { d = JSON.parse(fs.readFileSync(FILE, "utf8")) || {}; } catch (e) {}
  return {
    enabled: !!d.enabled,
    workdayLabelId: d.workdayLabelId || null,
    weekendLabelId: d.weekendLabelId || null,
    log: d.log && typeof d.log === "object" ? d.log : {}
  };
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(cfg, null, 2));
  } catch (e) { console.error("[stoken-auto]", e.message); }
}

function entry(day) {
  var e = cfg.log[day];
  if (!e) e = cfg.log[day] = {};
  if (!e.work || typeof e.work !== "object") e.work = {};
  if (!e.day || typeof e.day !== "object") e.day = {};
  if (!Array.isArray(e.seen)) e.seen = [];
  if (!Array.isArray(e.applied)) e.applied = [];
  return e;
}

// 0 = zondag … 6 = zaterdag voor een "YYYY-MM-DD". Middag-UTC, zodat zomertijd de dag niet verschuift.
function weekdayOf(dateStr) { return new Date(dateStr + "T12:00:00Z").getUTCDay(); }
function isWeekend(dateStr) { var w = weekdayOf(dateStr); return w === 0 || w === 6; }

function reachedThreshold(perName, minMinutes) {
  return Object.keys(perName).some(function (n) { return perName[n] >= minMinutes; });
}

function prune() {
  var floor = time.dateAms(-KEEP_DAYS * 86400000);
  Object.keys(cfg.log).forEach(function (day) { if (day < floor) delete cfg.log[day]; });
}

function tick() {
  var now = Date.now();
  if (!cfg.enabled) { lastTick = now; return; }

  var stepMin = lastTick ? Math.min((now - lastTick) / 60000, MAX_STEP_MIN) : (SAMPLE_MS / 60000);
  lastTick = now;
  if (stepMin <= 0) return;

  var names = presence.homeNames();
  var stamp = time.now();                  // "YYYY-MM-DDTHH:MM:SS" Amsterdam-lokaal
  var day = stamp.slice(0, 10);
  var hour = parseInt(stamp.slice(11, 13), 10);
  var inWork = hour >= WORK_START && hour < WORK_END;
  var inDay = hour >= DAY_START && hour < DAY_END;

  var e = entry(day);
  var changed = false;

  names.forEach(function (name) {
    if (e.seen.indexOf(name) === -1) { e.seen.push(name); changed = true; }
    if (inWork) { e.work[name] = Math.round(((e.work[name] || 0) + stepMin) * 100) / 100; changed = true; }
    if (inDay) { e.day[name] = Math.round(((e.day[name] || 0) + stepMin) * 100) / 100; changed = true; }
  });

  // Drempels toetsen en de dag éénmalig labelen
  var weekend = isWeekend(day);
  if (!weekend && cfg.workdayLabelId && e.applied.indexOf(cfg.workdayLabelId) === -1 && reachedThreshold(e.work, WORK_MIN)) {
    if (heatingLabels.addDayLabel(day, cfg.workdayLabelId)) { e.applied.push(cfg.workdayLabelId); changed = true; }
  }
  if (weekend && cfg.weekendLabelId && e.applied.indexOf(cfg.weekendLabelId) === -1 && reachedThreshold(e.day, WEEKEND_MIN)) {
    if (heatingLabels.addDayLabel(day, cfg.weekendLabelId)) { e.applied.push(cfg.weekendLabelId); changed = true; }
  }

  if (changed) { prune(); save(); }
}

// Wie er welke dag thuis was: { "YYYY-MM-DD": ["Naam", ...] }, alleen dagen met iemand thuis
function presenceDays() {
  var out = {};
  Object.keys(cfg.log).forEach(function (day) {
    var s = cfg.log[day].seen || [];
    if (s.length) out[day] = s.slice();
  });
  return out;
}

function getConfig() {
  return {
    enabled: cfg.enabled,
    workdayLabelId: cfg.workdayLabelId,
    weekendLabelId: cfg.weekendLabelId,
    workWindow: [WORK_START, WORK_END], workMinutes: WORK_MIN,
    dayWindow: [DAY_START, DAY_END], weekendMinutes: WEEKEND_MIN,
    days: presenceDays()
  };
}

// Alleen een label-id dat echt (nog) bestaat; "" of null zet die categorie uit
function cleanId(v) {
  v = v == null ? "" : String(v);
  if (!v) return null;
  return heatingLabels.hasLabel(v) ? v : null;
}

function setConfig(data) {
  if (!data || typeof data !== "object") return null;
  if (typeof data.enabled === "boolean") cfg.enabled = data.enabled;
  if ("workdayLabelId" in data) cfg.workdayLabelId = cleanId(data.workdayLabelId);
  if ("weekendLabelId" in data) cfg.weekendLabelId = cleanId(data.weekendLabelId);
  save();
  // meteen beginnen met tellen vanaf nu, zonder de pauze sinds de vorige tik mee te rekenen
  if (cfg.enabled) lastTick = Date.now();
  return getConfig();
}

function start() {
  lastTick = cfg.enabled ? Date.now() : 0;
  clearInterval(timer);
  timer = setInterval(tick, SAMPLE_MS);
}

module.exports = { start: start, tick: tick, getConfig: getConfig, setConfig: setConfig };
