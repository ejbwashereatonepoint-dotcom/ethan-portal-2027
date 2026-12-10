/**
 * ETHAN PORTAL://2027 Server v2027.4.0+
 * Auth · Profiles · Chat · Groups · Attachments · Reactions · Saves · Presence · WebRTC signal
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
const VERSION = "2027.4.0+";

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  display_name TEXT,
  bio TEXT DEFAULT '',
  avatar TEXT DEFAULT '',
  banner TEXT DEFAULT '',
  status_quote TEXT DEFAULT '',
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
CREATE TABLE IF NOT EXISTS request_votes (
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (request_id, user_id)
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'group',
  name TEXT NOT NULL,
  icon TEXT DEFAULT '',
  owner_id TEXT,
  invite_code TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  reply_to TEXT,
  created_at INTEGER NOT NULL,
  attachments TEXT DEFAULT '[]',
  edited_at INTEGER
);
CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE TABLE IF NOT EXISTS typing (
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, user_id)
);
CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  room TEXT NOT NULL,
  from_user TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room_time ON messages(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_signals_room_time ON signals(room, created_at);
`);

// migrations for older DBs
for (const sql of [
  "ALTER TABLE users ADD COLUMN bio TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN banner TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN status_quote TEXT DEFAULT ''",
  "ALTER TABLE messages ADD COLUMN attachments TEXT DEFAULT '[]'",
  "ALTER TABLE messages ADD COLUMN edited_at INTEGER"
]) {
  try { db.exec(sql); } catch (_) {}
}

const GLOBAL_ID = "global";
if (!db.prepare("SELECT id FROM rooms WHERE id = ?").get(GLOBAL_ID)) {
  db.prepare("INSERT INTO rooms (id, type, name, owner_id, invite_code, created_at) VALUES (?, 'global', 'Global', NULL, NULL, ?)")
    .run(GLOBAL_ID, Date.now());
}

const app = express();
app.set("trust proxy", 1);
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "6mb" }));
// Intro media + any static assets (one deploy = no separate downloads)
app.use("/intro", express.static(path.join(__dirname, "public", "intro"), {
  maxAge: "7d",
  fallthrough: true
}));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1d" }));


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
    try { req.user = jwt.verify(token, JWT_SECRET); } catch (_) {}
  }
  next();
}

function touchPresence(userId, status = "online", playing = null) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO presence (user_id, status, playing, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET status=excluded.status, playing=excluded.playing, updated_at=excluded.updated_at
  `).run(userId, status, playing, now);
  db.prepare("UPDATE users SET last_seen = ? WHERE id = ?").run(now, userId);
}

function userPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    bio: row.bio || "",
    avatar: row.avatar || "",
    banner: row.banner || "",
    statusQuote: row.status_quote || "",
    createdAt: row.created_at,
    lastSeen: row.last_seen
  };
}

function inviteCode() {
  const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 8; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
}

function canAccessRoom(userId, roomId) {
  if (roomId === GLOBAL_ID) return true;
  return !!db.prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?").get(roomId, userId);
}

/* ---------- HEALTH ---------- */
app.get("/", (_req, res) => {
  res.json({
    name: "ETHAN PORTAL://2027",
    version: VERSION,
    ok: true,
    features: ["chat", "groups", "profiles", "attachments", "reactions", "calls", "saves", "proxy", "intro-media"],
    time: Date.now()
  });
});
app.get("/api/health", (_req, res) => res.json({ ok: true, version: VERSION, time: Date.now() }));

