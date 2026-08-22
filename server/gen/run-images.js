// CLI entry for image generation — turns a run's manifest.json (produced by
// run-design.js) into real image files written directly into
// runs/<name>/site/public/images/, exactly where the already-generated page
// components' <img src="/images/<filename>"> tags expect them. Same
// isolation rules as the rest of server/gen.
//
// Usage:
//   node run-images.js --run=<name>
//
// Order-independent with respect to run-assemble.js — this only needs
// manifest.json (from run-design.js) and creates site/public/images/ itself
// if it doesn't exist yet, so it can run before OR after assembleSite().

import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import config from './config.js';
import { generateImages, verifyImages } from './imageAgent.js';

function parseFlag(args, name) {
  const flag = args.find((a) => a.startsWith(`--${name}=`));
  return flag ? flag.slice(name.length + 3) : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const runName = parseFlag(args, 'run') || 'default';
  const runDir = config.runDir(runName);
  console.log(`[run: ${runName}]`);

  const manifestPath = path.join(runDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    console.error(`FAILED — missing runs/${runName}/manifest.json. Run node run-design.js --run=${runName} first.`);
    process.exit(1);
  }

  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (!Array.isArray(manifest) || !manifest.length) {
    console.log('manifest.json is empty — nothing to generate.');
    return;
  }

  const outDir = path.join(runDir, 'site', 'public', 'images');
  await fs.mkdir(outDir, { recursive: true });

  console.log(`Generating ${manifest.length} image(s) into runs/${runName}/site/public/images ...`);
  const results = await generateImages(manifest, outDir, config);

  // A separate file from manifest.json on purpose — manifest.json stays
  // "what the design step asked for" (prompts/dimensions/etc.), this file
  // is "what actually happened" (status/error per entry). Mirrors the live
  // pipeline's own image_manifest vs. generated_images column split
  // (server/lib/imagePipeline.js / CLAUDE.md §9).
  await fs.writeFile(path.join(runDir, 'image-results.json'), JSON.stringify(results, null, 2) + '\n');

  const generated = results.filter((r) => r.status === 'generated');
  const failed = results.filter((r) => r.status !== 'generated');

  console.log('\n=== SUMMARY ===');
  console.log(`Run: ${runName}`);
  console.log(`Generated: ${generated.length}/${results.length}`);
  if (failed.length) {
    console.log(`Failed: ${failed.length}`);
    for (const r of failed) {
      console.log(`  - ${r.id} (${r.filename}): ${r.error}`);
    }
  }
  console.log(`\nWrote image files to runs/${runName}/site/public/images/ and runs/${runName}/image-results.json`);

  // Cross-checks manifest.json / disk / actual JSX <img> references against
  // each other — catches a 404 (a page referencing a filename that never
  // made it to disk) or a wasted generation (a file nothing references)
  // here, in the terminal, before the site is ever served. Runs
  // regardless of whether run-assemble.js has been run yet for this run —
  // see verifyImages()'s own siteDir scan for why that's safe.
  const siteDir = path.join(runDir, 'site');
  const verification = await verifyImages({ manifest, outDir, siteDir });
  await fs.writeFile(path.join(runDir, 'image-verify.json'), JSON.stringify(verification, null, 2) + '\n');

  console.log('\n=== IMAGE VERIFY ===');
  console.log(`Manifest entries: ${verification.totalManifestEntries}, present on disk: ${verification.presentOnDisk}`);

  if (verification.missingOnDisk.length) {
    console.log(`Missing on disk (${verification.missingOnDisk.length}):`);
    for (const f of verification.missingOnDisk) console.log(`  - ${f}`);
  }

  if (verification.referencedButMissing.length) {
    console.log(`\nMISMATCH — referenced in JSX but NOT on disk (${verification.referencedButMissing.length}) — these WILL 404:`);
    for (const { filename, referencedBy } of verification.referencedButMissing) {
      console.log(`  - ${filename}`);
      for (const file of referencedBy) console.log(`      referenced in ${path.relative(runDir, file)}`);
    }
  } else {
    console.log('No referenced-but-missing images — every <img>/MotionImage src on disk.');
  }

  if (verification.generatedButUnreferenced.length) {
    console.log(`\nMISMATCH — generated but never referenced by any page (${verification.generatedButUnreferenced.length}):`);
    for (const f of verification.generatedButUnreferenced) console.log(`  - ${f}`);
  } else {
    console.log('No generated-but-unreferenced images.');
  }

  console.log(`\nWrote runs/${runName}/image-verify.json`);
  if (!verification.ok) {
    console.log('\n⚠ At least one image reference will 404 once served — see MISMATCH list above.');
  }
}

main().catch((err) => {
  console.error('FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
