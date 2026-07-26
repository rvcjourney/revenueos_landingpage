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
```
`GITHUB_TOKEN`/`GITHUB_ORG` are required, same as the vars above them — the server exits on boot with a clear message if either is missing. `DEPLOY_SERVICE_URL`/`DEPLOY_SERVICE_TOKEN` are required *conditionally* — only when `DEPLOY_PROVIDER` is `vps_service`, which is the default, so in practice they're required unless you explicitly set `DEPLOY_PROVIDER=ssh`. Everything else in `.env.example` (Gemini, poll intervals, provider selectors) is optional with sensible defaults; see `CLAUDE.md` §4 for the full table.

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
