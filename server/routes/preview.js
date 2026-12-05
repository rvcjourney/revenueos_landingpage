import path from 'node:path';
import fs from 'node:fs/promises';
import { supabase } from '../lib/supabase.js';
import { createRouter } from '../lib/asyncHandler.js';
import { issuePreviewToken, verifyPreviewToken } from '../lib/previewTokens.js';
import genConfig from '../gen/config.js';

// HTML-gen only (server/lib/stages.js's preview_ready stage) — lets the
// owning user preview a generated site BEFORE it's pushed/deployed, served
// straight off disk from server/gen/runs/<projectId>/html-site/ (the same
// deterministic path every other caller in this pipeline already derives
// from projectId alone — see genConfig.runDir()).
//
// Two very different auth models in this one file, on purpose:
//
// 1. Below: GET /api/preview-token/:projectId, mounted normally (behind the
//    app-wide requireAuth gate, server/index.js) — a plain fetch() call
//    from the React app, so the existing Bearer-header convention works
//    fine here. Verifies the caller owns the project, then issues a
//    short-lived opaque token (previewTokens.js).
//
// 2. servePreviewFile, exported below and registered directly on `app` in
//    server/index.js BEFORE the requireAuth gate — this URL is loaded by
//    the BROWSER directly: the iframe's own src navigation, plus every
//    relative sub-resource request the previewed page itself makes
//    (<img src>, the inline <style> block's background-image url(), a
//    favicon link, ...). None of those can attach a custom Authorization
//    header — a Bearer-header approach is simply not possible for them.
//    Auth instead rides entirely in the URL PATH itself, via the same
//    opaque token from (1), verified fresh on EVERY request under this
//    path — not just the top-level document load, every sub-resource too.

const router = createRouter();

router.get('/:projectId', async (req, res) => {
  const { data: project, error } = await supabase
    .from('landingpage_projects')
    .select('id')
    .eq('id', req.params.projectId)
    .eq('user_id', req.user.id)
    .single();
  if (error || !project) {
    return res.status(404).json({ error: 'project not found' });
  }
  const { token, expiresAt } = issuePreviewToken(project.id, req.user.id);
  // Whether this server actually has the site's files — false when the
  // project was built on another machine, or a rebuild is mid-way. Lets
  // the UI explain that instead of showing a bare 404 in the iframe.
  let available = true;
  try {
    await fs.access(path.join(genConfig.runDir(project.id), 'html-site', 'index.html'));
  } catch {
    available = false;
  }
  res.json({ token, expiresAt, available });
});

export default router;

// '' or a trailing slash -> index.html; an extensionless request (a page
// slug, e.g. "services") -> "<slug>.html", matching slugToHtmlFileName()'s
// flat naming in server/gen/generateSite.js (never a nested
// services/index.html). Anything that already has an extension (an asset
// path like assets/hero.jpg) passes through unchanged.
function resolveRelPath(rawSubPath) {
  let rel = rawSubPath || '';
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  else if (!path.extname(rel)) rel += '.html';
  return rel;
}

export async function servePreviewFile(req, res) {
  const { projectId, token } = req.params;
  const check = verifyPreviewToken(projectId, token);
  if (!check.ok) return res.status(404).end();

  const siteDir = path.join(genConfig.runDir(projectId), 'html-site');
  const rel = resolveRelPath(req.params[0]);

  // Traversal guard, verified against the FINAL resolved absolute path —
  // never trusted from the request string alone. path.resolve() normalizes
  // any '..'/'.' segments first; this then checks the result never left
  // siteDir. The standard, safe pattern for exactly this problem.
  const resolvedBase = path.resolve(siteDir) + path.sep;
  const resolvedTarget = path.resolve(siteDir, rel);
  if (!resolvedTarget.startsWith(resolvedBase)) {
    return res.status(404).end();
  }

  if (path.extname(resolvedTarget).toLowerCase() === '.html') {
    let html;
    try {
      html = await fs.readFile(resolvedTarget, 'utf8');
    } catch {
      return res.status(404).end();
    }
    // Every generated page's relative references — assets/foo.jpg, and the
    // inline <style> block's own url(...) references, which the HTML spec
    // resolves against the document's base URL exactly like any other
    // relative reference since these pages embed all CSS inline rather
    // than in an external file — need to resolve under this SAME
    // authenticated, token-scoped path. A plain relative URL never
    // inherits a query-string token, so the token has to live in the PATH,
    // and injecting one <base> tag makes every relative reference in the
    // document resolve correctly in one shot rather than rewriting each
    // src/href/url() individually. Every page in html-site/ is flat (never
    // nested — see resolveRelPath() above), so this same fixed,
    // always-a-directory base is correct for every page uniformly,
    // regardless of which one is currently being served.
    const base = `/api/preview/${encodeURIComponent(projectId)}/${encodeURIComponent(token)}/`;
    // <base> alone only affects RELATIVE url resolution — a clean,
    // root-absolute nav href (e.g. href="/services", written by
    // htmlAgent.js's own nav spec for the real deployed site's Caddy
    // try_files config) ignores <base> entirely and resolves against the
    // app's own origin, escaping the preview iframe. This click
    // interceptor catches exactly that case and redirects it back under
    // the preview's own base before the browser navigates — external
    // links, mailto:/tel:, in-page #anchors, and target="_blank" all pass
    // through untouched.
    const baseWithSlash = base.endsWith('/') ? base : base + '/';
    const shim = `<base href="${baseWithSlash}">\n<script>(function(){var B=${JSON.stringify(baseWithSlash)};document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a');if(!a)return;var h=a.getAttribute('href');if(!h)return;if(a.target==='_blank')return;if(/^(https?:)?\\/\\//.test(h)||/^(mailto:|tel:|#)/.test(h))return;if(h.charAt(0)==='/'){e.preventDefault();window.location.href=B+h.replace(/^\\/+/,'');}},true);})();</script>`;
    const withBase = html.includes('<head>') ? html.replace('<head>', `<head>\n${shim}`) : html;
    res.type('html').send(withBase);
    return;
  }

  // Everything else (images, fonts, any other asset) — delegates to
  // Express's own res.sendFile() with `root` set, which independently
  // re-verifies the resolved path never escapes `root` (a second,
  // library-maintained layer on top of the same check above) and resolves
  // the correct Content-Type from the file extension itself rather than a
  // hand-maintained mime map.
  res.sendFile(rel, { root: siteDir }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
}
