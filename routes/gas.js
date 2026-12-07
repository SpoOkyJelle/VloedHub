var db = require("../db/setup");
var time = require("../utils/time");

module.exports = function(req, res) {
  if (req.method === "GET" && req.url === "/api/gas-daily") {
    db.all(
      "SELECT date(received_at) as day," +
      " MAX(gas_m3) - MIN(gas_m3) as gas_used" +
      " FROM readings" +
      " WHERE received_at >= ?" +
      " AND gas_m3 IS NOT NULL" +
      " GROUP BY date(received_at)" +
      " ORDER BY day ASC",
      [time.effectiveCutoff(2592000000)],
      function(err, rows) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(rows || []));
      }
    );
    return true;
  }

  // Huidig gasdebiet (m³/u): gas is een oplopende meterstand die trapsgewijs oploopt (doorgaans per uur),
  // dus "huidig verbruik" is het verbruik over het laatste meter-interval, omgerekend naar m³/uur — het
  // gas-equivalent van het live wattage. We zoeken de twee laatste "ticks" (momenten waarop gas_m3 opliep)
  // en delen het verschil door de tijd ertussen.
  if (req.method === "GET" && req.url === "/api/gas-now") {
    db.get(
      "WITH g AS (" +
      "  SELECT id, received_at, gas_m3," +
      "         LAG(gas_m3) OVER (ORDER BY id) AS prev_gas" +
      "  FROM readings" +
      "  WHERE gas_m3 IS NOT NULL AND received_at >= ?" +
      ")," +
      "ticks AS (" +
      "  SELECT received_at, gas_m3 FROM g" +
      "  WHERE prev_gas IS NULL OR gas_m3 > prev_gas" +
      ")," +
      "pairs AS (" +
      "  SELECT received_at, gas_m3," +
      "         LAG(gas_m3) OVER (ORDER BY received_at) AS prev_gas," +
      "         LAG(received_at) OVER (ORDER BY received_at) AS prev_at" +
      "  FROM ticks" +
      ")" +
      "SELECT received_at, gas_m3, prev_gas, prev_at FROM pairs" +
      " WHERE prev_gas IS NOT NULL" +
      " ORDER BY received_at DESC LIMIT 1",
      [time.effectiveCutoff(86400000)],
      function(err, row) {
        var out = { rate_m3h: null, since: null, gas_m3: null };
        if (!err && row && row.prev_at) {
          var deltaM3 = row.gas_m3 - row.prev_gas;
          var deltaHours = (new Date(row.received_at).getTime() - new Date(row.prev_at).getTime()) / 3600000;
          if (deltaHours > 0) out.rate_m3h = deltaM3 / deltaHours;
          out.since = row.received_at;
          out.gas_m3 = row.gas_m3;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      }
    );
    return true;
  }

  if (req.method === "GET" && req.url === "/api/gas-monthly") {
    db.all(
      "SELECT strftime('%Y-%m', received_at) as month, MAX(gas_m3)-MIN(gas_m3) as gas_used," +
      " MIN(date(received_at)) as first_day" +
      " FROM readings" +
      " WHERE gas_m3 IS NOT NULL AND received_at >= ?" +
      " GROUP BY month ORDER BY month ASC",
      [time.dataFloor()],
      function(err, rows) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(rows || []));
      }
    );
    return true;
  }

  return false;
};
