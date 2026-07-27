import { supabase } from './supabase.js';
import { setStage } from './stages.js';
import { GITHUB_API, githubHeaders } from './githubSync.js';
import { runDeployment } from './deploy.js';

// Split out from githubSync.js for readability, same exception noted for
// imagePipeline.js in CLAUDE.md §10 — one caller (githubSync.js), but a
// distinct concern (validating repo content vs. syncing to it).

const REQUIRED_FILES = ['package.json', 'index.html'];
const VITE_CONFIG_RE = /^vite\.config\.(js|ts|mjs|cts)$/;

async function fetchTree(org, repoName, sha) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/trees/${sha}?recursive=1`, {
      headers: githubHeaders(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.tree) ? data.tree.map((t) => t.path) : null;
  } catch {
    return null;
  }
}

function basename(p) {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? p : p.slice(idx + 1);
}

function dirname(p) {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? '' : p.slice(0, idx);
}

// '' (repo root) joins as just `name`, everything else as `dir/name`.
function prefixed(dir, name) {
  return dir ? `${dir}/${name}` : name;
}

function pathDepth(dir) {
  return dir === '' ? 0 : dir.split('/').length;
}

// The project_id slug is `${base}-${suffix}` with a 4-char random suffix
// (see makeProjectId() in the main app) — directory names in the repo never
// include that random part, so it's stripped before comparing.
function projectSlugBase(projectId) {
  return (projectId || '').toLowerCase().replace(/-[a-z0-9]{4}$/, '');
}

function normalizeForSlugMatch(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// The Agent's workspace is a pnpm monorepo (.replit, pnpm-workspace.yaml,
// etc. at the repo root) — the actual Vite site lives in a subdirectory
// whose name varies per generation (observed: artifacts/<slug>/, but this
// deliberately doesn't hardcode that name). It also isn't necessarily the
// ONLY vite.config in the repo — a real end-to-end test found a leftover
// "mockup-sandbox" scaffold alongside the real site, and a naive
// shallowest-path pick chose the wrong one. Every vite.config directory is
// scored, not just structurally matched:
//
// 1. slugMatch (decisive on its own) — the directory's basename, exactly
//    matching the project slug (see projectSlugBase() above). Exact match
//    only, deliberately not fuzzy/substring — a loose match risks picking
//    an unrelated directory that merely contains part of the name.
// 2. completeness score (0-4) — hasIndexHtml + hasSrcDir + hasPackageJson +
//    hasBuildScript (the last one needs an extra fetch per candidate with a
//    package.json, only done here, not for every vite.config blindly) —
//    this is what prefers a genuinely complete app over a bare scaffold
//    when there's no slug match to decide it.
// 3. shallowest path — final tiebreaker only, reached if 1 and 2 are tied.
//
// Returns { appDir, confidence, scored } — `scored` has every candidate's
// full signal breakdown, logged by the caller regardless of which one won.
// `appDir`/`confidence` are `null` only when no vite.config exists anywhere.
async function scoreAppDirCandidates(paths, org, repoName, sha, projectId) {
  const viteConfigDirs = [...new Set(paths.filter((p) => VITE_CONFIG_RE.test(basename(p))).map(dirname))];
  if (!viteConfigDirs.length) {
    return { appDir: null, confidence: null, scored: [] };
  }

  const slugBase = normalizeForSlugMatch(projectSlugBase(projectId));

  const scored = [];
  for (const dir of viteConfigDirs) {
    const hasIndexHtml = paths.includes(prefixed(dir, 'index.html'));
    const hasSrcDir = paths.some((p) => p.startsWith(prefixed(dir, 'src/')));
    const hasPackageJson = paths.includes(prefixed(dir, 'package.json'));
    let hasBuildScript = false;
    if (hasPackageJson) {
      const buildCheck = await checkBuildScript(org, repoName, sha, dir, true);
      hasBuildScript = buildCheck.pass;
    }
    const slugMatch = Boolean(slugBase) && normalizeForSlugMatch(basename(dir) || dir) === slugBase;
    const score = [hasIndexHtml, hasSrcDir, hasPackageJson, hasBuildScript].filter(Boolean).length;
    scored.push({ dir, hasIndexHtml, hasSrcDir, hasPackageJson, hasBuildScript, slugMatch, score, depth: pathDepth(dir) });
  }

  scored.sort((a, b) => {
    if (a.slugMatch !== b.slugMatch) return a.slugMatch ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    return a.depth - b.depth;
  });

  const winner = scored[0];
  const confidence = winner.slugMatch ? 'slug-match' : winner.score === 4 ? 'complete' : winner.hasIndexHtml ? 'partial' : 'low';
  return { appDir: winner.dir, confidence, scored };
}

async function checkCommitConfirmed(projectId, org, repoName, sha) {
  const { data: proj } = await supabase.from('lpb_projects').select('last_pushed_commit').eq('id', projectId).single();
  const shaMatches = proj?.last_pushed_commit === sha;
  let reachable = false;
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/commits/${sha}`, { headers: githubHeaders() });
    reachable = res.ok;
  } catch {
    reachable = false;
  }
  if (shaMatches && reachable) return { name: 'commit_confirmed', pass: true };
  const detail = !shaMatches ? 'stored last_pushed_commit does not match the synced SHA' : 'commit not reachable via GitHub API';
  return { name: 'commit_confirmed', pass: false, detail };
}

