import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Load server/.env explicitly (by absolute path) so it works regardless of
// the process's current working directory, not just when run via
// `npm run dev --prefix server`.
const serverDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(serverDir, '.env') });
// The root .env is the one settings file (see .env.example). Loaded second,
// so an existing server/.env (older setups, e.g. the VPS) still wins.
// Under Docker the values already arrive as real env vars, which dotenv
// never overrides.
dotenv.config({ path: path.join(serverDir, '..', '.env') });

// LOCAL_MODE=true is the local test mode (docker-compose.yml, profile "app"):
// only what a build + preview needs — Supabase (auth + DB) and one AI key.
// The bridge, GitHub, SerpAPI and deploy service are only used by the
// Replit path, publishing and PSEO, none of which run in local mode.
const LOCAL_MODE = process.env.LOCAL_MODE === 'true';
const AI_KEY = (process.env.AI_PROVIDER || '').toLowerCase() === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';

// Outside local mode, the Replit bridge is only needed when the HTML-gen
// engine is off (USE_HTML_GEN), and SerpAPI only when PSEO is on — with
// this tool's defaults (HTML-gen on, PSEO off) neither is ever called, so
// neither should block the server from starting.
const REQUIRED_ENV_VARS = LOCAL_MODE
  ? [AI_KEY, 'SUPABASE_URL', 'SUPABASE_KEY']
  : [
      AI_KEY,
      'SUPABASE_URL',
      'SUPABASE_KEY',
      'GITHUB_TOKEN',
      'GITHUB_ORG',
      ...(process.env.USE_HTML_GEN === 'true' ? [] : ['MCP_BRIDGE_URL', 'MCP_BRIDGE_TOKEN']),
      ...(process.env.PSEO_ENABLED === 'true' ? ['SERPAPI_API_KEY'] : []),
    ];

const missing = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(
    `Missing required environment variable(s): ${missing.join(', ')}\n` +
      'Copy .env.example to server/.env and fill them in.'
  );
  process.exit(1);
}

// DEPLOY_SERVICE_URL/DEPLOY_SERVICE_TOKEN are only required when the active
// deploy provider actually needs them — today that's just 'vps_service'
// (the default). See CLAUDE.md §4.
if (!LOCAL_MODE && (process.env.DEPLOY_PROVIDER || 'vps_service') === 'vps_service') {
  const missingDeploy = ['DEPLOY_SERVICE_URL', 'DEPLOY_SERVICE_TOKEN'].filter((key) => !process.env[key]);
  if (missingDeploy.length) {
    console.error(
      `Missing required environment variable(s) for DEPLOY_PROVIDER=vps_service: ${missingDeploy.join(', ')}\n` +
        'Copy .env.example to server/.env and fill them in.'
    );
    process.exit(1);
  }
}
