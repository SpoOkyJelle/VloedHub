var fs = require("fs");
var path = require("path");
var tapo = require("./tapo");
var db = require("../db/setup");
var time = require("../utils/time");
var discord = require("./discord");
var modules = require("./modules");
var prices = require("./prices");

// Brouwregeling (mede/wijn/bier): houd de gistingstemperatuur op peil door een warmtemat (Tapo P115) aan
// en uit te schakelen op basis van een T310-temperatuursensor. Beide hangen aan dezelfde Tapo-koppeling
// (services/tapo.js leent de login uit); de sensor lezen we uit de laatste hub-poll.
//
// Regeling = een thermostaat met hysterese rond een streefpunt:
//   temp <= target - hyst   → mat AAN
//   temp >= target + hyst   → mat UIT
//   ertussenin              → stand aanhouden (voorkomt snel aan/uit-klikken)
// Daarbovenop een harde bovengrens (de top van de gistband, standaard 23 °C): daar gaat de mat sowieso uit,
// zodat een te hoge gist niet nóg verder wordt gestookt. Ontbreekt de meting, dan gaat de mat UIT — nooit
// blind doorstoken zonder temperatuur.

var CONFIG_FILE = path.join(__dirname, "../data/brouwen.json");

var CONTROL_MS = 2 * 60 * 1000;   // elke 2 minuten bijsturen (gisting is traag; dit voorkomt onnodig klikken)

// Grenzen waarbinnen de instellingen mogen vallen (de gistband zelf is 18–23 voor Mangrove Jack's M05).
var BOUNDS = { target: [10, 30], hyst: [0.2, 3], bandLow: [5, 35], bandHigh: [10, 40], matWatts: [1, 500], alertMin: [5, 720] };

var ABV_FACTOR = 131.25;          // standaard omrekenfactor SG-verschil → alcohol-% (vol)
var SG_RANGE = [0.980, 1.200];    // geldige hydrometerwaarden

var DEFAULT = {
  enabled: false,
  plugIp: null,          // IP van de P115 onder de warmtemat
  sensorId: null,        // device_id van de T310 bij het gistvat (leeg = eerste beschikbare sensor)
  target: 20.5,          // streeftemperatuur
  hyst: 0.5,             // hysterese rond het streefpunt
  bandLow: 18,           // onderkant veilige gistband (alleen ter info op de pagina)
  bandHigh: 23,          // bovenkant gistband = harde "mat uit"-grens
  matWatts: 25,          // nominaal vermogen van de warmtemat (voor de energieschatting bij ontbrekende meting)
  notify: true,          // Discord-melding als de gisting te lang buiten de band zit
  alertMin: 30,          // zoveel minuten aaneengesloten buiten de band vóór een melding
  // startedAt/finishedAt: wanneer de gisting begon en (optioneel) is afgerond. gravity: hydrometermetingen
  // [{ at, sg }], oplopend in tijd — de eerste is het begin-SG (OG), de laatste het actuele/eind-SG (FG).
  recipe: { name: "Mede", yeast: "Mangrove Jack's M05", startedAt: null, finishedAt: null, gravity: [] }
};

// Live stand (niet op schijf): wat de regeling het laatst zag en deed.
var live = {
  temp: null,            // laatst afgelezen gistingstemperatuur
  sensorRoom: null,      // naam van de gebruikte sensor
  sensorOk: false,       // was er een verse meting?
  matOn: false,          // of de mat volgens ons aan staat
  desired: false,        // gewenste stand van de laatste tick
  watts: null,           // vermogen van de P115
  plugError: null,       // laatste fout bij het schakelen/aflezen van de stekker
  updated: null,         // wanneer de regeling voor het laatst draaide (ms)
  outSince: null,        // sinds wanneer (ms) de temp buiten de band zit (voor de waarschuwing)
  lastAlert: 0           // wanneer (ms) de laatste buiten-de-band-melding is gestuurd
};

var controlTimer = null, generation = 0;

function load() {
  var cfg;
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch (e) { cfg = {}; }
  var out = Object.assign({}, DEFAULT, cfg);
  out.recipe = Object.assign({}, DEFAULT.recipe, cfg.recipe || {});
  out.recipe.gravity = Array.isArray(out.recipe.gravity) ? out.recipe.gravity.slice() : [];
  return out;
}

