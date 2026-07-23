# Setup

## Prerequisites
- Node.js 18+
- A Supabase project
- An Anthropic API key
- A running Replit MCP bridge (URL + token) — **the bridge's Repl sleeps when idle.** Before running any generation, open the bridge's Repl and make sure it's actually running; if it's asleep, the request will fail with a connection error rather than a normal API error. There's no automatic wake-up.

## 1. Install dependencies
```
npm run install:all
```
(installs root, `server/`, and `client/` dependencies)

## 2. Create the database tables
Open the Supabase SQL editor for your project and run the contents of `supabase/schema.sql`.

## 3. Configure environment variables
```
cp .env.example server/.env
```
Fill in `server/.env`:
```
ANTHROPIC_API_KEY=
MCP_BRIDGE_URL=
MCP_BRIDGE_TOKEN=
SUPABASE_URL=
SUPABASE_KEY=
PORT=3001
```

**`server/.env` holds real credentials once filled in — never delete or modify it after that point.** It's git-ignored, so it can't be recovered from version control if it's lost. See `CLAUDE.md` §4 for the full rule.

## 4. Run in development
From the repo root:
```
npm run dev
```
This starts the backend on `http://localhost:3001` and the Vite dev server on `http://localhost:5173` (requests to `/api/*` are proxied to the backend). Open `http://localhost:5173`.

## 5. Build for production
```
npm run build --prefix client
```
Serve `client/dist` with any static host, and run `server/index.js` (`node server/index.js`) behind it or on a separate origin (adjust CORS/proxy as needed).