/* ---------- AUTH ---------- */
app.post("/api/auth/register", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const displayName = String(req.body.displayName || username).trim().slice(0, 32);
  if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
    return res.status(400).json({ error: "username must be 3–24 chars (letters, numbers, _)" });
  }
  if (password.length < 6) return res.status(400).json({ error: "password must be at least 6 characters" });
  if (db.prepare("SELECT id FROM users WHERE username = ?").get(username)) {
    return res.status(409).json({ error: "username taken" });
  }
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`INSERT INTO users (id, username, pass_hash, display_name, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, username, bcrypt.hashSync(password, 10), displayName, now, now);
  touchPresence(id, "online");
  const token = jwt.sign({ id, username }, JWT_SECRET, { expiresIn: "30d" });
  res.json({ token, user: { id, username, displayName, createdAt: now, bio: "", avatar: "", banner: "", statusQuote: "" } });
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
  res.json({ token, user: userPublic(row) });
});

app.get("/api/auth/me", auth, (req, res) => {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  if (!row) return res.status(404).json({ error: "user not found" });
  touchPresence(row.id, "online");
  res.json(userPublic(row));
});

/* ---------- PROFILE ---------- */
app.get("/api/profile", auth, (req, res) => {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  if (!row) return res.status(404).json({ error: "not found" });
  res.json(userPublic(row));
});

app.put("/api/profile", auth, (req, res) => {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  if (!row) return res.status(404).json({ error: "not found" });
  const displayName = req.body.displayName !== undefined ? String(req.body.displayName).trim().slice(0, 32) : row.display_name;
  const bio = req.body.bio !== undefined ? String(req.body.bio).slice(0, 300) : (row.bio || "");
  const avatar = req.body.avatar !== undefined ? String(req.body.avatar).trim().slice(0, 500) : (row.avatar || "");
  const banner = req.body.banner !== undefined ? String(req.body.banner).trim().slice(0, 500) : (row.banner || "");
  const statusQuote = req.body.statusQuote !== undefined ? String(req.body.statusQuote).slice(0, 120) : (row.status_quote || "");
  db.prepare(`UPDATE users SET display_name=?, bio=?, avatar=?, banner=?, status_quote=? WHERE id=?`)
    .run(displayName || row.username, bio, avatar, banner, statusQuote, req.user.id);
  res.json(userPublic(db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id)));
});

app.get("/api/profile/:username", (req, res) => {
  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(String(req.params.username));
  if (!row) return res.status(404).json({ error: "not found" });
  res.json(userPublic(row));
});

/* ---------- SAVES ---------- */
app.get("/api/saves", auth, (req, res) => {
  const rows = db.prepare(`SELECT id, slot, label, payload, updated_at FROM saves WHERE user_id = ? ORDER BY updated_at DESC`).all(req.user.id);
  res.json(rows.map((r) => ({ id: r.id, slot: r.slot, label: r.label, payload: JSON.parse(r.payload), updatedAt: r.updated_at })));
});

app.put("/api/saves/:slot", auth, (req, res) => {
  const slot = String(req.params.slot || "default").slice(0, 64);
  const label = req.body.label ? String(req.body.label).slice(0, 64) : null;
  if (req.body.payload === undefined) return res.status(400).json({ error: "payload required" });
  const now = Date.now();
  const existing = db.prepare("SELECT id FROM saves WHERE user_id = ? AND slot = ?").get(req.user.id, slot);
  const id = existing ? existing.id : uuidv4();
  db.prepare(`
    INSERT INTO saves (id, user_id, slot, label, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, slot) DO UPDATE SET label=excluded.label, payload=excluded.payload, updated_at=excluded.updated_at
  `).run(id, req.user.id, slot, label, JSON.stringify(req.body.payload), now);
  res.json({ id, slot, label, updatedAt: now });
});

app.delete("/api/saves/:slot", auth, (req, res) => {
  db.prepare("DELETE FROM saves WHERE user_id = ? AND slot = ?").run(req.user.id, String(req.params.slot || "default"));
  res.json({ ok: true });
});

/* ---------- PRESENCE ---------- */
app.post("/api/presence", auth, (req, res) => {
  touchPresence(req.user.id, String(req.body.status || "online").slice(0, 32), req.body.playing ? String(req.body.playing).slice(0, 128) : null);
  res.json({ ok: true });
});

app.get("/api/presence", optionalAuth, (req, res) => {
  const cutoff = Date.now() - 2 * 60 * 1000;
  const rows = db.prepare(`
    SELECT p.user_id, p.status, p.playing, p.updated_at, u.username, u.display_name, u.avatar, u.status_quote
    FROM presence p JOIN users u ON u.id = p.user_id
    WHERE p.updated_at > ? ORDER BY p.updated_at DESC LIMIT 100
  `).all(cutoff);
  res.json({
    online: rows.length,
    users: rows.map((r) => ({
      id: r.user_id,
      username: r.username,
      displayName: r.display_name,
      avatar: r.avatar || "",
      statusQuote: r.status_quote || "",
      status: r.status,
      playing: r.playing,
      updatedAt: r.updated_at
    }))
  });
});

/* ---------- ROOMS / GROUPS ---------- */
app.get("/api/rooms", auth, (req, res) => {
  const global = db.prepare("SELECT * FROM rooms WHERE id = ?").get(GLOBAL_ID);
  const groups = db.prepare(`
    SELECT r.* FROM rooms r
    JOIN room_members m ON m.room_id = r.id
    WHERE m.user_id = ? AND r.type = 'group'
    ORDER BY r.created_at DESC
  `).all(req.user.id);

  function pack(r) {
    const memberCount = r.type === "global"
      ? (db.prepare("SELECT COUNT(*) as c FROM presence WHERE updated_at > ?").get(Date.now() - 2 * 60 * 1000).c || 0)
      : (db.prepare("SELECT COUNT(*) as c FROM room_members WHERE room_id = ?").get(r.id).c || 0);
    return {
      id: r.id,
      type: r.type,
      name: r.name,
      icon: r.icon || "",
      ownerId: r.owner_id,
      inviteCode: r.invite_code,
      memberCount,
      createdAt: r.created_at
    };
  }
  res.json([pack(global), ...groups.map(pack)]);
});

app.post("/api/rooms", auth, (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: "name required" });
  const id = uuidv4();
  const now = Date.now();
  let code = inviteCode();
  while (db.prepare("SELECT id FROM rooms WHERE invite_code = ?").get(code)) code = inviteCode();
  const icon = req.body.icon ? String(req.body.icon).slice(0, 500) : "";
  db.prepare(`INSERT INTO rooms (id, type, name, icon, owner_id, invite_code, created_at) VALUES (?, 'group', ?, ?, ?, ?, ?)`)
    .run(id, name, icon, req.user.id, code, now);
  db.prepare(`INSERT INTO room_members (room_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`)
    .run(id, req.user.id, now);
  res.json({ id, type: "group", name, icon, ownerId: req.user.id, inviteCode: code, memberCount: 1, createdAt: now });
});

app.post("/api/rooms/join", auth, (req, res) => {
  const code = String(req.body.code || "").trim().toUpperCase();
  if (!code) return res.status(400).json({ error: "code required" });
  const room = db.prepare("SELECT * FROM rooms WHERE invite_code = ? AND type = 'group'").get(code);
  if (!room) return res.status(404).json({ error: "invalid invite code" });
  const count = db.prepare("SELECT COUNT(*) as c FROM room_members WHERE room_id = ?").get(room.id).c;
  if (count >= 10) return res.status(400).json({ error: "group is full (max 10)" });
  const already = db.prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?").get(room.id, req.user.id);
  if (already) return res.json({ id: room.id, name: room.name, already: true });
  db.prepare("INSERT INTO room_members (room_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(room.id, req.user.id, Date.now());
  res.json({ id: room.id, name: room.name, already: false });
});

app.post("/api/rooms/:id/leave", auth, (req, res) => {
  const id = req.params.id;
  if (id === GLOBAL_ID) return res.status(400).json({ error: "cannot leave global" });
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(id);
  if (!room) return res.status(404).json({ error: "not found" });
  db.prepare("DELETE FROM room_members WHERE room_id = ? AND user_id = ?").run(id, req.user.id);
  const left = db.prepare("SELECT COUNT(*) as c FROM room_members WHERE room_id = ?").get(id).c;
  if (left === 0) {
    db.prepare("DELETE FROM messages WHERE room_id = ?").run(id);
    db.prepare("DELETE FROM rooms WHERE id = ?").run(id);
  } else if (room.owner_id === req.user.id) {
    const next = db.prepare("SELECT user_id FROM room_members WHERE room_id = ? ORDER BY joined_at ASC LIMIT 1").get(id);
    if (next) {
      db.prepare("UPDATE rooms SET owner_id = ? WHERE id = ?").run(next.user_id, id);
      db.prepare("UPDATE room_members SET role = 'owner' WHERE room_id = ? AND user_id = ?").run(id, next.user_id);
    }
  }
  res.json({ ok: true });
});

app.get("/api/rooms/:id/members", auth, (req, res) => {
  const id = req.params.id;
  if (id === GLOBAL_ID) {
    const cutoff = Date.now() - 2 * 60 * 1000;
    const rows = db.prepare(`
      SELECT u.id, u.username, u.display_name, u.avatar FROM presence p
      JOIN users u ON u.id = p.user_id WHERE p.updated_at > ? ORDER BY p.updated_at DESC LIMIT 50
    `).all(cutoff);
    return res.json(rows.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name, avatar: r.avatar || "", role: "member" })));
  }
  if (!canAccessRoom(req.user.id, id)) return res.status(403).json({ error: "not a member" });
  const rows = db.prepare(`
    SELECT m.role, u.id, u.username, u.display_name, u.avatar FROM room_members m
    JOIN users u ON u.id = m.user_id WHERE m.room_id = ? ORDER BY m.joined_at ASC
  `).all(id);
  res.json(rows.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name, avatar: r.avatar || "", role: r.role })));
});

app.post("/api/rooms/:id/kick", auth, (req, res) => {
  const id = req.params.id;
  const targetId = String(req.body.userId || "");
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(id);
  if (!room || room.type !== "group") return res.status(404).json({ error: "not found" });
  if (room.owner_id !== req.user.id) return res.status(403).json({ error: "owner only" });
  if (targetId === req.user.id) return res.status(400).json({ error: "cannot kick yourself" });
  db.prepare("DELETE FROM room_members WHERE room_id = ? AND user_id = ?").run(id, targetId);
  res.json({ ok: true });
});

app.post("/api/rooms/:id/transfer", auth, (req, res) => {
  const id = req.params.id;
  const targetId = String(req.body.userId || "");
  const room = db.prepare("SELECT * FROM rooms WHERE id = ?").get(id);
  if (!room || room.type !== "group") return res.status(404).json({ error: "not found" });
  if (room.owner_id !== req.user.id) return res.status(403).json({ error: "owner only" });
  if (!db.prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?").get(id, targetId)) {
    return res.status(400).json({ error: "user not in group" });
  }
  db.prepare("UPDATE rooms SET owner_id = ? WHERE id = ?").run(targetId, id);
  db.prepare("UPDATE room_members SET role = 'member' WHERE room_id = ? AND user_id = ?").run(id, req.user.id);
  db.prepare("UPDATE room_members SET role = 'owner' WHERE room_id = ? AND user_id = ?").run(id, targetId);
  res.json({ ok: true });
});

/* ---------- CHAT ---------- */
app.get("/api/chat", auth, (req, res) => {
  const room = String(req.query.room || GLOBAL_ID).slice(0, 64);
  const after = Number(req.query.after) || 0;
  if (!canAccessRoom(req.user.id, room)) return res.status(403).json({ error: "not a member" });
  touchPresence(req.user.id, "online");
  const rows = db.prepare(`
    SELECT m.id, m.room_id, m.user_id, m.body, m.reply_to, m.created_at, m.edited_at, m.attachments,
           u.username, u.display_name, u.avatar
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.room_id = ? AND m.created_at > ?
    ORDER BY m.created_at ASC LIMIT 100
  `).all(room, after);

  const out = rows.map((r) => {
    let reply = null;
    if (r.reply_to) {
      const rp = db.prepare(`
        SELECT m.id, m.body, u.username, u.display_name FROM messages m
        JOIN users u ON u.id = m.user_id WHERE m.id = ?
      `).get(r.reply_to);
      if (rp) reply = { id: rp.id, body: String(rp.body || "").slice(0, 120), username: rp.username, displayName: rp.display_name };
    }
    let attachments = [];
    try { attachments = JSON.parse(r.attachments || "[]"); } catch { attachments = []; }
    const reacts = db.prepare(`
      SELECT emoji, COUNT(*) as count, GROUP_CONCAT(user_id) as users
      FROM reactions WHERE message_id = ? GROUP BY emoji
    `).all(r.id).map((x) => ({
      emoji: x.emoji,
      count: x.count,
      me: String(x.users || "").split(",").includes(req.user.id)
    }));
    return {
      id: r.id,
      room: r.room_id,
      body: r.body,
      at: r.created_at,
      editedAt: r.edited_at || null,
      replyTo: r.reply_to || null,
      reply,
      attachments,
      reactions: reacts,
      user: {
        id: r.user_id,
        username: r.username,
        displayName: r.display_name,
        avatar: r.avatar || ""
      }
    };
  });
  res.json(out);
});

app.post("/api/chat", auth, (req, res) => {
  const room = String(req.body.room || GLOBAL_ID).slice(0, 64);
  let body = String(req.body.body || "").trim().slice(0, 2000);
  const replyTo = req.body.replyTo ? String(req.body.replyTo).slice(0, 64) : null;
  let attachments = Array.isArray(req.body.attachments) ? req.body.attachments : [];
  attachments = attachments.slice(0, 4).map((a) => {
    if (!a || typeof a !== "object") return null;
    const type = String(a.type || "image").slice(0, 32);
    const url = String(a.url || "").slice(0, 1500000);
    const name = String(a.name || "").slice(0, 80);
    if (!url) return null;
    if (!(url.startsWith("data:image/") || url.startsWith("https://") || url.startsWith("http://"))) return null;
    if (url.startsWith("data:image/") && url.length > 1200000) return null;
    return { type, url, name };
  }).filter(Boolean);
  if (!body && !attachments.length) return res.status(400).json({ error: "empty message" });
  if (!canAccessRoom(req.user.id, room)) return res.status(403).json({ error: "not a member" });
  if (replyTo && !db.prepare("SELECT id FROM messages WHERE id = ? AND room_id = ?").get(replyTo, room)) {
    return res.status(400).json({ error: "reply target not found" });
  }
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`INSERT INTO messages (id, room_id, user_id, body, reply_to, created_at, attachments) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, room, req.user.id, body, replyTo, now, JSON.stringify(attachments));
  touchPresence(req.user.id, "online");
  try { db.prepare("DELETE FROM typing WHERE room_id = ? AND user_id = ?").run(room, req.user.id); } catch (_) {}
  const u = db.prepare("SELECT username, display_name, avatar FROM users WHERE id = ?").get(req.user.id);
  let reply = null;
  if (replyTo) {
    const rp = db.prepare(`SELECT m.id, m.body, u.username, u.display_name FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?`).get(replyTo);
    if (rp) reply = { id: rp.id, body: String(rp.body || "").slice(0, 120), username: rp.username, displayName: rp.display_name };
  }
  res.json({
    id, room, body, at: now, editedAt: null, replyTo, reply, attachments, reactions: [],
    user: { id: req.user.id, username: u.username, displayName: u.display_name, avatar: u.avatar || "" }
  });
});