function save(cfg) {
  var dir = path.dirname(CONFIG_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// De T310 die bij het gistvat hangt: de gekozen sensor, anders de eerste beschikbare.
function pickSensor(cfg) {
  var list = tapo.getSensors();
  if (!list.length) return null;
  if (cfg.sensorId) {
    for (var i = 0; i < list.length; i++) if (list[i].id === cfg.sensorId) return list[i];
  }
  return list[0];
}

// Beslis de gewenste stand uit de temperatuur en de huidige stand (hysterese).
function decide(cfg, temp) {
  if (temp == null) return false;                 // geen meting → niet blind stoken
  if (temp >= cfg.bandHigh) return false;         // harde bovengrens van de gistband
  if (temp >= cfg.target + cfg.hyst) return false;
  if (temp <= cfg.target - cfg.hyst) return true;
  return live.matOn;                              // binnen de hysterese: stand aanhouden
}

function logReading(cfg) {
  db.run(
    "INSERT INTO brew_readings (received_at, temp_c, target_low, target_high, mat_on, watts) VALUES (?,?,?,?,?,?)",
    [time.now(), live.temp, cfg.target - cfg.hyst, cfg.target + cfg.hyst, live.matOn ? 1 : 0, live.watts],
    function() {}
  );
}

// Eén regel-tick: sensor aflezen, stand bepalen, de mat (de)schakelen en loggen.
function tick() {
  var cfg = load();
  live.updated = Date.now();

  if (!cfg.enabled) {
    // Uitgeschakeld: zet de mat één keer uit als we denken dat hij aan staat, en regel verder niets
    // (geen doorlopend schakelen/loggen zolang de regeling uit blijft).
    live.desired = false;
    live.sensorOk = false;
    if (cfg.plugIp && live.matOn !== false) {
      tapo.setPlugAt(cfg.plugIp, false, function(err) {
        if (err) live.plugError = err; else { live.plugError = null; live.matOn = false; live.watts = null; }
      });
    }
    return;
  }

  var sensor = pickSensor(cfg);
  live.sensorRoom = sensor ? sensor.room : null;
  var temp = sensor && sensor.online && sensor.temp != null ? sensor.temp : null;
  live.temp = temp;
  live.sensorOk = temp != null;

  var desired = decide(cfg, temp);
  live.desired = desired;

  checkAlert(cfg, temp);

  if (!cfg.plugIp) { live.plugError = "geen stekker ingesteld"; return; }
  enforce(cfg, desired);
}

// Waarschuw (via Discord + meldingen) als de gisting te lang buiten de gistband zit. Eén melding per keer
// dat hij buiten de band schiet, met een ruime cooldown, zodat het niet gaat spammen.
function checkAlert(cfg, temp) {
  var now = Date.now();
  var out = temp != null && (temp < cfg.bandLow || temp >= cfg.bandHigh);
  if (!out) { live.outSince = null; return; }
  if (!live.outSince) live.outSince = now;
  if (!cfg.notify) return;
  if (now - live.outSince < cfg.alertMin * 60000) return;      // nog niet lang genoeg buiten de band
  if (now - live.lastAlert < Math.max(cfg.alertMin, 60) * 60000) return;  // cooldown
  live.lastAlert = now;
  var mins = Math.round((now - live.outSince) / 60000);
  var how = temp < cfg.bandLow ? "te koud" : "te warm";
  var name = (cfg.recipe && cfg.recipe.name) || "De gisting";
  discord.notify("brouwen", "🍯 **" + name + " " + how + "** — " + temp.toFixed(1).replace(".", ",") +
    " °C, al " + mins + " min buiten " + cfg.bandLow + "–" + cfg.bandHigh + " °C.");
}

// De gewenste stand afdwingen op de P115 (elke tick, zodat een extern omgezette of herstarte stekker
// zichzelf herstelt), daarna het werkelijke vermogen aflezen en de meting wegschrijven.
function enforce(cfg, desired) {
  tapo.setPlugAt(cfg.plugIp, desired, function(err) {
    if (err) { live.plugError = err; logReading(cfg); return; }
    live.matOn = desired;
    tapo.readPlugAt(cfg.plugIp, function(rerr, state) {
      if (rerr) { live.plugError = rerr; }
      else {
        live.plugError = null;
        live.watts = state.watts;
        if (state.on != null) live.matOn = state.on;
      }
      logReading(cfg);
    });
  });
}

function schedule() {
  clearTimeout(controlTimer);
  var gen = generation;
  controlTimer = setTimeout(function() {
    if (gen !== generation) return;
    tick();
    schedule();
  }, CONTROL_MS);
}

function start() {
  generation++;
  clearTimeout(controlTimer);
  tick();        // meteen één keer regelen bij het opstarten
  schedule();
}

// Nu meteen een tick draaien (na een instelling of op verzoek van de pagina).
function refreshNow() { tick(); }

// ── Gisting starten / afronden ────────────────────────────────────────────────
// Start = nu, en de regeling meteen aanzetten zodat de mat de temperatuur oppakt. Een lopende gisting
// afronden wist de eindtijd niet, maar legt hem vast; opnieuw starten begint een verse batch.
function startFermentation() {
  var cfg = load();
  cfg.recipe.startedAt = time.now();
  cfg.recipe.finishedAt = null;
  cfg.enabled = true;
  save(cfg);
  start();
  return cfg.recipe;
}

function finishFermentation() {
  var cfg = load();
  if (!cfg.recipe.startedAt) return false;
  cfg.recipe.finishedAt = time.now();
  save(cfg);
  return cfg.recipe;
}

// ── Hydrometer (SG → alcohol) ────────────────────────────────────────────────
function validSg(v) { v = Number(v); return isFinite(v) && v >= SG_RANGE[0] && v <= SG_RANGE[1]; }

// Een meting toevoegen: { at: "YYYY-MM-DD", sg }. Lijst blijft oplopend op datum gesorteerd.
function addGravity(opts) {
  if (!opts || !validSg(opts.sg)) return false;
  var cfg = load();
  var at = (opts.at && /^\d{4}-\d{2}-\d{2}$/.test(opts.at)) ? opts.at : time.todayAms();
  cfg.recipe.gravity.push({ at: at, sg: Math.round(Number(opts.sg) * 1000) / 1000 });
  cfg.recipe.gravity.sort(function(a, b) { return a.at < b.at ? -1 : (a.at > b.at ? 1 : 0); });
  save(cfg);
  return true;
}

function removeGravity(index) {
  index = parseInt(index, 10);
  var cfg = load();
  if (!(index >= 0 && index < cfg.recipe.gravity.length)) return false;
  cfg.recipe.gravity.splice(index, 1);
  save(cfg);
  return true;
}

// OG/actuele SG/alcohol-% uit de hydrometermetingen. ABV = (OG − SG) × 131,25; schijnbare vergisting in %.
function gravitySummary(cfg) {
  var g = cfg.recipe.gravity;
  if (!g.length) return { og: null, sg: null, abv: null, attenuation: null, count: 0 };
  var og = g[0].sg, sg = g[g.length - 1].sg;
  var abv = Math.round((og - sg) * ABV_FACTOR * 10) / 10;
  var att = og > 1 ? Math.round(((og - sg) / (og - 1)) * 100) : null;
  return { og: og, sg: sg, abv: abv >= 0 ? abv : 0, attenuation: att != null && att >= 0 ? att : null, count: g.length };
}

// ── Statistiek sinds de start van de gisting ──────────────────────────────────
// Rekent op de gelogde brew_readings: tempverloop, hoeveel procent van de tijd binnen de band, en een
// schatting van de mat-draaitijd en het energieverbruik (gemeten vermogen, met de nominale mat-wattage als
// terugval). cb(null, stats) of cb(null, null) als er nog niets te rekenen valt.
function getStats(cb) {
  var cfg = load();
  if (!cfg.recipe.startedAt) return cb(null, null);
  var since = cfg.recipe.startedAt.indexOf("T") !== -1 ? cfg.recipe.startedAt : cfg.recipe.startedAt + "T00:00:00";
  var until = cfg.recipe.finishedAt || time.now();
  var intervalH = CONTROL_MS / 3600000;
  db.get(
    "SELECT COUNT(*) AS n, AVG(temp_c) AS avg_t, MIN(temp_c) AS min_t, MAX(temp_c) AS max_t," +
    " SUM(CASE WHEN temp_c >= ? AND temp_c <= ? THEN 1 ELSE 0 END) AS in_band," +
    " SUM(CASE WHEN temp_c IS NOT NULL THEN 1 ELSE 0 END) AS n_temp," +
    " SUM(mat_on) AS mat_on," +
    " SUM(CASE WHEN mat_on THEN COALESCE(watts, ?) ELSE 0 END) AS watt_sum" +
    " FROM brew_readings WHERE received_at >= ? AND received_at <= ?",
    [cfg.bandLow, cfg.bandHigh, cfg.matWatts, since, until],
    function(err, r) {
      if (err || !r || !r.n) return cb(null, null);
      var tariff = prices.getTariffs();
      var eurKwh = (tariff && tariff.elec_kwh > 0) ? tariff.elec_kwh : null;
      var matOnHours = (r.mat_on || 0) * intervalH;
      var kwh = (r.watt_sum || 0) / 1000 * intervalH;
      var startMs = new Date(since).getTime();
      var endMs = new Date(until).getTime();
      cb(null, {
        startedAt: cfg.recipe.startedAt,
        finishedAt: cfg.recipe.finishedAt || null,
        hours: isFinite(startMs) ? Math.max(0, (endMs - startMs) / 3600000) : null,
        samples: r.n,
        avgTemp: r.avg_t != null ? Math.round(r.avg_t * 10) / 10 : null,
        minTemp: r.min_t != null ? Math.round(r.min_t * 10) / 10 : null,
        maxTemp: r.max_t != null ? Math.round(r.max_t * 10) / 10 : null,
        inBandPct: r.n_temp ? Math.round((r.in_band / r.n_temp) * 100) : null,
        matOnHours: Math.round(matOnHours * 10) / 10,
        matOnPct: r.n ? Math.round((r.mat_on / r.n) * 100) : null,
        kwh: Math.round(kwh * 1000) / 1000,
        cost: eurKwh != null ? Math.round(kwh * eurKwh * 100) / 100 : null
      });
    }
  );
}

// ── Instellen ────────────────────────────────────────────────────────────────
function validIp(ip) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip || "")) || /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(String(ip || ""));
}
function clampNum(v, b) { v = Number(v); return (isFinite(v) && v >= b[0] && v <= b[1]) ? v : null; }

