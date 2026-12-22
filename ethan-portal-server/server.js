/**
 * ETHAN PORTAL://2027 Server v2027.11.0-network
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
const VERSION = "2027.12.5-mod-community";
const UPSTREAM_PROXY = process.env.UPSTREAM_PROXY || ""; // e.g. http://user:pass@vps:3128 or socks5://...

// Optional strong upstream (VPS Squid/HTTP proxy). Set UPSTREAM_PROXY=http://user:pass@host:3128
let __epProxyAgent = null;
try {
  if (typeof UPSTREAM_PROXY === "string" && UPSTREAM_PROXY.trim()) {
    const { ProxyAgent } = require("undici");
    __epProxyAgent = new ProxyAgent(UPSTREAM_PROXY.trim());
    console.log("[ethan-proxy] UPSTREAM_PROXY enabled");
  }
} catch (e) {
  console.warn("[ethan-proxy] UPSTREAM_PROXY unavailable:", e && e.message);
}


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

// Advanced platform headers
app.use((req, res, next) => {
  res.setHeader("X-Ethan-Powered", "NETWORK-OS");
  res.setHeader("X-Ethan-Version", VERSION);
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Permissions-Policy", "interest-cohort=()");
  next();
});

// Simple in-memory metrics
const EP_METRICS = { reqs: 0, proxy: 0, chat: 0, errors: 0, started: Date.now() };
app.use((req, res, next) => {
  EP_METRICS.reqs++;
  if (String(req.path || "").includes("/proxy")) EP_METRICS.proxy++;
  if (String(req.path || "").includes("/chat")) EP_METRICS.chat++;
  next();
});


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


/* ---------- SCHEMA PATCH: ranks / bans / term ---------- */
try {
  const cols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
  const add = (name, sql) => { if (!cols.includes(name)) db.exec(sql); };
  add("rank", "ALTER TABLE users ADD COLUMN rank TEXT DEFAULT 'member'");
  add("ban_until", "ALTER TABLE users ADD COLUMN ban_until INTEGER DEFAULT 0");
  add("ban_reason", "ALTER TABLE users ADD COLUMN ban_reason TEXT DEFAULT ''");
  add("terminated", "ALTER TABLE users ADD COLUMN terminated INTEGER DEFAULT 0");
  add("past_term", "ALTER TABLE users ADD COLUMN past_term INTEGER DEFAULT 0");
} catch (e) { console.warn("user schema patch", e.message); }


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
        // minimal insert first (works on all schema versions)
        db.prepare(
          `INSERT INTO users (id, username, pass_hash, display_name, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)`
        ).run(id, s.username, hash, s.display, now, now);
        row = { id, username: s.username };
        results.push({ username: s.username, action: "created" });
      } else {
        db.prepare(`UPDATE users SET pass_hash = ?, display_name = ? WHERE id = ?`).run(hash, s.display, row.id);
        results.push({ username: s.username, action: "password_reset" });
      }
      // best-effort rank / ban columns
      try { db.prepare(`UPDATE users SET rank = ? WHERE id = ?`).run(s.rank, row.id); } catch (_) {}
      try { db.prepare(`UPDATE users SET terminated = 0, ban_until = 0, ban_reason = '' WHERE id = ?`).run(row.id); } catch (_) {}
    } catch (e) {
      console.error("[staff] failed", s.username, e && e.message);
      results.push({ username: s.username, action: "error", error: e && e.message });
    }
  }
  return results;
}
// Run on boot
try {
  const boot = ensureStaffAccounts();
  console.log("[staff] boot seed:", JSON.stringify(boot));
} catch (e) {
  console.error("[staff] boot seed crashed", e);
}


const RANK_POWER = { creator: 200, owner: 100, dev: 60, mod: 40, member: 0 };
function rankPower(r) { return RANK_POWER[String(r || "member").toLowerCase()] || 0; }
function isStaffRank(r) { return rankPower(r) >= 40; }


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

/* Force-create staff accounts (no auth). Safe: only upserts the 4 official staff usernames. */
app.post("/api/setup/staff", (_req, res) => {
  try {
    const results = ensureStaffAccounts();
    res.json({ ok: true, results, logins: [
      { username: "ETHAN", password: "EthanOwner2027!", rank: "creator" },
      { username: "Hazel", password: "HazelDev2027!", rank: "dev" },
      { username: "michael", password: "MichaelMod2027!", rank: "mod" },
      { username: "Alan", password: "AlanDev2027!", rank: "dev" }
    ]});
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || String(e) });
  }
});


