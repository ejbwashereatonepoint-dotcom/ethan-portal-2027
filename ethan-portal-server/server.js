/**
 * ETHAN PORTAL://2027 — Backend
 * Accounts · Cloud saves · Presence · Announcements · Ratings
 *
 * Run: npm install && npm start
 * Default: http://localhost:8787
 */

const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const PORT = process.env.PORT || 8787;
const JWT_SECRET = process.env.JWT_SECRET || "ethan-portal-2027-change-me-in-production";
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "portal.db");

// ensure data dir
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

/* =========================================================
   SCHEMA
   ========================================================= */
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL COLLATE NOCASE,
    pass_hash TEXT NOT NULL,
    display_name TEXT,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS saves (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slot TEXT NOT NULL DEFAULT 'default',
    label TEXT,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(user_id, slot)
  );

  CREATE TABLE IF NOT EXISTS presence (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'online',
    playing TEXT,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ratings (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    site_id TEXT NOT NULL,
    stars INTEGER NOT NULL CHECK(stars BETWEEN 1 AND 5),
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, site_id)
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    site_id TEXT NOT NULL,
    reason TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS announcements (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    title TEXT NOT NULL,
    votes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    room TEXT NOT NULL DEFAULT 'global',
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS signals (
    id TEXT PRIMARY KEY,
    room TEXT NOT NULL,
    from_user TEXT NOT NULL,
    to_user TEXT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS request_votes (
    request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (request_id, user_id)
  );
`);

/* =========================================================
   APP
   ========================================================= */
const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "2mb" }));

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "auth required" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "invalid token" });
  }
}

function optionalAuth(req, _res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (token) {
    try { req.user = jwt.verify(token, JWT_SECRET); } catch { /* ignore */ }
  }
  next();
}

function touchPresence(userId, status = "online", playing = null) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO presence (user_id, status, playing, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      status = excluded.status,
      playing = excluded.playing,
      updated_at = excluded.updated_at
  `).run(userId, status, playing, now);
  db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").run(now, userId);
}

/* =========================================================
   HEALTH
   ========================================================= */
app.get("/", (_req, res) => {
  res.json({
    name: "ETHAN PORTAL://2027",
    version: "2027.1.0",
    ok: true,
    time: Date.now()
  });
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, time: Date.now() });
});

/* =========================================================
   AUTH — register / login / me
   ========================================================= */