app.patch("/api/chat/:id", auth, (req, res) => {
  const id = req.params.id;
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "not found" });
  if (row.user_id !== req.user.id) return res.status(403).json({ error: "not your message" });
  const body = String(req.body.body || "").trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: "empty" });
  const now = Date.now();
  db.prepare("UPDATE messages SET body = ?, edited_at = ? WHERE id = ?").run(body, now, id);
  res.json({ ok: true, id, body, editedAt: now });
});

app.delete("/api/chat/:id", auth, (req, res) => {
  const id = req.params.id;
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "not found" });
  if (row.user_id !== req.user.id) return res.status(403).json({ error: "not your message" });
  db.prepare("DELETE FROM reactions WHERE message_id = ?").run(id);
  db.prepare("DELETE FROM messages WHERE id = ?").run(id);
  res.json({ ok: true, id });
});

app.post("/api/chat/:id/react", auth, (req, res) => {
  const id = req.params.id;
  const emoji = String(req.body.emoji || "").trim().slice(0, 16);
  if (!emoji) return res.status(400).json({ error: "emoji required" });
  if (!db.prepare("SELECT id FROM messages WHERE id = ?").get(id)) return res.status(404).json({ error: "not found" });
  const existing = db.prepare("SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?").get(id, req.user.id, emoji);
  if (existing) {
    db.prepare("DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?").run(id, req.user.id, emoji);
  } else {
    db.prepare("INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)").run(id, req.user.id, emoji, Date.now());
  }
  const reacts = db.prepare(`
    SELECT emoji, COUNT(*) as count, GROUP_CONCAT(user_id) as users
    FROM reactions WHERE message_id = ? GROUP BY emoji
  `).all(id).map((x) => ({
    emoji: x.emoji,
    count: x.count,
    me: String(x.users || "").split(",").includes(req.user.id)
  }));
  res.json({ reactions: reacts });
});