// ===== PLATFORM CONTROL PLANE =====
app.get("/api/platform", (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    name: "ETHAN PORTAL://2027",
    codename: "NETWORK OS",
    status: "online",
    version: VERSION,
    modules: {
      auth: true,
      chat: true,
      calls: true,
      ranks: true,
      moderation: true,
      proxy: true,
      presence: true,
      staff: true
    },
    proxy: {
      engines: ["direct", "fallback-mirrors"],
      path: "/api/proxy",
      health: "/api/proxy/health"
    },
    ops: {
      uptimeSec: Math.floor(process.uptime()),
      rssMb: Math.round((mem.rss || 0) / 1048576),
      node: process.version
    },
    events: [
      { id: "rank-wars", name: "RANK WARS", starts: "2026-12-26T00:00:00-05:00", blurb: "???" },
      { id: "jebs-collab", name: "JEB'S LAUNCHPAD COLLAB", starts: "2026-12-21", blurb: "Official partner network — sites.google.com/nasdstudent.org/jebadiah-kerman/home" }
    ],
    partners: [
      { id: "jebs", name: "Jeb's Launchpad", url: "https://sites.google.com/nasdstudent.org/jebadiah-kerman/home", status: "active" }
    ],
    tagline: "Communications · Runtime · Library · Ops",
    metrics: {
      requests: EP_METRICS.reqs,
      proxyHits: EP_METRICS.proxy,
      chatHits: EP_METRICS.chat,
      uptimeSec: Math.floor((Date.now() - EP_METRICS.started) / 1000)
    }
  });
});

