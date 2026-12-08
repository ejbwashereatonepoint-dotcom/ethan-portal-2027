# ETHAN PORTAL://2027 — Server

Backend for accounts, cloud saves, presence, ratings, reports, announcements, and game requests.

## Requirements

- Node.js **18+**
- npm

## Setup (local)

```bash
cd ethan-portal-server
npm install
npm start
```

Server runs at **http://localhost:8787**

Optional env vars:

| Variable     | Default                          | Meaning                          |
|--------------|----------------------------------|----------------------------------|
| `PORT`       | `8787`                           | Listen port                      |
| `JWT_SECRET` | built-in placeholder             | **Change in production**         |
| `DB_PATH`    | `./data/portal.db`               | SQLite file path                 |

## Deploy (Render / Railway / Fly / VPS)

1. Push this folder to a Git repo (or upload).
2. Create a new **Web Service**.
3. Build: `npm install`
4. Start: `npm start`
5. Set env:
   - `JWT_SECRET` = long random string
   - `PORT` = whatever the host expects (often auto)
6. After deploy, copy the public URL (e.g. `https://ethan-portal-xxxx.onrender.com`).

Put that URL into the portal client as the server address.

## API overview

### Health
- `GET /` — info
- `GET /api/health` — `{ ok: true }`

### Auth
- `POST /api/auth/register` `{ username, password, displayName? }` → `{ token, user }`
- `POST /api/auth/login` `{ username, password }` → `{ token, user }`
- `GET /api/auth/me` (Bearer token) → user profile

### Cloud saves
- `GET /api/saves` — list your slots
- `PUT /api/saves/:slot` `{ payload, label? }` — upsert
- `DELETE /api/saves/:slot`

### Presence
- `POST /api/presence` `{ status?, playing? }`
- `GET /api/presence` — who’s online (last 2 min)

### Social / catalog helpers
- `POST /api/ratings` `{ siteId, stars: 1-5 }`
- `GET /api/ratings/:siteId`
- `POST /api/reports` `{ siteId, reason? }`
- `GET /api/announcements`
- `POST /api/announcements` `{ body }`
- `GET /api/requests`
- `POST /api/requests` `{ title }`
- `POST /api/requests/:id/vote`

All authenticated routes need:

```
Authorization: Bearer <token>
```

## What this unlocks on the client

Once the portal points at this server you can wire:

| Feature group              | Uses                          |
|---------------------------|-------------------------------|
| Accounts (register/login) | `/api/auth/*`                 |
| Cloud save sync           | `/api/saves`                  |
| Online / presence         | `/api/presence`               |
| Star ratings              | `/api/ratings`                |
| Broken-game reports       | `/api/reports`                |
| Announcement banner       | `/api/announcements`          |
| Request & upvote board    | `/api/requests`               |

Stealth tools (panic, cloak, about:blank, etc.) stay **client-only** — no server required.

## Security notes

- Change `JWT_SECRET` before any public deploy.
- SQLite is fine for small/medium use; move to Postgres later if needed.
- Rate-limit auth routes in production if you get abuse.
- Don’t commit `data/portal.db` if it has real users.