app.post("/api/typing", auth, (req, res) => {
  const room = String(req.body.room || GLOBAL_ID).slice(0, 64);
  if (!canAccessRoom(req.user.id, room)) return res.status(403).json({ error: "not a member" });
  const now = Date.now();
  db.prepare(`
    INSERT INTO typing (room_id, user_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(room_id, user_id) DO UPDATE SET updated_at = excluded.updated_at
  `).run(room, req.user.id, now);
  db.prepare("DELETE FROM typing WHERE updated_at < ?").run(now - 8000);
  res.json({ ok: true });
});

app.get("/api/typing", auth, (req, res) => {
  const room = String(req.query.room || GLOBAL_ID).slice(0, 64);
  const cutoff = Date.now() - 5000;
  const rows = db.prepare(`
    SELECT t.user_id, u.username, u.display_name FROM typing t
    JOIN users u ON u.id = t.user_id
    WHERE t.room_id = ? AND t.updated_at > ? AND t.user_id != ?
  `).all(room, cutoff, req.user.id);
  res.json(rows.map((r) => ({ id: r.user_id, username: r.username, displayName: r.display_name })));
});

/* ---------- SIGNALING ---------- */
app.post("/api/signal", auth, (req, res) => {
  const room = String(req.body.room || "").slice(0, 128);
  const type = String(req.body.type || "").slice(0, 32);
  if (!room || !type) return res.status(400).json({ error: "room and type required" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`INSERT INTO signals (id, room, from_user, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, room, req.user.id, type, JSON.stringify(req.body.payload || {}), now);
  db.prepare("DELETE FROM signals WHERE created_at < ?").run(now - 5 * 60 * 1000);
  res.json({ ok: true, id, at: now });
});

app.get("/api/signal", auth, (req, res) => {
  const after = Number(req.query.after) || 0;
  const room = req.query.room ? String(req.query.room) : null;
  const rows = room
    ? db.prepare(`SELECT * FROM signals WHERE room = ? AND created_at > ? AND from_user != ? ORDER BY created_at ASC LIMIT 50`).all(room, after, req.user.id)
    : db.prepare(`SELECT * FROM signals WHERE created_at > ? AND from_user != ? ORDER BY created_at ASC LIMIT 50`).all(after, req.user.id);
  res.json(rows.map((r) => ({
    id: r.id, room: r.room, from: r.from_user, type: r.type,
    payload: JSON.parse(r.payload), at: r.created_at
  })));
});

/* ---------- RATINGS / REPORTS / ANNOUNCEMENTS / REQUESTS ---------- */
app.post("/api/ratings", auth, (req, res) => {
  const siteId = String(req.body.siteId || "").slice(0, 128);
  const stars = Number(req.body.stars);
  if (!siteId || !(stars >= 1 && stars <= 5)) return res.status(400).json({ error: "siteId and stars (1-5) required" });
  db.prepare(`INSERT INTO ratings (id, user_id, site_id, stars, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, site_id) DO UPDATE SET stars=excluded.stars, created_at=excluded.created_at`)
    .run(uuidv4(), req.user.id, siteId, stars, Date.now());
  res.json({ ok: true });
});

app.get("/api/ratings/:siteId", (req, res) => {
  const row = db.prepare(`SELECT COUNT(*) as count, AVG(stars) as avg FROM ratings WHERE site_id = ?`).get(String(req.params.siteId));
  res.json({ count: row.count || 0, average: row.avg ? Math.round(row.avg * 10) / 10 : null });
});

app.post("/api/reports", optionalAuth, (req, res) => {
  const siteId = String(req.body.siteId || "").slice(0, 128);
  if (!siteId) return res.status(400).json({ error: "siteId required" });
  db.prepare(`INSERT INTO reports (id, user_id, site_id, reason, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(uuidv4(), req.user?.id || null, siteId, req.body.reason ? String(req.body.reason).slice(0, 256) : null, Date.now());
  res.json({ ok: true });
});

app.get("/api/announcements", (_req, res) => {
  const rows = db.prepare(`SELECT id, body, created_at FROM announcements WHERE active = 1 ORDER BY created_at DESC LIMIT 10`).all();
  res.json(rows.map((r) => ({ id: r.id, body: r.body, createdAt: r.created_at })));
});

app.post("/api/announcements", auth, (req, res) => {
  const body = String(req.body.body || "").trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: "body required" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`INSERT INTO announcements (id, body, created_at, active) VALUES (?, ?, ?, 1)`).run(id, body, now);
  res.json({ id, body, createdAt: now });
});

app.get("/api/requests", (_req, res) => {
  const rows = db.prepare(`SELECT id, title, votes, created_at FROM requests ORDER BY votes DESC, created_at DESC LIMIT 50`).all();
  res.json(rows.map((r) => ({ id: r.id, title: r.title, votes: r.votes, createdAt: r.created_at })));
});

app.post("/api/requests", optionalAuth, (req, res) => {
  const title = String(req.body.title || "").trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: "title required" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`INSERT INTO requests (id, user_id, title, votes, created_at) VALUES (?, ?, ?, 0, ?)`).run(id, req.user?.id || null, title, now);
  res.json({ id, title, votes: 0, createdAt: now });
});

app.post("/api/requests/:id/vote", auth, (req, res) => {
  const id = req.params.id;
  if (!db.prepare("SELECT id FROM requests WHERE id = ?").get(id)) return res.status(404).json({ error: "not found" });
  if (db.prepare("SELECT 1 FROM request_votes WHERE request_id = ? AND user_id = ?").get(id, req.user.id)) {
    return res.status(409).json({ error: "already voted" });
  }
  db.prepare("INSERT INTO request_votes (request_id, user_id) VALUES (?, ?)").run(id, req.user.id);
  db.prepare("UPDATE requests SET votes = votes + 1 WHERE id = ?").run(id);
  res.json({ votes: db.prepare("SELECT votes FROM requests WHERE id = ?").get(id).votes });
});



/* ---------- ETHAN PROXY (first-party, SPA-capable) ---------- */
function safeTargetUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  let u = raw.trim();
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  let parsed;
  try { parsed = new URL(u); } catch { return null; }
  if (!["http:", "https:"].includes(parsed.protocol)) return null;
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1") return null;
  if (host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (/^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)) return null;
  return parsed;
}

