// One-off check for stampPartials.js — run with `node test-stampPartials.js`.
// Pure functions, no filesystem I/O, so these are called directly rather
// than round-tripping through a temp directory.
import { applyHead, applyHeaderOrFooter } from './stampPartials.js';

function assert(cond, label) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}`);
  if (!cond) process.exitCode = 1;
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

const HEAD_CONTENT = '<meta name="ga" content="injected">';

// ---- head: insertion anchor (<meta charset>/<base>) for pages with NO
// marker at all — unrelated to the marker-wording bug below, kept from
// before that fix. ----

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
// after <head ...> itself.
{
  const page = ['<html>', '<head>', '<title>Test</title>', '</head>', '<body></body>', '</html>'].join('\n');
  const { html } = applyHead(page, HEAD_CONTENT);
  const expected = page.replace(/<head[^>]*>/i, (m) => `${m}\n<!-- lpb-head:start — edit partials/head.html, not this block -->\n${HEAD_CONTENT}\n<!-- lpb-head:end -->\n`);
  assert(html === expected, 'neither charset nor base: byte-identical to the original <head>-anchored insertion');
}

// ---- marker-wording tolerance (the production bug: CHROME_MARKER's
// comment wording changed once already, and the OLD matching regex was
// built from the exact current string, so a page with the now-stale
// wording was no longer recognized as "already marked" — a broken
// deploy/edit then inserted a SECOND, unrecognized-as-related block
// alongside the first, producing a duplicate live header/footer. The fix:
// match by the lpb-<type>:start/:end TAG alone, tolerant of any trailing
// text — so no future wording change can ever break detection again. ----

const OLD_WORDING = {
  head: { start: '<!-- lpb-head:start — edit partials/head.html, not this block -->', end: '<!-- lpb-head:end -->' },
  header: { start: '<!-- lpb-header:start — edit partials/header.html, not this block -->', end: '<!-- lpb-header:end -->' },
  footer: { start: '<!-- lpb-footer:start — edit partials/footer.html, not this block -->', end: '<!-- lpb-footer:end -->' },
};
// Simulates the exact wording that caused the real bug (a different
// trailing comment than OLD_WORDING above) — detection must be tolerant
// of this too, regardless of which wording is "current" at any moment.
const OTHER_WORDING = {
  head: { start: '<!-- lpb-head:start — edit partials/head.html, not this block — repo copy is not updated; live site is -->', end: '<!-- lpb-head:end -->' },
  header: { start: '<!-- lpb-header:start — edit partials/header.html, not this block — repo copy is not updated; live site is -->', end: '<!-- lpb-header:end -->' },
  footer: { start: '<!-- lpb-footer:start — edit partials/footer.html, not this block — repo copy is not updated; live site is -->', end: '<!-- lpb-footer:end -->' },
};

function block(wording, type, content) {
  return `${wording[type].start}\n${content}\n${wording[type].end}`;
}

// (d) old-wording head marker — must be recognized and re-stamped in
// place, not duplicated.
{
  const page = `<html><head>${block(OLD_WORDING, 'head', 'STALE')}</head><body></body></html>`;
  const { html, action } = applyHead(page, 'FRESH');
  assert(action === 'head: stamped', 'old-wording head marker: recognized as already-marked');
  assert(countOccurrences(html, 'lpb-head:start') === 1, 'old-wording head marker: exactly one block after re-stamp');
  assert(html.includes('FRESH') && !html.includes('STALE'), 'old-wording head marker: content actually replaced');
}

// (e) new/other-wording head marker — same tolerance, opposite direction.
{
  const page = `<html><head>${block(OTHER_WORDING, 'head', 'STALE')}</head><body></body></html>`;
  const { html, action } = applyHead(page, 'FRESH');
  assert(action === 'head: stamped', 'other-wording head marker: recognized as already-marked');
  assert(countOccurrences(html, 'lpb-head:start') === 1, 'other-wording head marker: exactly one block after re-stamp');
  assert(html.includes('FRESH') && !html.includes('STALE'), 'other-wording head marker: content actually replaced');
}

// (f) a page that ALREADY has duplicate head blocks from this exact bug
// (one old-worded, one other-worded, sequential — the real shape the
// production bug produced) — output must collapse to exactly ONE block.
{
  const page = `<html><head>${block(OLD_WORDING, 'head', 'ONE')}\n${block(OTHER_WORDING, 'head', 'TWO')}</head><body></body></html>`;
  const { html, action } = applyHead(page, 'FRESH');
  assert(action === 'head: stamped', 'duplicate head blocks: recognized as already-marked');
  assert(countOccurrences(html, 'lpb-head:start') === 1, 'duplicate head blocks: collapsed to exactly one block');
  assert(html.includes('FRESH') && !html.includes('ONE') && !html.includes('TWO'), 'duplicate head blocks: both stale copies gone, fresh content present');
}

// Same three cases for header and footer via applyHeaderOrFooter —
// marker detection must behave identically regardless of type.
for (const type of ['header', 'footer']) {
  const opts = { marker: OLD_WORDING[type], type, tagNames: [type === 'header' ? 'nav' : 'footer'], position: type };

  {
    const page = `<html><body>${block(OLD_WORDING, type, 'STALE')}</body></html>`;
    const { html, action } = applyHeaderOrFooter(page, 'FRESH', opts);
    assert(action === `${type}: stamped`, `old-wording ${type} marker: recognized as already-marked`);
    assert(countOccurrences(html, `lpb-${type}:start`) === 1, `old-wording ${type} marker: exactly one block after re-stamp`);
    assert(html.includes('FRESH') && !html.includes('STALE'), `old-wording ${type} marker: content actually replaced`);
  }

  {
    const page = `<html><body>${block(OTHER_WORDING, type, 'STALE')}</body></html>`;
    const { html, action } = applyHeaderOrFooter(page, 'FRESH', opts);
    assert(action === `${type}: stamped`, `other-wording ${type} marker: recognized as already-marked`);
    assert(countOccurrences(html, `lpb-${type}:start`) === 1, `other-wording ${type} marker: exactly one block after re-stamp`);
    assert(html.includes('FRESH') && !html.includes('STALE'), `other-wording ${type} marker: content actually replaced`);
  }

  {
    const page = `<html><body>${block(OLD_WORDING, type, 'ONE')}\n${block(OTHER_WORDING, type, 'TWO')}</body></html>`;
    const { html, action } = applyHeaderOrFooter(page, 'FRESH', opts);
    assert(action === `${type}: stamped`, `duplicate ${type} blocks: recognized as already-marked`);
    assert(countOccurrences(html, `lpb-${type}:start`) === 1, `duplicate ${type} blocks: collapsed to exactly one block`);
    assert(html.includes('FRESH') && !html.includes('ONE') && !html.includes('TWO'), `duplicate ${type} blocks: both stale copies gone, fresh content present`);
  }
}

// (g) already-marked page (current wording, unchanged content) —
// re-stamping with the SAME content it already has must be a
// byte-identical no-op.
{
  const existingBlock = block(OLD_WORDING, 'head', HEAD_CONTENT);
  const page = ['<html>', '<head>', '<meta charset="utf-8">', '<base href="/">', existingBlock, '<title>Test</title>', '</head>', '<body></body>', '</html>'].join('\n');
  const { html, action } = applyHead(page, HEAD_CONTENT);
  assert(html === page, 'already-marked page (current wording): re-stamping with identical content is byte-identical');
  assert(action === 'head: stamped', 'already-marked page: takes the "stamped" path, not the auto-insert/charset-base path');
}

console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
