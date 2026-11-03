// One-off check for gen/htmlAgent.js's lpb-head/header/footer marker
// detection — run with `node test-chrome-markers.js`. Covers the real
// production bug: CHROME_MARKER's comment wording changed once already,
// and exact-text matching no longer recognized a page's existing
// (now-stale-worded) marker, so a studio-side edit/theme/logo-replace
// re-stamp inserted a SECOND block alongside the unrecognized first one —
// duplicate header/footer live. Detection must now be tolerant of ANY
// trailing wording and collapse an already-duplicated page back to one
// block per type.
import './env.js'; // loads server/.env (read-only) so lib/supabase.js's client construction doesn't throw on import
import { hasChromeMarkers, stripInjectedChrome, injectSharedChrome, injectAnalyticsSnippet } from './gen/htmlAgent.js';

function assert(cond, label) {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${label}`);
  if (!cond) process.exitCode = 1;
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

const OLD_WORDING = {
  head: { start: '<!-- lpb-head:start — edit partials/head.html, not this block -->', end: '<!-- lpb-head:end -->' },
  header: { start: '<!-- lpb-header:start — edit partials/header.html, not this block -->', end: '<!-- lpb-header:end -->' },
  footer: { start: '<!-- lpb-footer:start — edit partials/footer.html, not this block -->', end: '<!-- lpb-footer:end -->' },
};
// The exact wording that caused the real bug — different trailing text
// than OLD_WORDING above. Detection must be tolerant of this too.
const OTHER_WORDING = {
  head: { start: '<!-- lpb-head:start — edit partials/head.html, not this block — repo copy is not updated; live site is -->', end: '<!-- lpb-head:end -->' },
  header: { start: '<!-- lpb-header:start — edit partials/header.html, not this block — repo copy is not updated; live site is -->', end: '<!-- lpb-header:end -->' },
  footer: { start: '<!-- lpb-footer:start — edit partials/footer.html, not this block — repo copy is not updated; live site is -->', end: '<!-- lpb-footer:end -->' },
};

function block(wording, type, content) {
  return `${wording[type].start}\n${content}\n${wording[type].end}`;
}

// (a) old-wording markers — recognized.
{
  const page = `<html><head></head><body>${block(OLD_WORDING, 'header', 'H')}<main></main>${block(OLD_WORDING, 'footer', 'F')}</body></html>`;
  assert(hasChromeMarkers(page), 'old-wording header+footer: hasChromeMarkers() recognizes them');
}

// (b) new/other-wording markers — same recognition, opposite wording.
{
  const page = `<html><head></head><body>${block(OTHER_WORDING, 'header', 'H')}<main></main>${block(OTHER_WORDING, 'footer', 'F')}</body></html>`;
  assert(hasChromeMarkers(page), 'other-wording header+footer: hasChromeMarkers() recognizes them');
}

// No markers at all — correctly false.
{
  const page = '<html><head></head><body><nav>plain</nav><main></main></body></html>';
  assert(!hasChromeMarkers(page), 'no markers: hasChromeMarkers() correctly false');
}

// (c) a page that ALREADY has duplicate header/footer blocks from this
// bug (one old-worded, one other-worded, sequential — the real shape the
// bug produced) — stripInjectedChrome() must remove EVERY occurrence of
// each type, not just the first.
{
  const page = `<html><head></head><body>${block(OLD_WORDING, 'header', 'H1')}\n${block(OTHER_WORDING, 'header', 'H2')}<main>content</main>${block(OLD_WORDING, 'footer', 'F1')}\n${block(OTHER_WORDING, 'footer', 'F2')}</body></html>`;
  const stripped = stripInjectedChrome(page);
  assert(!stripped.includes('lpb-header:start') && !stripped.includes('lpb-footer:start'), 'duplicate header+footer blocks: stripInjectedChrome() removes every occurrence of both');
  assert(stripped.includes('<main>content</main>'), 'duplicate header+footer blocks: the page\'s own <main> content is untouched');
}

// Same case end-to-end through injectSharedChrome() — the real call site
// every edit/theme/logo-replace path uses. Output must have exactly ONE
// header block and ONE footer block, carrying the NEW chrome, with every
// stale copy gone.
{
  const page = `<html><head></head><body>${block(OLD_WORDING, 'header', 'H1')}\n${block(OTHER_WORDING, 'header', 'H2')}<main>content</main>${block(OLD_WORDING, 'footer', 'F1')}\n${block(OTHER_WORDING, 'footer', 'F2')}</body></html>`;
  const chrome = { navFragment: '<nav data-lpb-logo>FRESH_NAV</nav>', footerFragment: '<footer data-lpb-logo>FRESH_FOOTER</footer>' };
  const html = injectSharedChrome(page, chrome);
  assert(countOccurrences(html, 'lpb-header:start') === 1, 'injectSharedChrome: exactly one header block in the result');
  assert(countOccurrences(html, 'lpb-footer:start') === 1, 'injectSharedChrome: exactly one footer block in the result');
  assert(html.includes('FRESH_NAV') && html.includes('FRESH_FOOTER'), 'injectSharedChrome: fresh chrome content present');
  assert(!html.includes('H1') && !html.includes('H2') && !html.includes('F1') && !html.includes('F2'), 'injectSharedChrome: every stale copy is gone');
  assert(html.includes('<main>content</main>'), "injectSharedChrome: the page's own <main> content is untouched");
}

// Same shape for the head marker, end-to-end through
// injectAnalyticsSnippet() (the other real call site).
{
  const page = `<html><head>${block(OLD_WORDING, 'head', 'OLD_GA')}\n${block(OTHER_WORDING, 'head', 'OTHER_GA')}</head><body></body></html>`;
  const html = injectAnalyticsSnippet(page, 'G-ABC123');
  assert(countOccurrences(html, 'lpb-head:start') === 1, 'injectAnalyticsSnippet: exactly one head block in the result');
  assert(html.includes('G-ABC123'), 'injectAnalyticsSnippet: fresh GA id present');
  assert(!html.includes('OLD_GA') && !html.includes('OTHER_GA'), 'injectAnalyticsSnippet: every stale copy is gone');
}

console.log(process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.');
