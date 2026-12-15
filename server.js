const express = require("express");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const path = require("path");

const SECRET = process.env.JWT_SECRET || "change-me-in-production";
const PORT = process.env.PORT || 3000;
const db = new Database(process.env.DB_FILE || "trails.db");
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, hash TEXT);
CREATE TABLE IF NOT EXISTS trips(id INTEGER PRIMARY KEY, user_id INTEGER, day TEXT, start_ts INTEGER, end_ts INTEGER, distance REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS points(id INTEGER PRIMARY KEY, trip_id INTEGER, lat REAL, lng REAL, acc REAL, ts INTEGER);
CREATE INDEX IF NOT EXISTS p_trip ON points(trip_id);
CREATE INDEX IF NOT EXISTS t_user ON trips(user_id, day);
`);

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const haversine = (a, b) => {
  const R = 6371000, r = Math.PI / 180;
  const dLa = (b.lat - a.lat) * r, dLo = (b.lng - a.lng) * r;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
const localDay = (ts, offsetMin) => new Date(ts - offsetMin * 60000).toISOString().slice(0, 10);
const token = (u) => jwt.sign({ id: u.id, name: u.name }, SECRET, { expiresIn: "30d" });

function auth(req, res, next) {
  try {
    req.user = jwt.verify((req.headers.authorization || "").replace("Bearer ", ""), SECRET);
    next();
  } catch { res.status(401).json({ error: "Please sign in again." }); }
}

app.post("/api/register", (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password || password.length < 6)
    return res.status(400).json({ error: "Enter name, email and a password of 6+ characters." });
  try {
    const r = db.prepare("INSERT INTO users(name,email,hash) VALUES(?,?,?)")
      .run(name.trim(), email.trim().toLowerCase(), bcrypt.hashSync(password, 10));
    res.json({ token: token({ id: r.lastInsertRowid, name }), name });
  } catch { res.status(409).json({ error: "That email is already registered." }); }
});

app.post("/api/login", (req, res) => {
  const { email, password } = req.body || {};
  const u = db.prepare("SELECT * FROM users WHERE email=?").get((email || "").trim().toLowerCase());
  if (!u || !bcrypt.compareSync(password || "", u.hash))
    return res.status(401).json({ error: "Wrong email or password." });
  res.json({ token: token(u), name: u.name });
});

// Check in: starts a trip (one active trip per user)
app.post("/api/checkin", auth, (req, res) => {
  const open = db.prepare("SELECT id FROM trips WHERE user_id=? AND end_ts IS NULL").get(req.user.id);
  if (open) return res.json({ id: open.id, resumed: true });
  const now = Date.now();
  const day = localDay(now, Number(req.body.tzOffset) || 0);
  const r = db.prepare("INSERT INTO trips(user_id,day,start_ts) VALUES(?,?,?)").run(req.user.id, day, now);
  res.json({ id: r.lastInsertRowid });
});

// Batch of GPS points; distance is calculated on the server
app.post("/api/trips/:id/points", auth, (req, res) => {
  const trip = db.prepare("SELECT * FROM trips WHERE id=? AND user_id=? AND end_ts IS NULL").get(req.params.id, req.user.id);
  if (!trip) return res.status(404).json({ error: "No active trip." });
  let last = db.prepare("SELECT lat,lng FROM points WHERE trip_id=? ORDER BY ts DESC, id DESC LIMIT 1").get(trip.id);
  let dist = trip.distance;
  const ins = db.prepare("INSERT INTO points(trip_id,lat,lng,acc,ts) VALUES(?,?,?,?,?)");
  db.transaction((pts) => {
    for (const p of pts) {
      if (typeof p.lat !== "number" || typeof p.lng !== "number" || p.acc > 50) continue;
      if (last) {
        const d = haversine(last, p);
        if (d < Math.max(3, (p.acc || 0) / 2)) continue; // ignore GPS jitter
        dist += d;
      }
      ins.run(trip.id, p.lat, p.lng, p.acc, p.ts);
      last = p;
    }
  })(Array.isArray(req.body.points) ? req.body.points : []);
  db.prepare("UPDATE trips SET distance=? WHERE id=?").run(dist, trip.id);
  res.json({ distance: dist });
});

// Check out: stops the calculation and saves the trip
app.post("/api/trips/:id/checkout", auth, (req, res) => {
  const r = db.prepare("UPDATE trips SET end_ts=? WHERE id=? AND user_id=? AND end_ts IS NULL")
    .run(Date.now(), req.params.id, req.user.id);
  if (!r.changes) return res.status(404).json({ error: "No active trip." });
  res.json(db.prepare("SELECT * FROM trips WHERE id=?").get(req.params.id));
});

app.get("/api/active", auth, (req, res) => {
  const t = db.prepare("SELECT * FROM trips WHERE user_id=? AND end_ts IS NULL").get(req.user.id);
  if (!t) return res.json(null);
  t.points = db.prepare("SELECT lat,lng,ts FROM points WHERE trip_id=? ORDER BY ts").all(t.id);
  res.json(t);
});

app.get("/api/trips", auth, (req, res) => {
  const rows = db.prepare(`SELECT t.*, (SELECT COUNT(*) FROM points WHERE trip_id=t.id) AS n
    FROM trips t WHERE user_id=? AND end_ts IS NOT NULL ORDER BY start_ts DESC LIMIT 500`).all(req.user.id);
  res.json(rows);
});

app.get("/api/trips/:id", auth, (req, res) => {
  const t = db.prepare("SELECT * FROM trips WHERE id=? AND user_id=?").get(req.params.id, req.user.id);
  if (!t) return res.status(404).json({ error: "Trip not found." });
  t.points = db.prepare("SELECT lat,lng,ts FROM points WHERE trip_id=? ORDER BY ts").all(t.id);
  res.json(t);
});

app.delete("/api/trips/:id", auth, (req, res) => {
  const r = db.prepare("DELETE FROM trips WHERE id=? AND user_id=? AND end_ts IS NOT NULL").run(req.params.id, req.user.id);
  if (r.changes) db.prepare("DELETE FROM points WHERE trip_id=?").run(req.params.id);
  res.json({ ok: true });
});

// ---- Nearby places (OpenStreetMap Overpass + Nominatim) ----
const nearbyCache = new Map();
const UA = "TrailLog/1.0 (self-hosted GPS tracker)";
app.get("/api/nearby", auth, async (req, res) => {
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: "Bad location." });
  const key = lat.toFixed(4) + "," + lng.toFixed(4);
  const hit = nearbyCache.get(key);
  if (hit && Date.now() - hit.t < 5 * 60000) return res.json(hit.d);
  const out = { area: "", places: [] };
  const around = `(around:250,${lat},${lng})`;
  const q = "[out:json][timeout:15];(" +
    ["amenity", "shop", "tourism", "leisure", "office"].map(k => `nwr${around}["name"]["${k}"];`).join("") +
    ");out center 80;";
  try {
    const r = await fetch("https://overpass-api.de/api/interpreter", {
      method: "POST", headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" },
      body: "data=" + encodeURIComponent(q), signal: AbortSignal.timeout(15000)
    });
    const j = await r.json();
    const seen = new Set();
    out.places = (j.elements || []).map(e => {
      const la = e.lat ?? e.center?.lat, lo = e.lon ?? e.center?.lon, t = e.tags || {};
      return { name: t.name, kind: (t.amenity || t.shop || t.tourism || t.leisure || t.office || "place").replace(/_/g, " "),
        lat: la, lng: lo, dist: la == null ? 1e9 : Math.round(haversine({ lat, lng }, { lat: la, lng: lo })) };
    }).filter(p => p.lat != null && p.name).sort((a, b) => a.dist - b.dist)
      .filter(p => !seen.has(p.name) && seen.add(p.name)).slice(0, 15);
  } catch (e) { /* Overpass busy: return what we have */ }
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}`,
      { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
    const a = (await r.json()).address || {};
    out.area = [a.road, a.neighbourhood || a.suburb, a.city || a.town || a.village].filter(Boolean).join(", ");
  } catch (e) {}
  if (out.places.length || out.area) nearbyCache.set(key, { t: Date.now(), d: out });
  res.json(out);
});

app.listen(PORT, () => console.log(`Trail Log running on http://localhost:${PORT}`));
