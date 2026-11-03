// One-off check for stampPartials.js's applyHead() insertion point —
// run with `node test-stampPartials.js`. Pure function, no filesystem I/O,
// so this calls it directly rather than round-tripping through a temp
// directory.
import { applyHead } from './stampPartials.js';

function assert(cond, label) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}`);
  if (!cond) process.exitCode = 1;
}

const HEAD_CONTENT = '<meta name="ga" content="injected">';

// (a) base + charset both present — block must land after whichever ends
// LAST in the markup (here, <base>, since it comes after <meta charset>).
{
  const page = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    '<base href="/">',
    '<title>Test</title>',
    '</head>',
    '<body><p>hi</p></body>',
    '</html>',
  ].join('\n');
  const { html } = applyHead(page, HEAD_CONTENT);
  const expectedAnchor = '<base href="/">';
  const anchorIdx = html.indexOf(expectedAnchor) + expectedAnchor.length;
  const afterAnchor = html.slice(anchorIdx).trimStart();
  assert(afterAnchor.startsWith('<!-- lpb-head:start'), 'base+charset: block lands right after <base>, not after <meta charset>');
  assert(html.indexOf('<!-- lpb-head:start') > html.indexOf('<base href="/">'), 'base+charset: block comes after <base> in document order');
  assert(html.indexOf('<title>Test</title>') > html.indexOf('lpb-head:end'), 'base+charset: <title> still comes after the inserted block');
}

// (b) charset only — block lands right after <meta charset>.
{
  const page = ['<html>', '<head>', '<meta charset="utf-8">', '<title>Test</title>', '</head>', '<body></body>', '</html>'].join('\n');
  const { html } = applyHead(page, HEAD_CONTENT);
  const anchor = '<meta charset="utf-8">';
  const anchorEnd = html.indexOf(anchor) + anchor.length;
  const afterAnchor = html.slice(anchorEnd).trimStart();
  assert(afterAnchor.startsWith('<!-- lpb-head:start'), 'charset only: block lands right after <meta charset>');
  assert(html.indexOf('<title>Test</title>') > html.indexOf('lpb-head:end'), 'charset only: <title> still comes after the inserted block');
}

// (c) neither — falls back to the original, unconditional behavior: right
// after <head ...> itself. Byte-identical to what the pre-fix code
// produced for this case.
{
  const page = ['<html>', '<head>', '<title>Test</title>', '</head>', '<body></body>', '</html>'].join('\n');
  const { html } = applyHead(page, HEAD_CONTENT);
  const expected = page.replace(/<head[^>]*>/i, (m) => `${m}\n<!-- lpb-head:start — edit partials/head.html, not this block — repo copy is not updated; live site is -->\n${HEAD_CONTENT}\n<!-- lpb-head:end -->\n`);
  assert(html === expected, 'neither charset nor base: byte-identical to the original <head>-anchored insertion');
}

// (d) already-marked page — re-stamping with the SAME content it already
// has must be a byte-identical no-op; the charset/base logic must never
// run for this branch (it returns before ever reaching it).
{
  const existingBlock = '<!-- lpb-head:start — edit partials/head.html, not this block — repo copy is not updated; live site is -->\n' + HEAD_CONTENT + '\n<!-- lpb-head:end -->';
  const page = ['<html>', '<head>', '<meta charset="utf-8">', '<base href="/">', existingBlock, '<title>Test</title>', '</head>', '<body></body>', '</html>'].join('\n');
  const { html, action } = applyHead(page, HEAD_CONTENT);
  assert(html === page, 'already-marked page: re-stamping with identical content is byte-identical');
  assert(action === 'head: stamped', 'already-marked page: takes the "stamped" path, not the auto-insert/charset-base path');
}

console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
