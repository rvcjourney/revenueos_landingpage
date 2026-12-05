# Setup

## Prerequisites
- Node.js 18+
- A Supabase project
- An Anthropic API key
- Access to the MCP bridge (URL + token). In production this is `https://replit-bridge.b2botix.ai` — a permanent, always-on service on a Hostinger VPS (systemd, auto-restarts on crash/reboot). See `CLAUDE.md` §5 for full detail and troubleshooting steps.
- A GitHub fine-grained personal access token scoped to the target org only (repo create + push), and that org's name. Required — the server won't boot without both. See `CLAUDE.md` §4/§7.
- A running `vps-deploy-service` instance (its URL + a shared bearer token) — see `vps-deploy-service/README.md` for standing that up. Required by default (`DEPLOY_PROVIDER=vps_service`); the server won't boot without both unless you switch to a different `DEPLOY_PROVIDER`. See `CLAUDE.md` §4/§7.

## 1. Install dependencies
```
npm run install:all
```
(installs root, `server/`, and `client/` dependencies)

## 2. Create the database tables
Open the Supabase SQL editor for your project and run the contents of `supabase/schema.sql`.

## 3. Configure environment variables
There is **one** settings file: the root `.env`.
```
cp .env.example .env
```
Fill in the root `.env` — every variable is explained inline in `.env.example`. Minimum: your AI key (`OPENAI_API_KEY` with `AI_PROVIDER=openai`, or `ANTHROPIC_API_KEY` with `AI_PROVIDER=anthropic`), `SUPABASE_KEY` (service_role / secret key) and `VITE_SUPABASE_ANON_KEY`. With `LOCAL_MODE=true` nothing else is required; the Publishing section (GitHub, deploy service) is only needed with `LOCAL_MODE=false`. See `CLAUDE.md` §4 for the full table.

Docker, the server and the UI all read this one file. **It holds real credentials — never commit it** (it's git-ignored). If an older `server/.env` exists (e.g. on the VPS), the server reads it first and it wins; never delete or modify it (`CLAUDE.md` §4).

**A separate `vps-deploy-service/.env` also exists**, for that standalone service alone — see `vps-deploy-service/.env.example`.

**Enable Google sign-in** (optional, but the app supports it): in the Supabase dashboard, Authentication → Providers → Google, and register a Google OAuth client in Google Cloud Console with the Supabase callback URL added as an authorized redirect URI. No code changes needed either way — this is entirely dashboard/console configuration.

**One-time legacy-data step**: `landingpage_projects`/`landingpage_generations` rows created before auth existed have `user_id is null`. After signing up your own account through the app once, assign existing rows to it in the SQL editor: `update landingpage_projects set user_id = '<your-user-id>' where user_id is null;` (and the same for `landingpage_generations`). Not needed on a brand-new database with no pre-existing rows.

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
