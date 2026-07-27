// Pulled out of server.js specifically so it's testable in isolation —
// server.js has app.listen() as an import-time side effect, so it can't be
// imported directly by a test script. This module has no side effects.
import fs from 'node:fs/promises';
import path from 'node:path';

export async function pathExists(p) {
  return fs
    .stat(p)
    .then((s) => s.isDirectory())
    .catch(() => false);
}

export async function fileExists(p) {
  return fs
    .stat(p)
    .then((s) => s.isFile())
    .catch(() => false);
}

// If distDir or distPrevDir exist, moves them out of siteDir, runs action(),
// then moves them back — regardless of whether action() succeeded or threw.
// Used when recovering from an unhealthy/missing clone: a full re-clone of
// siteDir must not destroy an otherwise-good rollback snapshot from a
// previous successful deploy, and a re-clone that itself FAILS (bad
// credentials, network error — exactly the case this exists to survive)
// must not strand dist/dist.prev outside siteDir either, leaving the live
// site with nothing. action() may not leave siteDir itself in place if it
// throws partway, so distDir/distPrevDir's own parent directories are
// recreated before renaming back into them — not just siteDir itself, since
// a monorepo's app dir (e.g. `<siteDir>/artifacts/<slug>/dist`) can be
// nested several levels below siteDir, and a failed re-clone leaves none of
// that intermediate structure in place either.
export async function withRescuedDist(siteDir, distDir, distPrevDir, action) {
  const rescueDist = `${siteDir}.rescue-dist`;
  const rescueDistPrev = `${siteDir}.rescue-dist-prev`;
  await fs.rm(rescueDist, { recursive: true, force: true });
  await fs.rm(rescueDistPrev, { recursive: true, force: true });

  const hadDist = await pathExists(distDir);
  const hadDistPrev = await pathExists(distPrevDir);
  if (hadDist) await fs.rename(distDir, rescueDist);
  if (hadDistPrev) await fs.rename(distPrevDir, rescueDistPrev);

  try {
    await action();
  } finally {
    if (hadDist) {
      await fs.mkdir(path.dirname(distDir), { recursive: true }).catch(() => {});
      await fs.rename(rescueDist, distDir).catch(() => {});
    }
    if (hadDistPrev) {
      await fs.mkdir(path.dirname(distPrevDir), { recursive: true }).catch(() => {});
      await fs.rename(rescueDistPrev, distPrevDir).catch(() => {});
    }
  }
}

// Snapshots distDir to distPrevDir (if distDir exists) before running
// attempt(). If attempt() throws, restores distPrevDir back over distDir so
// a failed build never leaves the site broken/missing — most build tools
// (including Vite's default config) empty the output directory at the START
// of a build, before anything new is written, so the snapshot has to happen
// before attempt() runs, not after it fails. distPrevDir is left in place
// either way, as the /rollback target for a build that "succeeds" but turns
// out to be bad.
export async function withDistSnapshot(log, distDir, distPrevDir, attempt) {
  const hadDist = await pathExists(distDir);
  if (hadDist) {
    await fs.rm(distPrevDir, { recursive: true, force: true });
    await fs.cp(distDir, distPrevDir, { recursive: true });
    log('snapshotted previous dist/ to dist.prev/');
  }
  try {
    await attempt();
  } catch (err) {
    if (hadDist) {
      log(`build failed (${err.message}) — restoring previous dist/`);
      await fs.rm(distDir, { recursive: true, force: true }).catch(() => {});
      await fs.cp(distPrevDir, distDir, { recursive: true }).catch(() => {});
    }
    throw err;
  }
}
