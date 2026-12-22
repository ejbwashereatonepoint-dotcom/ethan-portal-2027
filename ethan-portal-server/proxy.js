"use strict";
/**
 * ETHAN PROXY v3 — "strongest proxy ever"
 * ------------------------------------------------------------------
 * A transparent reverse proxy for the portal:
 *   /p/<proto>/<host>/<path>?<query>     clean path form (relative URLs just work)
 *   /api/proxy?url=<absolute>            classic query form (API clients, POST)
 *   /ws/<proto>/<host>/<path>            raw WebSocket tunnel
 *
 * What v3 adds over v2:
 *  - path-based URLs so relative links/imports resolve natively
 *  - server-side cookie jar per browser session (login flows work)
 *  - manual redirect handling (cookies + method semantics + proxied final URL)
 *  - every HTTP method + raw body passthrough (uploads, PUT/PATCH/DELETE)
 *  - WebSocket tunnelling over the same origin
 *  - DNS resolution + private-range blocking (SSRF/rebinding guard)
 *  - header sanitisation, CSP/SRI/frame-buster neutralisation
 *  - retry with UA rotation, then public mirror fallback
 *  - in-memory LRU cache for static assets, range passthrough
 *  - deep browser bridge: fetch/XHR/WS/SSE/beacon/workers/history/anchors/forms
 */
const dns = require("dns").promises;
const net = require("net");
const tls = require("tls");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");
const { Readable } = require("stream");

const MAX_BODY = 60 * 1024 * 1024;
const CACHE_MAX_BYTES = 96 * 1024 * 1024;
const CACHE_TTL = 10 * 60 * 1000;
const SESSION_TTL = 6 * 60 * 60 * 1000;

const UA_POOL = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
];

const FALLBACK_PROXIES = [
  (u) => "https://corsproxy.io/?" + u,
  (u) => "https://api.allorigins.win/raw?url=" + encodeURIComponent(u),
  (u) => "https://api.codetabs.com/v1/proxy?quest=" + encodeURIComponent(u)
];

const HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "trailers", "transfer-encoding", "upgrade",
  "content-encoding", "content-length",
  "x-frame-options", "content-security-policy", "content-security-policy-report-only",
  "report-to", "nel", "strict-transport-security",
  "cross-origin-opener-policy", "cross-origin-embedder-policy",
  "cross-origin-resource-policy", "permissions-policy", "origin-agent-cluster",
  "set-cookie"
]);

const TEXT_TYPES = [
  "text/html", "application/xhtml", "text/css", "text/javascript",
  "application/javascript", "application/ecmascript", "text/ecmascript",
  "application/json", "text/plain", "application/xml", "text/xml",
  "image/svg+xml", "application/x-javascript", "application/manifest+json"
];

/* ------------------------------------------------------------------ */
/* SSRF / target validation                                            */
/* ------------------------------------------------------------------ */

const dnsCache = new Map(); // hostname -> { ok, at }

function isPrivateIp(ip) {
  const v = String(ip || "").toLowerCase().trim();
  if (!v) return true;
  if (net.isIPv6(v)) {
    if (v === "::1" || v === "::" || v === "::1%1") return true;
    if (v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb")) return true;
    if (v.startsWith("fc") || v.startsWith("fd")) return true;
    if (v.startsWith("::ffff:")) return isPrivateIp(v.slice(7));
    return false;
  }
  if (!net.isIPv4(v)) return false;
  const p = v.split(".").map(Number);
  if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
  if (p[0] >= 224) return true;
  return false;
}

async function assertPublicHost(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new Error("empty host");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host.endsWith(".home.arpa")) {
    throw new Error("blocked host");
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("blocked private address");
    return;
  }
  const cached = dnsCache.get(host);
  if (cached && Date.now() - cached.at < 60 * 1000) {
    if (!cached.ok) throw new Error("blocked private address");
    return;
  }
  let rows;
  try {
    rows = await dns.lookup(host, { all: true, verbatim: true });
  } catch (_) {
    return; // let fetch surface the DNS error
  }
  const bad = rows.some((r) => isPrivateIp(r.address));
  dnsCache.set(host, { ok: !bad, at: Date.now() });
  if (bad) throw new Error("blocked private address");
}

function safeTargetUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  let s = raw.trim();
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  return u;
}

