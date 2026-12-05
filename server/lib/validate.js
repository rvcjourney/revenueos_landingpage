import { supabase } from './supabase.js';
import { setStage } from './stages.js';
import { GITHUB_API, githubHeaders } from './githubSync.js';
import { runDeployment } from './deploy.js';
import { ensureImagesPresent } from './imageVerify.js';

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

// Two real generations now have this exact directory name, both times a
// Replit-internal component-preview/canvas tool sitting alongside the real
// site — not a per-project name collision, a fixed scaffold name. Kept as an
// explicit belt-and-suspenders check even though the structural signals
// below (INDEX_HTML_PREVIEW_MARKERS_RE, no-runtime-deps) are what actually
// need to catch a differently-named future scaffold on their own.
const KNOWN_SCAFFOLD_PACKAGE_NAMES = new Set(['mockup-sandbox']);
// Confirmed from a real mockup-sandbox index.html: it self-documents its own
// purpose ("This file is the entry for ALL routes, including /preview/*
// canvas iframes"), titles itself "Mockup Canvas", and describes itself as a
// "UI prototyping sandbox with infinite canvas" in its og/twitter meta tags.
const INDEX_HTML_PREVIEW_MARKERS_RE = /component preview|mockup canvas|UI prototyping sandbox|\/preview\/\*/i;

