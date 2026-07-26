import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Load server/.env explicitly (by absolute path) so it works regardless of
// the process's current working directory, not just when run via
// `npm run dev --prefix server`.
dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '.env') });

const REQUIRED_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'MCP_BRIDGE_URL',
  'MCP_BRIDGE_TOKEN',
  'SUPABASE_URL',
  'SUPABASE_KEY',
  'GITHUB_TOKEN',
  'GITHUB_ORG',
];

const missing = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(
    `Missing required environment variable(s): ${missing.join(', ')}\n` +
      'Copy .env.example to server/.env and fill them in.'
  );
  process.exit(1);
}
