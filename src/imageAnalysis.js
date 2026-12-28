import axios from 'axios';
import sharp from 'sharp';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const DEFAULT_PROMPT =
  'List every item in this image. For each item, provide only the name and the material/color.\n' +
  'Rules:\n' +
  '    Do NOT mention brands, models, or \'generic\'.\n' +
  '    Do NOT describe condition.\n' +
  '    Format: [Item Name]: [Material/Color]\n' +
  '    Be extremely brief. Use one line per item.';

/** Download an image URL and return it as a base64 string, optionally resized. */
async function fetchBase64(imageUrl, scale = 1) {
  const response = await axios.get(imageUrl, {
    responseType: 'arraybuffer',
    timeout: 20000,
    maxContentLength: 20 * 1024 * 1024,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    },
  });
  let buffer = Buffer.from(response.data);

  if (scale > 0 && scale < 1) {
    try {
      const meta = await sharp(buffer).metadata();
      const newWidth = Math.round(meta.width * scale);
      buffer = await sharp(buffer)
        .resize({ width: newWidth, withoutEnlargement: true })
        .toBuffer();
      console.log(`[AI] Resized image from ${meta.width}x${meta.height} to ${newWidth}x${Math.round(meta.height * scale)}`);
    } catch (err) {
      console.warn(`[AI] Could not resize image, sending original: ${err.message}`);
    }
  }

  return buffer.toString('base64');
}

/**
 * Combine an optional external AbortSignal with a hard wall-clock timeout.
 * Returns { signal, cleanup, didTimeout }.
 */
function createRequestSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`AI request timed out after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || new Error('Aborted'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason || new Error('Aborted'));
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    },
  };
}

function validateApiResponse(data, text, provider) {
  if (data && data.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    const err = new Error(`${provider} API error: ${msg}`);
    if (data.error.code) err.statusCode = Number(data.error.code) || undefined;
    throw err;
  }
  if (!text || !String(text).trim()) {
    throw new Error(`${provider} returned empty response`);
  }
  return String(text);
}

/**
 * Call the Ollama native /api/generate endpoint.
 * Expects baseUrl like "http://localhost:11434".
 */
async function callOllama(baseUrl, model, imageBase64, prompt, timeoutMs = 300000, externalSignal = null) {
  if (!baseUrl) throw new Error('Ollama API URL is not configured');
  const url = baseUrl.replace(/\/$/, '') + '/api/generate';
  const reqSig = createRequestSignal(timeoutMs, externalSignal);
  try {
    const resp = await axios.post(
      url,
      { model, prompt, images: [imageBase64], stream: false },
      { timeout: timeoutMs, signal: reqSig.signal }
    );
    return validateApiResponse(resp.data, resp.data?.response, 'Ollama');
  } catch (err) {
    if (reqSig.didTimeout()) {
      const te = new Error(`Ollama request timed out after ${Math.round(timeoutMs / 1000)}s`);
      te.code = 'ETIMEDOUT';
      throw te;
    }
    throw err;
  } finally {
    reqSig.cleanup();
  }
}

/**
 * Call an OpenAI-compatible endpoint (e.g. open-webui).
 * Expects baseUrl like "http://localhost:3000".
 */
async function callOpenAICompat(baseUrl, model, imageBase64, apiKey, prompt, timeoutMs = 300000, externalSignal = null) {
  if (!baseUrl) throw new Error('OpenAI-compatible API URL is not configured');
  const url = baseUrl.replace(/\/$/, '') + '/api/chat/completions';
  const reqSig = createRequestSignal(timeoutMs, externalSignal);
  try {
    const resp = await axios.post(
      url,
      {
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              {
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${imageBase64}` },
              },
            ],
          },
        ],
      },
      {
        headers: {
          Authorization: `Bearer ${apiKey || 'ollama'}`,
          'Content-Type': 'application/json',
        },
        timeout: timeoutMs,
        signal: reqSig.signal,
      }
    );
    return validateApiResponse(resp.data, resp.data?.choices?.[0]?.message?.content, 'OpenAI-compat');
  } catch (err) {
    if (reqSig.didTimeout()) {
      const te = new Error(`OpenAI-compat request timed out after ${Math.round(timeoutMs / 1000)}s`);
      te.code = 'ETIMEDOUT';
      throw te;
    }
    throw err;
  } finally {
    reqSig.cleanup();
  }
}

/**
 * Call the OpenRouter API (OpenAI-compatible at openrouter.ai).
 */
