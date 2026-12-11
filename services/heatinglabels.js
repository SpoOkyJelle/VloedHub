// Labels voor de stookefficiëntie: herbruikbare etiketten (bijv. "thuiswerkdag") die je op losse dagen
// plakt, zodat je het gasverbruik van gelabelde dagen kunt vergelijken met de rest.
//
// Opslag in data/heating-labels.json (staat niet in git):
//   { labels: [ { id, name, color } ], days: { "YYYY-MM-DD": [labelId, ...] } }
// De vergelijking zelf rekent de client uit op basis van /api/heating/efficiency, zodat de gasdata
// maar op één plek leeft; hier bewaren we puur de labels en welke dag welke labels heeft.

var fs = require("fs");
var path = require("path");

var FILE = path.join(__dirname, "../data/heating-labels.json");

// Vaste tinten uit het dashboard-palet; nieuwe labels krijgen de eerste kleur die nog vrij is.
var PALETTE = ["#38BDF8", "#F43F5E", "#A78BFA", "#34D399", "#FBBF24", "#FB7185", "#60A5FA", "#F97316", "#2DD4BF", "#C084FC"];

var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
var MAX_NAME = 30;
var MAX_LABELS = 24;

function load() {
  try {
    var d = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (d && Array.isArray(d.labels) && d.days && typeof d.days === "object") return d;
  } catch (e) {}
  return { labels: [], days: {} };
}

function save(d) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(d, null, 2));
    return true;
  } catch (e) { return false; }
}

function cleanName(name) {
  return String(name == null ? "" : name).replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
}

function newId(existing) {
  var id;
  do { id = "l" + Math.random().toString(36).slice(2, 8); } while (existing.indexOf(id) !== -1);
  return id;
}

function pickColor(labels) {
  var used = {};
  labels.forEach(function (l) { used[l.color] = true; });
  for (var i = 0; i < PALETTE.length; i++) { if (!used[PALETTE[i]]) return PALETTE[i]; }
  return PALETTE[labels.length % PALETTE.length];
}

function get() { return load(); }

function addLabel(name) {
  var d = load();
  var clean = cleanName(name);
  if (!clean) return null;
  if (d.labels.length >= MAX_LABELS) return null;
  // zelfde naam (ongeacht hoofdletters) niet dubbel aanmaken
  var exists = d.labels.filter(function (l) { return l.name.toLowerCase() === clean.toLowerCase(); })[0];
  if (exists) return exists;
  var label = { id: newId(d.labels.map(function (l) { return l.id; })), name: clean, color: pickColor(d.labels) };
  d.labels.push(label);
  save(d);
  return label;
}

function removeLabel(id) {
  var d = load();
  var before = d.labels.length;
  d.labels = d.labels.filter(function (l) { return l.id !== id; });
  if (d.labels.length === before) return false;
  // het label van alle dagen afhalen; lege dagen verdwijnen helemaal
  Object.keys(d.days).forEach(function (day) {
    d.days[day] = d.days[day].filter(function (x) { return x !== id; });
    if (!d.days[day].length) delete d.days[day];
  });
  save(d);
  return true;
}

// Zet in één keer welke labels een dag heeft (ids). Onbekende ids vallen weg; leeg = dag wissen.
function setDay(day, ids) {
  if (!DATE_RE.test(String(day || ""))) return false;
  var d = load();
  var valid = {};
  d.labels.forEach(function (l) { valid[l.id] = true; });
  var list = (Array.isArray(ids) ? ids : []).filter(function (x, i, a) { return valid[x] && a.indexOf(x) === i; });
  if (list.length) d.days[day] = list; else delete d.days[day];
  save(d);
  return true;
}

function hasLabel(id) {
  return load().labels.some(function (l) { return l.id === String(id); });
}

// Eén label aan een dag toevoegen zonder de labels die er al op staan te wissen (anders dan setDay, dat
// de hele dag overschrijft). Zo mag het automatisch labelen (services/stokenauto) naast handmatige labels
// bestaan. Geeft false als de datum ongeldig is of het label niet (meer) bestaat.
function addDayLabel(day, id) {
  if (!DATE_RE.test(String(day || ""))) return false;
  var d = load();
  if (!d.labels.some(function (l) { return l.id === id; })) return false;
  var cur = d.days[day] || [];
  if (cur.indexOf(id) !== -1) return true;
  d.days[day] = cur.concat([id]);
  save(d);
  return true;
}

module.exports = { get: get, addLabel: addLabel, removeLabel: removeLabel, setDay: setDay, hasLabel: hasLabel, addDayLabel: addDayLabel };