// Instellingen bijwerken; alleen meegegeven velden veranderen. Geeft false bij een ongeldige waarde.
function setConfig(opts) {
  if (!opts || typeof opts !== "object") return false;
  var cfg = load();

  if (opts.enabled !== undefined) cfg.enabled = !!opts.enabled;

  if (opts.plugIp !== undefined) {
    if (!opts.plugIp) cfg.plugIp = null;
    else if (validIp(opts.plugIp)) cfg.plugIp = String(opts.plugIp).trim();
    else return false;
  }

  if (opts.sensorId !== undefined) cfg.sensorId = opts.sensorId ? String(opts.sensorId) : null;
  if (opts.notify !== undefined) cfg.notify = !!opts.notify;
  if (opts.matWatts !== undefined) { var mw = clampNum(opts.matWatts, BOUNDS.matWatts); if (mw == null) return false; cfg.matWatts = mw; }
  if (opts.alertMin !== undefined) { var am = clampNum(opts.alertMin, BOUNDS.alertMin); if (am == null) return false; cfg.alertMin = Math.round(am); }

  if (opts.target !== undefined) { var t = clampNum(opts.target, BOUNDS.target); if (t == null) return false; cfg.target = t; }
  if (opts.hyst !== undefined)   { var h = clampNum(opts.hyst, BOUNDS.hyst);     if (h == null) return false; cfg.hyst = h; }
  if (opts.bandLow !== undefined)  { var lo = clampNum(opts.bandLow, BOUNDS.bandLow);   if (lo == null) return false; cfg.bandLow = lo; }
  if (opts.bandHigh !== undefined) { var hi = clampNum(opts.bandHigh, BOUNDS.bandHigh); if (hi == null) return false; cfg.bandHigh = hi; }
  if (cfg.bandHigh <= cfg.bandLow) return false;
  // Het streefpunt moet met zijn hysterese binnen de gistband passen, anders stuurt de regeling buiten de band.
  if (cfg.target - cfg.hyst < cfg.bandLow || cfg.target + cfg.hyst > cfg.bandHigh) return false;

  if (opts.recipe && typeof opts.recipe === "object") {
    var r = cfg.recipe;
    if (opts.recipe.name !== undefined) r.name = String(opts.recipe.name || "").slice(0, 60);
    if (opts.recipe.yeast !== undefined) r.yeast = String(opts.recipe.yeast || "").slice(0, 80);
    if (opts.recipe.startedAt !== undefined) r.startedAt = opts.recipe.startedAt ? String(opts.recipe.startedAt).slice(0, 10) : null;
  }

  save(cfg);
  start();   // nieuwe instellingen meteen laten gelden
  return true;
}

