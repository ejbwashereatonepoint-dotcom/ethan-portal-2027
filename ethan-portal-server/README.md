# ETHAN PORTAL Server

## Deploy (Railway)

1. Push this folder so Railway root contains `server.js` + `package.json`
2. Start command: `node server.js`
3. Confirm: `GET /api/health` → `"version":"2027.10.0-games"`

If health still shows an old version, Railway is not building this file.

## Proxy

- `GET/POST /api/proxy?url=https://example.com`
- `GET /api/proxy/health`
- Optional env: `UPSTREAM_PROXY=http://user:pass@host:3128` (for a future VPS)

## Staff bootstrap

- `POST /api/setup/staff` — create/reset ETHAN, Hazel, michael, Alan
- `GET /api/setup/staff-check`

## Env

- `PORT` (Railway sets)
- `JWT_SECRET` (change in production)
- `DB_PATH` (optional volume path)
- `UPSTREAM_PROXY` (optional strong upstream)
