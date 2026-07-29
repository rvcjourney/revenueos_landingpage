import './env.js'; // must be the first import — routes below read process.env at module load time
import express from 'express';
import cors from 'cors';
import projectsRouter from './routes/projects.js';
import generateRouter from './routes/generate.js';
import replitAppsRouter from './routes/replitApps.js';
import generationsRouter from './routes/generations.js';
import meRouter from './routes/me.js';
import pseoRouter from './pseo/pseoRoutes.js';
import { resumeInterruptedPolls } from './lib/buildPoller.js';
import { requireAuth } from './lib/auth.js';
import { runScheduledPublishes } from './pseo/scheduler.js';

const app = express();

// Auth rides in an Authorization header, not a cookie, so no credentials:
// true is needed here — just an explicit allow-list instead of the old
// wide-open cors() default. ALLOWED_ORIGINS is optional, comma-separated;
// defaults to the Vite dev server's own origin.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173').split(',').map((o) => o.trim());
app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

// Every /api/* route requires a valid Supabase session — mounted once, here,
// ahead of every route below, rather than per-route.
app.use('/api', requireAuth);

app.use('/api/projects', projectsRouter);
app.use('/api/generate', generateRouter);
app.use('/api/replit-apps', replitAppsRouter);
app.use('/api/generations', generationsRouter);
app.use('/api/me', meRouter);
app.use('/api/pseo', pseoRouter);

const port = process.env.PORT || 3001;
app.listen(port, () => console.log(`Server listening on :${port}`));

resumeInterruptedPolls().catch((err) => console.error('Failed to resume interrupted builds:', err));

// PSEO auto-publish scheduler (CLAUDE.md §14) — Scheduler only runs when
// PSEO_SCHEDULER_ENABLED=true — intended for the always-on VPS deployment,
// not local dev. It is deliberately NOT the default: every tick that finds
// due work triggers real publishes (git commits + deploys) against
// customer projects, which a local dev/test server should never do just by
// being left running. Checking on-demand instead: POST /api/pseo/run-scheduler
// (admin-only, pseoRoutes.js) calls runScheduledPublishes() directly,
// independent of this flag, for testing without waiting for a tick.
if (process.env.PSEO_SCHEDULER_ENABLED === 'true') {
  const intervalMs = Number(process.env.PSEO_SCHEDULER_INTERVAL_MS) || 30 * 60 * 1000; // 30 min default
  console.log(`[pseo:scheduler] enabled — checking for due auto-publish schedules every ${intervalMs}ms`);
  setInterval(() => {
    runScheduledPublishes().catch((err) => console.error('[pseo:scheduler] unhandled error in interval tick:', err));
  }, intervalMs);
} else {
  console.log('[pseo:scheduler] disabled — set PSEO_SCHEDULER_ENABLED=true (on the VPS) to activate the timer');
}
