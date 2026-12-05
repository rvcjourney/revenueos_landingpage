// One place to tune the new Next.js-based generation pipeline (stage 1:
// scaffold + crawler + data). Deliberately disconnected from the live app —
// see the README-style note at the top of run-crawl.js for the isolation
// rules this whole directory operates under.

import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Same pattern as server/env.js: load server/.env by absolute path so this
// works regardless of the process's current working directory. server/.env
// itself is never read/printed anywhere in server/gen — only presence is
// checked below, and only for the var this stage's own agent (dataAgent.js)
// actually needs.
dotenv.config({ path: path.join(__dirname, '..', '.env') });
// root .env — the one settings file (see .env.example)
dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

// Presence-only, and deliberately a warning, not a hard exit (unlike
// server/env.js) — server/gen is a disconnected, still-being-proven
// pipeline; crawler.js alone has no need for an Anthropic key, so failing
// the whole module just for running the crawler would be wrong. dataAgent.js
// will get its own clear error from the Anthropic SDK if this is missing and
// a call is actually attempted.
// AI_PROVIDER=openai (local testing, see server/lib/llmClient.js) swaps
// the key the agents need.
const REQUIRED_FOR_GEN = [(process.env.AI_PROVIDER || '').toLowerCase() === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'];
const missingForGen = REQUIRED_FOR_GEN.filter((key) => !process.env[key]);
if (missingForGen.length) {
  console.warn(
    `[gen/config] Missing env var(s) needed by server/gen agents: ${missingForGen.join(', ')} (set in server/.env — never printed here)`
  );
}

const RUNS_DIR = path.join(__dirname, 'runs');

// Absolute path to server/gen/runs/<name>/ — the one place per-run artifacts
// live. Callers create it (recursive mkdir) as needed; this function only
// computes the path.
function runDir(name) {
  return path.join(RUNS_DIR, name);
}

const config = {
  models: {
    data: 'claude-sonnet-4-6',
    planner: 'claude-sonnet-4-6',
    // Sonnet for now — may move to a higher model later once real content
    // output has been reviewed; this is the one place to change it.
    content: 'claude-sonnet-4-6',
    // Also sonnet for now, same reasoning as content above.
    design: 'claude-sonnet-4-6',
  },
  crawl: {
    maxPages: 12,
    sameOriginOnly: true,
    timeoutMs: 10000,
    userAgent: 'Mozilla/5.0 (compatible; LandingPageBuilderGen/1.0; +https://forgegrowth.agency)',
  },
  // Gemini image generation (imageAgent.js) — same env-var-overridable
  // defaults server/lib/imagePipeline.js already uses for the live
  // pipeline, so the two stay tunable the same way. GEMINI_API_KEY itself
  // is deliberately NOT in REQUIRED_FOR_GEN below (same "optional, degrade
  // gracefully" convention as the live pipeline) — imageAgent.js's
  // generateImages() returns a clear per-entry error when it's unset,
  // rather than this file warning about it at load time.
  images: {
    model: process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image',
    resolution: process.env.GEMINI_IMAGE_RESOLUTION || '2K',
  },
  runDir,
};

export default config;