// All checked relative to appDir ('' for repo root) — the real site's
// files, not the monorepo's own root-level tooling files.
function checkRequiredFiles(paths, appDir) {
  const hasViteConfig = paths.some((p) => dirname(p) === appDir && VITE_CONFIG_RE.test(basename(p)));
  const hasSrcDir = paths.some((p) => p.startsWith(prefixed(appDir, 'src/')));
  const missing = [
    ...REQUIRED_FILES.filter((f) => !paths.includes(prefixed(appDir, f))),
    !hasViteConfig && 'vite.config.*',
    !hasSrcDir && 'src/',
  ].filter(Boolean);
  return { name: 'required_files', pass: missing.length === 0, ...(missing.length && { detail: `missing: ${missing.join(', ')}` }) };
}

async function checkBuildScript(org, repoName, sha, appDir, hasPackageJson) {
  if (!hasPackageJson) {
    return { name: 'build_script', pass: false, detail: 'skipped — package.json missing' };
  }
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/contents/${prefixed(appDir, 'package.json')}?ref=${sha}`, {
      headers: githubHeaders(),
    });
    if (!res.ok) return { name: 'build_script', pass: false, detail: `failed to fetch package.json: HTTP ${res.status}` };
    const data = await res.json();
    const pkg = JSON.parse(Buffer.from(data.content || '', 'base64').toString('utf8'));
    if (pkg.scripts?.build) return { name: 'build_script', pass: true };
    return { name: 'build_script', pass: false, detail: 'package.json has no scripts.build' };
  } catch (err) {
    return { name: 'build_script', pass: false, detail: `failed to parse package.json: ${err.message}` };
  }
}

// Lightweight, path-based only — guards against the obvious mistakes
// (a committed .git/config, .env, or a path with the token baked into it),
// not a full content scan. Deliberately whole-repo, not scoped to appDir —
// a leaked secret anywhere in the pushed repo is a problem regardless of
// which subfolder it's in.
function checkNoLeakedSecrets(paths) {
  const problems = [];
  if (paths.some((p) => p === '.git/config' || p.endsWith('/.git/config'))) {
    problems.push('a committed .git/config was found');
  }
  if (paths.some((p) => p === '.env' || p.endsWith('/.env'))) {
    problems.push('a committed .env was found');
  }
  const token = process.env.GITHUB_TOKEN;
  if (paths.some((p) => p.includes('x-access-token') || (token && p.includes(token)))) {
    problems.push('a file path appears to contain the token');
  }
  return { name: 'no_leaked_secrets', pass: problems.length === 0, ...(problems.length && { detail: problems.join('; ') }) };
}

// Runs only after a confirmed github_sync (called from runGithubSync() right
// after it marks that stage done) — nothing to validate otherwise.
export async function runValidation(generationId, projectId, org, repoName, sha) {
  await setStage(generationId, 'validation', 'running');

  const commitCheck = await checkCommitConfirmed(projectId, org, repoName, sha);
  const paths = await fetchTree(org, repoName, sha);

  let checks;
  let appDir = null;
  if (!paths) {
    checks = [
      commitCheck,
      { name: 'required_files', pass: false, detail: 'failed to fetch repo tree' },
      { name: 'build_script', pass: false, detail: 'skipped — tree unavailable' },
      { name: 'no_leaked_secrets', pass: false, detail: 'skipped — tree unavailable' },
    ];
  } else {
    const detected = await scoreAppDirCandidates(paths, org, repoName, sha, projectId);
    for (const c of detected.scored) {
      console.log(
        `[validate:${generationId}] candidate ${c.dir || '(repo root)'}: slugMatch=${c.slugMatch}, score=${c.score}/4 ` +
          `(index.html=${c.hasIndexHtml}, src/=${c.hasSrcDir}, package.json=${c.hasPackageJson}, build_script=${c.hasBuildScript})`
      );
    }
    console.log(
      `[validate:${generationId}] chosen: ${detected.appDir === null ? 'none' : detected.appDir || '(repo root)'}${
        detected.confidence ? ` (reason: ${detected.confidence})` : ''
      }`
    );

    if (detected.appDir === null) {
      checks = [
        commitCheck,
        {
          name: 'required_files',
          pass: false,
          detail: 'could not locate the app directory — no vite.config.* found anywhere in the repo',
        },
        { name: 'build_script', pass: false, detail: 'skipped — app directory not found' },
        checkNoLeakedSecrets(paths),
      ];
    } else {
      appDir = detected.appDir;
      // Stored as soon as confidently (or even low-confidence-ly) detected,
      // independent of whether the other checks below pass — this is a
      // structural fact about the repo layout, not a pass/fail signal, and
      // deployment/resume need it regardless of e.g. a missing build script.
      const { error: appDirError } = await supabase.from('lpb_projects').update({ app_dir: appDir }).eq('id', projectId);
      if (appDirError) console.error('Supabase update to lpb_projects (app_dir) failed:', appDirError);

      const filesCheck = checkRequiredFiles(paths, appDir);
      const hasPackageJson = paths.includes(prefixed(appDir, 'package.json'));
      const buildCheck = await checkBuildScript(org, repoName, sha, appDir, hasPackageJson);
      const secretsCheck = checkNoLeakedSecrets(paths);
      checks = [commitCheck, filesCheck, buildCheck, secretsCheck];
    }
  }

  const failed = checks.filter((c) => !c.pass);
  const result = { checks, passed: failed.length === 0, appDir };

  const { error } = await supabase.from('lpb_generations').update({ validation_result: result }).eq('id', generationId);
  if (error) console.error('Supabase update to lpb_generations (validation_result) failed:', error);

  if (failed.length) {
    const message = failed.map((c) => (c.detail ? `${c.name} (${c.detail})` : c.name)).join('; ');
    await setStage(generationId, 'validation', 'failed', message);
    return;
  }

  await setStage(generationId, 'validation', 'done');
  // Deployment gate: this is the only place runDeployment() is ever called —
  // validation having reached 'done' is the sole condition it runs under.
  // runDeployment() also re-checks this itself, see CLAUDE.md §7.
  await runDeployment(generationId, projectId, `${org}/${repoName}`);
}