async function callOpenRouter(model, imageBase64, apiKey, prompt, timeoutMs = 300000, externalSignal = null) {
  const reqSig = createRequestSignal(timeoutMs, externalSignal);
  try {
    const resp = await axios.post(
      'https://openrouter.ai/api/v1/chat/completions',
      {
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              {
                type: 'image_url',
                image_url: { url: `data:image/jpeg;base64,${imageBase64}` },
              },
            ],
          },
        ],
      },
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: timeoutMs,
        signal: reqSig.signal,
      }
    );
    return validateApiResponse(resp.data, resp.data?.choices?.[0]?.message?.content, 'OpenRouter');
  } catch (err) {
    if (reqSig.didTimeout()) {
      const te = new Error(`OpenRouter request timed out after ${Math.round(timeoutMs / 1000)}s`);
      te.code = 'ETIMEDOUT';
      throw te;
    }
    throw err;
  } finally {
    reqSig.cleanup();
  }
}

/**
 * Analyze a single image and return { objects, error }.
 * Exported for the retry endpoint.
 */
export async function analyzeSingleImage(imageUrl, config) {
  const { ollamaUrl, ollamaModel, apiType = 'ollama', apiKey, imageScale = 1, aiPrompt } = config;
  const prompt = aiPrompt || DEFAULT_PROMPT;
  const b64 = await fetchBase64(imageUrl, imageScale);
  let responseText;
  if (apiType === 'openrouter') {
    responseText = await callOpenRouter(ollamaModel, b64, apiKey, prompt);
  } else if (apiType === 'openai') {
    responseText = await callOpenAICompat(ollamaUrl, ollamaModel, b64, apiKey, prompt);
  } else {
    responseText = await callOllama(ollamaUrl, ollamaModel, b64, prompt);
  }
  return parseObjects(responseText);
}

/** Parse a comma-separated (or newline-separated) object list into a clean array. */
function parseObjects(text) {
  return [
    ...new Set(
      text
        .split(/[,\n]+/)
        .map((s) => s.replace(/^[-•*\d.]+\s*/, '').trim().toLowerCase())
        .filter((s) => s.length > 1 && s.length < 80)
    ),
  ];
}

/**
 * Analyze all images for a single listing using the configured AI.
 * Returns the enriched listing object.
 *
 * @param {object} listing          - A single listing from scrapeListings()
 * @param {object} config
 * @param {Function} progressCallback
 * @param {{ processed: number, total: number }} counter - shared mutable counter
 */
export async function analyzeListing(listing, config, progressCallback, counter) {
  const { ollamaUrl, ollamaModel, apiType = 'ollama', apiKey, maxImages = 0, imageScale = 1, aiConcurrency = 1, aiPrompt } = config;
  const prompt = aiPrompt || DEFAULT_PROMPT;
  const concurrency = Math.max(1, aiConcurrency);

  const images = maxImages > 0 ? (listing.images || []).slice(0, maxImages) : listing.images || [];
  const describedImages = new Array(images.length);
  const allObjectsSet = new Set();

  async function processImage(idx) {
    const imageUrl = images[idx];
    counter.processed++;
    progressCallback?.({
      current: counter.processed,
      total: counter.total,
      message: `Analyzing image ${counter.processed}/${counter.total}`,
      imageUrl,
      listingTitle: listing.title || listing.url,
    });

    try {
      console.log(`[AI] Fetching image & requesting evaluation via ${apiType} using '${ollamaModel}'${imageScale < 1 ? ` (scale: ${imageScale})` : ''}...`);
      const b64 = await fetchBase64(imageUrl, imageScale);
      let responseText;

      if (apiType === 'openai') {
        responseText = await callOpenAICompat(ollamaUrl, ollamaModel, b64, apiKey, prompt);
      } else {
        responseText = await callOllama(ollamaUrl, ollamaModel, b64, prompt);
      }

      const objects = parseObjects(responseText);
      console.log(`[AI] Success: identified ${objects.length} objects -> ${objects.slice(0, 5).join(', ')}${objects.length > 5 ? ', ...' : ''}`);

      describedImages[idx] = { path: imageUrl, objects };
      for (const obj of objects) allObjectsSet.add(obj);

      progressCallback?.({
        type: 'image_analyzed',
        listingUrl: listing.url,
        imageUrl,
        objects,
        message: `Identified ${objects.length} objects in image`,
      });
    } catch (err) {
      console.error(`[AI] Analysis failed for image: ${err.message}`);
      describedImages[idx] = { path: imageUrl, objects: [], error: err.message };

      progressCallback?.({
        type: 'image_analyzed',
        listingUrl: listing.url,
        imageUrl,
        error: err.message,
        message: `Analysis failed: ${err.message}`,
      });
    }
  }

  // Process images with controlled concurrency using a worker pool
  const indices = images.map((_, i) => i);
  let cursor = 0;
  async function worker() {
    while (cursor < indices.length) {
      const idx = cursor++;
      await processImage(idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, images.length) }, () => worker()));

  return {
    ...listing,
    describedImages: describedImages.filter(Boolean),
    allRecognizedObjects: [...allObjectsSet].sort().join(', '),
  };
}

