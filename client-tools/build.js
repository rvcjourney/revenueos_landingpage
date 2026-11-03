// Bundles preview-src.js (which imports the REAL vps-deploy-service/
// stampPartials.js) into one flat, zero-npm-dependency file —
// shipped/preview.js. esbuild is a devDependency of THIS repo only
// (client-tools/package.json); nothing it pulls in ends up in the
// output, which is plain ESM using only Node built-ins. Run via
// `npm run build:lpb-preview` from the repo root, or `npm run build`
// from inside client-tools/.
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

await esbuild.build({
  entryPoints: [path.join(here, 'preview-src.js')],
  outfile: path.join(here, 'shipped', 'preview.js'),
  bundle: true,
  platform: 'node',
  // CommonJS, not ESM — confirmed against the real target repos (9 of 10
  // have no root package.json at all; the one that does has no "type"
  // field) that Node defaults a bare .js file to CommonJS in every one of
  // them. CJS runs correctly via plain `node .lpb/preview.js` with ZERO
  // extra files needed, matching the task's exact 2-file list
  // (.lpb/preview.js + README-PREVIEW.md) — no .lpb/package.json required
  // to force module type, which ESM output would have needed.
  format: 'cjs',
  target: 'node18',
  // Readable, not minified — this file lives in a developer-facing repo;
  // whoever opens .lpb/preview.js should be able to read what it does.
  minify: false,
});

console.log('Built client-tools/shipped/preview.js');
