/**
 * OpenAI / Anthropic / ElizaCloud model listing and API key validation.
 * Extracted from client.ts for structure.
 */
import OpenAI from 'openai';
import { debug } from '../../../shared/logger.js';
import {
  ELIZACLOUD_API_BASE_URL,
  LMSTUDIO_OPENAI_COMPAT_BASE_URL,
  NVIDIA_API_BASE_URL,
  OLLAMA_OPENAI_COMPAT_BASE_URL,
  OPENROUTER_API_BASE_URL,
} from '../../../shared/constants.js';
import { createElizaCloudOpenAIClient } from '../../../shared/llm/elizacloud.js';
import { createLmStudioOpenAIClient } from '../../../shared/llm/lmstudio.js';
import { createNvidiaCloudOpenAIClient } from '../../../shared/llm/nvidiacloud.js';
import { createOllamaOpenAIClient } from '../../../shared/llm/ollama.js';
import { createOpenRouterOpenAIClient } from '../../../shared/llm/openrouter.js';
import { anthropicRequestHeaders, getAnthropicApiBaseUrl } from '../../../shared/llm/anthropic-gateway.js';
import { getElizaCloudErrorContext, maskApiKey } from './error-helpers.js';

/**
 * Context for model recommendation (optional)
 */
export interface ModelRecommendationContext {
  /** Available models to choose from */
  availableModels?: string[];
  /** Historical model performance summary (e.g., "sonnet: 5 fixes, 2 failures") */
  modelHistory?: string;
  /** Previous attempts on these issues (e.g., "sonnet failed: lesson was X") */
  attemptHistory?: string;
  /** When false, omit model recommendation block and Previous Attempts from prompt. WHY: Verification doesn't fix issues; audit showed ~60k chars wasted per run sending full history to every batch. */
  includeModelRecommendation?: boolean;
  /** Estimated fix prompt size in chars (audit: recommender didn't account for gateway timeout on 94k prompt). */
  estimatedFixPromptChars?: number;
}

/**
 * Fetch the list of model IDs available to the given OpenAI API key.
 * Uses GET /v1/models (openai.models.list()).
 *
 * WHY: Model rotation lists contain models that may not exist or may not be
 * accessible to the user's API key (e.g. "gpt-5.3-codex"). Without validation,
 * the fixer retries multiple times per unavailable model, wasting time and tokens.
 * Calling this once at startup lets us prune the rotation list up front.
 *
 * Returns an empty set on error (network issue, invalid key) so callers
 * can safely fall back to the full rotation list.
 */
/**
 * List model IDs from any OpenAI-compatible `/v1` host (OpenAI, OpenRouter, NVIDIA, local proxies).
 * WHY: One implementation for rotation validation across providers.
 */
