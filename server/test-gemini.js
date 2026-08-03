// Standalone check: is Gemini image generation actually working right now?
// Calls the API with the exact same shape lib/imagePipeline.js uses
// (model from GEMINI_IMAGE_MODEL, same request config), so a pass/fail here
// predicts what a real generation would see. Temporary — see CLAUDE.md if
// this is still here later than intended.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';

dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '.env') });

const GEMINI_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';

async function main() {
  if (!process.env.GEMINI_API_KEY) {
    console.error('FAILED: GEMINI_API_KEY is not set in server/.env');
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  try {
    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: 'a red circle on white background',
      config: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '1:1' } },
    });
    const part = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
    if (!part) {
      console.error('FAILED: no image data in Gemini response');
      console.error(JSON.stringify(response, null, 2));
      process.exit(1);
    }
    const buffer = Buffer.from(part.inlineData.data, 'base64');
    console.log(`SUCCESS: image received, ${buffer.length} bytes`);
  } catch (err) {
    console.error('FAILED:', err);
    process.exit(1);
  }
}

main();