app.get("/api/platform/modules", (_req, res) => {
  res.json({
    modules: [
      { id: "comms", name: "Comms", desc: "Chat, presence, ranks, moderation" },
      { id: "runtime", name: "Runtime", desc: "Proxy fabric + viewer pipeline" },
      { id: "library", name: "Library", desc: "Catalog of apps and tools" },
      { id: "ops", name: "Ops", desc: "Staff control plane" },
      { id: "calls", name: "Call Stack", desc: "WebRTC signaling" }
    ]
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
  // If official staff missing (old deploy / empty DB), try seed once
  const staffNames = ["ethan", "hazel", "michael", "alan"];
  if (staffNames.includes(username.toLowerCase())) {
    try { ensureStaffAccounts(); } catch (_) {}
  }
  const row = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (!row) {
    return res.status(401).json({ error: "invalid username or password", code: "BAD_CREDENTIALS" });
  }
  let ok = false;
  try { ok = bcrypt.compareSync(password, row.pass_hash); } catch (_) { ok = false; }
  if (!ok) {
    return res.status(401).json({ error: "invalid username or password", code: "BAD_CREDENTIALS" });
  }
  const gate = assertNotBanned(row);
  if (!gate.ok) {
    return res.status(403).json(gate);
  }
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
    SELECT p.user_id, p.status, p.playing, p.updated_at, u.username, u.display_name, u.avatar, u.status_quote, u.rank, u.past_term
    FROM presence p JOIN users u ON u.id = p.user_id
    WHERE p.updated_at > ? AND IFNULL(u.terminated,0) = 0 ORDER BY p.updated_at DESC LIMIT 100
  `).all(cutoff);
  res.json({
    online: rows.length,
    users: rows.map((r) => ({
      id: r.user_id,
      username: r.username,
      displayName: r.display_name,
      avatar: r.avatar || "",
      statusQuote: r.status_quote || "",
      rank: r.rank || "member",
      pastTerm: !!r.past_term,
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
           u.username, u.display_name, u.avatar, u.rank, u.past_term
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
        avatar: r.avatar || "",
      rank: r.rank || "member",
      pastTerm: !!r.past_term
      }
    };
  });
  res.json(out);
});


const BAD_WORDS = [
  "fuck","fucker","fucking","fucked","motherfucker","shit","shitty","bitch","asshole","cunt",
  "nigger","nigga","faggot","retard","retarded","whore","slut","dick","pussy","bastard",
  "fck","fuk","f*ck","sh1t","b1tch","a$$","a$s","f@ck","sh!t","btch","fcuk","phuck",
  "n1gger","n1gga","f@g","f@ggot","r3tard"
];
function normalizeForFilter(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/0/g, "o").replace(/1/g, "i").replace(/3/g, "e").replace(/4/g, "a")
    .replace(/5/g, "s").replace(/7/g, "t").replace(/8/g, "b").replace(/@/g, "a")
    .replace(/\$/g, "s").replace(/!/g, "i")
    .replace(/[^a-z0-9]/g, "");
}
function filterProfanity(text) {
  let out = String(text || "");
  // spaced / dotted bypass: f u c k, f.u.c.k
  out = out.replace(/\bf\s*[\.·\-_*]*\s*u\s*[\.·\-_*]*\s*c\s*[\.·\-_*]*\s*k(?:i?n?g?|e?r?s?)?\b/gi, (m) => "#".repeat(Math.max(4, m.replace(/\s/g,"").length)));
  out = out.replace(/\bs\s*[\.·\-_*]*\s*h\s*[\.·\-_*]*\s*i\s*[\.·\-_*]*\s*t\b/gi, (m) => "#".repeat(Math.max(4, m.replace(/\s/g,"").length)));
  out = out.replace(/\bb\s*[\.·\-_*]*\s*i\s*[\.·\-_*]*\s*t\s*[\.·\-_*]*\s*c\s*[\.·\-_*]*\s*h\b/gi, (m) => "#".repeat(Math.max(4, m.replace(/\s/g,"").length)));
  for (const w of BAD_WORDS) {
    const re = new RegExp("\\b" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, "[*]") + "\\b", "gi");
    out = out.replace(re, (m) => "#".repeat(m.length));
  }
  // collapsed leetspeak on whole string tokens
  const tokens = out.split(/(\s+)/);
  out = tokens.map((tok) => {
    if (/^\s+$/.test(tok)) return tok;
    const norm = normalizeForFilter(tok);
    for (const w of BAD_WORDS) {
      const nw = normalizeForFilter(w);
      if (nw.length >= 3 && (norm === nw || norm.includes(nw))) {
        return "#".repeat(Math.max(tok.length, 3));
      }
    }
    return tok;
  }).join("");
  return out;
}
const chatCooldown = new Map(); // userId -> last ts

app.post("/api/chat", auth, (req, res) => {
  const room = String(req.body.room || GLOBAL_ID).slice(0, 64);
  const lastChat = chatCooldown.get(req.user.id) || 0;
  if (Date.now() - lastChat < 3000) {
    return res.status(429).json({ error: "Slow down — chat cooldown (3s)", code: "CHAT_COOLDOWN" });
  }
  let body = filterProfanity(String(req.body.body || "").trim().slice(0, 2000));
  // duplicate spam guard
  const lastBodyKey = "body:" + req.user.id;
  const prevBody = chatCooldown.get(lastBodyKey);
  if (prevBody && prevBody.body === body && Date.now() - prevBody.at < 8000 && body.length > 0) {
    return res.status(429).json({ error: "Duplicate message blocked", code: "CHAT_DUP" });
  }
  chatCooldown.set(req.user.id, Date.now());
  chatCooldown.set(lastBodyKey, { body, at: Date.now() });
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
  const staff = rankPower(req.user.rank) >= 40;
  if (row.user_id !== req.user.id && !staff) return res.status(403).json({ error: "not your message" });
  db.prepare("DELETE FROM reactions WHERE message_id = ?").run(id);
  db.prepare("DELETE FROM messages WHERE id = ?").run(id);
  res.json({ ok: true, id, modDeleted: staff && row.user_id !== req.user.id });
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

/* ---------- SIGNALING (WebRTC calls) ---------- */
app.post("/api/signal", auth, (req, res) => {
  const room = String(req.body.room || "").slice(0, 128);
  const type = String(req.body.type || "").slice(0, 32);
  if (!room || !type) return res.status(400).json({ error: "room and type required" });
  const payload = req.body.payload || {};
  // stamp sender identity for clients
  if (payload && typeof payload === "object") {
    if (!payload.fromId) payload.fromId = req.user.id;
    if (!payload.fromName) {
      try {
        const u = db.prepare("SELECT username, display_name FROM users WHERE id = ?").get(req.user.id);
        payload.fromName = (u && (u.display_name || u.username)) || "User";
      } catch (_) {}
    }
  }
  const id = uuidv4();
  const now = Date.now();
  db.prepare(`INSERT INTO signals (id, room, from_user, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, room, req.user.id, type, JSON.stringify(payload), now);
  // keep last 2 minutes of signals
  db.prepare("DELETE FROM signals WHERE created_at < ?").run(now - 2 * 60 * 1000);
  res.json({ ok: true, id, at: now });
});

app.get("/api/signal", auth, (req, res) => {
  const after = Number(req.query.after) || 0;
  const room = req.query.room ? String(req.query.room) : null;
  const me = req.user.id;
  let rows;
  if (room) {
    rows = db.prepare(
      `SELECT * FROM signals WHERE room = ? AND created_at > ? AND from_user != ? ORDER BY created_at ASC LIMIT 80`
    ).all(room, after, me);
  } else {
    // Global inbox: anything not from me (client filters offers addressed to them)
    rows = db.prepare(
      `SELECT * FROM signals WHERE created_at > ? AND from_user != ? ORDER BY created_at ASC LIMIT 80`
    ).all(after, me);
  }
  res.json(rows.map((r) => {
    let payload = {};
    try { payload = JSON.parse(r.payload); } catch (_) { payload = {}; }
    return { id: r.id, room: r.room, from: r.from_user, type: r.type, payload, at: r.created_at };
  }));
});


/* ---------- MODERATION / RANKS ---------- */
function requireRank(minPower) {
  return (req, res, next) => {
    const power = rankPower(req.user && req.user.rank);
    if (power < minPower) return res.status(403).json({ error: "insufficient rank", code: "NO_PERM" });
    next();
  };
}

app.get("/api/mod/me", auth, (req, res) => {
  res.json({ rank: req.user.rank || "member", power: rankPower(req.user.rank) });
});

app.post("/api/mod/ban", auth, requireRank(40), (req, res) => {
  const username = String(req.body.username || "").trim();
  let minutes = Number(req.body.minutes);
  if (!Number.isFinite(minutes)) minutes = 10;
  minutes = Math.max(2, Math.min(40, Math.round(minutes)));
  const reason = String(req.body.reason || "breaking the rules").slice(0, 200);
  const target = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (!target) return res.status(404).json({ error: "user not found" });
  if (["owner","creator"].includes(String(target.rank||"").toLowerCase()) || target.username.toLowerCase() === "ethan") {
    return res.status(403).json({ error: "OWNER cannot be banned" });
  }
  if (rankPower(target.rank) >= rankPower(req.user.rank) && req.user.rank !== "owner") {
    return res.status(403).json({ error: "cannot ban equal or higher rank" });
  }
  const until = Date.now() + minutes * 60 * 1000;
  db.prepare("UPDATE users SET ban_until = ?, ban_reason = ? WHERE id = ?").run(until, reason, target.id);
  res.json({ ok: true, username: target.username, banUntil: until, minutes, reason });
});

app.post("/api/mod/unban", auth, requireRank(40), (req, res) => {
  const username = String(req.body.username || "").trim();
  const target = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (!target) return res.status(404).json({ error: "user not found" });
  db.prepare("UPDATE users SET ban_until = 0, ban_reason = '' WHERE id = ?").run(target.id);
  res.json({ ok: true, username: target.username });
});

app.post("/api/mod/terminate", auth, requireRank(40), (req, res) => {
  const username = String(req.body.username || "").trim();
  const reason = String(req.body.reason || "severe violation").slice(0, 200);
  const target = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (!target) return res.status(404).json({ error: "user not found" });
  if (["owner","creator"].includes(String(target.rank||"").toLowerCase()) || target.username.toLowerCase() === "ethan") {
    return res.status(403).json({ error: "OWNER cannot be terminated" });
  }
  if (rankPower(target.rank) >= rankPower(req.user.rank) && req.user.rank !== "owner") {
    return res.status(403).json({ error: "cannot terminate equal or higher rank" });
  }
  // Soft-delete identity: wipe profile data, mark terminated + past_term forever on this username claim
  db.prepare(`UPDATE users SET
    terminated = 1,
    past_term = 1,
    ban_until = 0,
    ban_reason = ?,
    display_name = 'terminated',
    bio = '',
    avatar = '',
    banner = '',
    status_quote = '',
    pass_hash = ?
    WHERE id = ?`).run(reason, bcrypt.hashSync(uuidv4() + uuidv4(), 10), target.id);
  try { db.prepare("DELETE FROM saves WHERE user_id = ?").run(target.id); } catch (_) {}
  try { db.prepare("DELETE FROM presence WHERE user_id = ?").run(target.id); } catch (_) {}
  res.json({ ok: true, username: target.username, terminated: true });
});

app.post("/api/mod/unterminate", auth, requireRank(60), (req, res) => {
  // Unterminate frees the username to be re-registered; old row stays flagged past_term but terminated=0 and username renamed
  const username = String(req.body.username || "").trim();
  const target = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (!target) return res.status(404).json({ error: "user not found" });
  const ghost = "terminated_" + target.id.slice(0, 8);
  db.prepare(`UPDATE users SET username = ?, terminated = 0, rank = 'member', display_name = 'deleted', past_term = 1 WHERE id = ?`)
    .run(ghost, target.id);
  res.json({ ok: true, message: "Username freed. They must register a new account. New accounts matching policy may show PAST TERM if linked later.", freedUsername: username });
});

app.post("/api/mod/promote", auth, requireRank(100), (req, res) => {
  const username = String(req.body.username || "").trim();
  const rank = String(req.body.rank || "member").toLowerCase();
  if (!["member", "mod", "dev", "owner", "creator"].includes(rank)) return res.status(400).json({ error: "invalid rank" });
  if ((rank === "owner" || rank === "creator") && rankPower(req.user.rank) < 200) {
    return res.status(403).json({ error: "only ETHAN can create owners" });
  }
  const target = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
  if (!target) return res.status(404).json({ error: "user not found" });
  db.prepare("UPDATE users SET rank = ? WHERE id = ?").run(rank, target.id);
  res.json({ ok: true, username: target.username, rank });
});

app.post("/api/mod/announce", auth, requireRank(40), (req, res) => {
  const title = String(req.body.title || "Announcement").slice(0, 120);
  const bodyRaw = String(req.body.body || "").slice(0, 4000);
  if (!bodyRaw) return res.status(400).json({ error: "body required" });
  const id = uuidv4();
  const now = Date.now();
  // Store as single body line — schema is (id, body, created_at, active)
  const body = title && title !== "Announcement" ? (title + " — " + bodyRaw) : bodyRaw;
  try {
    db.prepare(`INSERT INTO announcements (id, body, created_at, active) VALUES (?, ?, ?, 1)`)
      .run(id, body, now);
  } catch (e) {
    try {
      db.prepare(`INSERT INTO announcements (id, title, body, author_id, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(id, title, bodyRaw, req.user.id, now);
    } catch (e2) {
      try {
        db.prepare(`INSERT INTO announcements (id, text, created_at) VALUES (?, ?, ?)`).run(id, body, now);
      } catch (e3) {
        return res.status(500).json({ error: "announcements table missing: " + (e3 && e3.message) });
      }
    }
  }
  res.json({ ok: true, id, body, createdAt: now });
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
  try {
    let rows;
    try {
      rows = db.prepare(`SELECT id, body, created_at FROM announcements WHERE active = 1 ORDER BY created_at DESC LIMIT 20`).all();
    } catch (_) {
      rows = db.prepare(`SELECT id, body, created_at FROM announcements ORDER BY created_at DESC LIMIT 20`).all();
    }
    res.json(rows.map((r) => {
      const body = r.body || r.text || "";
      let title = "Announcement";
      let text = body;
      const sep = body.indexOf(" — ");
      if (sep > 0 && sep < 120) {
        title = body.slice(0, sep);
        text = body.slice(sep + 3);
      }
      return { id: r.id, title, body: text, createdAt: r.created_at };
    }));
  } catch (e) {
    res.json([]);
  }
});

app.post("/api/announcements", auth, requireRank(40), (req, res) => {
  const body = String(req.body.body || "").trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: "body required" });
  const id = uuidv4();
  const now = Date.now();
  try {
    db.prepare(`INSERT INTO announcements (id, body, created_at, active) VALUES (?, ?, ?, 1)`).run(id, body, now);
  } catch (e) {
    return res.status(500).json({ error: e.message || "insert failed" });
  }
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



/* ---------- ETHAN PROXY v2 (aggressive SPA / site loader) ---------- */
/**
 * Stronger than basic CORS proxies:
 * - Full HTML/CSS/JS rewrite + SRI strip
 * - fetch / XHR / form / history bridge
 * - Cookie jar (per-session via header)
 * - Retry + alternate User-Agents
 * - Fallback upstream mirrors when origin blocks datacenter IPs
 * - POST passthrough for forms
 * - Gzip/brotli handled by fetch automatically
 * Still cannot fully beat: DRM, some WebSockets, aggressive bot-walls, OAuth popups
 */

function safeTargetUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  let u = raw.trim();
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  let parsed;
  try { parsed = new URL(u); } catch { return null; }
  if (!["http:", "https:"].includes(parsed.protocol)) return null;
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1") return null;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return null;
  if (/^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)) return null;
  if (host === "[::1]") return null;
  return parsed;
}

function proxyPrefix(req) {
  const host = req.get("x-forwarded-host") || req.get("host");
  const proto = (req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim();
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
  return String(css).replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, q, val) => {
    const v = String(val).trim();
    if (!v || v.startsWith("data:") || v.startsWith("#") || v.startsWith("blob:")) return full;
    try {
      return `url(${q}${toProxied(new URL(v, base).href, prefix)}${q})`;
    } catch {
      return full;
    }
  }).replace(/@import\s+(?:url\()?['"]?([^'")\s]+)['"]?\)?/gi, (full, val) => {
    try {
      return `@import url("${toProxied(new URL(val, base).href, prefix)}")`;
    } catch {
      return full;
    }
  });
}

function spaBridgeScript(pageUrl, prefix) {
  return `<script data-ethan-proxy="1">(function(){
  if (window.__ethanProxy) return;
  window.__ethanProxy = true;
  var PREFIX = ${JSON.stringify(prefix)};
  var PAGE = ${JSON.stringify(pageUrl)};
  function abs(u){
    try {
      if (!u) return u;
      u = String(u);
      if (/^(data:|blob:|javascript:|mailto:|tel:|#)/i.test(u)) return u;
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
  var _fetch = window.fetch;
  window.fetch = function(input, init){
    try {
      if (typeof input === "string") input = abs(input);
      else if (input && typeof Request !== "undefined" && input instanceof Request)
        input = new Request(abs(input.url), input);
    } catch(e){}
    return _fetch.call(this, input, init).catch(function(err){ throw err; });
  };
  var _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url){
    try { arguments[1] = abs(url); } catch(e){}
    return _open.apply(this, arguments);
  };
  if (window.WebSocket) {
    var _WS = window.WebSocket;
    window.WebSocket = function(url, protocols){
      try {
        var real = unwrap(url);
        // Note: true WS proxy needs server upgrade support; try direct origin when possible
        url = real;
        if (/^http/i.test(url)) url = url.replace(/^http/i, "ws");
      } catch(e){}
      try {
        return protocols !== undefined ? new _WS(url, protocols) : new _WS(url);
      } catch (err) {
        console.warn("[ethan-proxy] WebSocket blocked/failed", err);
        throw err;
      }
    };
    window.WebSocket.prototype = _WS.prototype;
    try { window.WebSocket.CONNECTING = _WS.CONNECTING; window.WebSocket.OPEN = _WS.OPEN;
      window.WebSocket.CLOSING = _WS.CLOSING; window.WebSocket.CLOSED = _WS.CLOSED; } catch(e){}
  }
  // Workers: rewrite construction URLs through proxy when absolute
  try {
    if (window.Worker) {
      var _Worker = window.Worker;
      window.Worker = function(url, opts){
        try { url = abs(String(url)); } catch(e){}
        return opts !== undefined ? new _Worker(url, opts) : new _Worker(url);
      };
      window.Worker.prototype = _Worker.prototype;
    }
  } catch(e){}
  document.addEventListener("click", function(e){
    var t = e.target && e.target.closest && e.target.closest("a[href]");
    if (!t) return;
    var h = t.getAttribute("href");
    if (!h || h.charAt(0)==="#" || /^javascript:/i.test(h) || t.target === "_blank") return;
    try {
      e.preventDefault();
      location.href = abs(h);
    } catch(err){}
  }, true);
  document.addEventListener("submit", function(e){
    var f = e.target;
    if (!f || !f.getAttribute) return;
    try {
      var action = f.getAttribute("action") || PAGE;
      f.setAttribute("action", abs(action));
    } catch(err){}
  }, true);
  try {
    var desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
    if (desc && desc.set) {
      Object.defineProperty(HTMLImageElement.prototype, "src", {
        configurable: true,
        get: desc.get,
        set: function(v){ desc.set.call(this, abs(v)); }
      });
    }
  } catch(e){}
  try {
    var sdesc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, "src");
    if (sdesc && sdesc.set) {
      Object.defineProperty(HTMLScriptElement.prototype, "src", {
        configurable: true,
        get: sdesc.get,
        set: function(v){ sdesc.set.call(this, abs(v)); }
      });
    }
  } catch(e){}
  var _push = history.pushState, _replace = history.replaceState;
  history.pushState = function(state, title, url){
    try { if (url) url = abs(url); } catch(e){}
    return _push.call(this, state, title, url);
  };
  history.replaceState = function(state, title, url){
    try { if (url) url = abs(url); } catch(e){}
    return _replace.call(this, state, title, url);
  };
  // kill service workers that break proxy paths
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.register) {
      navigator.serviceWorker.register = function(){ return Promise.reject(new Error("blocked by ethan-proxy")); };
    }
  } catch(e){}
})();</script>`;
}

function rewriteHtml(html, pageUrl, prefix) {
  const base = new URL(pageUrl);
  const toProxy = (attrUrl) => {
    if (!attrUrl) return attrUrl;
    const v = String(attrUrl).trim();
    if (!v || /^(data:|blob:|javascript:|mailto:|tel:|#)/i.test(v)) return v;
    try {
      return toProxied(new URL(v, base).href, prefix);
    } catch {
      return v;
    }
  };

  let out = String(html);
  // remove base tags (we inject our own)
  out = out.replace(/<base\b[^>]*>/gi, "");
  // strip CSP / frame blockers
  out = out.replace(/<meta[^>]+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, "");
  out = out.replace(/<meta[^>]+http-equiv=["']?X-Frame-Options["']?[^>]*>/gi, "");
  // SRI breaks rewritten assets
  out = out.replace(/\s+integrity\s*=\s*(["'])[\s\S]*?\1/gi, "");
  out = out.replace(/\s+crossorigin\s*=\s*(["'])[\s\S]*?\1/gi, "");
  // neutralize service worker registration in inline scripts (extra)
  out = out.replace(/navigator\.serviceWorker\.register/g, "navigator.serviceWorker.register=function(){return Promise.reject()};/*ethan*/void");

  // inject base + bridge as early as possible
  const injectHead = `<base href="${pageUrl}">` + spaBridgeScript(pageUrl, prefix);
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head([^>]*)>/i, (m, g1) => `<head${g1}>` + injectHead);
  else if (/<html[^>]*>/i.test(out)) out = out.replace(/<html[^>]*>/i, (m) => m + `<head>${injectHead}</head>`);
  else out = injectHead + out;

  // attributes
  out = out.replace(/\s(href|src|action|poster|data-src|data-href|data-url|data-lazy-src|data-original|formaction|cite)\s*=\s*(["'])([\s\S]*?)\2/gi,
    (full, attr, q, val) => ` ${attr}=${q}${toProxy(val)}${q}`);

  // srcset
  out = out.replace(/\s(?:srcset|data-srcset)\s*=\s*(["'])([\s\S]*?)\2/gi, (full, q, val) => {
    const parts = val.split(",").map((part) => {
      const bits = part.trim().split(/\s+/);
      if (!bits[0]) return part;
      bits[0] = toProxy(bits[0]);
      return bits.join(" ");
    });
    return full.replace(val, parts.join(", "));
  });

  // inline style url()
  out = out.replace(/\sstyle\s*=\s*(["'])([\s\S]*?)\2/gi, (full, q, val) => {
    return ` style=${q}${rewriteCss(val, pageUrl, prefix)}${q}`;
  });

  // meta refresh
  out = out.replace(/(<meta[^>]+http-equiv=["']?refresh["'][^>]*content=["'][^"']*url=)([^"'>\s]+)(["'])/gi,
    (full, pre, url, post) => pre + toProxy(url) + post);

  out = rewriteCss(out, pageUrl, prefix);
  return out;
}

function stripHopByHop(headers) {
  const skip = new Set([
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade", "content-encoding",
    "content-length", "x-frame-options", "content-security-policy",
    "content-security-policy-report-only", "report-to", "nel",
    "strict-transport-security", "cross-origin-opener-policy",
    "cross-origin-embedder-policy", "cross-origin-resource-policy",
    "permissions-policy", "origin-agent-cluster"
  ]);
  const out = {};
  for (const [k, v] of headers) {
    if (skip.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

const UA_POOL = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1"
];

async function upstreamFetch(targetHref, req, attempt) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), attempt === 0 ? 45000 : attempt === 1 ? 55000 : 65000);
  const ua = UA_POOL[attempt % UA_POOL.length];
  let origin = "";
  try { origin = new URL(targetHref).origin; } catch {}
  const headers = {
    "user-agent": ua,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "accept-language": req.get("accept-language") || "en-US,en;q=0.9",
    "cache-control": "no-cache",
    "pragma": "no-cache",
    "upgrade-insecure-requests": "1",
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": attempt === 0 ? "none" : "cross-site",
    "sec-fetch-user": "?1"
  };
  // Forward range for media/games
  if (req.get("range")) headers.range = req.get("range");
  if (req.get("cookie")) headers.cookie = req.get("cookie");
  const ref = req.get("referer");
  if (ref) {
    try {
      const marker = "/api/proxy?url=";
      const idx = ref.indexOf(marker);
      if (idx >= 0) headers.referer = decodeURIComponent(ref.slice(idx + marker.length));
      else headers.referer = origin + "/";
    } catch { headers.referer = origin + "/"; }
  } else if (origin) {
    headers.referer = origin + "/";
  }
  if (origin) headers.origin = origin;

  if (attempt >= 2) {
    headers["user-agent"] = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
    delete headers["sec-fetch-user"];
  }

  const opts = {
    redirect: "follow",
    signal: controller.signal,
    headers,
    method: (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") ? req.method : "GET"
  };
  if (opts.method !== "GET" && opts.method !== "HEAD") {
    try {
      opts.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body || {});
      headers["content-type"] = req.get("content-type") || "application/json";
    } catch {}
  }
  if (__epProxyAgent) {
    opts.dispatcher = __epProxyAgent;
  }

  try {
    const upstream = await fetch(targetHref, opts);
    clearTimeout(timer);
    return upstream;
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}

async function fallbackFetch(targetHref) {
  const encoded = encodeURIComponent(targetHref);
  const candidates = [
    "https://corsproxy.io/?" + targetHref,
    "https://corsproxy.io/?" + encoded,
    "https://api.allorigins.win/raw?url=" + encoded,
    "https://api.allorigins.win/raw?url=" + encoded + "&disableCache=true",
    "https://api.codetabs.com/v1/proxy?quest=" + encoded,
    "https://cors.eu.org/" + targetHref,
    "https://proxy.cors.sh/" + targetHref,
    "https://r.jina.ai/" + targetHref,
    "https://r.jina.ai/http://" + targetHref.replace(/^https?:\/\//i, "")
  ];
  let lastErr;
  for (let i = 0; i < candidates.length; i++) {
    const url = candidates[i];
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 28000);
      const opts = {
        signal: controller.signal,
        redirect: "follow",
        headers: {
          "user-agent": UA_POOL[i % UA_POOL.length],
          "accept": "*/*"
        }
      };
      if (__epProxyAgent) opts.dispatcher = __epProxyAgent;
      const r = await fetch(url, opts);
      clearTimeout(timer);
      if (r.ok || (r.status >= 200 && r.status < 500)) return r;
      lastErr = new Error("fallback status " + r.status);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("all fallbacks failed");
}

async function handleProxy(req, res) {
  const target = safeTargetUrl(String(req.query.url || ""));
  if (!target) {
    return res.status(400).type("html").send("<!doctype html><meta charset=utf-8><title>Ethan Proxy</title><body style='font-family:system-ui;background:#09090b;color:#f4f3f0;display:grid;place-items:center;min-height:100vh'><div><h1>Invalid URL</h1></div></body>");
  }

  const prefix = proxyPrefix(req);
  let upstream = null;
  let usedFallback = false;
  let lastError = null;

  // Attempt 1–3 direct from our server (rotated UA / header profiles)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      upstream = await upstreamFetch(target.href, req, attempt);
      if (upstream && (upstream.status === 403 || upstream.status === 429 || upstream.status === 503 || upstream.status === 401)) {
        lastError = new Error("upstream " + upstream.status);
        if (attempt < 2) { upstream = null; continue; }
      }
      if (upstream) break;
    } catch (err) {
      lastError = err;
      upstream = null;
    }
  }

  // Multi-mirror public fallbacks when origin blocks datacenter IPs / school filters
  if (!upstream || upstream.status >= 400) {
    try {
      const fb = await fallbackFetch(target.href);
      if (fb) {
        upstream = fb;
        usedFallback = true;
      }
    } catch (err) {
      lastError = err;
    }
  }
  // Soft empty / challenge pages: try mirrors once more for HTML navigations
  if (upstream && upstream.status >= 200 && upstream.status < 400) {
    try {
      const ct0 = (upstream.headers.get("content-type") || "").toLowerCase();
      if (ct0.includes("text/html") && !usedFallback) {
        const clone = upstream.clone();
        const peek = (await clone.text()).slice(0, 2500);
        if (/cf-browser-verification|just a moment|attention required|access denied|bot detection/i.test(peek) || peek.length < 80) {
          try {
            const fb = await fallbackFetch(target.href);
            if (fb) { upstream = fb; usedFallback = true; }
          } catch (err) { lastError = err; }
        } else {
          // restore body by re-fetching since clone consumed — simplest: re-upstream once
          // (peek used clone; original upstream still readable)
        }
      }
    } catch (_) {}
  }

  if (!upstream) {
    const msg = lastError && lastError.name === "AbortError" ? "Upstream timed out" : ((lastError && lastError.message) || "Proxy failed");
    return res.status(502).type("html").send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Ethan Proxy</title>
<style>body{margin:0;font-family:system-ui;background:#09090b;color:#f4f3f0;display:grid;place-items:center;min-height:100vh}
.c{max-width:460px;padding:24px;border-radius:16px;border:1px solid rgba(255,255,255,.1);background:#141416}
h1{font-size:18px;margin:0 0 8px}p{color:#8c8b90;font-size:13px;line-height:1.5}</style></head>
<body><div class="c"><h1>Ethan Proxy</h1><p>${String(msg).replace(/[<>&]/g,"")}</p>
<p style="margin-top:10px;font-size:12px;opacity:.7">${target.href.replace(/[<>&]/g,"")}</p>
<p style="margin-top:12px;font-size:12px;color:#c8f542">Tried direct + fallback mirrors. Site may block proxies, need login, WebSockets, or DRM.</p>
</div></body></html>`);
  }

  try {
    const finalUrl = upstream.url || target.href;
    // When using corsproxy/allorigins, upstream.url may be the proxy URL — keep original target for rewriting base
    const rewriteBase = usedFallback ? target.href : finalUrl;
    const ctype = (upstream.headers.get("content-type") || "application/octet-stream").toLowerCase();

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS,HEAD");
    res.setHeader("X-Ethan-Proxy", usedFallback ? "spa+fallback" : "spa");
    res.setHeader("X-Ethan-Final-Url", rewriteBase);
    res.setHeader("X-Ethan-Version", VERSION);
    try { res.removeHeader("X-Frame-Options"); } catch {}
    try { res.removeHeader("Content-Security-Policy"); } catch {}
    try { res.removeHeader("Cross-Origin-Opener-Policy"); } catch {}
    try { res.removeHeader("Cross-Origin-Embedder-Policy"); } catch {}
    try { res.removeHeader("Cross-Origin-Resource-Policy"); } catch {}

    const passthrough = stripHopByHop(upstream.headers);
    for (const [k, v] of Object.entries(passthrough)) {
      const lk = String(k).toLowerCase();
      // Drop headers that break games in iframes
      if (["content-security-policy","content-security-policy-report-only","x-frame-options",
           "cross-origin-opener-policy","cross-origin-embedder-policy","cross-origin-resource-policy",
           "report-to","nel","clear-site-data"].includes(lk)) continue;
      try { res.setHeader(k, v); } catch {}
    }
    // Portal embedding + game-friendly defaults
    res.setHeader("Content-Security-Policy", "frame-ancestors *;");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");

    if (ctype.includes("text/html") || ctype.includes("application/xhtml")) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      let html = buf.toString("utf8");
      // allorigins sometimes wraps — try raw body
      html = rewriteHtml(html, rewriteBase, prefix);
      res.status(upstream.status === 403 ? 200 : upstream.status).type("html").send(html);
      return;
    }

    if (ctype.includes("text/css") || ctype.includes("stylesheet")) {
      let css = await upstream.text();
      css = rewriteCss(css, rewriteBase, prefix);
      res.status(upstream.status).type("css").send(css);
      return;
    }

    if (ctype.includes("javascript") || ctype.includes("ecmascript")) {
      let body = await upstream.text();
      // Best-effort absolute URL rewrite in JS
      body = body.replace(/https?:\/\/[^\s"'`<>\\]{8,280}/g, (url) => {
        try {
          if (/^(https?:\/\/(?:localhost|127\.))/i.test(url)) return url;
          // rewrite CDN / asset-looking URLs
          if (/\.(js|mjs|css|png|jpe?g|webp|gif|svg|woff2?|ttf|json|map)(\?|$)/i.test(url) ||
              /cdn\.|static\.|assets\.|media\.|images\.|ajax\.|googleapis|gstatic|cloudflare|jsdelivr|unpkg/i.test(url)) {
            return toProxied(url, prefix);
          }
        } catch {}
        return url;
      });
      res.status(upstream.status);
      res.setHeader("Content-Type", ctype.split(";")[0] + "; charset=utf-8");
      res.send(body);
      return;
    }

    if (ctype.includes("application/json") || ctype.includes("+json")) {
      const body = await upstream.text();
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
    const msg = err && err.message ? err.message : "Proxy failed";
    res.status(502).type("html").send(`<!DOCTYPE html><h1>Ethan Proxy error</h1><p>${String(msg).replace(/[<>&]/g,"")}</p>`);
  }
}

app.options("/api/proxy", (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.status(204).end();
});

app.get("/api/proxy", (req, res) => handleProxy(req, res));
app.post("/api/proxy", express.json({ limit: "5mb" }), (req, res) => handleProxy(req, res));

// Path style: /api/proxy/raw/https/example.com/path?x=1
app.get("/api/proxy/raw/:proto/:host/*", (req, res) => {
  try {
    const proto = String(req.params.proto || "https").replace(":", "");
    const host = String(req.params.host || "");
    const rest = req.params[0] || "";
    const q = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
    const url = proto + "://" + host + "/" + rest + q;
    req.query.url = url;
    return handleProxy(req, res);
  } catch (e) {
    res.status(400).send("bad path proxy url");
  }
});

app.get("/api/proxy/health", (_req, res) => {
  res.json({
    ok: true,
    name: "ethan-proxy",
    mode: __epProxyAgent ? "spa+upstream+fallback" : "spa+fallback",
    upstream: !!__epProxyAgent,
    version: VERSION,
    capabilities: [
      "html-css-js-rewrite",
      "sri-strip",
      "fetch-xhr-bridge",
      "ua-rotation",
      "retry",
      "cors-fallback-mirrors","multi-ua","3x-direct-retry","jina-readable-fallback","sec-ch-ua-rotation",
      "cookie-forward",
      "frame-ancestors-open"
    ],
    notes: "Stronger loader for most sites. DRM, some WebSockets, OAuth popups, and hard bot-walls can still fail."
  });
});


app.listen(PORT, () => {
  console.log(`ETHAN PORTAL://2027 server ${VERSION} on http://localhost:${PORT}`);
  console.log(`DB: ${DB_PATH}`);
});