/**
 * Analyze all images across an array of listings using the configured AI.
 * Mutates each listing in-place and returns the enriched array.
 *
 * @param {Array}  listings        - Output from scrapeListings()
 * @param {object} config
 *   @param {string}  config.ollamaUrl   - Base URL of the AI API
 *   @param {string}  config.ollamaModel - Model name
 *   @param {string}  [config.apiType]   - 'ollama' (default) | 'openai'
 *   @param {string}  [config.apiKey]    - API key for OpenAI-compat endpoints
 *   @param {number}  [config.maxImages] - Max images per listing (0 = unlimited)
 * @param {Function} progressCallback
 */
export async function analyzeImages(listings, config, progressCallback) {
  const { maxImages = 0 } = config;
  const cappedListings = listings.map((l) => ({
    ...l,
    images: maxImages > 0 ? (l.images || []).slice(0, maxImages) : l.images || [],
  }));
  const totalImages = cappedListings.reduce((sum, l) => sum + l.images.length, 0);
  const counter = { processed: 0, total: totalImages };

  const results = [];
  for (const listing of cappedListings) {
    results.push(await analyzeListing(listing, config, progressCallback, counter));
  }
  return results;
}

// ── New functions for persistent / local-image architecture ────────────────

const DEFAULT_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

/**
 * Download a remote image and save it to destDir.
 * Returns the local filename (hash-based).
 */
export async function downloadImageToLocal(imageUrl, destDir) {
  const hash = crypto.createHash('sha256').update(imageUrl).digest('hex');
  let ext = '.jpg';
  try {
    const urlPath = new URL(imageUrl).pathname;
    const m = urlPath.match(/\.(jpg|jpeg|png|webp|gif)/i);
    if (m) ext = '.' + m[1].toLowerCase();
  } catch { /* use default */ }
  const filename = `${hash}${ext}`;
  const destPath = path.join(destDir, filename);

  // Skip download if file exists and is younger than IMAGE_CACHE_DAYS
  if (fs.existsSync(destPath)) {
    const maxAge = (parseFloat(process.env.IMAGE_CACHE_DAYS) || 7) * 86400_000;
    const fileAge = Date.now() - fs.statSync(destPath).mtimeMs;
    if (fileAge < maxAge) return filename;
  }

  const response = await axios.get(imageUrl, {
    responseType: 'arraybuffer',
    timeout: 20000,
    maxContentLength: 20 * 1024 * 1024,
    headers: { 'User-Agent': DEFAULT_UA },
  });
  const buffer = Buffer.from(response.data);
  fs.writeFileSync(destPath, buffer);
  return filename;
}

/**
 * Analyze a locally-stored image file via the configured AI.
 * Returns the raw response text.
 */
export async function analyzeLocalImage(localPath, settings, externalSignal = null) {
  const scale = parseFloat(settings.image_scale) || 0.5;
  let buffer = await fs.promises.readFile(localPath);

  if (scale > 0 && scale < 1) {
    try {
      const meta = await sharp(buffer).metadata();
      if (meta.width) {
        const newWidth = Math.max(1, Math.round(meta.width * scale));
        buffer = await sharp(buffer).resize({ width: newWidth, withoutEnlargement: true }).toBuffer();
      }
    } catch { /* send original */ }
  }

  const base64 = buffer.toString('base64');
  const prompt = settings.ai_prompt || DEFAULT_PROMPT;
  const ollamaUrl = settings.ollama_url;
  const model = settings.ollama_model;
  const timeoutMs = Math.max(10, parseInt(settings.ai_timeout_seconds, 10) || 300) * 1000;

  if (settings.api_type === 'openrouter') {
    return callOpenRouter(model, base64, settings.api_key, prompt, timeoutMs, externalSignal);
  }
  if (settings.api_type === 'openai') {
    return callOpenAICompat(ollamaUrl, model, base64, settings.api_key, prompt, timeoutMs, externalSignal);
  }
  return callOllama(ollamaUrl, model, base64, prompt, timeoutMs, externalSignal);
}
