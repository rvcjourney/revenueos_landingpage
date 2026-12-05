import { supabase } from '../lib/supabase.js';
import { readSiteProfile } from './readSite.js';
import { researchCompetitors } from './competitorResearch.js';
import { planPage } from './pagePlanner.js';
import { writePageContent } from './contentWriter.js';
import { renderPageTsx } from './renderPage.js';
import { publishPage } from './publishPage.js';

// Factored out of pseoRoutes.js once a THIRD caller needed it (the scheduler,
// server/pseo/scheduler.js) alongside POST /publish and POST /publish-batch —
// per CLAUDE.md §10's "own file only if shared across multiple files" rule.
// Everything below is unchanged from its original pseoRoutes.js form, just
// relocated.

// Loads company_data the same way every route that needs it already did
// (pulled from the project's most recent generation). Exported once the page
// editor's POST /regenerate-section (pseoRoutes.js) needed it too, alongside
// getContentForEntry() below — same §10 "export once shared" rule.
export async function loadCompanyData(projectId) {
  const { data: latestGeneration } = await supabase
    .from('landingpage_generations')
    .select('company_data')
    .eq('project_id', projectId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return latestGeneration?.company_data || null;
}

// The core of an earlier task: steps 3 (planPage) and 4 (writePageContent)
// are the expensive ones (Claude calls, plus step 2's SerpAPI call) —
// previously every render/publish re-ran them from scratch, even when only
// iterating on template styling with content that hadn't changed at all. If
// the entry already has saved generated_content (landingpage_pseo_entries.
// generated_content/page_blueprint — CLAUDE.md §14) and the caller didn't
// explicitly ask to regenerate, this reuses it: zero Claude calls, zero
// SerpAPI calls. Otherwise it runs the full steps 1→4 chain and PERSISTS the
// result onto the entry row so the NEXT render/publish can reuse it.
// siteProfile (step 1) is always read fresh either way — it's cheap (no
// Claude/SerpAPI) and renderPageTsx/publishPage both need an up-to-date
// blogStructure/theme-token snapshot regardless of whether the written
// content itself is being reused. `logTag` lets each caller's log lines read
// naturally under its own existing tag rather than a generic new one.
export async function getContentForEntry({ project, entry, regenerate, logTag, usageContext = {} }) {
  const siteProfile = await readSiteProfile(project);

  if (!regenerate && entry.generated_content) {
    console.log(`${logTag} using saved content (no Claude calls) — entryId=${entry.id}`);
    return { siteProfile, blueprint: entry.page_blueprint, content: entry.generated_content, usedSavedContent: true };
  }

  console.log(
    `${logTag} regenerating — entryId=${entry.id} regenerate=${Boolean(regenerate)} hadSavedContent=${Boolean(entry.generated_content)}`
  );
  const companyData = await loadCompanyData(project.id);
  const competitorInsights = await researchCompetitors(entry.keyword);
  const blueprint = await planPage({ entry, companyData, siteProfile, competitorInsights, usageContext });
  const content = await writePageContent({ blueprint, companyData, siteProfile, usageContext });

  const { error: saveError } = await supabase
    .from('landingpage_pseo_entries')
    .update({ page_blueprint: blueprint, generated_content: content })
    .eq('id', entry.id);
  if (saveError) {
    // The content was generated successfully — a Supabase write failure here
    // is a bookkeeping problem (the next render/publish will just regenerate
    // again), not a reason to fail this request, so it's logged, not thrown.
    console.error(`${logTag} Supabase save of generated_content/page_blueprint failed:`, saveError);
  } else {
    console.log(`${logTag} saved generated_content/page_blueprint — entryId=${entry.id}`);
  }

  return { siteProfile, blueprint, content, usedSavedContent: false };
}

// Core "keyword -> live page" pipeline for ONE entry — shared by POST
// /publish, POST /publish-batch, and the scheduler's runScheduledPublishes()
// (server/pseo/scheduler.js) so none of the three can drift out of sync.
// Throws on failure (publishPage()'s own step-tagged errors, or
// getContentForEntry()'s underlying planPage() throw) — callers decide how
// to handle that: POST /publish surfaces it as a 502, POST /publish-batch's
// and the scheduler's loops both catch it per-entry and continue.
export async function publishEntry({ project, entry, regenerate, logTag, usageContext = {} }) {
  const { siteProfile, blueprint, content, usedSavedContent } = await getContentForEntry({
    project,
    entry,
    regenerate: Boolean(regenerate),
    logTag,
    usageContext,
  });
  const rendered = renderPageTsx({
    content,
    blueprint,
    siteProfile,
    entry,
    slug: entry.keyword,
    companyName: project.company_name,
  });
  const publishResult = await publishPage({ project, rendered, entry, siteProfile, content });
  return { ...publishResult, usedSavedContent };
}
