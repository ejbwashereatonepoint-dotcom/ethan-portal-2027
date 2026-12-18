# ETHAN PORTAL://2027+ Server

Version **2027.5.0**

## Includes
- Auth / profiles / chat / groups
- Reactions, presence, WebRTC signaling
- Cloud saves
- **Ethan Proxy v2** → `GET /api/proxy?url=`
  - SPA rewrite (HTML/CSS/JS)
  - fetch/XHR bridge
  - UA rotation + retry
  - Fallback through public CORS mirrors when origin blocks datacenter IPs
- Intro media → `/intro/*`

## Render
- Root Directory: **leave blank**
- Build: `npm install`
- Start: `npm start`
- Env: `JWT_SECRET`, `NODE_VERSION=20`

## Checks after deploy
- `GET /` → version `2027.5.0`
- `GET /api/proxy/health` → `mode: "spa+fallback"`
- `GET /intro/btn_click.mp3` → audio (if uploaded)