function getStatus() {
  var cfg = load();
  return {
    linked: tapo.hasCredentials(),
    enabled: cfg.enabled,
    plugIp: cfg.plugIp,
    sensorId: cfg.sensorId,
    target: cfg.target,
    hyst: cfg.hyst,
    bandLow: cfg.bandLow,
    bandHigh: cfg.bandHigh,
    matWatts: cfg.matWatts,
    notify: cfg.notify,
    alertMin: cfg.alertMin,
    onBelow: Math.round((cfg.target - cfg.hyst) * 10) / 10,
    offAbove: Math.round((cfg.target + cfg.hyst) * 10) / 10,
    recipe: cfg.recipe,
    gravity: gravitySummary(cfg),
    temp: live.temp,
    sensorRoom: live.sensorRoom,
    sensorOk: live.sensorOk,
    matOn: live.matOn,
    desired: live.desired,
    watts: live.watts,
    plugError: live.plugError,
    updated: live.updated,
    sensors: tapo.getSensors()      // voor de sensorkeuze op de pagina
  };
}

module.exports = {
  start: start, refreshNow: refreshNow, setConfig: setConfig, getStatus: getStatus,
  startFermentation: startFermentation, finishFermentation: finishFermentation,
  addGravity: addGravity, removeGravity: removeGravity, getStats: getStats,
  CONTROL_MS: CONTROL_MS
};