async function fetchFileText(org, repoName, sha, filePath) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/contents/${filePath}?ref=${sha}`, {
      headers: githubHeaders(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Buffer.from(data.content || '', 'base64').toString('utf8');
  } catch {
    return null;
  }
}

// The Agent's workspace is a pnpm monorepo (.replit, pnpm-workspace.yaml,
// etc. at the repo root) — the actual Vite site lives in a subdirectory
// whose name varies per generation (observed: artifacts/<slug>/, but this
// deliberately doesn't hardcode that name). It also isn't necessarily the
// ONLY vite.config in the repo — every real end-to-end test so far has
// found a leftover "mockup-sandbox" scaffold (Replit's own component-preview/
// canvas tool) alongside the real site. A second real generation proved the
// project-slug itself isn't a reliable signal either: the real app was
// named after the *company* ("motm-website"), not the slug
// ("motm-demo2-i6vu") — so slug-match can't be the only defense against
// picking the scaffold. Every vite.config directory is scored in layers:
//
// 0. Scaffold exclusion (runs first, ahead of scoring) — a candidate is
//    flagged as a known non-app scaffold ONLY on a strong positive signal:
//    its package.json `name` (scope stripped) or directory basename is a
//    known scaffold name (KNOWN_SCAFFOLD_PACKAGE_NAMES), or its index.html
//    matches INDEX_HTML_PREVIEW_MARKERS_RE. Flagged candidates are excluded
//    from the scoring below UNLESS every candidate is flagged — never
//    discard every option just because none looks "real enough".
//    Deliberately NOT sufficient on its own to exclude: having no runtime
//    `dependencies` block. Confirmed as a real false-positive in
//    production — a genuine generated site (deps declared elsewhere, or a
//    differently-shaped template) was excluded on that signal alone and the
//    fallback below picked the mockup-sandbox scaffold instead of the real
//    site. `noRuntimeDeps` still gets tracked and used purely as a minor
//    tiebreaker in the ranking below, never as an exclusion reason by
//    itself.
// 1. slugMatch (decisive on its own) — the directory's basename, exactly
//    matching the project slug (see projectSlugBase() above). Exact match
//    only, deliberately not fuzzy/substring — a loose match risks picking
//    an unrelated directory that merely contains part of the name. Known
//    to be an unreliable-on-its-own signal (see above) — it's a fast path
//    when it fires, not the only line of defense.
// 2. hasRuntimeDeps booster — prefers a candidate with a real, non-empty
//    `dependencies` block (a shipping app) over one with only
//    devDependencies, when slugMatch didn't already decide it.
// 3. completeness score (0-4) — hasIndexHtml + hasSrcDir + hasPackageJson +
//    hasBuildScript — prefers a genuinely complete app over a bare scaffold
//    when nothing above decided it.
// 4. shallowest path — final tiebreaker only, reached if everything above
//    is tied.
//
// One more guard applies ahead of all of the above, specifically for the
// "every candidate got flagged" fallback bucket: a candidate that is
// neither a known-named scaffold nor previewMarkers-flagged always outranks
// one that is either, even there — so picking a known scaffold (e.g.
// mockup-sandbox) only ever happens if it's genuinely the only candidate at
// all, never merely the "least-bad" of several real options.
//
// Returns { appDir, confidence, scored } — `scored` has every candidate's
// full signal breakdown (scaffold-flagged candidates included), logged by
// the caller regardless of which one won. `appDir`/`confidence` are `null`
// only when no vite.config exists anywhere.
// Exported for server/pseo/readSite.js (CLAUDE.md §14 phase 3) — app-dir
// detection is genuinely shared logic now, not duplicated there.
export async function scoreAppDirCandidates(paths, org, repoName, sha, projectId) {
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
    let hasRuntimeDeps = false;
    let noRuntimeDeps = false; // only meaningful once we've actually parsed a package.json
    let pkgName = null;
    if (hasPackageJson) {
      const pkgText = await fetchFileText(org, repoName, sha, prefixed(dir, 'package.json'));
      if (pkgText) {
        try {
          const pkg = JSON.parse(pkgText);
          hasBuildScript = Boolean(pkg.scripts?.build);
          pkgName = typeof pkg.name === 'string' ? pkg.name.replace(/^@[^/]+\//, '') : null;
          hasRuntimeDeps = Boolean(pkg.dependencies && Object.keys(pkg.dependencies).length > 0);
          noRuntimeDeps = !hasRuntimeDeps;
        } catch {
          // unparseable package.json — leave all three at their defaults;
          // this candidate just won't get credit for build_script/deps.
        }
      }
    }
    const isKnownScaffoldName = KNOWN_SCAFFOLD_PACKAGE_NAMES.has(basename(dir)) || KNOWN_SCAFFOLD_PACKAGE_NAMES.has(pkgName);

    let hasPreviewMarkers = false;
    if (hasIndexHtml) {
      const htmlText = await fetchFileText(org, repoName, sha, prefixed(dir, 'index.html'));
      if (htmlText) hasPreviewMarkers = INDEX_HTML_PREVIEW_MARKERS_RE.test(htmlText);
    }

    // noRuntimeDeps deliberately does NOT participate here — see the
    // "Scaffold exclusion" note above for the real production case this
    // fixes. It's still tracked (below) purely as a ranking tiebreaker.
    const isScaffold = isKnownScaffoldName || hasPreviewMarkers;
    const slugMatch = Boolean(slugBase) && normalizeForSlugMatch(basename(dir) || dir) === slugBase;
    const score = [hasIndexHtml, hasSrcDir, hasPackageJson, hasBuildScript].filter(Boolean).length;
    scored.push({
      dir,
      hasIndexHtml,
      hasSrcDir,
      hasPackageJson,
      hasBuildScript,
      hasRuntimeDeps,
      noRuntimeDeps,
      isKnownScaffoldName,
      hasPreviewMarkers,
      isScaffold,
      slugMatch,
      score,
      depth: pathDepth(dir),
    });
  }

  // Scaffolds are excluded from the pool we actually pick from — UNLESS
  // every single candidate is flagged, in which case picking the least-bad
  // option beats refusing to pick anything.
  const nonScaffold = scored.filter((c) => !c.isScaffold);
  const pool = nonScaffold.length ? nonScaffold : scored;
  const usedScaffoldFallback = nonScaffold.length === 0 && scored.length > 0;

  // This first comparison is a no-op for the normal (non-fallback) pool —
  // everything in `nonScaffold` already has isKnownScaffoldName=false and
  // hasPreviewMarkers=false by construction, so both sides are always
  // "clean" there and this falls straight through to the existing
  // criteria. It only ever does real work in the complete-scaffold-fallback
  // pool (every candidate flagged), where it guarantees a candidate with
  // neither strong scaffold signal is chosen over mockup-sandbox (or
  // anything else previewMarkers-flagged) whenever one exists at all.
  const ranked = [...pool].sort((a, b) => {
    const aClean = !a.isKnownScaffoldName && !a.hasPreviewMarkers;
    const bClean = !b.isKnownScaffoldName && !b.hasPreviewMarkers;
    if (aClean !== bClean) return aClean ? -1 : 1;
    if (a.slugMatch !== b.slugMatch) return a.slugMatch ? -1 : 1;
    if (a.hasRuntimeDeps !== b.hasRuntimeDeps) return a.hasRuntimeDeps ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    return a.depth - b.depth;
  });

  const winner = ranked[0];
  const confidence = winner.slugMatch
    ? 'slug-match'
    : winner.hasRuntimeDeps
      ? 'has-runtime-deps'
      : winner.score === 4
        ? 'complete'
        : winner.hasIndexHtml
          ? 'partial'
          : 'low';
  return { appDir: winner.dir, confidence: usedScaffoldFallback ? `${confidence}-scaffold-fallback` : confidence, scored };
}

async function checkCommitConfirmed(projectId, org, repoName, sha) {
  const { data: proj } = await supabase.from('landingpage_projects').select('last_pushed_commit').eq('id', projectId).single();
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

// Static-site required-files check (HTML-pipeline branch, USE_HTML_GEN) —
// the pushed repo IS the site, at its own root: no monorepo subdirectory to
// locate, so this only ever checks for a root-level index.html. Deliberately
// NOT reusing checkRequiredFiles() above (which checks package.json/
// vite.config.*/src/ — none of which a static HTML export has).
function checkRequiredFilesStatic(paths) {
  const hasIndexHtml = paths.includes('index.html');
  return { name: 'required_files', pass: hasIndexHtml, ...(!hasIndexHtml && { detail: 'missing: index.html at repo root' }) };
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
// `options.static` (default false — every existing caller passes nothing,
// so behavior is byte-for-byte unchanged for them): the HTML-pipeline branch
// (server/routes/generate.js, behind USE_HTML_GEN) passes { static: true }
// since a pushed static-HTML site has no Vite monorepo to locate and no
// build step to check for — the repo root IS the site.
export async function runValidation(generationId, projectId, org, repoName, sha, options = {}) {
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
  } else if (options.static) {
    // No scoreAppDirCandidates() — no monorepo subdirectory to locate. Set
    // immediately, same as the Vite path sets it once detected (a structural
    // fact about repo layout, not a pass/fail signal). is_static is set in
    // this SAME write, for the same reason: this branch only ever runs when
    // the caller has already confirmed the site is a static HTML-gen build
    // (htmlSitePush.js's fresh-build call, or routes/generations.js's
    // { static: true } resume calls) — there is no more direct or more
    // reliable place to persist that fact. Idempotent: every call here
    // writes the exact same `true`, so a resume re-running this branch for
    // the same project is always safe, never a conflicting write.
    appDir = '';
    const { error: appDirError } = await supabase.from('landingpage_projects').update({ app_dir: appDir, is_static: true }).eq('id', projectId);
    if (appDirError) console.error('Supabase update to landingpage_projects (app_dir/is_static) failed:', appDirError);

    // Swapped check set: required_files looks for root index.html instead of
    // package.json/vite.config.*/src/; build_script is dropped entirely
    // (a static export has no build step); commit_confirmed/no_leaked_secrets
    // are unchanged.
    checks = [commitCheck, checkRequiredFilesStatic(paths), checkNoLeakedSecrets(paths)];
  } else {
    const detected = await scoreAppDirCandidates(paths, org, repoName, sha, projectId);
    for (const c of detected.scored) {
      console.log(
        `[validate:${generationId}] candidate ${c.dir || '(repo root)'}: slugMatch=${c.slugMatch}, hasRuntimeDeps=${c.hasRuntimeDeps}, ` +
          `score=${c.score}/4 (index.html=${c.hasIndexHtml}, src/=${c.hasSrcDir}, package.json=${c.hasPackageJson}, build_script=${c.hasBuildScript})` +
          (c.isScaffold
            ? ` — EXCLUDED as scaffold (knownName=${c.isKnownScaffoldName}, noRuntimeDeps=${c.noRuntimeDeps}, previewMarkers=${c.hasPreviewMarkers})`
            : '')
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
      const { error: appDirError } = await supabase.from('landingpage_projects').update({ app_dir: appDir }).eq('id', projectId);
      if (appDirError) console.error('Supabase update to landingpage_projects (app_dir) failed:', appDirError);

      // scoreAppDirCandidates() only reaches a "*-scaffold-fallback" verdict
      // when EVERY candidate directory was scaffold-flagged (see its own
      // comment block) — the "least-bad" pick it still returns in that case
      // is a directory the system itself identified as scaffold-shaped, not
      // a genuine app it has any real confidence in. Previously nothing
      // downstream distinguished this from an ordinary confident pick, so a
      // fully-degenerate generation (no real, unflagged app dir at all)
      // could still pass required_files/build_script and get deployed. This
      // check makes that case fail validation explicitly instead.
      const usedScaffoldFallback = typeof detected.confidence === 'string' && detected.confidence.endsWith('-scaffold-fallback');
      const appDirConfidenceCheck = usedScaffoldFallback
        ? {
            name: 'app_dir_confidence',
            pass: false,
            detail: 'app directory could not be confidently identified — only scaffold-shaped candidates found; refusing to deploy.',
          }
        : { name: 'app_dir_confidence', pass: true };

      const filesCheck = checkRequiredFiles(paths, appDir);
      const hasPackageJson = paths.includes(prefixed(appDir, 'package.json'));
      const buildCheck = await checkBuildScript(org, repoName, sha, appDir, hasPackageJson);
      const secretsCheck = checkNoLeakedSecrets(paths);
      checks = [commitCheck, appDirConfidenceCheck, filesCheck, buildCheck, secretsCheck];
    }
  }

  const failed = checks.filter((c) => !c.pass);
  const result = { checks, passed: failed.length === 0, appDir };

  const { error } = await supabase.from('landingpage_generations').update({ validation_result: result }).eq('id', generationId);
  if (error) console.error('Supabase update to landingpage_generations (validation_result) failed:', error);

  if (failed.length) {
    const message = failed.map((c) => (c.detail ? `${c.name} (${c.detail})` : c.name)).join('; ');
    await setStage(generationId, 'validation', 'failed', message);
    return;
  }

  await setStage(generationId, 'validation', 'done');

  // image_verification runs between validation and deployment — a self-
  // healing check that every successfully-generated-and-uploaded image
  // actually landed in the pushed repo (see imageVerify.js), not just that
  // images.ts (and the Agent's own report) claims it did. Only proceeds to
  // deployment if this passes (or legitimately found nothing to verify); a
  // genuine failure here stops the pipeline before deploying a site with
  // missing images — the stage is already marked failed by
  // ensureImagesPresent() itself, so there's nothing more to do here.
  const imagesResult = await ensureImagesPresent(generationId);
  if (!imagesResult.ok) return;

  // Deployment gate: this is the only place runDeployment() is ever called —
  // validation having reached 'done' is the sole condition it runs under.
  // runDeployment() also re-checks this itself, see CLAUDE.md §7. `static`
  // is threaded straight through from this function's own options — the
  // HTML-pipeline branch's { static: true } call above must reach the
  // deploy provider too, or the VPS service would try to npm/pnpm build a
  // flat HTML repo that has no package.json to build.
  await runDeployment(generationId, projectId, `${org}/${repoName}`, { static: Boolean(options.static) });
}
