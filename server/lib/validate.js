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

function checkRequiredFiles(paths) {
  const hasViteConfig = paths.some((p) => VITE_CONFIG_RE.test(p));
  const hasSrcDir = paths.some((p) => p.startsWith('src/'));
  const missing = [
    ...REQUIRED_FILES.filter((f) => !paths.includes(f)),
    !hasViteConfig && 'vite.config.*',
    !hasSrcDir && 'src/',
  ].filter(Boolean);
  return { name: 'required_files', pass: missing.length === 0, ...(missing.length && { detail: `missing: ${missing.join(', ')}` }) };
}

async function checkBuildScript(org, repoName, sha, hasPackageJson) {
  if (!hasPackageJson) {
    return { name: 'build_script', pass: false, detail: 'skipped — package.json missing' };
  }
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/contents/package.json?ref=${sha}`, {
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
// not a full content scan.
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
  if (!paths) {
    checks = [
      commitCheck,
      { name: 'required_files', pass: false, detail: 'failed to fetch repo tree' },
      { name: 'build_script', pass: false, detail: 'skipped — tree unavailable' },
      { name: 'no_leaked_secrets', pass: false, detail: 'skipped — tree unavailable' },
    ];
  } else {
    const filesCheck = checkRequiredFiles(paths);
    const buildCheck = await checkBuildScript(org, repoName, sha, paths.includes('package.json'));
    const secretsCheck = checkNoLeakedSecrets(paths);
    checks = [commitCheck, filesCheck, buildCheck, secretsCheck];
  }

  const failed = checks.filter((c) => !c.pass);
  const result = { checks, passed: failed.length === 0 };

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
