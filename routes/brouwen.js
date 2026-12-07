var fs = require("fs");
var path = require("path");
var brouwen = require("../services/brouwen");
var db = require("../db/setup");
var time = require("../utils/time");

var BROUWEN_HTML = fs.readFileSync(path.join(__dirname, "../public/brouwen.html"), "utf8");

function json(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function readBody(req, cb) {
  var body = "";
  req.on("data", function(c) { body += c; });
  req.on("end", function() {
    try { cb(JSON.parse(body || "{}")); } catch (e) { cb(null); }
  });
}

module.exports = function(req, res) {
  // De brouwpagina — admin, naast /stoken en /flows
  if (req.method === "GET" && req.url === "/brouwen") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(BROUWEN_HTML);
    return true;
  }

  // Live status van de brouwregeling
  if (req.method === "GET" && req.url === "/api/brouwen") {
    json(res, 200, brouwen.getStatus());
    return true;
  }

  // Temperatuurverloop van de gisting: ?hours=N (1–720, standaard 48)
  if (req.method === "GET" && req.url.indexOf("/api/brouwen/history") === 0) {
    var hours = 48;
    var qs = req.url.indexOf("?hours=");
    if (qs !== -1) hours = parseInt(req.url.slice(qs + 7).split("&")[0], 10);
    if (!(hours >= 1 && hours <= 720)) hours = 48;
    var cutoff = time.effectiveCutoff(hours * 3600000);
    db.all(
      "SELECT received_at as at, temp_c, target_low, target_high, mat_on, watts FROM brew_readings" +
      " WHERE received_at >= ? ORDER BY received_at ASC",
      [cutoff],
      function(err, rows) { json(res, 200, rows || []); }
    );
    return true;
  }

  // Instellingen bijwerken: { enabled?, plugIp?, sensorId?, target?, hyst?, bandLow?, bandHigh?, recipe? }
  if (req.method === "POST" && req.url === "/api/brouwen/config") {
    readBody(req, function(data) {
      if (!data || !brouwen.setConfig(data)) {
        return json(res, 400, { ok: false, error: "Ongeldige instelling (streefpunt moet met de hysterese binnen de band 18–23 passen)" });
      }
      json(res, 200, Object.assign({ ok: true }, brouwen.getStatus()));
    });
    return true;
  }

  // Gistingsstatistiek sinds de start (tempverloop, % in band, mat-draaitijd, energie/kosten)
  if (req.method === "GET" && req.url === "/api/brouwen/stats") {
    brouwen.getStats(function(err, stats) { json(res, 200, { ok: !err, stats: stats || null }); });
    return true;
  }

  // Gisting starten (nu) — zet de regeling meteen aan
  if (req.method === "POST" && req.url === "/api/brouwen/start") {
    brouwen.startFermentation();
    json(res, 200, Object.assign({ ok: true }, brouwen.getStatus()));
    return true;
  }

  // Lopende gisting afronden (legt de eindtijd vast)
  if (req.method === "POST" && req.url === "/api/brouwen/finish") {
    var okF = brouwen.finishFermentation();
    json(res, okF ? 200 : 400, Object.assign({ ok: !!okF, error: okF ? null : "Er loopt geen gisting" }, brouwen.getStatus()));
    return true;
  }

  // Hydrometermeting toevoegen: { at?, sg }
  if (req.method === "POST" && req.url === "/api/brouwen/gravity") {
    readBody(req, function(data) {
      if (!data || !brouwen.addGravity(data)) return json(res, 400, { ok: false, error: "Vul een SG tussen 0,980 en 1,200 in" });
      json(res, 200, Object.assign({ ok: true }, brouwen.getStatus()));
    });
    return true;
  }

  // Hydrometermeting verwijderen: /api/brouwen/gravity/<index>
  var gdel = req.method === "DELETE" && req.url.match(/^\/api\/brouwen\/gravity\/(\d+)$/);
  if (gdel) {
    var okG = brouwen.removeGravity(gdel[1]);
    json(res, okG ? 200 : 404, Object.assign({ ok: okG }, brouwen.getStatus()));
    return true;
  }

  // Nu meteen bijsturen en de verse status teruggeven
  if (req.method === "POST" && req.url === "/api/brouwen/refresh") {
    brouwen.refreshNow();
    setTimeout(function() { json(res, 200, Object.assign({ ok: true }, brouwen.getStatus())); }, 1500);
    return true;
  }

  return false;
};
