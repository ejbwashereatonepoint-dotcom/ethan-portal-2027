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
