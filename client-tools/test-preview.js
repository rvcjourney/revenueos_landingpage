// End-to-end check: the bundled shipped/preview.js, run as a real child
// process making real HTTP requests, must produce byte-identical output
// to what stampPartials() (the real deploy-service function) writes to
// disk for the same fixture pages. Run with `node test-preview.js` (build
// first: `npm run build`, or this will test a stale shipped/preview.js).
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stampPartials } from '../vps-deploy-service/stampPartials.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function assert(cond, label) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}`);
  if (!cond) process.exitCode = 1;
}

const PARTIALS = {
  'head.html': '<meta name="ga" content="injected">',
  'header.html': '<nav>REAL NAV</nav>',
  'footer.html': '<footer>REAL FOOTER</footer>',
};

// (a) a page that already carries the lpb markers — the normal re-stamp case.
const MARKED_PAGE = `<!DOCTYPE html>
<html>
<head>
<!-- lpb-head:start — edit partials/head.html, not this block -->
STALE
<!-- lpb-head:end -->
</head>
<body>
<!-- lpb-header:start — edit partials/header.html, not this block -->
STALE
<!-- lpb-header:end -->
<main>marked page content</main>
<!-- lpb-footer:start — edit partials/footer.html, not this block -->
STALE
<!-- lpb-footer:end -->
</body>
</html>`;

// (b) a markerless page pushed by an outside tool (e.g. PSEO) — no lpb
// markers at all, has its own <nav>/<footer> to be replaced.
const PSEO_PAGE = `<!DOCTYPE html>
<html>
<head><title>PSEO page</title></head>
<body>
<nav>pseo's own nav</nav>
<main>pseo page content</main>
<footer>pseo's own footer</footer>
</body>
</html>`;

// (c) a markerless page with <meta charset>/<base> — tests the head
// insertion anchor fix.
const CHARSET_BASE_PAGE = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<base href="/">
<title>Charset/base page</title>
</head>
<body>
<main>charset/base page content</main>
</body>
</html>`;

async function writeFixtures(dir) {
  await fs.mkdir(path.join(dir, 'partials'), { recursive: true });
  for (const [name, content] of Object.entries(PARTIALS)) {
    await fs.writeFile(path.join(dir, 'partials', name), content, 'utf8');
  }
  await fs.writeFile(path.join(dir, 'marked.html'), MARKED_PAGE, 'utf8');
  await fs.writeFile(path.join(dir, 'pseo-page.html'), PSEO_PAGE, 'utf8');
  await fs.writeFile(path.join(dir, 'charset-base.html'), CHARSET_BASE_PAGE, 'utf8');
}

async function waitForPort(child) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString();
      const m = buf.match(/http:\/\/localhost:(\d+)/);
      if (m) {
        child.stdout.off('data', onData);
        resolve(Number(m[1]));
      }
    };
    child.stdout.on('data', onData);
    child.on('error', reject);
    setTimeout(() => reject(new Error('timed out waiting for preview server to start')), 10000);
  });
}

async function main() {
  const deployDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lpb-preview-deploy-'));
  const previewDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lpb-preview-live-'));
  await writeFixtures(deployDir);
  await writeFixtures(previewDir);

  // Real deploy-side output: run the actual stampPartials() against a
  // copy of the fixtures, then read what it wrote to disk.
  await stampPartials(deployDir, () => {});
  const deployOutput = {};
  for (const name of ['marked.html', 'pseo-page.html', 'charset-base.html']) {
    deployOutput[name] = await fs.readFile(path.join(deployDir, name), 'utf8');
  }

  // Real preview-side output: copy the ACTUAL bundled shipped/preview.js
  // to .lpb/preview.js under previewDir — the exact shape it's deployed
  // in (a real site repo, with no ambient package.json "type" field
  // anywhere near it) — rather than running it in place under
  // client-tools/, whose OWN package.json declares "type":"module" and
  // would misrepresent how Node resolves this CJS-bundled file in the
  // real target repos (none of which have that). Then spawn that copy
  // and fetch each page over real HTTP.
  await fs.mkdir(path.join(previewDir, '.lpb'), { recursive: true });
  await fs.copyFile(path.join(here, 'shipped', 'preview.js'), path.join(previewDir, '.lpb', 'preview.js'));
  const child = spawn(process.execPath, [path.join(previewDir, '.lpb', 'preview.js')], {
    cwd: previewDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[preview stderr] ${d}`));

  try {
    const port = await waitForPort(child);
    for (const name of ['marked.html', 'pseo-page.html', 'charset-base.html']) {
      const res = await fetch(`http://localhost:${port}/${name}`);
      const body = await res.text();
      assert(body === deployOutput[name], `${name}: preview output is byte-identical to stampPartials' own output`);
    }

    // Preview must NEVER write to disk — the fixture files in previewDir
    // must be byte-identical to what writeFixtures() originally wrote.
    const pseoSource = await fs.readFile(path.join(previewDir, 'pseo-page.html'), 'utf8');
    assert(pseoSource === PSEO_PAGE, 'preview never writes to disk — source file on disk is untouched');
  } finally {
    child.kill();
    await fs.rm(deployDir, { recursive: true, force: true });
    await fs.rm(previewDir, { recursive: true, force: true });
  }

  console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