/* ------------------------------------------------------------------ */
/* URL mapping                                                         */
/* ------------------------------------------------------------------ */

/** Absolute target URL -> clean path form. */
function pathFor(u) {
  const url = u instanceof URL ? u : new URL(u);
  return `/p/${url.protocol.slice(0, -1)}/${url.host}${url.pathname || "/"}${url.search || ""}`;
}

/** Path form / query form -> absolute URL. */
function targetFromRequest(req) {
  // /api/proxy?url=...
  if (typeof req.query.url === "string" && req.query.url) {
    return safeTargetUrl(req.query.url);
  }
  // /p/https/host/path?query
  let raw = req.url || "";
  if (raw.startsWith("/")) raw = raw.slice(1);
  const q = raw.indexOf("?");
  const targetQuery = q >= 0 ? raw.slice(q) : "";
  const pathPart = q >= 0 ? raw.slice(0, q) : raw;
  const m = pathPart.match(/^(https?)\/([^/]+)(\/.*)?$/i);
  if (!m) return null;
  const proto = m[1].toLowerCase();
  const host = m[2];
  const rest = m[3] && m[3].startsWith("/") ? m[3] : "/" + (m[3] || "");
  return safeTargetUrl(`${proto}://${host}${rest}${targetQuery}`);
}

function toProxied(absUrl, base) {
  try {
    const u = new URL(String(absUrl), base || undefined);
    if (u.protocol !== "http:" && u.protocol !== "https:") return String(absUrl);
    return pathFor(u);
  } catch {
    return String(absUrl);
  }
}

/* ------------------------------------------------------------------ */
/* Cookie jar (per browser session, per upstream host)                 */
/* ------------------------------------------------------------------ */

const sessions = new Map(); // sid -> { at, hosts: Map(host -> Map(name -> {value, expires})) }

function pruneSessions() {
  const now = Date.now();
  for (const [sid, s] of sessions) if (now - s.at > SESSION_TTL) sessions.delete(sid);
  if (sessions.size > 5000) {
    for (const sid of sessions.keys()) {
      sessions.delete(sid);
      if (sessions.size <= 4000) break;
    }
  }
}

function readCookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function getSession(req, res) {
  let sid = readCookie(req, "ep_sid");
  if (!sid || !/^[a-f0-9]{32}$/i.test(sid)) {
    sid = require("crypto").randomBytes(16).toString("hex");
    const secure = (req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0].trim() === "https";
    res.append("Set-Cookie",
      `ep_sid=${sid}; Path=/; Max-Age=${Math.floor(SESSION_TTL / 1000)}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`);
  }
  let s = sessions.get(sid);
  if (!s) { s = { at: Date.now(), hosts: new Map() }; sessions.set(sid, s); pruneSessions(); }
  s.at = Date.now();
  return s;
}

function jarGet(session, host) {
  const out = [];
  const h = host.toLowerCase();
  for (const [domain, cookies] of session.hosts) {
    if (h !== domain && !h.endsWith("." + domain)) continue;
    for (const [name, c] of cookies) {
      if (c.expires && c.expires < Date.now()) { cookies.delete(name); continue; }
      out.push(`${name}=${c.value}`);
    }
  }
  return out.join("; ");
}

function jarSet(session, requestHost, setCookieHeaders) {
  for (const line of setCookieHeaders) {
    if (!line) continue;
    const first = line.split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name) continue;
    const attrs = {};
    for (const a of line.split(";").slice(1)) {
      const i = a.indexOf("=");
      const k = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase();
      const v = i < 0 ? "" : a.slice(i + 1).trim();
      attrs[k] = v;
    }
    let domain = (attrs.domain || requestHost).replace(/^\./, "").toLowerCase();
    if (!domain) domain = requestHost.toLowerCase();
    const expires = (() => {
      if (attrs["max-age"] !== undefined && attrs["max-age"] !== "") {
        const n = Number(attrs["max-age"]);
        if (!Number.isNaN(n)) return Date.now() + n * 1000;
      }
      if (attrs.expires) {
        const t = Date.parse(attrs.expires);
        if (!Number.isNaN(t)) return t;
      }
      return 0; // session cookie
    })();
    if (!session.hosts.has(domain)) session.hosts.set(domain, new Map());
    const bucket = session.hosts.get(domain);
    if ((attrs["max-age"] !== undefined && Number(attrs["max-age"]) <= 0) || (expires && expires <= Date.now())) {
      bucket.delete(name);
    } else {
      bucket.set(name, { value, expires });
    }
  }
}

