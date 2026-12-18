# ETHAN PORTAL://2027+ Server

Version **2027.6.0** — includes **Ethan Proxy v3**.

## Includes
- Auth / profiles / chat / groups
- Reactions, presence, WebRTC signaling
- Cloud saves
- **Ethan Proxy v3** (see below)

## Ethan Proxy v3 — endpoints
| Form | URL |
|---|---|
| Clean path (recommended) | `GET /p/https/example.com/path?x=1` |
| Classic query | `GET /api/proxy?url=https://example.com/path` |
| Any method / raw body | `POST /p/https/api.site.com/v1/thing` |
| WebSocket tunnel | `wss://your-host/ws/wss/ws.site.com/socket` |
| Health | `GET /api/proxy/health` |

Relative links, relative ES-module imports, CSS `url(...)`, `srcset`, import maps and
redirects work because the proxy keeps the real path shape (`/p/<scheme>/<host>/<path>`).

### What v3 does
- **Server-side cookie jar** per browser session → logins and CSRF cookies work.
- **Redirect chasing** with correct 301/302/303/307/308 method semantics; the browser is
  sent to the proxied final URL so the document's base stays correct.
- **Every HTTP method** with raw body passthrough (file uploads, PUT/PATCH/DELETE).
- **WebSocket tunnelling** over the same origin (`/ws/...`) — raw TCP/TLS pipe, no extra deps.
- **SSE streaming** (`text/event-stream`) is passed through unbuffered.
- **Browser bridge**: fetch, XHR, EventSource, sendBeacon, WebSocket, Worker/SharedWorker,
  importScripts, image/script/link/iframe/media/anchor/form URL setters, history,
  `location.assign/replace`, `window.open`, service-worker and frame-buster guards.
- **HTML/CSS/JS rewriting**: absolute + root-relative URLs, srcset, inline styles, `<style>`,
  import maps, `@import`, meta-refresh, SRI/CSP/X-Frame-Options stripped.
- **Resilience**: UA rotation, 3 tries, jittered backoff, then public mirror fallback.
- **SSRF guard**: DNS resolution + private/loopback/link-local/CGNAT/metadata range blocking.
- **Speed**: in-memory LRU cache for static assets, `Range` passthrough (video/audio seeking).
- **Header hygiene**: hop-by-hop, CSP, HSTS, COOP/COEP/CORP stripped; upstream API headers kept.

### Known limits
DRM (Netflix/Spotify playback), hard Cloudflare/Akamai bot walls, OAuth popups that pin
their own origin, and sites that require a residential IP can still refuse. WebSockets,
logins, APIs and uploads are covered.

## Render
- Root Directory: **leave blank**
- Build: `npm install`
- Start: `npm start`
- Env: `JWT_SECRET`, `NODE_VERSION=20`

## Checks after deploy
- `GET /` → version `2027.6.0`, feature `proxy-v3`
- `GET /api/proxy/health` → `engine: "v3"`
- `GET /p/https/example.com/` → the page, with `__ethanProxy` in the HTML
- `GET /intro/btn_click.mp3` → audio (if uploaded)
