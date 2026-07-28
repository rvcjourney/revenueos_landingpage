import { GITHUB_API, githubHeaders } from '../lib/githubSync.js';
import { scoreAppDirCandidates } from '../lib/validate.js';

const LOG = '[pseo:read-site]';

// A site's header component is at least as often named after what it
// contains (Nav/Navbar/Navigation/TopBar) as after its layout role (Header)
// — confirmed on a real profile (motm-demo2): its footer was found fine at
// src/components/layout/Footer.tsx, but the sibling header component wasn't
// literally named "Header", so a bare /header/i regex matched nothing.
// findComponentPath already searches every file under appDir regardless of
// folder, so broadening the name patterns (not the folder scoping) is the
// actual fix.
const HEADER_NAME_RE = /header|nav(bar)?|navigation|top-?bar/i;

// Same shape every time, whatever went wrong — a downstream caller never has
// to guard against a missing key, only against null/empty values within it.
function emptyProfile(errors) {
  return {
    appDir: null,
    framework: null,
    stylingApproach: null,
    themeTokens: null,
    headerComponentPath: null,
    footerComponentPath: null,
    routingFile: null,
    existingPages: [],
    componentConventions: null,
    errors,
  };
}

async function fetchTree(org, repoName, ref) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/git/trees/${ref}?recursive=1`, {
      headers: githubHeaders(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.tree) ? data.tree.map((t) => t.path) : null;
  } catch {
    return null;
  }
}

async function fetchFileText(org, repoName, ref, filePath) {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${org}/${repoName}/contents/${filePath}?ref=${ref}`, {
      headers: githubHeaders(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.type !== 'file' || typeof data.content !== 'string') return null; // a directory listing, not a file
    return Buffer.from(data.content, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

// paths -> paths relative to appDir. For appDir === '' (repo root) every path
// already qualifies and is returned unchanged — the same '' -> "whole repo"
// convention validate.js/deploy.js already use.
function toRelative(paths, appDir) {
  const prefix = appDir ? `${appDir}/` : '';
  return paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
}

function toAbsolute(appDir, relPath) {
  return appDir ? `${appDir}/${relPath}` : relPath;
}

function basenameNoExt(p) {
  const base = p.slice(p.lastIndexOf('/') + 1);
  return base.replace(/\.[^.]+$/, '');
}

function pathDepth(p) {
  return p.split('/').length;
}

// Picks the shallowest matching file — same "closest to the top wins"
// tiebreaker convention as scoreAppDirCandidates' own depth tiebreaker.
function findShallowest(relPaths, predicate) {
  const matches = relPaths.filter(predicate);
  if (!matches.length) return null;
  return matches.sort((a, b) => pathDepth(a) - pathDepth(b))[0];
}

function findComponentPath(relPaths, nameRe) {
  return findShallowest(relPaths, (p) => /\.(jsx|tsx|js|ts)$/.test(p) && nameRe.test(basenameNoExt(p)));
}

// Best-effort brace-matched extraction of the object literal following a
// `key: {` match — good enough for a rough "here's the theme config" excerpt
// for a downstream agent to read; not a real JS/TS parser (none of this
// codebase's dependencies include one, and adding one is out of scope for a
// single best-effort field, see CLAUDE.md §10's minimal-dependency rule).
function extractBalancedBlock(text, startRe, maxLength = 2000) {
  const match = startRe.exec(text);
  if (!match) return null;
  const openIdx = text.indexOf('{', match.index);
  if (openIdx === -1) return null;
  let depth = 0;
  for (let i = openIdx; i < text.length && i < openIdx + maxLength; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(match.index, i + 1);
    }
  }
  return null; // unbalanced within maxLength — not worth guessing further
}

function humanizeComponentName(name) {
  const stripped = name.replace(/(Page|Route|Screen)$/i, '') || name;
  return stripped.replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim() || name;
}

// Matches react-router v6 JSX usage: <Route path="/about" element={<About />} />
// (or the reverse attribute order) — a regex scan, not a JSX parser, so this
// only catches the common inline-element form; anything more dynamic
// (route configs built from data, lazy() wrapping, etc.) just yields fewer
// entries rather than throwing.
function extractExistingPages(routerText) {
  if (!routerText) return [];
  const tags = routerText.match(/<Route\b[^>]*\/?>/gi) || [];
  const pages = [];
  for (const tag of tags) {
    const pathMatch = tag.match(/path=["']([^"']+)["']/);
    if (!pathMatch) continue;
    const compMatch = tag.match(/element=\{<\s*([A-Za-z0-9_]+)/) || tag.match(/component=\{?\s*([A-Za-z0-9_]+)/);
    pages.push({ path: pathMatch[1], title: compMatch ? humanizeComponentName(compMatch[1]) : pathMatch[1] });
  }
  return pages;
}

// Reads a project's deployed site repo (GitHub, same source of truth
// validate.js already uses — never Replit directly) and extracts a
// structured "site profile" downstream PSEO page-generation steps can use to
// match the site's existing design. Never throws — any failure along the way
// degrades to a partial profile with the problem recorded in `errors`,
// exactly like this codebase's other best-effort extraction steps
// (scrapeWebsite()'s warnings, image_generation's per-entry failures, §7).
export async function readSiteProfile(project) {
  const errors = [];
  console.log(`[pseo:read-site] starting — projectId=${project?.id}`);

  if (!project?.github_repo) {
    console.error(`${LOG} no github_repo stored for this project — has github_sync ever succeeded for it?`);
    return emptyProfile(['No github_repo stored for this project yet']);
  }

  const slashIdx = project.github_repo.indexOf('/');
  const org = project.github_repo.slice(0, slashIdx);
  const repoName = project.github_repo.slice(slashIdx + 1);
  const ref = project.last_pushed_commit || 'HEAD';
  console.log(`${LOG} repo=${project.github_repo} ref=${ref}`);

  const paths = await fetchTree(org, repoName, ref);
  if (!paths) {
    console.error(`${LOG} failed to fetch the repo tree`);
    return emptyProfile(['Failed to fetch the repo tree from GitHub']);
  }
  console.log(`${LOG} fetched tree — ${paths.length} paths`);

  // Reuse the stored detection — never re-run app-dir scoring unless this
  // project genuinely never had it detected (app_dir is null, not ''; ''
  // legitimately means "detected as repo root", see CLAUDE.md §9/§14).
  let appDir = project.app_dir;
  if (appDir == null) {
    console.log(`${LOG} no stored app_dir — falling back to scoreAppDirCandidates`);
    const detected = await scoreAppDirCandidates(paths, org, repoName, ref, project.id);
    appDir = detected.appDir;
    if (appDir == null) {
      console.error(`${LOG} scoreAppDirCandidates found no vite.config.* anywhere in the repo`);
      return emptyProfile(['Could not locate the app directory (no vite.config.* found in the repo)']);
    }
    console.log(`${LOG} scoreAppDirCandidates chose "${appDir || '(repo root)'}" (${detected.confidence})`);
  } else {
    console.log(`${LOG} using stored app_dir="${appDir || '(repo root)'}"`);
  }

  const relPaths = toRelative(paths, appDir);

  const packageJsonText = relPaths.includes('package.json')
    ? await fetchFileText(org, repoName, ref, toAbsolute(appDir, 'package.json'))
    : null;
  let deps = {};
  let framework = 'unknown';
  if (packageJsonText) {
    try {
      const pkg = JSON.parse(packageJsonText);
      deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const parts = [];
      if (deps.react) parts.push('react');
      if (deps['react-router-dom']) parts.push('react-router');
      if (deps.vite) parts.push('vite');
      framework = parts.length ? parts.join(' + ') : 'unknown';
    } catch (err) {
      errors.push(`Failed to parse package.json: ${err.message}`);
    }
  } else {
    errors.push('package.json not found or unreadable in the app directory');
  }

  const tailwindConfigPath = findShallowest(relPaths, (p) => /^tailwind\.config\.(js|ts|cjs|mjs)$/.test(p));
  const globalCssPath = findShallowest(
    relPaths,
    (p) => p.endsWith('.css') && p.startsWith('src/') && /index|app|global/i.test(basenameNoExt(p))
  );

  let stylingApproach = 'unknown';
  if (tailwindConfigPath) stylingApproach = 'tailwind';
  else if (deps['styled-components']) stylingApproach = 'styled-components';
  else if (deps['@emotion/styled'] || deps['@emotion/react']) stylingApproach = 'emotion';
  else if (relPaths.some((p) => p.endsWith('.module.css'))) stylingApproach = 'css-modules';
  else if (globalCssPath) stylingApproach = 'plain-css';
  else errors.push('Could not determine a styling approach — no tailwind config, CSS modules, or global CSS found');

  let themeTokens = null;
  if (tailwindConfigPath) {
    const twText = await fetchFileText(org, repoName, ref, toAbsolute(appDir, tailwindConfigPath));
    if (twText) {
      themeTokens = {
        source: 'tailwind.config',
        colorsBlock: extractBalancedBlock(twText, /colors\s*:\s*\{/),
        hexColors: [...new Set(twText.match(/#[0-9a-fA-F]{3,8}\b/g) || [])],
      };
    } else {
      errors.push(`Found ${tailwindConfigPath} but could not fetch its contents`);
    }
  }
  if (!themeTokens && globalCssPath) {
    const cssText = await fetchFileText(org, repoName, ref, toAbsolute(appDir, globalCssPath));
    if (cssText) {
      const customProperties = {};
      const re = /--([\w-]+)\s*:\s*([^;]+);/g;
      let m;
      while ((m = re.exec(cssText))) customProperties[m[1]] = m[2].trim();
      if (Object.keys(customProperties).length) {
        themeTokens = { source: 'css-custom-properties', customProperties };
      }
    }
  }
  if (!themeTokens) errors.push('No theme tokens found (no tailwind config colors or CSS custom properties)');

  const headerComponentPath = findComponentPath(relPaths, HEADER_NAME_RE);
  const footerComponentPath = findComponentPath(relPaths, /footer/i);
  if (!headerComponentPath) errors.push('No header component found');
  if (!footerComponentPath) errors.push('No footer component found');

  const routingFileRel =
    findShallowest(relPaths, (p) => /\.(jsx|tsx|js|ts)$/.test(p) && /^(routes?|router)$/i.test(basenameNoExt(p))) ||
    ['src/App.tsx', 'src/App.jsx'].find((p) => relPaths.includes(p)) ||
    null;
  let existingPages = [];
  if (routingFileRel) {
    const routerText = await fetchFileText(org, repoName, ref, toAbsolute(appDir, routingFileRel));
    if (routerText) {
      existingPages = extractExistingPages(routerText);
      if (!existingPages.length) errors.push(`Found routing file ${routingFileRel} but no <Route> entries were parseable from it`);
    } else {
      errors.push(`Found routing file ${routingFileRel} but could not fetch its contents`);
    }
  } else {
    errors.push('No routing file found (looked for routes.*/router.* and src/App.*)');
  }

  const componentsDir = ['src/components', 'src/Components'].find((d) => relPaths.some((p) => p.startsWith(`${d}/`))) || null;
  const componentConventions = {
    language: relPaths.some((p) => /\.(ts|tsx)$/.test(p)) ? 'typescript' : 'javascript',
    componentsDir,
    usesUiSubfolder: componentsDir ? relPaths.some((p) => p.startsWith(`${componentsDir}/ui/`)) : false,
  };

  const routingFile = routingFileRel ? toAbsolute(appDir, routingFileRel) : null;
  const profile = {
    appDir,
    framework,
    stylingApproach,
    themeTokens,
    headerComponentPath: headerComponentPath ? toAbsolute(appDir, headerComponentPath) : null,
    footerComponentPath: footerComponentPath ? toAbsolute(appDir, footerComponentPath) : null,
    routingFile,
    existingPages,
    componentConventions,
    errors,
  };

  console.log(
    `${LOG} profile built — framework=${profile.framework} styling=${profile.stylingApproach} ` +
      `header=${profile.headerComponentPath || 'none'} footer=${profile.footerComponentPath || 'none'} ` +
      `routingFile=${profile.routingFile || 'none'} pages=${profile.existingPages.length} errors=${errors.length}`
  );
  return profile;
}
