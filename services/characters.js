var fs = require("fs");
var path = require("path");

// "Character select"-foto's voor het Home-blok: per huisgenoot één vierkante foto, gekoppeld aan "wie is thuis".
// Thuis = de character staat vol in kleur (unlocked), weg = donkere silhouet (nog niet unlocked). De foto's staan
// in data/characters/<slug>.jpg (niet in git) en horen bij een persoon op naam, zodat ze blijven kloppen of de
// persoon nu uit de netwerkscan of uit tado°-geofencing komt. De browser snijdt en verkleint de foto eerst.
var DIR = path.join(__dirname, "../data/characters");
var MAX_PHOTO = 300 * 1024;   // de browser verkleint eerst; een echte foto is een paar tientallen kB

// Naam → bestandsnaam: kleine letters, accenten eraf, alleen a-z0-9 en koppeltekens
function slug(name) {
  return String(name || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function fileFor(s) { return path.join(DIR, s + ".jpg"); }

// Versie (moment van opslaan, in ms) van de foto van deze persoon, of null als die er geen heeft.
// Dient ook als cache-buster in de foto-URL: een nieuwe foto krijgt een nieuwe versie.
function version(name) {
  var s = slug(name);
  if (!s) return null;
  try { return Math.round(fs.statSync(fileFor(s)).mtimeMs); } catch (e) { return null; }
}

// Het bestand bij een (al geldige) slug, of null als er geen foto is
function photoFile(s) {
  if (!/^[a-z0-9-]{1,40}$/.test(String(s || ""))) return null;
  var f = fileFor(s);
  return fs.existsSync(f) ? f : null;
}

// image: een data-URL met een JPEG (de browser snijdt en verkleint hem eerst), of null om hem weg te halen.
// Geeft een foutmelding terug, of null.
function setPhoto(name, image) {
  var s = slug(name);
  if (!s) return "Onbekende persoon";
  var file = fileFor(s);
  if (image == null) {
    try { fs.unlinkSync(file); } catch (e) {}
    return null;
  }
  var m = String(image).match(/^data:image\/jpeg;base64,([A-Za-z0-9+\/]+=*)$/);
  var data = m && Buffer.from(m[1], "base64");
  if (!data || data.length < 4 || data[0] !== 0xFF || data[1] !== 0xD8 || data[2] !== 0xFF) return "Dat is geen geldige foto";
  if (data.length > MAX_PHOTO) return "De foto is te groot";
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(file, data);
  return null;
}

module.exports = { slug: slug, version: version, photoFile: photoFile, setPhoto: setPhoto };
