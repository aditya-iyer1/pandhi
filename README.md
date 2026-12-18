# Puffage

A free birthday gift site for two players (`pandhi` & `kothi`): unlock → password gate → hub with Timeline, **Our Journey** (US map that colors in where we've been), Messages/Drawings, and Games. The original **Our Story** map game is archived behind the globe button under the theme toggle (links to our daily games + a shared log of our daily stats).

**Stack:** static HTML/CSS/JS on GitHub Pages · Node/Express on Render · Turso (hosted SQLite)

---

## Local development

### Backend

```bash
cd server
cp .env.example .env
npm ci
npm run setup:forest
npm start
```

API runs at `http://localhost:3000`. With no Turso env vars set, it uses `server/local.db`.

### Frontend

```bash
# from repo root
npx --yes serve .
```

Open the printed URL. On localhost, `js/config.js` talks to `http://localhost:3000`.

**Adding a place to Our Journey:** add `{ "name": "…", "lat": 0, "lng": 0, "who": "me|her|both|together" }` to `places` in `data/journey.json`. Blue = me, pink = her, yellow = both of us (separately), shiny purple = together.

**Login:** username `pandhi` or `kothi123` (displays as “kothi”) · password `puffage` (case-insensitive)

---

## Deploy (100% free)

Do **backend first**, then Pages — the frontend needs the Render URL.

### 1. Turso database

1. Sign up at [turso.tech](https://turso.tech) (free tier, no card).
2. Create a database → copy URL + create an auth token.

### 2. Backend on Render

1. [Render](https://render.com) → New → Web Service → connect this GitHub repo.
2. Settings:
   - **Name:** `pandhi-api` (matches [`js/config.js`](js/config.js) default)
   - **Root Directory:** `server`
   - **Build Command:** `npm ci && npm run setup:forest`
   - **Start Command:** `node index.js`
   - **Instance:** Free
3. Environment variables:

   | Key | Value |
   |-----|--------|
   | `TURSO_DATABASE_URL` | from Turso |
   | `TURSO_AUTH_TOKEN` | from Turso |
   | `SITE_PASSWORD` | `puffage` |
   | `FOREST_PASSWORD` | A unique password shared by the two players |
   | `FOREST_SESSION_SECRET` | Optional random signing secret to preserve Forest Temple logins across restarts |
   | `CORS_ORIGIN` | `https://aditya-iyer1.github.io` |

4. Deploy. Confirm the URL is `https://pandhi-api.onrender.com` (or update `PROD_API_BASE_URL` in `js/config.js` to match, then push again).

> Free-tier services sleep when idle; the first request after a pause may take ~30–60s.

### 3. Frontend on GitHub Pages

1. Repo → **Settings** → **Pages** → Source: **Deploy from a branch** → `main` / **`/ (root)`**.
2. Site: `https://aditya-iyer1.github.io/pandhi/`
3. `js/config.js` auto-uses `PROD_API_BASE_URL` on `github.io`.

You can also enable Pages from the CLI after pushing:

```bash
gh api repos/aditya-iyer1/pandhi/pages -X POST -f build_type=legacy -f source[branch]=main -f source[path]=/
```

---

## Fireboy & Watergirl

Open the fire-and-water icon below the map shortcut on the hub. Each account can see whether the other is online on Puffage after unlocking Forest Temple. To play, open Forest Temple on both devices, choose different characters, and hold **Ready** at the same time. Fireboy uses the arrow keys and chooses levels on the original map. Watergirl uses A, D and W. Both can use touch buttons.

The first game, **The Forest Temple**, includes all 32 original levels. Both players see the host's game. The video uses WebRTC when the browsers can connect directly and a WebSocket frame relay otherwise. The relay carries video only. The guest can unmute game audio when the direct connection carries it. The shared game session runs on the Render instance. Shared progress records each level’s cumulative active play time, deaths for each player, and best clear. Time includes failed attempts and excludes pauses and menus. Progress and level unlocks live in Puffage’s SQLite or Turso database and survive room restarts.

The build fetches a checksum-verified [HTML5 snapshot](https://github.com/ahrdevelopers/fireboy-and-watergirl-1-forest-temple/tree/a739ccac37516b047c14f38d4989cf1f55e838ed) into the ignored `server/.forest-build` directory. The runner adds compatibility hooks for input, streaming and saves. The original level data and game assets are served by the backend only with an active game session token. The repository and Pages site are public, so keep the prepared game files out of commits. Production rejects the public demo password for Forest Temple even if the rest of Puffage uses it.

---

## Content prep checklist

- [x] Generate a photomosaic and save as **`puffage_photos/mosaic.jpg`** (wired into the login screen).
- [ ] Edit [`data/timeline.json`](data/timeline.json) with dates, titles, captions; drop photos under `puffage_photos/timeline/`.
- [ ] Edit [`data/albums.json`](data/albums.json) with album names, covers, and photo paths under `images/albums/`.
- [ ] Swap clip-art under `images/panels/` and `images/lock-heart.svg` if you want custom art.
- [ ] Font is **Comic Neue** with Comic Sans MS fallback (already wired).

### Mosaic

```
puffage_photos/mosaic.jpg
```

Referenced from `index.html` as the login-screen mosaic.

---

## API overview

| Method | Path | Notes |
|--------|------|--------|
| `POST` | `/login` | `{ username, password }` |
| `GET` / `POST` | `/messages` | History / new note + optional drawing data URL |
| `GET` | `/game-logs` | All daily game stat entries |
| `PUT` / `DELETE` | `/game-logs/:game/:date` | Upsert / clear one game's stats for a date (`YYYY-MM-DD`) |
| `GET` | `/health` | Liveness |

Timeline and albums are **static JSON** on the frontend (not API).

---

## Project layout

```
├── index.html          # SPA shell (screens + panels)
├── css/styles.css
├── js/                 # frontend modules
├── data/               # timeline.json, albums.json
├── images/             # art + media placeholders
└── server/             # Express + Turso API
```
