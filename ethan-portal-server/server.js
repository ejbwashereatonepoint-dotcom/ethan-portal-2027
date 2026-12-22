/**
 * ETHAN PORTAL://2027 Server v2027.14.0
 * Auth · Profiles · Chat · Groups · Attachments · Reactions · Saves · Presence · WebRTC signal · Proxy v4 + WS
 */
const http = require("http");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");
const mountProxy = require("./proxy");

const PORT = process.env.PORT || 8787;
const JWT_SECRET = process.env.JWT_SECRET || "ethan-portal-2027-change-me-in-production";
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "portal.db");
const VERSION = "2027.14.0";
const UPSTREAM_PROXY = process.env.UPSTREAM_PROXY || "";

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
  rank TEXT DEFAULT 'member',
  ban_until INTEGER DEFAULT 0,
  ban_reason TEXT DEFAULT '',
  terminated INTEGER DEFAULT 0,
  past_term INTEGER DEFAULT 0,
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
  title TEXT DEFAULT 'Announcement',
  body TEXT NOT NULL,
  author_id TEXT,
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
CREATE TABLE IF NOT EXISTS mod_log (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  actor_username TEXT,
  action TEXT NOT NULL,
  target_username TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room_time ON messages(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_signals_room_time ON signals(room, created_at);
CREATE INDEX IF NOT EXISTS idx_announcements_time ON announcements(created_at);
CREATE INDEX IF NOT EXISTS idx_requests_votes ON requests(votes DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mod_log_time ON mod_log(created_at DESC);
`);

for (const sql of [
  "ALTER TABLE users ADD COLUMN bio TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN banner TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN status_quote TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN rank TEXT DEFAULT 'member'",
  "ALTER TABLE users ADD COLUMN ban_until INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN ban_reason TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN terminated INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN past_term INTEGER DEFAULT 0",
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

const RANK_POWER = { creator: 200, owner: 100, dev: 60, mod: 40, member: 0 };
function rankPower(r) { return RANK_POWER[String(r || "member").toLowerCase()] || 0; }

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
    rank: row.rank || "member",
    banUntil: row.ban_until || 0,
    banReason: row.ban_reason || "",
    terminated: !!row.terminated,
    pastTerm: !!row.past_term,
    createdAt: row.created_at,
    lastSeen: row.last_seen
  };
}

function assertNotBanned(row) {
  if (!row) return { ok: false, code: "NO_USER", error: "user not found" };
  if (row.terminated) {
    return {
      ok: false,
      code: "TERMINATED",
      error: "Terminated.-: You have been terminated by one of our moderators your account has been deleted off our data bases. You will be banned: forever. You can still get unbanned but your account and data will be gone.",
      terminated: true
    };
  }
  const until = Number(row.ban_until) || 0;
  if (until > Date.now()) {
    const mins = Math.max(1, Math.ceil((until - Date.now()) / 60000));
    return {
      ok: false,
      code: "BANNED",
      error: `Uh oh :( !: You have been banned by one of our moderators for ${row.ban_reason || "breaking the rules"}. Your account hasn't been deleted, only been paused. You are going to be banned for ${mins} minute(s)!`,
      banUntil: until,
      banReason: row.ban_reason || "",
      banMinutes: mins
    };
  }
  return { ok: true };
}

function ensureStaffAccounts() {
  const staff = [
    { username: "ETHAN", password: "EthanOwner2027!", rank: "creator", display: "ETHAN" },
    { username: "Hazel", password: "HazelDev2027!", rank: "dev", display: "Hazel" },
    { username: "michael", password: "MichaelMod2027!", rank: "mod", display: "michael" },
    { username: "Alan", password: "AlanDev2027!", rank: "dev", display: "Alan" }
  ];
  const now = Date.now();
  const results = [];
  for (const s of staff) {
    try {
      const hash = bcrypt.hashSync(String(s.password), 10);
      let row = db.prepare("SELECT id, username FROM users WHERE username = ? COLLATE NOCASE").get(s.username);
      if (!row) {
        const id = uuidv4();
        db.prepare(`INSERT INTO users (id, username, pass_hash, display_name, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(id, s.username, hash, s.display, now, now);
        row = { id, username: s.username };
        results.push({ username: s.username, action: "created" });
      } else {
        db.prepare(`UPDATE users SET pass_hash = ?, display_name = ? WHERE id = ?`).run(hash, s.display, row.id);
        results.push({ username: s.username, action: "password_reset" });
      }
      try { db.prepare(`UPDATE users SET rank = ? WHERE id = ?`).run(s.rank, row.id); } catch (_) {}
      try { db.prepare(`UPDATE users SET terminated = 0, ban_until = 0, ban_reason = '' WHERE id = ?`).run(row.id); } catch (_) {}
    } catch (e) {
      results.push({ username: s.username, action: "error", error: e && e.message });
    }
  }
  return results;
}

try {
  ensureStaffAccounts();
} catch (e) {
  console.error("[staff] boot seed crashed", e);
}

const app = express();

app.use((req, res, next) => {
  res.setHeader("X-Ethan-Powered", "NETWORK-OS");
  res.setHeader("X-Ethan-Version", VERSION);
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Permissions-Policy", "interest-cohort=()");
  next();
});

const EP_METRICS = { reqs: 0, proxy: 0, chat: 0, started: Date.now() };
app.use((req, _res, next) => {
  EP_METRICS.reqs++;
  if (String(req.path || "").includes("/proxy") || String(req.path || "").startsWith("/p/")) EP_METRICS.proxy++;
  if (String(req.path || "").includes("/chat")) EP_METRICS.chat++;
  next();
});

app.set("trust proxy", 1);
app.use(cors({ origin: true, credentials: true }));

// Mount unified ETHAN PROXY v4 before JSON body parser so raw bodies pass straight through
const proxyEngine = mountProxy(app, {
  version: VERSION,
  upstreamProxy: UPSTREAM_PROXY
});

app.use(express.json({ limit: "6mb" }));
app.use("/intro", express.static(path.join(__dirname, "public", "intro"), { maxAge: "7d", fallthrough: true }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1d" }));

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "auth required", code: "AUTH_REQUIRED" });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(decoded.id);
    if (!row) return res.status(401).json({ error: "invalid token", code: "NO_USER" });
    const gate = assertNotBanned(row);
    if (!gate.ok) return res.status(403).json(gate);
    req.user = { id: row.id, username: row.username, rank: row.rank || "member" };
    req.userRow = row;
    next();
  } catch {
    return res.status(401).json({ error: "invalid token", code: "BAD_TOKEN" });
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

function inviteCode() {
  const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 8; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
}

const RATE_BUCKETS = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = RATE_BUCKETS.get(key);
  if (!b || b.resetAt <= now) { b = { count: 0, resetAt: now + windowMs }; RATE_BUCKETS.set(key, b); }
  b.count++;
  if (RATE_BUCKETS.size > 5000) {
    for (const [k, v] of RATE_BUCKETS) if (v.resetAt <= now) RATE_BUCKETS.delete(k);
  }
  return b.count <= limit;
}
function clientIp(req) {
  return String((req.headers["x-forwarded-for"] || "").split(",")[0] || req.ip || req.socket.remoteAddress || "unknown").trim();
}
function logMod(actor, action, target, detail) {
  try {
    db.prepare("INSERT INTO mod_log (id, actor_id, actor_username, action, target_username, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(uuidv4(), actor && actor.id || null, actor && actor.username || null, action, target || null, detail ? String(detail).slice(0, 300) : null, Date.now());
  } catch (_) {}
}
function findByUsername(username) {
  const u = String(username || "").trim();
  if (!u) return null;
  return db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(u) || null;
}
function requireRank(minPower) {
  return (req, res, next) => {
    if (rankPower(req.user && req.user.rank) < minPower) {
      return res.status(403).json({ error: "insufficient permissions", code: "FORBIDDEN" });
    }
    next();
  };
}
function reactionsFor(messageId, userId) {
  return db.prepare("SELECT emoji, COUNT(*) as count, GROUP_CONCAT(user_id) as users FROM reactions WHERE message_id = ? GROUP BY emoji ORDER BY count DESC")
    .all(messageId)
    .map((x) => ({ emoji: x.emoji, count: x.count, me: String(x.users || "").split(",").includes(userId) }));
}

function canAccessRoom(userId, roomId) {
  if (roomId === GLOBAL_ID) return true;
  return !!db.prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?").get(roomId, userId);
}

app.get("/", (_req, res) => {
  res.json({
    name: "ETHAN PORTAL://2027",
    version: VERSION,
    ok: true,
    features: ["chat", "groups", "profiles", "attachments", "reactions", "calls", "saves", "proxy-v4", "ws-tunnel", "intro-media"],
    time: Date.now()
  });
});
app.get("/api/health", (_req, res) => {
  let dbOk = true;
  try { db.prepare("SELECT 1").get(); } catch (_) { dbOk = false; }
  res.status(dbOk ? 200 : 503).json({ ok: dbOk, version: VERSION, db: dbOk, uptime: Math.floor(process.uptime()), time: Date.now() });
});

app.post("/api/setup/staff", (req, res) => {
  const provided = String(req.headers["x-setup-key"] || (req.body && req.body.key) || "");
  const expected = String(process.env.SETUP_KEY || "");
  const userCount = db.prepare("SELECT COUNT(*) AS c FROM users").get().c || 0;
  const allowed = expected ? provided === expected : userCount === 0;
  if (!allowed) {
    return res.status(403).json({ ok: false, error: "staff setup is locked" });
  }
  try {
    const results = ensureStaffAccounts();
    res.json({ ok: true, results });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || String(e) });
  }
});

app.get("/api/platform", (_req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    name: "ETHAN PORTAL://2027",
    codename: "NETWORK OS",
    status: "online",
    version: VERSION,
    modules: { auth: true, chat: true, calls: true, ranks: true, moderation: true, proxy: true, presence: true, staff: true },
    proxy: { engines: ["v4-path", "v4-query", "ws-tunnel", "mirror-fallback"], path: "/p", query: "/api/proxy", health: "/api/proxy/health" },
    ops: { uptimeSec: Math.floor(process.uptime()), rssMb: Math.round((mem.rss || 0) / 1048576), node: process.version },
    metrics: {
      requests: EP_METRICS.reqs,
      proxyHits: EP_METRICS.proxy,
      chatHits: EP_METRICS.chat,
      uptimeSec: Math.floor((Date.now() - EP_METRICS.started) / 1000)
    }
  });
});

app.get("/api/setup/staff-check", (_req, res) => {
  const names = ["ETHAN", "Hazel", "michael", "Alan"];
  const found = names.map((u) => {
    const row = db.prepare("SELECT id, username, rank FROM users WHERE username = ? COLLATE NOCASE").get(u);
    return { username: u, exists: !!row, rank: row && row.rank };
  });
  res.json({ ok: true, found });
});

app.post("/api/auth/register", (req, res) => {
  if (!rateLimit("register:" + clientIp(req), 10, 10 * 60 * 1000)) return res.status(429).json({ error: "Too many sign-up attempts. Try again later." });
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
  if (!rateLimit("login:" + clientIp(req), 25, 5 * 60 * 1000)) return res.status(429).json({ error: "Too many login attempts. Try again in a few minutes." });
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  if (["ethan", "hazel", "michael", "alan"].includes(username.toLowerCase())) {
    try { ensureStaffAccounts(); } catch (_) {}
  }
  const row = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (!row) return res.status(401).json({ error: "invalid username or password", code: "BAD_CREDENTIALS" });
  let ok = false;
  try { ok = bcrypt.compareSync(password, row.pass_hash); } catch (_) { ok = false; }
  if (!ok) return res.status(401).json({ error: "invalid username or password", code: "BAD_CREDENTIALS" });
  const gate = assertNotBanned(row);
  if (!gate.ok) return res.status(403).json(gate);
  touchPresence(row.id, "online");
  const token = jwt.sign({ id: row.id, username: row.username, rank: row.rank || "member" }, JWT_SECRET, { expiresIn: "30d" });
  res.json({ token, user: userPublic(row) });
});

app.get("/api/auth/me", auth, (req, res) => {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  if (!row) return res.status(404).json({ error: "user not found" });
  touchPresence(row.id, "online");
  res.json(userPublic(row));
});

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

app.post("/api/presence", auth, (req, res) => {
  touchPresence(req.user.id, String(req.body.status || "online").slice(0, 32), req.body.playing ? String(req.body.playing).slice(0, 128) : null);
  res.json({ ok: true });
});

app.get("/api/presence", optionalAuth, (_req, res) => {
  const cutoff = Date.now() - 2 * 60 * 1000;
  const rows = db.prepare(`
    SELECT p.user_id, p.status, p.playing, p.updated_at, u.username, u.display_name, u.avatar, u.status_quote, u.rank, u.past_term
    FROM presence p JOIN users u ON u.id = p.user_id
    WHERE p.updated_at > ? AND IFNULL(u.terminated,0) = 0 ORDER BY p.updated_at DESC LIMIT 100
  `).all(cutoff);
  res.json({
    online: rows.length,
    users: rows.map((r) => ({
      id: r.user_id, username: r.username, displayName: r.display_name, avatar: r.avatar || "",
      statusQuote: r.status_quote || "", rank: r.rank || "member", pastTerm: !!r.past_term,
      status: r.status, playing: r.playing, updatedAt: r.updated_at
    }))
  });
});

app.get("/api/rooms", auth, (req, res) => {
  const global = db.prepare("SELECT * FROM rooms WHERE id = ?").get(GLOBAL_ID);
  const groups = db.prepare(`
    SELECT r.* FROM rooms r JOIN room_members m ON m.room_id = r.id
    WHERE m.user_id = ? AND r.type = 'group' ORDER BY r.created_at DESC
  `).all(req.user.id);
  function pack(r) {
    const memberCount = r.type === "global"
      ? (db.prepare("SELECT COUNT(*) as c FROM presence WHERE updated_at > ?").get(Date.now() - 2 * 60 * 1000).c || 0)
      : (db.prepare("SELECT COUNT(*) as c FROM room_members WHERE room_id = ?").get(r.id).c || 0);
    return { id: r.id, type: r.type, name: r.name, icon: r.icon || "", ownerId: r.owner_id, inviteCode: r.invite_code, memberCount, createdAt: r.created_at };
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
  if (db.prepare("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?").get(room.id, req.user.id)) {
    return res.json({ id: room.id, name: room.name, already: true });
  }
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
    const rows = db.prepare(`SELECT u.id, u.username, u.display_name, u.avatar FROM presence p JOIN users u ON u.id = p.user_id WHERE p.updated_at > ? ORDER BY p.updated_at DESC LIMIT 50`).all(cutoff);
    return res.json(rows.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name, avatar: r.avatar || "", role: "member" })));
  }
  if (!canAccessRoom(req.user.id, id)) return res.status(403).json({ error: "not a member" });
  const rows = db.prepare(`SELECT m.role, u.id, u.username, u.display_name, u.avatar FROM room_members m JOIN users u ON u.id = m.user_id WHERE m.room_id = ? ORDER BY m.joined_at ASC`).all(id);
  res.json(rows.map((r) => ({ id: r.id, username: r.username, displayName: r.display_name, avatar: r.avatar || "", role: r.role })));
});

app.get("/api/chat", auth, (req, res) => {
  const room = String(req.query.room || GLOBAL_ID).slice(0, 64);
  const after = Number(req.query.after) || 0;
  if (!canAccessRoom(req.user.id, room)) return res.status(403).json({ error: "not a member" });
  touchPresence(req.user.id, "online");
  const rows = db.prepare(`
    SELECT m.id, m.room_id, m.user_id, m.body, m.reply_to, m.created_at, m.edited_at, m.attachments,
           u.username, u.display_name, u.avatar, u.rank, u.past_term
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.room_id = ? AND m.created_at > ? ORDER BY m.created_at ASC LIMIT 100
  `).all(room, after);

  const out = rows.map((r) => {
    let reply = null;
    if (r.reply_to) {
      const rp = db.prepare(`SELECT m.id, m.body, u.username, u.display_name FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?`).get(r.reply_to);
      if (rp) reply = { id: rp.id, body: String(rp.body || "").slice(0, 120), username: rp.username, displayName: rp.display_name };
    }
    let attachments = [];
    try { attachments = JSON.parse(r.attachments || "[]"); } catch { attachments = []; }
    const reacts = db.prepare(`SELECT emoji, COUNT(*) as count, GROUP_CONCAT(user_id) as users FROM reactions WHERE message_id = ? GROUP BY emoji`)
      .all(r.id)
      .map((x) => ({ emoji: x.emoji, count: x.count, me: String(x.users || "").split(",").includes(req.user.id) }));
    return {
      id: r.id, room: r.room_id, body: r.body, at: r.created_at, editedAt: r.edited_at || null,
      replyTo: r.reply_to || null, reply, attachments, reactions: reacts,
      user: { id: r.user_id, username: r.username, displayName: r.display_name, avatar: r.avatar || "", rank: r.rank || "member", pastTerm: !!r.past_term }
    };
  });
  res.json(out);
});

const BAD_WORDS = [
  "fuck","fucker","fucking","fucked","motherfucker","shit","shitty","bitch","asshole","cunt",
  "nigger","nigga","faggot","retard","retarded","whore","slut","dick","pussy","bastard",
  "fck","fuk","sh1t","b1tch","f@ck","sh!t","btch","fcuk","phuck","n1gger","n1gga","f@g","f@ggot","r3tard"
];
function normalizeForFilter(s) {
  return String(s || "").toLowerCase()
    .replace(/0/g, "o").replace(/1/g, "i").replace(/3/g, "e").replace(/4/g, "a")
    .replace(/5/g, "s").replace(/7/g, "t").replace(/8/g, "b").replace(/@/g, "a")
    .replace(/\$/g, "s").replace(/!/g, "i").replace(/[^a-z0-9]/g, "");
}
function filterProfanity(text) {
  let out = String(text || "");
  for (const w of BAD_WORDS) {
    const re = new RegExp("\\b" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "gi");
    out = out.replace(re, (m) => "#".repeat(m.length));
  }
  return out.split(/(\s+)/).map((tok) => {
    if (/^\s+$/.test(tok)) return tok;
    const norm = normalizeForFilter(tok);
    for (const w of BAD_WORDS) {
      const nw = normalizeForFilter(w);
      if (nw.length >= 3 && (norm === nw || norm.includes(nw))) return "#".repeat(Math.max(tok.length, 3));
    }
    return tok;
  }).join("");
}

const chatCooldown = new Map();
app.post("/api/chat", auth, (req, res) => {
  const room = String(req.body.room || GLOBAL_ID).slice(0, 64);
  const lastChat = chatCooldown.get(req.user.id) || 0;
  if (Date.now() - lastChat < 2500) {
    return res.status(429).json({ error: "Slow down — chat cooldown", code: "CHAT_COOLDOWN" });
  }
  const body = filterProfanity(String(req.body.body || "").trim().slice(0, 2000));
  chatCooldown.set(req.user.id, Date.now());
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
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`INSERT INTO messages (id, room_id, user_id, body, reply_to, created_at, attachments) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, room, req.user.id, body, replyTo, now, JSON.stringify(attachments));
  touchPresence(req.user.id, "online");
  const u = db.prepare("SELECT username, display_name, avatar FROM users WHERE id = ?").get(req.user.id);
  res.json({ id, room, body, at: now, editedAt: null, replyTo, reply: null, attachments, reactions: [], user: { id: req.user.id, username: u.username, displayName: u.display_name, avatar: u.avatar || "" } });
});

app.delete("/api/chat/:id", auth, (req, res) => {
  const id = req.params.id;
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
  if (!row) return res.status(404).json({ error: "not found" });
  const staff = rankPower(req.user.rank) >= 40;
  if (row.user_id !== req.user.id && !staff) return res.status(403).json({ error: "not your message" });
  db.prepare("DELETE FROM reactions WHERE message_id = ?").run(id);
  db.prepare("DELETE FROM messages WHERE id = ?").run(id);
  res.json({ ok: true, id, modDeleted: staff && row.user_id !== req.user.id });
});

app.post("/api/signal", auth, (req, res) => {
  const room = String(req.body.room || "").slice(0, 128);
  const type = String(req.body.type || "").slice(0, 32);
  if (!room || !type) return res.status(400).json({ error: "room and type required" });
  const payload = req.body.payload || {};
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`INSERT INTO signals (id, room, from_user, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, room, req.user.id, type, JSON.stringify(payload), now);
  db.prepare("DELETE FROM signals WHERE created_at < ?").run(now - 2 * 60 * 1000);
  res.json({ ok: true, id, at: now });
});

app.get("/api/signal", auth, (req, res) => {
  const after = Number(req.query.after) || 0;
  const room = req.query.room ? String(req.query.room) : null;
  const rows = room
    ? db.prepare(`SELECT * FROM signals WHERE room = ? AND created_at > ? AND from_user != ? ORDER BY created_at ASC LIMIT 80`).all(room, after, req.user.id)
    : db.prepare(`SELECT * FROM signals WHERE created_at > ? AND from_user != ? ORDER BY created_at ASC LIMIT 80`).all(after, req.user.id);
  res.json(rows.map((r) => {
    let payload = {};
    try { payload = JSON.parse(r.payload); } catch (_) {}
    return { id: r.id, room: r.room, from: r.from_user, type: r.type, payload, at: r.created_at };
  }));
});


/* ---------- TYPING ---------- */
app.post("/api/typing", auth, (req, res) => {
  const room = String(req.body.room || GLOBAL_ID).slice(0, 64);
  if (!canAccessRoom(req.user.id, room)) return res.json({ ok: true });
  if (!rateLimit("typing:" + req.user.id, 20, 5000)) return res.json({ ok: true });
  db.prepare(`INSERT INTO typing (room_id, user_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(room_id, user_id) DO UPDATE SET updated_at = excluded.updated_at`).run(room, req.user.id, Date.now());
  res.json({ ok: true });
});

app.get("/api/typing", auth, (req, res) => {
  const room = String(req.query.room || GLOBAL_ID).slice(0, 64);
  if (!canAccessRoom(req.user.id, room)) return res.json([]);
  const cutoff = Date.now() - 7000;
  const rows = db.prepare(`SELECT u.username, u.display_name FROM typing t JOIN users u ON u.id = t.user_id
    WHERE t.room_id = ? AND t.user_id != ? AND t.updated_at > ? LIMIT 10`).all(room, req.user.id, cutoff);
  res.json(rows.map((r) => ({ username: r.username, displayName: r.display_name || r.username })));
});

/* ---------- MESSAGE EDIT / REACTIONS ---------- */
app.patch("/api/chat/:id", auth, (req, res) => {
  const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "not found" });
  const staff = rankPower(req.user.rank) >= 40;
  if (row.user_id !== req.user.id && !staff) return res.status(403).json({ error: "not your message" });
  const body = filterProfanity(String(req.body.body || "").trim().slice(0, 2000));
  if (!body) return res.status(400).json({ error: "empty message" });
  const now = Date.now();
  db.prepare("UPDATE messages SET body = ?, edited_at = ? WHERE id = ?").run(body, now, row.id);
  res.json({ ok: true, id: row.id, body, editedAt: now });
});

app.post("/api/chat/:id/react", auth, (req, res) => {
  const row = db.prepare("SELECT id FROM messages WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "not found" });
  const emoji = String(req.body.emoji || "").trim().slice(0, 12);
  if (!emoji) return res.status(400).json({ error: "emoji required" });
  if (!rateLimit("react:" + req.user.id, 30, 10000)) return res.status(429).json({ error: "Slow down — reaction cooldown" });
  const existing = db.prepare("SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?").get(row.id, req.user.id, emoji);
  if (existing) db.prepare("DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?").run(row.id, req.user.id, emoji);
  else db.prepare("INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)").run(row.id, req.user.id, emoji, Date.now());
  res.json({ ok: true, id: row.id, reactions: reactionsFor(row.id, req.user.id) });
});

/* ---------- ANNOUNCEMENTS ---------- */
app.get("/api/announcements", (_req, res) => {
  const rows = db.prepare(`SELECT a.id, a.title, a.body, a.created_at, a.author_id, u.username, u.display_name
    FROM announcements a LEFT JOIN users u ON u.id = a.author_id
    WHERE IFNULL(a.active, 1) = 1 ORDER BY a.created_at DESC LIMIT 50`).all();
  res.json(rows.map((r) => ({
    id: r.id, title: r.title || "Announcement", body: r.body, createdAt: r.created_at,
    author: r.display_name || r.username || "Portal Team"
  })));
});

function postAnnouncement(req, res, title, body) {
  const cleanTitle = String(title || "Announcement").trim().slice(0, 120) || "Announcement";
  const cleanBody = String(body || "").trim().slice(0, 4000);
  if (!cleanBody) return res.status(400).json({ error: "announcement body required" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare("INSERT INTO announcements (id, title, body, author_id, created_at, active) VALUES (?, ?, ?, ?, ?, 1)")
    .run(id, cleanTitle, cleanBody, req.user.id, now);
  logMod(req.user, "announce", null, cleanTitle);
  res.json({ ok: true, id, title: cleanTitle, body: cleanBody, createdAt: now, author: req.userRow ? (req.userRow.display_name || req.user.username) : req.user.username });
}

app.post("/api/mod/announce", auth, requireRank(40), (req, res) => {
  postAnnouncement(req, res, req.body.title, req.body.body);
});

app.post("/api/announcements", auth, requireRank(40), (req, res) => {
  const title = req.body.title || "Announcement";
  const body = req.body.body || req.body.text || "";
  postAnnouncement(req, res, title, body);
});

app.delete("/api/announcements/:id", auth, requireRank(40), (req, res) => {
  const r = db.prepare("UPDATE announcements SET active = 0 WHERE id = ?").run(req.params.id);
  if (!r.changes) return res.status(404).json({ error: "not found" });
  logMod(req.user, "announce_delete", null, req.params.id);
  res.json({ ok: true, id: req.params.id });
});

/* ---------- FEATURE REQUESTS ---------- */
app.get("/api/requests", optionalAuth, (req, res) => {
  const rows = db.prepare(`SELECT r.id, r.title, r.votes, r.created_at, r.user_id, u.username, u.display_name
    FROM requests r LEFT JOIN users u ON u.id = r.user_id
    ORDER BY r.votes DESC, r.created_at DESC LIMIT 100`).all();
  let voted = new Set();
  if (req.user && req.user.id) {
    try {
      voted = new Set(db.prepare("SELECT request_id FROM request_votes WHERE user_id = ?").all(req.user.id).map((x) => x.request_id));
    } catch (_) {}
  }
  res.json(rows.map((r) => ({
    id: r.id, title: r.title, votes: r.votes || 0, createdAt: r.created_at,
    author: r.display_name || r.username || "Anonymous",
    voted: voted.has(r.id)
  })));
});

app.post("/api/requests", auth, (req, res) => {
  if (!rateLimit("req:" + req.user.id, 5, 60 * 1000)) return res.status(429).json({ error: "Slow down — too many ideas at once" });
  const title = String(req.body.title || "").trim().slice(0, 120);
  if (title.length < 3) return res.status(400).json({ error: "Idea must be at least 3 characters" });
  const id = uuidv4();
  const now = Date.now();
  db.prepare("INSERT INTO requests (id, user_id, title, votes, created_at) VALUES (?, ?, ?, 1, ?)").run(id, req.user.id, title, now);
  db.prepare("INSERT OR IGNORE INTO request_votes (request_id, user_id) VALUES (?, ?)").run(id, req.user.id);
  res.json({ ok: true, id, title, votes: 1, createdAt: now, voted: true });
});

app.post("/api/requests/:id/vote", auth, (req, res) => {
  const row = db.prepare("SELECT * FROM requests WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "request not found" });
  const has = db.prepare("SELECT 1 FROM request_votes WHERE request_id = ? AND user_id = ?").get(row.id, req.user.id);
  let delta;
  if (has) {
    db.prepare("DELETE FROM request_votes WHERE request_id = ? AND user_id = ?").run(row.id, req.user.id);
    delta = -1;
  } else {
    db.prepare("INSERT INTO request_votes (request_id, user_id) VALUES (?, ?)").run(row.id, req.user.id);
    delta = 1;
  }
  db.prepare("UPDATE requests SET votes = MAX(0, votes + ?) WHERE id = ?").run(delta, row.id);
  const votes = db.prepare("SELECT votes FROM requests WHERE id = ?").get(row.id).votes;
  res.json({ ok: true, id: row.id, votes, voted: !has });
});

app.delete("/api/requests/:id", auth, (req, res) => {
  const row = db.prepare("SELECT * FROM requests WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "request not found" });
  const staff = rankPower(req.user.rank) >= 40;
  if (row.user_id !== req.user.id && !staff) return res.status(403).json({ error: "not your idea" });
  db.prepare("DELETE FROM request_votes WHERE request_id = ?").run(row.id);
  db.prepare("DELETE FROM requests WHERE id = ?").run(row.id);
  res.json({ ok: true, id: row.id });
});

/* ---------- MODERATION ---------- */
app.post("/api/mod/ban", auth, requireRank(40), (req, res) => {
  const target = findByUsername(req.body.username);
  if (!target) return res.status(404).json({ error: "user not found" });
  if (target.id === req.user.id) return res.status(400).json({ error: "you cannot ban yourself" });
  if (rankPower(target.rank) >= rankPower(req.user.rank)) return res.status(403).json({ error: "you cannot ban someone of equal or higher rank" });
  const reason = String(req.body.reason || "breaking the rules").slice(0, 200);
  const minutes = Math.max(2, Math.min(40, Number(req.body.minutes) || 10));
  const until = Date.now() + minutes * 60000;
  db.prepare("UPDATE users SET ban_until = ?, ban_reason = ? WHERE id = ?").run(until, reason, target.id);
  logMod(req.user, "ban", target.username, `${minutes}m · ${reason}`);
  res.json({ ok: true, username: target.username, banUntil: until, minutes, reason });
});

app.post("/api/mod/unban", auth, requireRank(40), (req, res) => {
  const target = findByUsername(req.body.username);
  if (!target) return res.status(404).json({ error: "user not found" });
  if (rankPower(target.rank) >= rankPower(req.user.rank)) return res.status(403).json({ error: "insufficient rank" });
  db.prepare("UPDATE users SET ban_until = 0, ban_reason = '' WHERE id = ?").run(target.id);
  logMod(req.user, "unban", target.username, null);
  res.json({ ok: true, username: target.username });
});

app.post("/api/mod/terminate", auth, requireRank(40), (req, res) => {
  const target = findByUsername(req.body.username);
  if (!target) return res.status(404).json({ error: "user not found" });
  if (target.id === req.user.id) return res.status(400).json({ error: "you cannot terminate yourself" });
  if (rankPower(target.rank) >= rankPower(req.user.rank)) return res.status(403).json({ error: "you cannot terminate someone of equal or higher rank" });
  const reason = String(req.body.reason || "severe violation").slice(0, 200);
  db.prepare("UPDATE users SET terminated = 1, past_term = 1, ban_reason = ? WHERE id = ?").run(reason, target.id);
  db.prepare("DELETE FROM messages WHERE user_id = ?").run(target.id);
  db.prepare("DELETE FROM reactions WHERE user_id = ?").run(target.id);
  db.prepare("DELETE FROM presence WHERE user_id = ?").run(target.id);
  db.prepare("DELETE FROM saves WHERE user_id = ?").run(target.id);
  logMod(req.user, "terminate", target.username, reason);
  res.json({ ok: true, username: target.username });
});

app.post("/api/mod/promote", auth, requireRank(40), (req, res) => {
  const target = findByUsername(req.body.username);
  if (!target) return res.status(404).json({ error: "user not found" });
  const rank = String(req.body.rank || "member").toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(RANK_POWER, rank)) return res.status(400).json({ error: "invalid rank" });
  if (rank === "creator" && rankPower(req.user.rank) < 200) return res.status(403).json({ error: "only the creator can grant creator" });
  if (rankPower(rank) >= rankPower(req.user.rank) && req.user.id !== target.id) return res.status(403).json({ error: "cannot grant a rank at or above your own" });
  if (rankPower(target.rank) >= rankPower(req.user.rank) && req.user.id !== target.id) return res.status(403).json({ error: "cannot change someone of equal or higher rank" });
  db.prepare("UPDATE users SET rank = ? WHERE id = ?").run(rank, target.id);
  logMod(req.user, "promote", target.username, rank);
  res.json({ ok: true, username: target.username, rank });
});

app.get("/api/mod/log", auth, requireRank(40), (_req, res) => {
  const rows = db.prepare("SELECT * FROM mod_log ORDER BY created_at DESC LIMIT 100").all();
  res.json(rows.map((r) => ({ id: r.id, actor: r.actor_username, action: r.action, target: r.target_username, detail: r.detail, at: r.created_at })));
});

app.use("/api", (_req, res) => res.status(404).json({ error: "API route not found", code: "NOT_FOUND" }));

app.use((err, req, res, _next) => {
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "Payload too large" });
  if (err && (err instanceof SyntaxError || err.type === "entity.parse.failed")) return res.status(400).json({ error: "Invalid JSON body" });
  console.error("[error]", req.method, req.path, err && err.message);
  if (res.headersSent) return;
  res.status(500).json({ error: "Internal server error", code: "SERVER_ERROR" });
});

const server = http.createServer(app);
proxyEngine.attachWebSocket(server);

server.listen(PORT, () => {
  console.log(`ETHAN PORTAL://2027 server ${VERSION} on http://localhost:${PORT}`);
  console.log(`DB: ${DB_PATH}`);
  if (!process.env.JWT_SECRET) console.warn("[warn] JWT_SECRET is using the default value — set a strong secret in production");
});

function shutdown(signal) {
  console.log(`[shutdown] ${signal}`);
  server.close(() => {
    try { db.close(); } catch (_) {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e));
