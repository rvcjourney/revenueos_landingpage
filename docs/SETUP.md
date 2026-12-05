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
GITHUB_TOKEN=
GITHUB_ORG=
DEPLOY_SERVICE_URL=
DEPLOY_SERVICE_TOKEN=
PORT=3001
ALLOWED_ORIGINS=http://localhost:5173
ADMIN_USER_IDS=
```
`GITHUB_TOKEN`/`GITHUB_ORG` are required, same as the vars above them — the server exits on boot with a clear message if either is missing. `DEPLOY_SERVICE_URL`/`DEPLOY_SERVICE_TOKEN` are required *conditionally* — only when `DEPLOY_PROVIDER` is `vps_service`, which is the default, so in practice they're required unless you explicitly set `DEPLOY_PROVIDER=ssh`. `ADMIN_USER_IDS` is optional (comma-separated Supabase user ids) — leave blank during initial setup; fill it in with your own user id once you've signed up once, if you want your account to see the full technical pipeline view instead of the friendly simplified status (`CLAUDE.md` §6.5). Everything else in `.env.example` (Gemini, poll intervals, provider selectors) is optional with sensible defaults; see `CLAUDE.md` §4 for the full table.

**A separate `vps-deploy-service/.env` also exists**, for that standalone service alone — not needed to run this app in dev unless you're also standing up a real deploy target. See `vps-deploy-service/.env.example` and `CLAUDE.md` §4.1 for its vars.

**`server/.env` holds real credentials once filled in — never delete or modify it after that point.** It's git-ignored, so it can't be recovered from version control if it's lost. See `CLAUDE.md` §4 for the full rule.

**Also configure the frontend's own env file** (separate from `server/.env`):
```
cp client/.env.example client/.env
```
Fill in `VITE_SUPABASE_ANON_KEY` from your Supabase dashboard (Settings → API → "anon" "public" key) — `VITE_SUPABASE_URL` is prefilled. Both are client-safe by design (see `CLAUDE.md` §5.5) but still live in a git-ignored `.env`, not committed.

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
