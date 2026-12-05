// createLlmClient() — the one place that decides which LLM provider every
// generation agent talks to.
//
// Default (AI_PROVIDER unset or "anthropic"): returns the real Anthropic SDK
// client, unchanged — production behavior is byte-for-byte what it was.
//
// AI_PROVIDER=openai: returns a small shim exposing exactly the subset of the
// Anthropic SDK surface this codebase uses — messages.stream() (with
// .on('text') + .finalMessage()) and messages.create() — backed by OpenAI's
// Chat Completions API via plain fetch (no new dependency). Meant for local
// testing with an OpenAI key only. Every call site keeps passing its Claude
// model name; the shim ignores it and uses OPENAI_MODEL instead.
//
// Env (openai mode only):
//   OPENAI_API_KEY             required
//   OPENAI_MODEL               default gpt-4o-mini
//   OPENAI_MAX_OUTPUT_TOKENS   default 16384 (gpt-4o-mini's own ceiling) —
//                              call sites ask for up to 64000; anything above
//                              this is clamped, so a long page can come back
//                              truncated (reported as stop_reason
//                              'max_tokens', which the agents already detect)
//   OPENAI_BASE_URL            default https://api.openai.com/v1

import Anthropic from '@anthropic-ai/sdk';

const provider = (process.env.AI_PROVIDER || 'anthropic').toLowerCase();

export function createLlmClient() {
  if (provider === 'openai') return createOpenAiShim();
  if (provider !== 'anthropic') throw new Error(`Unknown AI_PROVIDER: ${provider}`);
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
}

// Anthropic content (string or [{type:'text', text}]) -> plain string.
function toText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  return content.map((b) => (b?.type === 'text' ? b.text : '')).join('\n\n');
}

function toOpenAiBody(params, stream) {
  const maxOut = Number(process.env.OPENAI_MAX_OUTPUT_TOKENS) || 16384;
  const messages = [];
  const system = toText(params.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const m of params.messages || []) messages.push({ role: m.role, content: toText(m.content) });
  const body = {
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    max_tokens: Math.min(params.max_tokens || maxOut, maxOut),
    messages,
  };
  if (params.temperature != null) body.temperature = params.temperature;
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  return body;
}

function toFinalMessage(text, finishReason, usage) {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: finishReason === 'length' ? 'max_tokens' : 'end_turn',
    usage: {
      input_tokens: usage?.prompt_tokens ?? null,
      output_tokens: usage?.completion_tokens ?? null,
    },
  };
}

async function postChat(body) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not set (AI_PROVIDER=openai)');
  const res = await fetch(`${process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`OpenAI API error ${res.status}: ${detail.slice(0, 500)}`);
  }
  return res;
}

function createOpenAiShim() {
  return {
    messages: {
      async create(params) {
        const res = await postChat(toOpenAiBody(params, false));
        const data = await res.json();
        const choice = data.choices?.[0];
        return toFinalMessage(choice?.message?.content || '', choice?.finish_reason, data.usage);
      },

      stream(params) {
        const textHandlers = [];
        // Started on the next tick so callers can attach .on('text') first,
        // the same way they do with the Anthropic SDK's stream.
        const done = new Promise((resolve) => setImmediate(resolve)).then(async () => {
          const res = await postChat(toOpenAiBody(params, true));
          const decoder = new TextDecoder();
          let buffer = '';
          let text = '';
          let finishReason = null;
          let usage = null;
          for await (const chunk of res.body) {
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data:')) continue;
              const payload = trimmed.slice(5).trim();
              if (payload === '[DONE]') continue;
              const evt = JSON.parse(payload);
              if (evt.usage) usage = evt.usage;
              const choice = evt.choices?.[0];
              if (!choice) continue;
              if (choice.finish_reason) finishReason = choice.finish_reason;
              const delta = choice.delta?.content;
              if (delta) {
                text += delta;
                for (const h of textHandlers) h(delta);
              }
            }
          }
          return toFinalMessage(text, finishReason, usage);
        });
        done.catch(() => {}); // surfaced via finalMessage(); avoid an unhandled rejection
        return {
          on(event, handler) {
            if (event === 'text') textHandlers.push(handler);
            return this;
          },
          finalMessage: () => done,
        };
      },
    },
  };
}
