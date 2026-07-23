import { Router } from 'express';
import multer from 'multer';
import Anthropic from '@anthropic-ai/sdk';
import * as cheerio from 'cheerio';
import { supabase } from '../lib/supabase.js';
import { fill, CREATE_PROMPT, MEDIA_PROMPT } from '../prompts/masterPrompt.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// PDF/image upload extraction — disabled for now (file upload UI removed),
// kept here to re-add later. Needs `import pdfParse from 'pdf-parse'` when
// re-enabled.
// async function extractFileContent(files = []) {
//   const parts = [];
//   for (const file of files) {
//     if (file.mimetype === 'application/pdf') {
//       const { text } = await pdfParse(file.buffer);
//       parts.push(`--- ${file.originalname} (PDF text) ---\n${text}`);
//     } else if (file.mimetype.startsWith('image/')) {
//       const base64 = file.buffer.toString('base64');
//       parts.push(`--- ${file.originalname} (image, base64) ---\ndata:${file.mimetype};base64,${base64}`);
//     }
//   }
//   return parts.join('\n\n');
// }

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

async function callBridgeTool(name, args) {
  try {
    const res = await fetch(`${process.env.MCP_BRIDGE_URL}/api/tools/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.MCP_BRIDGE_TOKEN}`,
      },
      body: JSON.stringify({ name, arguments: args }),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    // The bridge can return HTTP 200 with a JSON body that still signals
    // failure via `isError: true` — treat that the same as a non-2xx.
    return { ok: res.ok && data?.isError !== true, data };
  } catch (err) {
    return { ok: false, data: { error: err.message } };
  }
}

function makeProjectId(companyName) {
  const base =
    (companyName || 'project')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'project';
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${base}-${suffix}`;
}

function findReplId(data) {
  return data?.structuredContent?.replId || null;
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
    const { data, error } = await supabase.from('lpb_projects').select('*').eq('id', projectId).single();
    if (error) console.error('Supabase select from lpb_projects failed:', error);
    if (error || !data) {
      return res
        .status(404)
        .json({ error: 'project not found', ...(error && { supabaseError: error.message }) });
    }
    existingProject = data;
  }

  const warnings = [];
  let scrapedText = '';
  let mediaInstruction = null;
  let instruction;

  try {
    if (mode === 'update') {
      instruction = await callClaude(buildUpdateInstructionPrompt({ prompt, companyData }));
    } else {
      if (websiteUrl) {
        try {
          scrapedText = await scrapeWebsite(websiteUrl);
        } catch (err) {
          warnings.push(`Website scrape failed: ${err.message}`);
        }
      }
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
    }
  } catch (err) {
    return res.status(502).json({ error: `Anthropic call failed: ${err.message}` });
  }

  const toolName = mode === 'update' ? 'update_app_using_prompt' : 'create_app_from_prompt';
  const toolArgs =
    mode === 'update'
      ? { replId: existingProject.repl_id, changeDescription: instruction }
      : { appDescription: instruction, app_stack: 'react_website' };

  const bridgeResult = await callBridgeTool(toolName, toolArgs);
  const status = bridgeResult.ok ? 'success' : 'error';

  const supabaseErrors = [];

  // Project insert happens here, right after a successful "new project" bridge
  // call. If it fails, `project` falls back to a not-persisted object built
  // from the bridge result so replId/replUrl still reach the UI.
  let project = existingProject;
  if (mode !== 'update' && bridgeResult.ok) {
    const replId = findReplId(bridgeResult.data);
    const id = makeProjectId(companyName);
    const { data, error } = await supabase
      .from('lpb_projects')
      .insert({ id, repl_id: replId, company_name: companyName || 'Untitled' })
      .select()
      .single();
    if (error) {
      console.error('Supabase insert into lpb_projects failed:', error);
      supabaseErrors.push(`lpb_projects insert: ${error.message}`);
      project = { id, repl_id: replId, company_name: companyName || 'Untitled' };
    } else {
      project = data;
    }
  }

  // Media follow-up: only for a successful new-project create, and only when
  // the user supplied media links. Its failure is a warning, not a hard
  // error — the app itself was already created successfully.
  let mediaBridgeResult = null;
  if (mode !== 'update' && bridgeResult.ok && mediaLinks.length) {
    const replId = findReplId(bridgeResult.data);
    mediaInstruction = fill(MEDIA_PROMPT, {});
    mediaBridgeResult = await callBridgeTool('update_app_using_prompt', {
      replId,
      changeDescription: mediaInstruction,
    });
    if (!mediaBridgeResult.ok) {
      warnings.push('Media wiring step failed — the app was created but media may not be attached.');
    }
  }

  const { error: generationError } = await supabase.from('lpb_generations').insert({
    project_id: project?.id || null,
    user_prompt: prompt,
    company_data: companyData || null,
    final_instruction: instruction,
    bridge_response: bridgeResult.data,
    status,
    scraped_text: scrapedText || null,
    theme: mode === 'update' ? null : theme || null,
    media_links: mediaLinks.length ? mediaLinks : null,
    media_instruction: mediaInstruction,
  });
  if (generationError) {
    console.error('Supabase insert into lpb_generations failed:', generationError);
    supabaseErrors.push(`lpb_generations insert: ${generationError.message}`);
  }

  res.json({
    status,
    project,
    bridgeResponse: bridgeResult.data,
    ...(mediaBridgeResult && { mediaBridgeResponse: mediaBridgeResult.data }),
    ...(warnings.length && { warnings }),
    ...(supabaseErrors.length && { supabaseError: supabaseErrors.join('; ') }),
  });
});

export default router;
