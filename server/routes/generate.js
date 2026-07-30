import multer from 'multer';
import Anthropic from '@anthropic-ai/sdk';
import * as cheerio from 'cheerio';
import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import { supabase } from '../lib/supabase.js';
import { callBridgeTool, findReplId } from '../lib/mcpBridge.js';
import { makeProjectId } from '../lib/slug.js';
import { setStage } from '../lib/stages.js';
import { startBuildPoll } from '../lib/buildPoller.js';
import { fill, CREATE_PROMPT } from '../prompts/masterPrompt.js';
import { createRouter } from '../lib/asyncHandler.js';

const router = createRouter();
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

function buildCompanyDataPrompt({ companyName, prompt, companyData, scrapedText, uploadedFilesText }) {
  return `Compile this into a COMPANY_DATA block: company name, positioning, what they do, services, target customers, pain points, differentiators, stats, clients, industries, contact details, CTA wording, tone. Only use provided facts, never invent. Output only the block.

Company name: ${companyName || 'Not provided'}

User request:
${prompt}

Company data provided by user:
${companyData || 'None provided'}

Scraped website content:
${scrapedText || 'None provided'}

Extracted content from uploaded company files:
${uploadedFilesText || 'None provided'}`;
}

// Extracts plain text from one uploaded file (PDF/DOCX/TXT) by extension.
// Throws on failure — the caller (extractUploadedFilesText) turns that into
// a per-file warning rather than failing the whole request, same convention
// as scrapeWebsite()'s failure handling below.
async function extractFileText(file) {
  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') {
    const parser = new PDFParse({ data: file.buffer });
    try {
      const result = await parser.getText();
      return result.text;
    } finally {
      await parser.destroy();
    }
  }
  if (ext === 'docx') {
    const result = await mammoth.extractRawText({ buffer: file.buffer });
    return result.value;
  }
  if (ext === 'txt') {
    return file.buffer.toString('utf-8');
  }
  throw new Error('unsupported file type');
}

// Extracts every uploaded file's text, sequentially (these are typically a
// handful of small documents, not worth parallelizing). Never throws — a
// single bad/corrupt file is skipped and reported in `warnings`, matching
// scrapeWebsite()'s "a failure never fails the whole request" convention.
async function extractUploadedFilesText(files, warnings) {
  if (!files || !files.length) return '';
  const blocks = [];
  for (const file of files) {
    try {
      const text = await extractFileText(file);
      if (text && text.trim()) {
        blocks.push(`--- ${file.originalname} ---\n${text.trim()}`);
      }
    } catch (err) {
      warnings.push(`Could not read uploaded file "${file.originalname}": ${err.message}`);
    }
  }
  return blocks.join('\n\n');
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
      const uploadedFilesText = await extractUploadedFilesText(req.files, warnings);
      await setStage(generationId, 'prompt_compilation', 'running');
      const companyDataBlock = await callClaude(
        buildCompanyDataPrompt({ companyName, prompt, companyData, scrapedText, uploadedFilesText })
      );
      const userPreferences = buildUserPreferences(theme);
      instruction = fill(CREATE_PROMPT, {
        COMPANY: companyName || 'the company',
        COMPANY_DATA: companyDataBlock,
        USER_PREFERENCES: userPreferences,
      });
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
    const id = await makeProjectId(companyName);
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
    ...(warnings.length && { warnings }),
    ...(supabaseErrors.length && { supabaseError: supabaseErrors.join('; ') }),
  });
});

export default router;