function proxyPrefix(req) {
  const host = req.get("host");
  const proto = req.protocol === "https" || req.get("x-forwarded-proto") === "https" ? "https" : "http";
  return `${proto}://${host}/api/proxy?url=`;
}

function toProxied(absUrl, prefix) {
  try {
    const u = new URL(absUrl);
    if (!["http:", "https:"].includes(u.protocol)) return absUrl;
    return prefix + encodeURIComponent(u.href);
  } catch {
    return absUrl;
  }
}

function rewriteCss(css, pageUrl, prefix) {
  const base = new URL(pageUrl);
  return css.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, q, val) => {
    const v = String(val).trim();
    if (!v || v.startsWith("data:") || v.startsWith("#")) return full;
    try {
      return `url(${q}${toProxied(new URL(v, base).href, prefix)}${q})`;
    } catch {
      return full;
    }
  });
}

function spaBridgeScript(pageUrl, prefix) {
  // Patches fetch, XHR, WebSocket, workers, and link clicks so complex apps keep using the proxy
  return `<script data-ethan-proxy="1">(function(){
  if (window.__ethanProxy) return;
  window.__ethanProxy = true;
  var PREFIX = ${JSON.stringify(prefix)};
  var PAGE = ${JSON.stringify(pageUrl)};
  function abs(u){
    try {
      if (!u) return u;
      u = String(u);
      if (u.startsWith("data:") || u.startsWith("blob:") || u.startsWith("javascript:") || u.startsWith("mailto:") || u.startsWith("#")) return u;
      if (u.indexOf(PREFIX) === 0) return u;
      var a = new URL(u, PAGE);
      if (a.protocol !== "http:" && a.protocol !== "https:") return u;
      return PREFIX + encodeURIComponent(a.href);
    } catch (e) { return u; }
  }
  function unwrap(u){
    try {
      u = String(u||"");
      if (u.indexOf(PREFIX) === 0) return decodeURIComponent(u.slice(PREFIX.length));
      return u;
    } catch(e){ return u; }
  }
  // fetch
  var _fetch = window.fetch;
  window.fetch = function(input, init){
    try {
      if (typeof input === "string") input = abs(input);
      else if (input && input.url) input = new Request(abs(input.url), input);
    } catch(e){}
    return _fetch.call(this, input, init);
  };
  // XHR
  var _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url){
    try { arguments[1] = abs(url); } catch(e){}
    return _open.apply(this, arguments);
  };
  // WebSocket (best-effort: same host upgrades only when browser allows)
  if (window.WebSocket) {
    var _WS = window.WebSocket;
    window.WebSocket = function(url, protocols){
      try {
        var real = unwrap(url);
        // keep ws through proxy host is not supported on simple HTTP proxy;
        // attempt direct WS to original host (may fail CORS/CSP but better than nothing)
        url = real.replace(/^http/i, "ws");
      } catch(e){}
      return protocols !== undefined ? new _WS(url, protocols) : new _WS(url);
    };
    window.WebSocket.prototype = _WS.prototype;
  }
  // <a> clicks
  document.addEventListener("click", function(e){
    var t = e.target && e.target.closest && e.target.closest("a[href]");
    if (!t) return;
    var h = t.getAttribute("href");
    if (!h || h.startsWith("#") || h.startsWith("javascript:") || t.target === "_blank") return;
    e.preventDefault();
    location.href = abs(h);
  }, true);
  // form submit
  document.addEventListener("submit", function(e){
    var f = e.target;
    if (!f || !f.action) return;
    try { f.action = abs(f.action); } catch(e){}
  }, true);
  // history helpers used by SPAs
  var _push = history.pushState;
  var _replace = history.replaceState;
  history.pushState = function(state, title, url){
    try { if (url) url = abs(url); } catch(e){}
    return _push.call(this, state, title, url);
  };
  history.replaceState = function(state, title, url){
    try { if (url) url = abs(url); } catch(e){}
    return _replace.call(this, state, title, url);
  };
})();</script>`;
}

