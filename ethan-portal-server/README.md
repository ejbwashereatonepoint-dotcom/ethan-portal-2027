# ETHAN PORTAL://2027+ Server

Version **2027.4.0+**

## Includes
- Auth / profiles / chat / groups
- Reactions, presence, WebRTC signaling
- Cloud saves
- **Ethan Proxy** → `GET /api/proxy?url=`
- Intro media → `/intro/*` (sounds, screenshots)

## Render
- Root Directory: **leave blank** (or `ethan-portal-server` if nested)
- Build: `npm install`
- Start: `npm start`
- Env: `JWT_SECRET`, `NODE_VERSION=20`

## Checks after deploy
- `GET /` → version `2027.4.0+`
- `GET /api/proxy/health` → `{ ok: true, name: "ethan-proxy" }`
- `GET /intro/btn_click.mp3` → audio file