app.post("/api/auth/register", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const displayName = String(req.body.displayName || username).trim().slice(0, 32);

  if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
    return res.status(400).json({ error: "username must be 3–24 chars (letters, numbers, _)" });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "password must be at least 6 characters" });
  }

  const existing = db.prepare("SELECT id FROM users WHERE username = ?").get(username);
  if (existing) return res.status(409).json({ error: "username taken" });

  const id = uuidv4();
  const now = Date.now();
  const pass_hash = bcrypt.hashSync(password, 10);

  db.prepare(`
    INSERT INTO users (id, username, pass_hash, display_name, created_at, last_seen)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, username, pass_hash, displayName, now, now);

  touchPresence(id, "online");

  const token = jwt.sign({ id, username }, JWT_SECRET, { expiresIn: "30d" });
  res.json({
    token,
    user: { id, username, displayName, createdAt: now }
  });
});

app.post("/api/auth/login", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");

  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username);
  if (!row || !bcrypt.compareSync(password, row.pass_hash)) {
    return res.status(401).json({ error: "invalid username or password" });
  }

  touchPresence(row.id, "online");
  const token = jwt.sign({ id: row.id, username: row.username }, JWT_SECRET, { expiresIn: "30d" });
  res.json({
    token,
    user: {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      createdAt: row.created_at
    }
  });
});

app.get("/api/auth/me", auth, (req, res) => {
  const row = db.prepare("SELECT id, username, display_name, created_at, last_seen FROM users WHERE id = ?").get(req.user.id);
  if (!row) return res.status(404).json({ error: "user not found" });
  touchPresence(row.id, "online");
  res.json({
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    createdAt: row.created_at,
    lastSeen: row.last_seen
  });
});

/* =========================================================
   CLOUD SAVES
   ========================================================= */
app.get("/api/saves", auth, (req, res) => {
  const rows = db.prepare(`
    SELECT id, slot, label, payload, updated_at FROM saves
    WHERE user_id = ? ORDER BY updated_at DESC
  `).all(req.user.id);
  res.json(rows.map((r) => ({
    id: r.id,
    slot: r.slot,
    label: r.label,
    payload: JSON.parse(r.payload),
    updatedAt: r.updated_at
  })));
});

app.put("/api/saves/:slot", auth, (req, res) => {
  const slot = String(req.params.slot || "default").slice(0, 64);
  const label = req.body.label ? String(req.body.label).slice(0, 64) : null;
  const payload = req.body.payload;
  if (payload === undefined) return res.status(400).json({ error: "payload required" });

  const now = Date.now();
  const existing = db.prepare("SELECT id FROM saves WHERE user_id = ? AND slot = ?").get(req.user.id, slot);
  const id = existing ? existing.id : uuidv4();

  db.prepare(`
    INSERT INTO saves (id, user_id, slot, label, payload, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, slot) DO UPDATE SET
      label = excluded.label,
      payload = excluded.payload,
      updated_at = excluded.updated_at
  `).run(id, req.user.id, slot, label, JSON.stringify(payload), now);

  res.json({ id, slot, label, updatedAt: now });
});

app.delete("/api/saves/:slot", auth, (req, res) => {
  const slot = String(req.params.slot || "default");
  db.prepare("DELETE FROM saves WHERE user_id = ? AND slot = ?").run(req.user.id, slot);
  res.json({ ok: true });
});

/* =========================================================
   PRESENCE / ONLINE
   ========================================================= */
app.post("/api/presence", auth, (req, res) => {
  const status = String(req.body.status || "online").slice(0, 32);
  const playing = req.body.playing ? String(req.body.playing).slice(0, 128) : null;
  touchPresence(req.user.id, status, playing);
  res.json({ ok: true });
});

app.get("/api/presence", optionalAuth, (req, res) => {
  const cutoff = Date.now() - 2 * 60 * 1000; // 2 min
  const rows = db.prepare(`
    SELECT p.user_id, p.status, p.playing, p.updated_at, u.username, u.display_name
    FROM presence p
    JOIN users u ON u.id = p.user_id
    WHERE p.updated_at > ?
    ORDER BY p.updated_at DESC
    LIMIT 100
  `).all(cutoff);
  res.json({
    online: rows.length,
    users: rows.map((r) => ({
      id: r.user_id,
      username: r.username,
      displayName: r.display_name,
      status: r.status,
      playing: r.playing,
      updatedAt: r.updated_at
    }))
  });
});

/* =========================================================
   RATINGS
   ========================================================= */
app.post("/api/ratings", auth, (req, res) => {
  const siteId = String(req.body.siteId || "").slice(0, 128);
  const stars = Number(req.body.stars);
  if (!siteId || !(stars >= 1 && stars <= 5)) {
    return res.status(400).json({ error: "siteId and stars (1-5) required" });
  }
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`
    INSERT INTO ratings (id, user_id, site_id, stars, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, site_id) DO UPDATE SET stars = excluded.stars, created_at = excluded.created_at
  `).run(id, req.user.id, siteId, stars, now);
  res.json({ ok: true });
});

app.get("/api/ratings/:siteId", (req, res) => {
  const siteId = String(req.params.siteId);
  const row = db.prepare(`
    SELECT COUNT(*) as count, AVG(stars) as avg FROM ratings WHERE site_id = ?
  `).get(siteId);
  res.json({
    count: row.count || 0,
    average: row.avg ? Math.round(row.avg * 10) / 10 : null
  });
});

/* =========================================================
   REPORTS (broken game)
   ========================================================= */
app.post("/api/reports", optionalAuth, (req, res) => {
  const siteId = String(req.body.siteId || "").slice(0, 128);
  const reason = req.body.reason ? String(req.body.reason).slice(0, 256) : null;
  if (!siteId) return res.status(400).json({ error: "siteId required" });
  const id = uuidv4();
  db.prepare(`
    INSERT INTO reports (id, user_id, site_id, reason, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, req.user?.id || null, siteId, reason, Date.now());
  res.json({ ok: true });
});

/* =========================================================
   ANNOUNCEMENTS
   ========================================================= */
app.get("/api/announcements", (_req, res) => {
  const rows = db.prepare(`
    SELECT id, body, created_at FROM announcements
    WHERE active = 1 ORDER BY created_at DESC LIMIT 10
  `).all();
  res.json(rows.map((r) => ({ id: r.id, body: r.body, createdAt: r.created_at })));
});

app.post("/api/announcements", auth, (req, res) => {
  // simple: any logged-in user can post for now (tighten later with admin role)
  const body = String(req.body.body || "").trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: "body required" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`
    INSERT INTO announcements (id, body, created_at, active) VALUES (?, ?, ?, 1)
  `).run(id, body, now);
  res.json({ id, body, createdAt: now });
});

/* =========================================================
   GAME REQUESTS + UPVOTES
   ========================================================= */
app.get("/api/requests", (_req, res) => {
  const rows = db.prepare(`
    SELECT id, title, votes, created_at FROM requests
    ORDER BY votes DESC, created_at DESC LIMIT 50
  `).all();
  res.json(rows.map((r) => ({
    id: r.id, title: r.title, votes: r.votes, createdAt: r.created_at
  })));
});