function setCookieHeaders(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = headers.get("set-cookie");
  if (!single) return [];
  // best-effort split (Expires contains a comma)
  return single.split(/,(?=\s*[^;,=]+=[^;,]*;?)/g).map((s) => s.trim()).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Static cache                                                        */
/* ------------------------------------------------------------------ */

const assetCache = new Map(); // url -> { at, status, type, buf }
let cacheBytes = 0;

function cacheGet(key) {
  const hit = assetCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL) {
    assetCache.delete(key);
    cacheBytes -= hit.buf.length;
    return null;
  }
  assetCache.delete(key);
  assetCache.set(key, hit); // LRU touch
  return hit;
}

function cachePut(key, status, type, buf) {
  if (buf.length > 8 * 1024 * 1024) return;
  const prev = assetCache.get(key);
  if (prev) cacheBytes -= prev.buf.length;
  assetCache.set(key, { at: Date.now(), status, type, buf });
  cacheBytes += buf.length;
  while (cacheBytes > CACHE_MAX_BYTES || assetCache.size > 400) {
    const oldest = assetCache.keys().next().value;
    if (oldest === undefined) break;
    const old = assetCache.get(oldest);
    assetCache.delete(oldest);
    cacheBytes -= old ? old.buf.length : 0;
  }
}

/* ------------------------------------------------------------------ */
/* Rewriting                                                           */
/* ------------------------------------------------------------------ */

