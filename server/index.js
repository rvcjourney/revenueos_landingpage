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