function rewriteHtml(html, pageUrl, prefix) {
  const base = new URL(pageUrl);
  const toProxy = (attrUrl) => {
    if (!attrUrl) return attrUrl;
    const v = String(attrUrl).trim();
    if (!v || v.startsWith("data:") || v.startsWith("blob:") || v.startsWith("javascript:") || v.startsWith("mailto:") || v.startsWith("#")) return v;
    try {
      return toProxied(new URL(v, base).href, prefix);
    } catch {
      return v;
    }
  };

  let out = html.replace(/<base\b[^>]*>/gi, "");
  // strip frame/CSP blockers early
  out = out.replace(/<meta[^>]+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, "");
  out = out.replace(/<meta[^>]+http-equiv=["']?X-Frame-Options["']?[^>]*>/gi, "");
  // service workers break proxy paths — neutralize registration
  out = out.replace(/navigator\.serviceWorker\.register/g, "navigator.serviceWorker.register=function(){return Promise.reject()};/*");

  out = out.replace(/<head([^>]*)>/i, (m, g1) => `<head${g1}><base href="${pageUrl}">`);

  out = out.replace(/\s(href|src|action|poster|data-src|data-href|data-url|formaction)\s*=\s*(["'])([\s\S]*?)\2/gi,
    (full, attr, q, val) => ` ${attr}=${q}${toProxy(val)}${q}`);

  out = out.replace(/\ssrcset\s*=\s*(["'])([\s\S]*?)\2/gi, (full, q, val) => {
    const parts = val.split(",").map((part) => {
      const bits = part.trim().split(/\s+/);
      if (!bits[0]) return part;
      bits[0] = toProxy(bits[0]);
      return bits.join(" ");
    });
    return ` srcset=${q}${parts.join(", ")}${q}`;
  });

  out = rewriteCss(out, pageUrl, prefix);

  const inject = spaBridgeScript(pageUrl, prefix);
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => m + inject);
  else if (/<\/body>/i.test(out)) out = out.replace(/<\/body>/i, inject + "</body>");
  else out = inject + out;

  return out;
}

function stripHopByHop(headers) {
  const skip = new Set([
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade", "content-encoding",
    "content-length", "x-frame-options", "content-security-policy",
    "content-security-policy-report-only", "report-to", "nel",
    "strict-transport-security", "cross-origin-opener-policy",
    "cross-origin-embedder-policy", "cross-origin-resource-policy"
  ]);
  const out = {};
  for (const [k, v] of headers) {
    if (skip.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

app.options("/api/proxy", (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.status(204).end();
});

app.get("/api/proxy", async (req, res) => {
  const target = safeTargetUrl(String(req.query.url || ""));
  if (!target) {
    return res.status(400).type("html").send("<!doctype html><h1>Ethan Proxy — invalid URL</h1>");
  }

  const prefix = proxyPrefix(req);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);

    const upstreamHeaders = {
      "user-agent": req.get("user-agent") ||
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
      "accept": req.get("accept") || "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "accept-language": req.get("accept-language") || "en-US,en;q=0.9",
      "cache-control": "no-cache",
      "pragma": "no-cache",
      "upgrade-insecure-requests": "1"
    };
    // forward cookies if client sent them (helps logged-in-ish flows when same proxy host)
    if (req.get("cookie")) upstreamHeaders.cookie = req.get("cookie");
    if (req.get("referer")) {
      try {
        const r = String(req.get("referer"));
        const marker = "/api/proxy?url=";
        const idx = r.indexOf(marker);
        if (idx >= 0) upstreamHeaders.referer = decodeURIComponent(r.slice(idx + marker.length));
        else upstreamHeaders.referer = target.origin + "/";
      } catch {
        upstreamHeaders.referer = target.origin + "/";
      }
    } else {
      upstreamHeaders.referer = target.origin + "/";
    }

    const upstream = await fetch(target.href, {
      redirect: "follow",
      signal: controller.signal,
      headers: upstreamHeaders
    });
    clearTimeout(timer);

    const finalUrl = upstream.url || target.href;
    const ctype = (upstream.headers.get("content-type") || "application/octet-stream").toLowerCase();

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("X-Ethan-Proxy", "spa");
    res.setHeader("X-Ethan-Final-Url", finalUrl);
    // allow embedding in portal viewer
    res.removeHeader("X-Frame-Options");

    const passthrough = stripHopByHop(upstream.headers);
    for (const [k, v] of Object.entries(passthrough)) {
      try { res.setHeader(k, v); } catch {}
    }

    if (ctype.includes("text/html")) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      let html = buf.toString("utf8");
      html = rewriteHtml(html, finalUrl, prefix);
      res.status(upstream.status).type("html").send(html);
      return;
    }

    if (ctype.includes("text/css") || ctype.includes("stylesheet")) {
      let css = await upstream.text();
      css = rewriteCss(css, finalUrl, prefix);
      res.status(upstream.status).type("css").send(css);
      return;
    }

    if (ctype.includes("javascript") || ctype.includes("ecmascript") || ctype.includes("json")) {
      // rewrite absolute http(s) strings lightly in JS bundles (best-effort)
      let body = await upstream.text();
      if (ctype.includes("javascript") || ctype.includes("ecmascript")) {
        body = body.replace(/https?:\/\/[^\s"'`<>\\]+/g, (url) => {
          try {
            // don't rewrite enormous data or source maps badly
            if (url.length > 300) return url;
            if (/\.(js|css|png|jpe?g|webp|gif|svg|woff2?|ttf|json)(\?|$)/i.test(url) ||
                /spotify|cdn|api|goog|gstatic|scdn/i.test(url)) {
              return toProxied(url, prefix);
            }
          } catch {}
          return url;
        });
      }
      res.status(upstream.status);
      res.setHeader("Content-Type", ctype);
      res.send(body);
      return;
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.status(upstream.status);
    res.setHeader("Content-Type", ctype);
    res.send(buf);
  } catch (err) {
    const msg = err && err.name === "AbortError" ? "Upstream timed out (45s)" : (err.message || "Proxy failed");
    res.status(502).type("html").send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Ethan Proxy</title>
<style>body{margin:0;font-family:system-ui;background:#09090b;color:#f4f3f0;display:grid;place-items:center;min-height:100vh}
.c{max-width:440px;padding:24px;border-radius:16px;border:1px solid rgba(255,255,255,.1);background:#141416}
h1{font-size:18px;margin:0 0 8px}p{color:#8c8b90;font-size:13px;line-height:1.5}</style></head>
<body><div class="c"><h1>Ethan Proxy</h1><p>${String(msg).replace(/[<>&]/g,"")}</p>
<p style="margin-top:10px;font-size:12px;opacity:.7">${target.href.replace(/[<>&]/g,"")}</p>
<p style="margin-top:12px;font-size:12px;color:#c8f542">Tip: complex apps (Spotify, Discord) may still block iframes, login, or WebSockets.</p>
</div></body></html>`);
  }
});

app.get("/api/proxy/health", (_req, res) => {
  res.json({
    ok: true,
    name: "ethan-proxy",
    mode: "spa",
    version: VERSION,
    notes: "HTML/CSS/JS rewrite + fetch/XHR bridge. WebSockets/DRM/login may still fail on apps like Spotify."
  });
});

app.listen(PORT, () => {
  console.log(`ETHAN PORTAL://2027 server ${VERSION} on http://localhost:${PORT}`);
  console.log(`DB: ${DB_PATH}`);
});