const SKIP_URL = /^(?:data:|blob:|javascript:|mailto:|tel:|sms:|about:|#|\/\/)/i;

function rewriteCss(css, pageUrl) {
  const out = String(css);
  return out
    .replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, q, val) => {
      const v = String(val).trim();
      if (!v || SKIP_URL.test(v)) return full;
      return `url(${q}${toProxied(v, pageUrl)}${q})`;
    })
    .replace(/@import\s+(?:url\(\s*)?(['"]?)([^'")\s]+)\1\s*\)?/gi, (full, q, val) => {
      if (!val || SKIP_URL.test(val)) return full;
      return `@import url("${toProxied(val, pageUrl)}")`;
    });
}

function rewriteJs(js, pageUrl) {
  let out = String(js);
  // strip sourcemap filenames so devtools do not fetch origin URLs
  out = out.replace(/\/\/[#@]\s*sourceMappingURL=[^\s'"]+/g, "");
  // full absolute URL string literals
  out = out.replace(/(["'`])(https?:\/\/[^"'`\s\\<>]{4,2000})\1/g, (m, q, u) => {
    if (/^(https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/?)/i.test(u)) return m;
    return q + toProxied(u, pageUrl) + q;
  });
  // root-relative asset strings: src="/x" href="/x" action="/x"
  out = out.replace(/(\b(?:src|href|action|poster|data|manifest)\s*[:=]\s*)(["'])(\/(?!\/)[^"'\s]{1,1000})\2/gi,
    (m, pre, q, u) => pre + q + toProxied(u, pageUrl) + q);
  // module specifiers that are root-relative
  out = out.replace(/(\bfrom\s*)(["'])(\/(?!\/)[^"']+)\2/g,
    (m, pre, q, u) => pre + q + toProxied(u, pageUrl) + q);
  out = out.replace(/(\bimport\s*\(\s*)(["'])(\/(?!\/)[^"']+)\2/g,
    (m, pre, q, u) => pre + q + toProxied(u, pageUrl) + q);
  out = out.replace(/(\bimport\s+)(["'])(\/(?!\/)[^"']+)\2/g,
    (m, pre, q, u) => pre + q + toProxied(u, pageUrl) + q);
  return out;
}

function rewriteImportMap(json, pageUrl) {
  try {
    const walk = (v) => {
      if (typeof v === "string") return toProxied(v, pageUrl);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") {
        const o = {};
        for (const k of Object.keys(v)) o[k] = walk(v[k]);
        return o;
      }
      return v;
    };
    return JSON.stringify(walk(JSON.parse(json)));
  } catch {
    return json;
  }
}

function rewriteHtml(html, pageUrl) {
  let out = String(html);
  const base = pageUrl;

  // drop our-way blockers
  out = out.replace(/<base\b[^>]*>/gi, "");
  out = out.replace(/<meta[^>]+http-equiv\s*=\s*["']?\s*content-security-policy["']?[^>]*>/gi, "");
  out = out.replace(/<meta[^>]+http-equiv\s*=\s*["']?\s*x-frame-options["']?[^>]*>/gi, "");
  out = out.replace(/\s+integrity\s*=\s*(["'])[\s\S]*?\1/gi, "");
  out = out.replace(/\s+crossorigin(?:\s*=\s*(["'])[\s\S]*?\1)?/gi, "");

  // neutralise service-worker registration and frame busting inline
  out = out.replace(/navigator\s*\.\s*serviceWorker\s*\.\s*register\s*\(/g,
    "navigator.serviceWorker.register=function(){return Promise.reject(new Error('ep-skipped'))};void(");
  out = out.replace(/\b(window|self|top|parent)\s*\.\s*top\s*\.\s*location\s*=/g, "void 0&&(");
  out = out.replace(/\bdocument\s*\.\s*domain\s*=/g, "void 0&&(");

  // import maps
  out = out.replace(/(<script[^>]*type\s*=\s*["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/gi,
    (m, open, body, close) => open + rewriteImportMap(body, base) + close);

  // attributes
  out = out.replace(/\s(href|src|action|poster|data|formaction|cite|manifest|xlink:href|data-src|data-href|data-url|data-lazy-src|data-original|data-background|data-poster|ping)\s*=\s*(["'])([\s\S]*?)\2/gi,
    (full, attr, q, val) => {
      const v = String(val).trim();
      if (!v || SKIP_URL.test(v)) return full;
      return ` ${attr}=${q}${toProxied(v, base)}${q}`;
    });

  // srcset / imagesrcset
  out = out.replace(/\s(srcset|imagesrcset|data-srcset)\s*=\s*(["'])([\s\S]*?)\2/gi, (full, attr, q, val) => {
    const parts = String(val).split(",").map((part) => {
      const bits = part.trim().split(/\s+/);
      if (!bits[0] || SKIP_URL.test(bits[0])) return part;
      bits[0] = toProxied(bits[0], base);
      return bits.join(" ");
    });
    return ` ${attr}=${q}${parts.join(", ")}${q}`;
  });

  // meta refresh
  out = out.replace(/(<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*url\s*=\s*)([^"'>\s]+)(["'])/gi,
    (full, pre, url, post) => pre + toProxied(url, base) + post);

  // inline styles + <style> blocks + everything url(...)
  out = out.replace(/\sstyle\s*=\s*(["'])([\s\S]*?)\1/gi,
    (full, q, val) => ` style=${q}${rewriteCss(val, base)}${q}`);
  out = out.replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (m, open, body, close) => open + rewriteCss(body, base) + close);

  // inject page constants + bridge as early as possible
  const bridge = bridgeScript(pageUrl);
  const inject = `<script>window.__EP_PREFIX="/p/";window.__EP_PAGE=${JSON.stringify(pageUrl)};</script>${bridge}`;
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head([^>]*)>/i, (m, g) => `<head${g}>${inject}`);
  else if (/<html[^>]*>/i.test(out)) out = out.replace(/<html[^>]*>/i, (m) => m + `<head>${inject}</head>`);
  else out = inject + out;

  return out;
}

let BRIDGE = "";
try { BRIDGE = fs.readFileSync(path.join(__dirname, "proxy-bridge.js"), "utf8"); } catch (_) { BRIDGE = ""; }

function bridgeScript(pageUrl) {
  if (!BRIDGE) return "";
  return `<script data-ethan-proxy="1">${BRIDGE.replace(/<\/script/gi, "<\\/script")}</script>`;
}

/* ------------------------------------------------------------------ */
/* Upstream fetching                                                   */
/* ------------------------------------------------------------------ */

function browserHeaders(req, target, attempt, cookie) {
  const h = {
    "user-agent": UA_POOL[(attempt + (target.hostname.length % UA_POOL.length)) % UA_POOL.length],
    "accept-language": req.get("accept-language") || "en-US,en;q=0.9",
    "accept-encoding": "gzip, deflate, br",
    "upgrade-insecure-requests": "1",
    "sec-ch-ua": '"Chromium";v="131", "Not_A Brand";v="24"',
    "sec-ch-ua-mobile": /Mobile|Android|iPhone/i.test(req.get("user-agent") || "") ? "?1" : "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-site": req.get("sec-fetch-site") || "same-origin",
    "sec-fetch-mode": req.get("sec-fetch-mode") || "navigate",
    "sec-fetch-dest": req.get("sec-fetch-dest") || "document"
  };
  const passed = ["accept", "content-type", "range", "if-range", "if-none-match", "if-modified-since", "authorization", "dnt"];
  for (const k of passed) {
    const v = req.get(k);
    if (v !== undefined) h[k] = v;
  }
  if (!h.accept) h.accept = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
  if (cookie) h.cookie = cookie;

  // Referer: translate proxy referers back to the original site
  const ref = req.get("referer");
  if (ref) {
    const marker = "/api/proxy?url=";
    const pmarker = ref.indexOf("/p/");
    try {
      if (ref.includes(marker)) {
        h.referer = decodeURIComponent(ref.slice(ref.indexOf(marker) + marker.length));
      } else if (pmarker >= 0) {
        const p = ref.slice(ref.indexOf(pmarker));
        const m = p.match(/^\/p\/(https?)\/([^\/?#]+)([^?#]*)/i);
        h.referer = m ? `${m[1]}://${m[2]}${m[3] || "/"}` : target.origin + "/";
      } else {
        h.referer = target.origin + "/";
      }
    } catch { h.referer = target.origin + "/"; }
  } else {
    h.referer = target.origin + "/";
  }
  if (req.method !== "GET" && req.method !== "HEAD") h.origin = target.origin;
  return h;
}

function bodyFor(req) {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const b = req.body;
  if (!b) return undefined;
  if (Buffer.isBuffer(b)) return b.length ? b : undefined;
  if (typeof b === "string") return Buffer.from(b);
  if (b instanceof Uint8Array) return Buffer.from(b);
  return Buffer.from(JSON.stringify(b));
}

async function fetchOnce(target, req, method, attempt, cookie, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(target.href, {
      method,
      headers: browserHeaders(req, target, attempt, cookie),
      body: bodyFor(req),
      redirect: "manual",
      signal: controller.signal,
      decompress: true
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Follow redirects manually so Set-Cookie is captured and the browser can be
 * sent to the final proxied URL (keeps relative URLs resolving correctly).
 */
async function fetchUpstream(target, req, session) {
  let url = new URL(target.href);
  let method = req.method;
  const originalMethod = method;
  let hops = 0;
  const start = Date.now();

  for (;;) {
    await assertPublicHost(url.hostname);
    const cookie = jarGet(session, url.hostname.toLowerCase());
    let res = null;
    let lastErr = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetchOnce(new URL(url.href), req, method, attempt, cookie, attempt === 0 ? 30000 : 45000);
      } catch (e) {
        lastErr = e;
        res = null;
      }
      if (res && ![403, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524].includes(res.status)) break;
      if (res && attempt < 2) {
        try { await res.arrayBuffer(); } catch (_) {}
        await new Promise((r) => setTimeout(r, 180 * (attempt + 1)));
      }
      if (!res && attempt < 2) await new Promise((r) => setTimeout(r, 180 * (attempt + 1)));
    }

    if (!res) {
      // last resort: public mirrors (GET only, no cookies)
      if (method === "GET" && !req.get("authorization")) {
        for (const make of FALLBACK_PROXIES) {
          try {
            const c = new AbortController();
            const t = setTimeout(() => c.abort(), 20000);
            const r = await fetch(make(url.href), {
              signal: c.signal,
              redirect: "follow",
              headers: { "user-agent": UA_POOL[0], accept: "*/*" }
            });
            clearTimeout(t);
            if (r.ok || r.status < 500) return { upstream: r, finalUrl: url, viaFallback: true };
          } catch (_) {}
        }
      }
      throw lastErr || new Error("upstream unreachable");
    }

    jarSet(session, url.hostname.toLowerCase(), setCookieHeaders(res.headers));

    const loc = res.headers.get("location");
    if (loc && [301, 302, 303, 307, 308].includes(res.status)) {
      let next;
      try { next = new URL(loc, url); } catch { return { upstream: res, finalUrl: url, viaFallback: false }; }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        return { upstream: res, finalUrl: url, viaFallback: false };
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== "GET" && method !== "HEAD")) {
        method = "GET";
      }
      url = next;
      hops++;
      if (hops > 10 || Date.now() - start > 60000) {
        return { upstream: res, finalUrl: url, viaFallback: false };
      }
      try { await res.arrayBuffer(); } catch (_) {}
      continue;
    }

    return { upstream: res, finalUrl: url, viaFallback: false };
  }
}

/* ------------------------------------------------------------------ */
/* Response handling                                                   */
/* ------------------------------------------------------------------ */

function isTextType(ctype) {
  const c = (ctype || "").toLowerCase();
  return TEXT_TYPES.some((t) => c.includes(t));
}

function errorPage(status, message, targetHref) {
  const safe = (s) => String(s).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ethan Proxy</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#f4f3f0;
font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px}
.card{width:100%;max-width:520px;border:1px solid rgba(255,255,255,.12);background:linear-gradient(180deg,#151518,#101012);
border-radius:20px;padding:26px;box-shadow:0 24px 80px rgba(0,0,0,.6)}
.badge{display:inline-flex;align-items:center;gap:7px;font-size:11px;letter-spacing:.14em;text-transform:uppercase;
color:#c8f542;border:1px solid rgba(200,245,66,.35);background:rgba(200,245,66,.08);padding:5px 10px;border-radius:999px}
h1{font-size:20px;margin:16px 0 8px}p{color:#9b9aa1;font-size:13.5px;line-height:1.65;margin:0 0 8px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#cfcfd6;word-break:break-all}
a.btn{display:inline-block;margin-top:16px;background:#c8f542;color:#0b0b0c;text-decoration:none;font-weight:700;
font-size:13px;padding:10px 16px;border-radius:10px}
</style></head><body><div class="card"><span class="badge">Ethan Proxy v3 · HTTP ${status}</span>
<h1>Could not load that site</h1><p>${safe(message)}</p><p><code>${safe(targetHref || "")}</code></p>
<p style="margin-top:10px;font-size:12px;opacity:.75">Tried direct fetch, retries, and mirror fallbacks. The site may require login, block datacenter IPs, use DRM, or only accept WebSockets.</p>
<a class="btn" href="${safe(targetHref || "/")}">Try again</a></div></body></html>`;
}

async function handleProxy(req, res) {
  const target = targetFromRequest(req);
  if (!target) {
    return res.status(400).type("html").send(errorPage(400, "That is not a valid http(s) URL.", ""));
  }

  const session = getSession(req, res);
  const requestedHref = target.href;
  let ctx;
  try {
    ctx = await fetchUpstream(target, req, session);
  } catch (err) {
    const msg = err && err.name === "AbortError" ? "Upstream timed out." : (err && err.message) || "Proxy failed.";
    return res.status(502).type("html").send(errorPage(502, msg, requestedHref));
  }

  const { upstream, finalUrl, viaFallback } = ctx;
  const ctype = (upstream.headers.get("content-type") || "application/octet-stream").toLowerCase();
  const isDoc = ctype.includes("text/html") || ctype.includes("application/xhtml");

  // Send the browser to the final URL so relative links resolve against the real page.
  if (isDoc && req.method === "GET" && finalUrl.href !== requestedHref) {
    try { await upstream.arrayBuffer(); } catch (_) {}
    return res.redirect(302, pathFor(finalUrl));
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Expose-Headers", "content-type,content-length,content-range,x-ethan-final-url");
  res.setHeader("X-Ethan-Proxy", viaFallback ? "v3+mirror" : "v3");
  res.setHeader("X-Ethan-Final-Url", finalUrl.href);
  res.setHeader("Content-Security-Policy", "frame-ancestors *;");
  res.setHeader("X-Content-Type-Options", "nosniff");
  try { res.removeHeader("X-Frame-Options"); } catch (_) {}

  for (const [k, v] of upstream.headers) {
    const key = k.toLowerCase();
    if (HOP_HEADERS.has(key) || key === "location") continue;
    try { res.setHeader(k, v); } catch (_) {}
  }

  if (req.method === "HEAD") {
    res.status(upstream.status).end();
    return;
  }

  // Server-sent events must stream, never buffer.
  if (ctype.includes("text/event-stream")) {
    res.status(upstream.status);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    if (upstream.body) {
      Readable.fromWeb(upstream.body).on("error", () => { try { res.end(); } catch (_) {} }).pipe(res);
    } else {
      res.end();
    }
    return;
  }

  const cacheable = req.method === "GET" && upstream.status === 200 && !isDoc && !req.get("range") &&
    setCookieHeaders(upstream.headers).length === 0 && !req.get("authorization");

  if (cacheable) {
    const hit = cacheGet(finalUrl.href);
    if (hit) {
      res.status(hit.status);
      if (hit.type) res.setHeader("Content-Type", hit.type);
      res.setHeader("X-Ethan-Cache", "hit");
      return res.end(hit.buf);
    }
  }

  let buf;
  try {
    buf = Buffer.from(await upstream.arrayBuffer());
  } catch (err) {
    return res.status(502).type("html").send(errorPage(502, "The upstream connection dropped mid-transfer.", requestedHref));
  }
  if (buf.length > MAX_BODY) {
    return res.status(502).type("html").send(errorPage(502, "Response too large (over 60 MB).", requestedHref));
  }

  if (isDoc) {
    const html = rewriteHtml(buf.toString("utf8"), finalUrl.href);
    res.status(upstream.status === 403 || upstream.status === 401 ? 200 : upstream.status);
    res.setHeader("Content-Type", ctype.split(";")[0] + "; charset=utf-8");
    return res.end(html);
  }

  if (ctype.includes("text/css") || ctype.includes("stylesheet")) {
    const css = rewriteCss(buf.toString("utf8"), finalUrl.href);
    res.status(upstream.status);
    res.setHeader("Content-Type", "text/css; charset=utf-8");
    if (cacheable) cachePut(finalUrl.href, upstream.status, "text/css; charset=utf-8", Buffer.from(css));
    return res.end(css);
  }

  if (ctype.includes("javascript") || ctype.includes("ecmascript")) {
    const js = rewriteJs(buf.toString("utf8"), finalUrl.href);
    res.status(upstream.status);
    res.setHeader("Content-Type", ctype.split(";")[0] + "; charset=utf-8");
    if (cacheable) cachePut(finalUrl.href, upstream.status, res.getHeader("Content-Type"), Buffer.from(js));
    return res.end(js);
  }

  if (ctype.includes("image/svg")) {
    const svg = rewriteCss(buf.toString("utf8").replace(/\s(href|xlink:href)\s*=\s*(["'])([^"']+)\2/gi,
      (m, a, q, v) => (SKIP_URL.test(v) ? m : ` ${a}=${q}${toProxied(v, finalUrl.href)}${q}`)), finalUrl.href);
    res.status(upstream.status);
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    if (cacheable) cachePut(finalUrl.href, upstream.status, res.getHeader("Content-Type"), Buffer.from(svg));
    return res.end(svg);
  }

  if (ctype.includes("json")) {
    res.status(upstream.status);
    if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", ctype);
    if (cacheable) cachePut(finalUrl.href, upstream.status, ctype, buf);
    return res.end(buf);
  }

  if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", ctype || "application/octet-stream");
  res.status(upstream.status);
  if (cacheable) cachePut(finalUrl.href, upstream.status, res.getHeader("Content-Type"), buf);
  res.end(buf);
}

/* ------------------------------------------------------------------ */
/* WebSocket tunnel                                                    */
/* ------------------------------------------------------------------ */

function parseWsTarget(reqUrl) {
  const raw = String(reqUrl || "").replace(/^\/ws\/?/, "");
  const q = raw.indexOf("?");
  const tq = q >= 0 ? raw.slice(q) : "";
  const p = q >= 0 ? raw.slice(0, q) : raw;
  const m = p.match(/^(wss?|https?)\/([^/]+)(\/.*)?$/i);
  if (!m) return null;
  const proto = /^(wss|https)$/i.test(m[1]) ? "wss" : "ws";
  const host = m[2];
  const rest = m[3] && m[3].startsWith("/") ? m[3] : "/";
  return { proto, host, path: rest + tq };
}

function attachWebSocket(server) {
  server.on("upgrade", (req, socket, head) => {
    if (!req.url || !req.url.startsWith("/ws/")) return; // let other handlers deal with it
    const t = parseWsTarget(req.url);
    if (!t) { socket.destroy(); return; }
    const host = t.host.replace(/^\[|\]$/g, "");
    const port = Number((host.match(/:(\d+)$/) || [])[1] || (t.proto === "wss" ? 443 : 80));
    const hostname = host.replace(/:\d+$/, "");

    socket.pause();
    const guard = () => { try { socket.resume(); } catch (_) {} };

    assertPublicHost(hostname).then(() => {
      const connectOpts = { host: hostname, port, servername: hostname };
      const dial = t.proto === "wss"
        ? tls.connect({ ...connectOpts, rejectUnauthorized: false }, onConnect)
        : net.connect(connectOpts, onConnect);

      function onConnect() {
        const headers = [];
        const source = req.rawHeaders;
        let sawHost = false;
        for (let i = 0; i < source.length; i += 2) {
          const k = source[i];
          const v = source[i + 1];
          const lk = k.toLowerCase();
          if (["connection", "proxy-connection", "keep-alive", "transfer-encoding", "upgrade", "host"].includes(lk)) continue;
          if (lk === "origin") {
            headers.push(`${k}: ${t.proto === "wss" ? "https" : "http"}://${t.host}`);
            continue;
          }
          if (lk === "cookie" && !sawHost) sawHost = true;
          headers.push(`${k}: ${v}`);
        }
        headers.push(`Host: ${t.host}`);
        headers.push("Connection: Upgrade");
        headers.push("Upgrade: websocket");
        dial.write(`${req.method} ${t.path} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
        if (head && head.length) dial.write(head);
        socket.pipe(dial).pipe(socket);
        socket.resume();
      }

      dial.on("error", () => { try { socket.destroy(); } catch (_) {} });
      socket.on("error", () => { try { dial.destroy(); } catch (_) {} });
      socket.on("close", () => { try { dial.destroy(); } catch (_) {} });
      dial.on("close", () => { try { socket.destroy(); } catch (_) {} });
    }).catch(() => { try { socket.destroy(); } catch (_) {} });
    guard();
  });
}

/* ------------------------------------------------------------------ */
/* Mount                                                               */
/* ------------------------------------------------------------------ */

module.exports = function mountProxy(app, options = {}) {
  const express = require("express");
  const version = options.version || "2027.6.0";
  const rawParser = express.raw({ type: () => true, limit: "60mb" });

  app.get("/api/proxy/health", (_req, res) => {
    res.json({
      ok: true,
      name: "ethan-proxy",
      engine: "v3",
      mode: "transparent-path-proxy",
      version,
      endpoints: {
        path: "/p/<http|https>/<host>/<path>",
        query: "/api/proxy?url=<absolute>",
        websocket: "/ws/<ws|wss>/<host>/<path>"
      },
      capabilities: [
        "path-url-rewriting",
        "html-css-js-rewrite",
        "cookie-jar",
        "redirect-chasing",
        "all-methods-raw-body",
        "websocket-tunnel",
        "sse-fetch-xhr-beacon-bridge",
        "dns-ssrf-guard",
        "ua-rotation-retry",
        "mirror-fallback",
        "static-lru-cache",
        "range-passthrough",
        "csp-sri-framebuster-strip",
        "worker-and-serviceworker-guard"
      ],
      notes: "Handles logins, APIs, uploads and WebSockets. DRM and hard bot-walls can still refuse datacenter IPs."
    });
  });

  // Everything under /p and /api/proxy gets a raw body (never JSON-parsed).
  app.use("/p", rawParser);
  app.use("/api/proxy", rawParser);

  app.options("/api/proxy", (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.status(204).end();
  });

  const handler = (req, res) => {
    handleProxy(req, res).catch((err) => {
      if (res.headersSent) { try { res.end(); } catch (_) {} return; }
      res.status(502).type("html").send(errorPage(502, (err && err.message) || "Proxy failed.", req.url));
    });
  };

  // Query form (compat) + path form.
  app.all("/api/proxy", handler);
  app.use("/p", handler);

  return { attachWebSocket };
};

module.exports.attachWebSocket = attachWebSocket;
module.exports.pathFor = pathFor;
