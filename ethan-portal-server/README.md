# ETHAN PORTAL Server (`ethan-portal-server`)

Reworked server with **ETHAN PROXY v4** (path proxy `/p/*`, query proxy `/api/proxy`, WebSocket tunnel `/ws/*`, optional `UPSTREAM_PROXY` via `undici.ProxyAgent`, bot-wall challenge detection + mirror fallback, and `proxy-bridge.js` DOM/network hooks).

## Files in this folder
- `server.js` — Express + HTTP server mounting `proxy.js` v4 and WebSocket upgrades
- `proxy.js` — v4 reverse proxy engine, SSRF guard, session cookie jar, rewriter, and WS tunnel
- `proxy-bridge.js` — in-page bridge for `fetch`, `XHR`, `WebSocket`, `Worker`, `setAttribute`, `MutationObserver`, and navigation
- `package.json` — dependencies (`express`, `cors`, `bcryptjs`, `better-sqlite3`, `jsonwebtoken`, `uuid`)
- `.gitignore` — ignores `node_modules/`, `data/`, `*.db`, `.env`

## Environment Variables
- `PORT` (default `8787`)
- `JWT_SECRET` (set a strong secret in production)
- `DB_PATH` (default `./data/portal.db`)
- `UPSTREAM_PROXY` (optional `http://user:pass@host:port` or `socks5://...`)

## v2027.14.0 additions
- Community API: GET/POST /api/announcements, DELETE /api/announcements/:id, GET/POST /api/requests, POST /api/requests/:id/vote, DELETE /api/requests/:id
- Chat: PATCH /api/chat/:id (edit), POST /api/chat/:id/react (toggle reaction), POST/GET /api/typing
- Moderation: /api/mod/ban, /api/mod/unban, /api/mod/terminate, /api/mod/promote, /api/mod/announce, GET /api/mod/log with rank hierarchy checks
- Hardening: rate limits on auth/typing/requests, JSON 404 + error handler for /api, health DB check, graceful shutdown, locked staff bootstrap (SETUP_KEY), audit log