export async function fetchAvailableOpenAICompatibleModels(apiKey: string, baseURL: string): Promise<Set<string>> {
  const base = baseURL.replace(/\/$/, '');
  try {
    const client = new OpenAI({ apiKey: apiKey.trim(), baseURL: base });
    const models = await client.models.list();
    const ids = new Set<string>();
    for await (const model of models) {
      ids.add(model.id);
    }
    debug(`Fetched ${ids.size.toLocaleString()} available OpenAI-compatible models`, { baseURL: base });
    return ids;
  } catch (err) {
    debug('Failed to fetch OpenAI-compatible models list', {
      baseURL: base,
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set();
  }
}

export async function fetchAvailableOpenAIModels(apiKey: string): Promise<Set<string>> {
  const rawBase = process.env.OPENAI_BASE_URL?.trim();
  if (rawBase) {
    return fetchAvailableOpenAICompatibleModels(apiKey, rawBase);
  }
  try {
    const client = new OpenAI({ apiKey });
    const models = await client.models.list();
    const ids = new Set<string>();
    for await (const model of models) {
      ids.add(model.id);
    }
    debug(`Fetched ${ids.size} available OpenAI models`);
    return ids;
  } catch (err) {
    debug('Failed to fetch OpenAI models list', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set(); // Empty = skip filtering, keep all models
  }
}

/**
 * Validate OpenAI API key at startup (e.g. for Codex or llm-api).
 * Calls GET /v1/models and throws on 401 so we fail fast with a clear message.
 */
export async function validateOpenAIKey(apiKey: string): Promise<void> {
  const key = apiKey?.trim();
  if (!key) {
    throw new Error('OPENAI_API_KEY is empty. Set it in your .env or environment.');
  }
  const keyHint = maskApiKey(key);
  debug('Validating OpenAI API key');
  try {
    const rawBase = process.env.OPENAI_BASE_URL?.trim();
    const client = rawBase
      ? new OpenAI({ apiKey: key, baseURL: rawBase.replace(/\/$/, '') })
      : new OpenAI({ apiKey: key });
    for await (const _ of client.models.list()) {
      break; // one request to verify auth
    }
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const msg = err instanceof Error ? err.message : String(err);
    if (status === 401 || /401|Unauthorized|Authentication required|Missing bearer|invalid.*api.*key/i.test(msg)) {
      debug('OpenAI 401 during validation');
      throw new Error(
        `OpenAI API key was rejected (401 Unauthorized). ` +
        `API key: ${keyHint}. ` +
        `Check that OPENAI_API_KEY in .env is correct, has no extra spaces/newlines, and has not been revoked. ` +
        `If you meant api.openai.com, unset OPENAI_BASE_URL (some proxies return 401; see github.com/openai/codex/issues/9153). ` +
        `If you use a local OpenAI-compatible server (Ollama, LM Studio), keep OPENAI_BASE_URL pointed at its /v1 base and set a key the server accepts (often any non-empty string).`
      );
    }
    throw err;
  }
}

/**
 * Fetch the list of model IDs available to the given Anthropic API key.
 * Uses GET `{ANTHROPIC_BASE_URL}/v1/models` (default api.anthropic.com).
 *
 * WHY: Same reason as OpenAI - rotation lists may reference models the key
 * can't access (e.g. opus on a lower-tier plan). Validate once at startup
 * instead of discovering failures one retry at a time.
 *
 * WHY honor **`ANTHROPIC_BASE_URL`**: compatible proxies must list models on the same origin as chat.
 *
 * NOTE: Uses raw fetch because the @anthropic-ai/sdk@0.32.x doesn't have
 * the .models namespace yet. The endpoint is stable (documented at
 * docs.anthropic.com/en/api/models-list).
 *
 * Returns an empty set on error so callers can safely fall back.
 */
export async function fetchAvailableAnthropicModels(apiKey: string): Promise<Set<string>> {
  const base = getAnthropicApiBaseUrl();
  try {
    const ids = new Set<string>();
    let afterId: string | undefined;
    let hasMore = true;
    const MAX_PAGES = 20; // Safety cap to prevent infinite loops
    let page = 0;

    while (hasMore) {
      if (++page > MAX_PAGES) {
        debug('Anthropic models pagination safety cap reached');
        break;
      }
      const url = new URL(`${base}/v1/models`);
      url.searchParams.set('limit', '1000');
      if (afterId) {
        url.searchParams.set('after_id', afterId);
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      let response: Response;
      try {
        response = await fetch(url.toString(), {
          headers: anthropicRequestHeaders(apiKey),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        debug('Anthropic models API returned non-OK', {
          status: response.status,
          statusText: response.statusText,
          base,
        });
        break;
      }

      const body = await response.json() as {
        data?: Array<{ id?: string }>;
        has_more?: boolean;
      };

      const rows = Array.isArray(body.data) ? body.data : [];
      for (const model of rows) {
        if (model.id) ids.add(model.id);
      }

      // Official API paginates with has_more; pool/OpenAI-shaped lists often omit it.
      hasMore = body.has_more === true;
      if (hasMore && rows.length > 0 && rows[rows.length - 1]?.id) {
        afterId = rows[rows.length - 1]!.id;
      } else {
        hasMore = false;
      }
    }

    debug(`Fetched ${ids.size} available Anthropic models`, { base });
    return ids;
  } catch (err) {
    debug('Failed to fetch Anthropic models list', {
      error: err instanceof Error ? err.message : String(err),
      base,
    });
    return new Set(); // Empty = skip filtering, keep all models
  }
}

/**
 * Validate Anthropic (or Anthropic-compatible pool) API key via GET /v1/models.
 * Throws on 401 so we fail fast instead of many 401s later.
 */
export async function validateAnthropicKey(apiKey: string): Promise<void> {
  const key = apiKey?.trim();
  if (!key) {
    throw new Error('ANTHROPIC_API_KEY is empty. Set it in your .env file.');
  }
  const keyHint = maskApiKey(key);
  const base = getAnthropicApiBaseUrl();
  const requestURL = `${base}/v1/models`;
  debug('Validating Anthropic API key', { requestURL, apiKey: keyHint });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let response: Response;
  try {
    response = await fetch(requestURL, {
      headers: anthropicRequestHeaders(key),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
  if (response.status === 401) {
    throw new Error(
      `Anthropic API key was rejected (401 Unauthorized). ` +
        `Request URL: ${requestURL}. API key: ${keyHint}. ` +
        `Check ANTHROPIC_API_KEY (no extra spaces/newlines) and optional ANTHROPIC_BASE_URL.`,
    );
  }
  if (!response.ok) {
    debug('Anthropic key validation non-OK (not 401 — continuing)', {
      status: response.status,
      statusText: response.statusText,
      requestURL,
    });
  }
}

/**
 * Validate ElizaCloud API key (e.g. at startup).
 * Throws with a clear message on 401 so we fail fast instead of many 401s later.
 */
export async function validateElizaCloudKey(apiKey: string): Promise<void> {
  const key = apiKey?.trim();
  if (!key) {
    throw new Error('ELIZACLOUD_API_KEY is empty. Set it in your .env file.');
  }
  const keyHint = maskApiKey(key);
  const url = ELIZACLOUD_API_BASE_URL;
  debug('Validating ElizaCloud API key', { requestURL: `${url}/models`, apiKey: keyHint });
  try {
    const client = createElizaCloudOpenAIClient(key);
    for await (const _ of client.models.list()) {
      break; // one request to verify auth
    }
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const msg = err instanceof Error ? err.message : String(err);
    if (status === 401 || /401|Unauthorized|Authentication required/i.test(msg)) {
      debug('ElizaCloud 401 during validation', { requestURL: `${url}/models`, apiKey: keyHint });
      throw new Error(
        `ElizaCloud API key was rejected (401 Unauthorized). ` +
        `Request URL: ${url}/models. API key: ${keyHint}. ` +
        `Check that ELIZACLOUD_API_KEY in .env is correct for this URL, has no extra spaces/newlines, and has not been revoked.`
      );
    }
    throw err;
  }
}

/**
 * Fetch all available models from ElizaCloud API.
 * Returns empty set if fetch fails (skip filtering).
 */
/** Models available to this NVIDIA API key (OpenAI-compatible `/v1/models`). */
export async function fetchAvailableNvidiaCloudModels(apiKey: string): Promise<Set<string>> {
  try {
    const client = createNvidiaCloudOpenAIClient(apiKey?.trim() ?? '');
    const models = await client.models.list();
    const ids = new Set<string>();
    for await (const model of models) {
      ids.add(model.id);
    }
    debug(`Fetched ${ids.size.toLocaleString()} available NVIDIA Cloud models`);
    return ids;
  } catch (err) {
    debug('Failed to fetch NVIDIA Cloud models list', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set();
  }
}

/** Models available to this OpenRouter key (OpenAI-compatible `/v1/models`). */
export async function fetchAvailableOpenRouterModels(apiKey: string): Promise<Set<string>> {
  try {
    const client = createOpenRouterOpenAIClient(apiKey?.trim() ?? '');
    const models = await client.models.list();
    const ids = new Set<string>();
    for await (const model of models) {
      ids.add(model.id);
    }
    debug(`Fetched ${ids.size.toLocaleString()} available OpenRouter models`);
    return ids;
  } catch (err) {
    debug('Failed to fetch OpenRouter models list', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set();
  }
}

/**
 * Validate NVIDIA Build / NIM API key (fail fast on 401).
 * WHY: Same pattern as OpenAI — one `models.list` round-trip.
 */
export async function validateNvidiaCloudKey(apiKey: string): Promise<void> {
  const key = apiKey?.trim();
  if (!key) {
    throw new Error('NVIDIA API key is empty. Set NVIDIA_API_KEY or NVIDIA_CLOUD_API_KEY in .env.');
  }
  const keyHint = maskApiKey(key);
  const base = (process.env.NVIDIA_BASE_URL?.trim() || NVIDIA_API_BASE_URL).replace(/\/$/, '');
  debug('Validating NVIDIA Cloud API key', { requestURL: `${base}/models`, apiKey: keyHint });
  try {
    const client = createNvidiaCloudOpenAIClient(key);
    for await (const _ of client.models.list()) {
      break;
    }
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const msg = err instanceof Error ? err.message : String(err);
    if (status === 401 || /401|Unauthorized|Authentication required/i.test(msg)) {
      throw new Error(
        `NVIDIA API key was rejected (401 Unauthorized). ` +
          `Request URL: ${base}/models. API key: ${keyHint}. ` +
          `Check NVIDIA_API_KEY / NVIDIA_CLOUD_API_KEY and optional NVIDIA_BASE_URL.`,
      );
    }
    throw err;
  }
}

/**
 * Validate OpenRouter API key (fail fast on 401).
 */
export async function validateOpenRouterKey(apiKey: string): Promise<void> {
  const key = apiKey?.trim();
  if (!key) {
    throw new Error('OPENROUTER_API_KEY is empty. Set it in your .env or environment.');
  }
  const keyHint = maskApiKey(key);
  const base = (process.env.OPENROUTER_BASE_URL?.trim() || OPENROUTER_API_BASE_URL).replace(/\/$/, '');
  debug('Validating OpenRouter API key', { requestURL: `${base}/models`, apiKey: keyHint });
  try {
    const client = createOpenRouterOpenAIClient(key);
    for await (const _ of client.models.list()) {
      break;
    }
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const msg = err instanceof Error ? err.message : String(err);
    if (status === 401 || /401|Unauthorized|Authentication required/i.test(msg)) {
      throw new Error(
        `OpenRouter API key was rejected (401 Unauthorized). ` +
          `Request URL: ${base}/models. API key: ${keyHint}. ` +
          `Check OPENROUTER_API_KEY and optional OPENROUTER_BASE_URL.`,
      );
    }
    throw err;
  }
}

/** Models reported by Ollama’s OpenAI-compatible `/v1/models`. */
export async function fetchAvailableOllamaModels(apiKey: string): Promise<Set<string>> {
  try {
    const client = createOllamaOpenAIClient(apiKey?.trim() ?? '');
    const models = await client.models.list();
    const ids = new Set<string>();
    for await (const model of models) {
      ids.add(model.id);
    }
    debug(`Fetched ${ids.size.toLocaleString()} available Ollama models`);
    return ids;
  } catch (err) {
    debug('Failed to fetch Ollama models list', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set();
  }
}

/** Models reported by LM Studio’s OpenAI-compatible `/v1/models`. */
export async function fetchAvailableLmStudioModels(apiKey: string): Promise<Set<string>> {
  try {
    const client = createLmStudioOpenAIClient(apiKey?.trim() ?? '');
    const models = await client.models.list();
    const ids = new Set<string>();
    for await (const model of models) {
      ids.add(model.id);
    }
    debug(`Fetched ${ids.size.toLocaleString()} available LM Studio models`);
    return ids;
  } catch (err) {
    debug('Failed to fetch LM Studio models list', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set();
  }
}

/**
 * Collect message + errno codes from an error and nested `cause`.
 * WHY: The OpenAI SDK often surfaces **`ECONNREFUSED`** only on **`err.cause`**; matching **`err.message`**
 * alone misses localhost failures and we misclassify as a generic API error instead of a clear “start the server” hint.
 */
function connectionFailureDiagnostics(err: unknown): string {
  const parts: string[] = [];
  const visit = (e: unknown) => {
    if (e == null) return;
    if (e instanceof Error) {
      parts.push(e.message);
      const ne = e as NodeJS.ErrnoException;
      if (ne.code) parts.push(ne.code);
      visit(ne.cause);
    } else {
      parts.push(String(e));
    }
  };
  visit(err);
  return parts.join(' ');
}

/**
 * True when the error chain looks like a dead local /v1 host (refused, DNS, network).
 * Exported for unit tests; used by **`validateOllamaReachable`** / **`validateLmStudioReachable`**.
 */
export function isLikelyLocalEndpointConnectionFailure(err: unknown): boolean {
  const combined = connectionFailureDiagnostics(err);
  return /ECONNREFUSED|fetch failed|ENOTFOUND|EAI_AGAIN|network|Connection error|socket hang up/i.test(combined);
}

/**
 * Fail fast if Ollama OpenAI bridge is unreachable (connection refused, DNS, etc.).
 * WHY: Same one-shot as NVIDIA — avoids a long fix loop against a dead localhost.
 */
export async function validateOllamaReachable(apiKey: string): Promise<void> {
  const key = apiKey?.trim() || 'ollama';
  const base = (process.env.OLLAMA_BASE_URL?.trim() || OLLAMA_OPENAI_COMPAT_BASE_URL).replace(/\/$/, '');
  debug('Validating Ollama server', { requestURL: `${base}/models` });
  try {
    const client = createOllamaOpenAIClient(key);
    for await (const _ of client.models.list()) {
      break;
    }
  } catch (err) {
    if (isLikelyLocalEndpointConnectionFailure(err)) {
      const msg = connectionFailureDiagnostics(err);
      throw new Error(
        `Cannot reach Ollama at ${base}/models (${msg}). Start \`ollama serve\` or set OLLAMA_BASE_URL to your OpenAI-compatible /v1 base.`,
      );
    }
    throw err;
  }
}

/** Fail fast if LM Studio local server is unreachable. */
export async function validateLmStudioReachable(apiKey: string): Promise<void> {
  const key = apiKey?.trim() || 'lm-studio';
  const base = (process.env.LMSTUDIO_BASE_URL?.trim() || LMSTUDIO_OPENAI_COMPAT_BASE_URL).replace(/\/$/, '');
  debug('Validating LM Studio server', { requestURL: `${base}/models` });
  try {
    const client = createLmStudioOpenAIClient(key);
    for await (const _ of client.models.list()) {
      break;
    }
  } catch (err) {
    if (isLikelyLocalEndpointConnectionFailure(err)) {
      const msg = connectionFailureDiagnostics(err);
      throw new Error(
        `Cannot reach LM Studio at ${base}/models (${msg}). Start the local server in LM Studio (Developer → Server) or set LMSTUDIO_BASE_URL.`,
      );
    }
    throw err;
  }
}

export async function fetchAvailableElizaCloudModels(apiKey: string): Promise<Set<string>> {
  try {
    const client = createElizaCloudOpenAIClient(apiKey?.trim() ?? '');
    const models = await client.models.list();
    const ids = new Set<string>();
    for await (const model of models) {
      ids.add(model.id);
    }
    debug(`Fetched ${ids.size} available ElizaCloud models`);
    return ids;
  } catch (err) {
    debug('Failed to fetch ElizaCloud models list', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set();
  }
}

/**
 * Probe one ElizaCloud model with a minimal chat request.
 * Returns 'ok' if the model is usable, 'slow_pool' if the backend says it's not in the slow pool
 * (e.g. "switch to auto"), 'error' for other failures (network, auth, etc.).
 * Used at startup to drop models that would fail on first real request.
 */
export async function probeElizaCloudModel(apiKey: string, model: string): Promise<'ok' | 'slow_pool' | 'error'> {
  try {
    const client = createElizaCloudOpenAIClient(apiKey?.trim() ?? '');
    await client.chat.completions.create({
      model,
      messages: [{ role: 'user', content: 'Hi' }],
      max_tokens: 5,
    });
    return 'ok';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const ctx = getElizaCloudErrorContext(err);
    const bodyStr = ctx.body != null ? JSON.stringify(ctx.body) : '';
    const combined = `${msg} ${bodyStr}`;
    if (/not available in the slow pool|switch to auto/i.test(combined)) {
      return 'slow_pool';
    }
    return 'error';
  }
}

/**
 * Cheap models for low-stakes tasks (commit messages, dismissal comments).
 *
 * WHY: Sonnet ($3/$15 per MTok) is overkill for generating a one-line commit
 * message or a 120-char dismissal comment. Haiku ($1/$5 per MTok) and
 * GPT-4o-mini ($0.15/$0.6 per MTok) produce equivalent results for constrained
 * text generation — the output is a single formatted sentence, not multi-step
 * code reasoning. This saves ~66-95% per call with zero quality impact.
 *
 * WHY per-provider map: The model name format differs between providers.
 * Anthropic uses versioned names, OpenAI uses its own naming scheme.
 * ElizaCloud proxies to OpenAI models.
 */
const CHEAP_MODELS: Record<string, string> = {
  anthropic: 'claude-haiku-4-5-20251001',
  openai: 'gpt-4o-mini',
  elizacloud: 'openai/gpt-4o-mini',               // ElizaCloud uses owner/model IDs
  /** WHY: @elizaos/plugin-nvidiacloud defaults — fast instruct for small calls. */
  nvidiacloud: 'meta/llama-3.1-8b-instruct',
  /** WHY: Widely routed on OpenRouter for cheap completions. */
  openrouter: 'openai/gpt-4o-mini',
};

/** Return the fast/cheap model for the provider (for split-plan, dedup, etc.). WHY exported: split-plan uses it when SPLIT_PLAN_LLM_MODEL is unset to avoid 504 timeouts. */
export function getCheapModelForProvider(provider: string): string | undefined {
  return CHEAP_MODELS[provider];
}
