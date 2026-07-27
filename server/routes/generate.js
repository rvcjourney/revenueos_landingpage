import { Router } from 'express';
import multer from 'multer';
import Anthropic from '@anthropic-ai/sdk';
import * as cheerio from 'cheerio';
import { supabase } from '../lib/supabase.js';
import { callBridgeTool, findReplId } from '../lib/mcpBridge.js';
import { makeProjectId } from '../lib/slug.js';
import { setStage } from '../lib/stages.js';
import { startBuildPoll } from '../lib/buildPoller.js';
import { fill, CREATE_PROMPT, MEDIA_PROMPT } from '../prompts/masterPrompt.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

async function callClaude(prompt) {
  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 8192,
    messages: [{ role: 'user', content: prompt }],
  });
  const textBlock = response.content.find((b) => b.type === 'text');
  return textBlock ? textBlock.text : '';
}

async function scrapeWebsite(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const $ = cheerio.load(html);
    $('script, style, nav, noscript, svg, iframe').remove();
    const title = $('title').first().text().trim();
    const description = $('meta[name="description"]').attr('content') || '';
    const headings = $('h1, h2, h3')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .join('\n');
    const paragraphs = $('p')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .join('\n');
    return [
      title && `Title: ${title}`,
      description && `Description: ${description}`,
      headings && `Headings:\n${headings}`,
      paragraphs && `Paragraphs:\n${paragraphs}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  } finally {
    clearTimeout(timeout);
  }
}

function buildCompanyDataPrompt({ companyName, prompt, companyData, scrapedText }) {
  return `Compile this into a COMPANY_DATA block: company name, positioning, what they do, services, target customers, pain points, differentiators, stats, clients, industries, contact details, CTA wording, tone. Only use provided facts, never invent. Output only the block.

Company name: ${companyName || 'Not provided'}

User request:
${prompt}

Company data provided by user:
${companyData || 'None provided'}

Scraped website content:
${scrapedText || 'None provided'}`;
}

const THEME_INSTRUCTIONS = {
  dark: 'Use a dark theme: dark backgrounds, light text, high-contrast accent colors.',
  warm: 'Use a warm theme: warm color palette (terracotta, amber, cream tones), inviting and human mood.',
  light: 'Use a light theme: light backgrounds, clean and minimal aesthetic, subtle accent colors.',
  default:
    'Match the visual style of my website — derive the color palette, typography mood, and overall tone from the scraped website content in COMPANY_DATA rather than using a preset theme.',
};

function buildUserPreferences(theme) {
  return THEME_INSTRUCTIONS[theme] || THEME_INSTRUCTIONS.default;
}

function buildMediaDownloadInstructions(mediaLinks) {
  if (!mediaLinks.length) return '';
  let videoIdx = 0;
  let imageIdx = 0;
  let logoIdx = 0;
  const lines = mediaLinks.map((m) => {
    const ext = (m.url.match(/\.(\w{2,5})(?:\?|#|$)/)?.[1] || (m.type === 'video' ? 'mp4' : 'png')).toLowerCase();
    let dest;
    if (m.type === 'video') dest = `public/hero-${++videoIdx}.${ext}`;
    else if (m.type === 'logo') dest = `public/logos/logo-${++logoIdx}.${ext}`;
    else dest = `public/images/image-${++imageIdx}.${ext}`;
    return `curl -L "${m.url}" -o ${dest}`;
  });
  return `\n\nBefore building, download these files into the project using curl:\n${lines.join('\n')}`;
}

function buildUpdateInstructionPrompt({ prompt, companyData }) {
  return `You are updating an existing landing page.

User request:
${prompt}

Company data:
${companyData || 'None provided'}`;
}

router.post('/', upload.array('files'), async (req, res) => {
  const { prompt, companyData, mode, projectId, companyName, websiteUrl, theme } = req.body;

  if (!prompt) return res.status(400).json({ error: 'prompt is required' });
  if (mode === 'update' && !projectId) {
    return res.status(400).json({ error: 'projectId is required for update mode' });
  }

  let mediaLinks = [];
  try {
    mediaLinks = JSON.parse(req.body.mediaLinks || '[]').filter((m) => m?.url);
  } catch {
    mediaLinks = [];
  }

  let existingProject = null;
  if (mode === 'update') {
    // Scoped to the caller's own project — an id belonging to another user
    // 404s exactly like a nonexistent one, rather than leaking whether it
    // exists.
    const { data, error } = await supabase
      .from('lpb_projects')
      .select('*')
      .eq('id', projectId)
      .eq('user_id', req.user.id)
      .single();
    if (error) console.error('Supabase select from lpb_projects failed:', error);
    if (error || !data) {
      return res
        .status(404)
        .json({ error: 'project not found', ...(error && { supabaseError: error.message }) });
    }
    existingProject = data;
  }

  const supabaseErrors = [];

  // Inserted early — before any Claude/scrape/bridge work — so every stage
  // update below has a row to attach to, and the row is never thrown away on
  // failure (only ever updated in place), so a failed generation can be
  // inspected/retried from the exact stage it died on.
  let generationId = null;
  {
    const { data, error } = await supabase
      .from('lpb_generations')
      .insert({
        project_id: existingProject?.id || null,
        user_id: req.user.id,
        user_prompt: prompt,
        company_data: companyData || null,
      })
      .select('id')
      .single();
    if (error) {
      console.error('Supabase insert into lpb_generations failed:', error);
      supabaseErrors.push(`lpb_generations insert: ${error.message}`);
    } else {
      generationId = data.id;
    }
  }

  const warnings = [];
  let scrapedText = '';
  let mediaInstruction = null;
  let instruction;

  try {
    if (mode === 'update') {
      await setStage(generationId, 'prompt_compilation', 'running');
      instruction = await callClaude(buildUpdateInstructionPrompt({ prompt, companyData }));
      await setStage(generationId, 'prompt_compilation', 'done');
    } else {
      if (websiteUrl) {
        await setStage(generationId, 'scraping', 'running');
        try {
          scrapedText = await scrapeWebsite(websiteUrl);
          await setStage(generationId, 'scraping', 'done');
        } catch (err) {
          warnings.push(`Website scrape failed: ${err.message}`);
          await setStage(generationId, 'scraping', 'failed', err.message);
        }
      }
      await setStage(generationId, 'prompt_compilation', 'running');
      const companyDataBlock = await callClaude(
        buildCompanyDataPrompt({ companyName, prompt, companyData, scrapedText })
      );
      const userPreferences = buildUserPreferences(theme);
      instruction =
        fill(CREATE_PROMPT, {
          COMPANY: companyName || 'the company',
          COMPANY_DATA: companyDataBlock,
          USER_PREFERENCES: userPreferences,
        }) + buildMediaDownloadInstructions(mediaLinks);
      await setStage(generationId, 'prompt_compilation', 'done');
    }
  } catch (err) {
    await setStage(generationId, 'prompt_compilation', 'failed', err.message);
    if (generationId) {
      await supabase.from('lpb_generations').update({ status: 'error' }).eq('id', generationId);
    }
    return res.status(502).json({ error: `Anthropic call failed: ${err.message}`, generationId });
  }

  const toolName = mode === 'update' ? 'update_app_using_prompt' : 'create_app_from_prompt';
  const toolArgs =
    mode === 'update'
      ? { replId: existingProject.repl_id, changeDescription: instruction }
      : { appDescription: instruction, app_stack: 'react_website', userSpecifiedAppName: companyName || 'Untitled' };

  await setStage(generationId, 'replit_building', 'running');
  const bridgeResult = await callBridgeTool(toolName, toolArgs);
  const status = bridgeResult.ok ? 'success' : 'error';
  const replId = mode === 'update' ? existingProject.repl_id : findReplId(bridgeResult.data);

  // Project insert happens here, right after a successful "new project" bridge
  // call. If it fails, `project` falls back to a not-persisted object built
  // from the bridge result so replId/replUrl still reach the UI.
  let project = existingProject;
  if (mode !== 'update' && bridgeResult.ok) {
    const id = makeProjectId(companyName);
    const { data, error } = await supabase
      .from('lpb_projects')
      .insert({ id, repl_id: replId, company_name: companyName || 'Untitled', user_id: req.user.id })
      .select()
      .single();
    if (error) {
      console.error('Supabase insert into lpb_projects failed:', error);
      supabaseErrors.push(`lpb_projects insert: ${error.message}`);
      project = { id, repl_id: replId, company_name: companyName || 'Untitled', user_id: req.user.id };
    } else {
      project = data;
    }
  }

  // Media follow-up: only for a successful new-project create, and only when
  // the user supplied media links. Its failure is a warning, not a hard
  // error — the app itself was already created successfully. Not part of
  // stage tracking (see CLAUDE.md §7) — it'll be superseded by the real
  // image pipeline (image_generation/image_injection) soon.
  let mediaBridgeResult = null;
  if (mode !== 'update' && bridgeResult.ok && mediaLinks.length) {
    mediaInstruction = fill(MEDIA_PROMPT, {});
    mediaBridgeResult = await callBridgeTool('update_app_using_prompt', {
      replId,
      changeDescription: mediaInstruction,
    });
    if (!mediaBridgeResult.ok) {
      warnings.push('Media wiring step failed — the app was created but media may not be attached.');
    }
  }

  if (generationId) {
    const { error: generationError } = await supabase
      .from('lpb_generations')
      .update({
        project_id: project?.id || null,
        final_instruction: instruction,
        bridge_response: bridgeResult.data,
        status,
        scraped_text: scrapedText || null,
        theme: mode === 'update' ? null : theme || null,
        media_links: mediaLinks.length ? mediaLinks : null,
        media_instruction: mediaInstruction,
      })
      .eq('id', generationId);
    if (generationError) {
      console.error('Supabase update to lpb_generations failed:', generationError);
      supabaseErrors.push(`lpb_generations update: ${generationError.message}`);
    }
  }

  // The build itself is async on Replit's side — `replit_building` is left
  // running and only flips to done/failed via the background poller (or the
  // "Mark as complete" manual fallback), never synchronously here.
  if (bridgeResult.ok && generationId && replId) {
    startBuildPoll(generationId, replId);
  } else if (!bridgeResult.ok) {
    await setStage(generationId, 'replit_building', 'failed', bridgeResult.data?.error || 'Bridge call failed');
  }

  res.json({
    status,
    project,
    generationId,
    bridgeResponse: bridgeResult.data,
    ...(mediaBridgeResult && { mediaBridgeResponse: mediaBridgeResult.data }),
    ...(warnings.length && { warnings }),
    ...(supabaseErrors.length && { supabaseError: supabaseErrors.join('; ') }),
  });
});

export default router;