app.post("/api/requests", optionalAuth, (req, res) => {
  const title = String(req.body.title || "").trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: "title required" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`
    INSERT INTO requests (id, user_id, title, votes, created_at)
    VALUES (?, ?, ?, 0, ?)
  `).run(id, req.user?.id || null, title, now);
  res.json({ id, title, votes: 0, createdAt: now });
});

app.post("/api/requests/:id/vote", auth, (req, res) => {
  const id = req.params.id;
  const exists = db.prepare("SELECT id FROM requests WHERE id = ?").get(id);
  if (!exists) return res.status(404).json({ error: "not found" });

  const already = db.prepare(
    "SELECT 1 FROM request_votes WHERE request_id = ? AND user_id = ?"
  ).get(id, req.user.id);
  if (already) return res.status(409).json({ error: "already voted" });

  db.prepare("INSERT INTO request_votes (request_id, user_id) VALUES (?, ?)").run(id, req.user.id);
  db.prepare("UPDATE requests SET votes = votes + 1 WHERE id = ?").run(id);
  const row = db.prepare("SELECT votes FROM requests WHERE id = ?").get(id);
  res.json({ votes: row.votes });
});


/* =========================================================
   CHAT
   ========================================================= */
app.get("/api/chat", optionalAuth, (req, res) => {
  const room = String(req.query.room || "global").slice(0, 64);
  const after = Number(req.query.after || 0);
  const rows = db.prepare(`
    SELECT m.id, m.body, m.created_at, m.user_id, u.username, u.display_name
    FROM messages m
    JOIN users u ON u.id = m.user_id
    WHERE m.room = ? AND m.created_at > ?
    ORDER BY m.created_at ASC
    LIMIT 100
  `).all(room, after);
  res.json(rows.map((r) => ({
    id: r.id,
    body: r.body,
    at: r.created_at,
    userId: r.user_id,
    username: r.username,
    displayName: r.display_name
  })));
});

app.post("/api/chat", auth, (req, res) => {
  const room = String(req.body.room || "global").slice(0, 64);
  const body = String(req.body.body || "").trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: "empty message" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`
    INSERT INTO messages (id, user_id, room, body, created_at) VALUES (?, ?, ?, ?, ?)
  `).run(id, req.user.id, room, body, now);
  touchPresence(req.user.id, "online");
  const user = db.prepare("SELECT username, display_name FROM users WHERE id = ?").get(req.user.id);
  res.json({
    id,
    body,
    at: now,
    userId: req.user.id,
    username: user.username,
    displayName: user.display_name
  });
});

/* =========================================================
   WEBRTC SIGNALING (1:1 voice)
   ========================================================= */
app.post("/api/signal", auth, (req, res) => {
  const room = String(req.body.room || "call").slice(0, 64);
  const type = String(req.body.type || "").slice(0, 32);
  const toUser = req.body.toUser ? String(req.body.toUser).slice(0, 64) : null;
  const payload = req.body.payload;
  if (!type || payload === undefined) return res.status(400).json({ error: "type and payload required" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`
    INSERT INTO signals (id, room, from_user, to_user, type, payload, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, room, req.user.id, toUser, type, JSON.stringify(payload), now);
  // cleanup old signals (> 2 min)
  db.prepare("DELETE FROM signals WHERE created_at < ?").run(now - 120000);
  res.json({ id, at: now });
});

app.get("/api/signal", auth, (req, res) => {
  const after = Number(req.query.after || 0);
  const room = req.query.room ? String(req.query.room).slice(0, 64) : null;
  let rows;
  if (room) {
    rows = db.prepare(`
      SELECT id, room, from_user, to_user, type, payload, created_at
      FROM signals
      WHERE created_at > ? AND room = ? AND (to_user IS NULL OR to_user = ? OR from_user = ?)
      ORDER BY created_at ASC LIMIT 50
    `).all(after, room, req.user.id, req.user.id);
  } else {
    rows = db.prepare(`
      SELECT id, room, from_user, to_user, type, payload, created_at
      FROM signals
      WHERE created_at > ? AND (to_user IS NULL OR to_user = ? OR from_user = ? OR room LIKE 'call:%')
      ORDER BY created_at ASC LIMIT 50
    `).all(after, req.user.id, req.user.id);
  }
  res.json(rows.map((r) => ({
    id: r.id,
    room: r.room,
    from: r.from_user,
    to: r.to_user,
    type: r.type,
    payload: JSON.parse(r.payload),
    at: r.created_at
  })));
});


/* =========================================================
   START
   ========================================================= */
app.listen(PORT, () => {
  console.log(`ETHAN PORTAL://2027 server listening on http://localhost:${PORT}`);
  console.log(`DB: ${DB_PATH}`);
});
