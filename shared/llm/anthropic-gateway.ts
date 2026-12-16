/**
 * Anthropic Messages API origin (official API or any compatible proxy).
 *
 * WHY custom origins use raw `fetch`: the official `@anthropic-ai/sdk` sends
 * `User-Agent: Anthropic/JS` and `x-stainless-*` headers; some reverse proxies
 * Cloudflare-403 those. Official **`api.anthropic.com`** still uses the SDK.
 *
 * Custom origins authenticate with **`Authorization: Bearer`**
 * (`ANTHROPIC_AUTH_TOKEN`, else `ANTHROPIC_API_KEY`). Official API uses **`x-api-key`**.
 */
import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_ANTHROPIC_MODEL } from '../constants.js';

/** Official Anthropic API origin (SDK default; paths are `/v1/messages`, `/v1/models`). */
export const ANTHROPIC_API_DEFAULT_BASE_URL = 'https://api.anthropic.com';

/** Browser-ish UA — not `Anthropic/JS` (Cloudflare 403 on some proxies). */
const PRR_ANTHROPIC_USER_AGENT = 'prr';

export function isExplicitAnthropicProvider(raw?: string | null): boolean {
  return (raw ?? '').trim().toLowerCase() === 'anthropic';
}

export function normalizeAnthropicBaseUrl(raw: string): string {
  return raw.trim().replace(/\/$/, '').replace(/\/v1$/i, '');
}

export function getAnthropicApiBaseUrl(): string {
  const raw = process.env.ANTHROPIC_BASE_URL?.trim();
  if (raw) return normalizeAnthropicBaseUrl(raw);
  return ANTHROPIC_API_DEFAULT_BASE_URL;
}

export function isCustomAnthropicGateway(): boolean {
  return getAnthropicApiBaseUrl() !== ANTHROPIC_API_DEFAULT_BASE_URL;
}

/** Prefer Bearer token for proxies; official clients still use `ANTHROPIC_API_KEY`. */
export function getAnthropicCredential(): string | undefined {
  const auth = process.env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (auth) return auth;
  return process.env.ANTHROPIC_API_KEY?.trim() || undefined;
}

export function hasAnthropicCredential(): boolean {
  return !!getAnthropicCredential();
}

/**
 * Custom gateways: keep credential on **`ANTHROPIC_AUTH_TOKEN`** and drop
 * **`ANTHROPIC_API_KEY`** so the Anthropic SDK (if constructed) cannot send `x-api-key`.
 */
export function applyCustomAnthropicGatewayCredentialEnv(): void {
  if (!isCustomAnthropicGateway()) return;
  const cred = getAnthropicCredential();
  if (cred) process.env.ANTHROPIC_AUTH_TOKEN = cred;
  delete process.env.ANTHROPIC_API_KEY;
}

export function anthropicRequestHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
    'user-agent': PRR_ANTHROPIC_USER_AGENT,
  };
  if (isCustomAnthropicGateway()) {
    headers.authorization = `Bearer ${token}`;
  } else {
    headers['x-api-key'] = token;
  }
  return headers;
}

export function createAnthropicClient(apiKey: string): Anthropic {
  const key = apiKey.trim();
  return new Anthropic({
    apiKey: key,
    baseURL: getAnthropicApiBaseUrl(),
  });
}

export interface AnthropicMessagesHttpResult {
  content: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens?: number;
    cacheReadInputTokens?: number;
  };
}

/** Cap so a typo cannot wait hours (15 extra × ~60s). */
const ANTHROPIC_HTTP_RETRIES_CAP = 15;
const warnedInvalidAnthropicHttpRetries = new Set<string>();

/** WHY 4: one Cloudflare 524 is common on large POSTs; 0 extra (old LLMClient) aborted the run. */
function anthropicHttpRetriesFallback(): number {
  return 4;
}

function warnInvalidAnthropicHttpRetriesOnce(raw: string): void {
  if (warnedInvalidAnthropicHttpRetries.has(raw)) return;
  warnedInvalidAnthropicHttpRetries.add(raw);
  console.warn(
    `[PRR] PRR_ANTHROPIC_HTTP_RETRIES=${JSON.stringify(raw)} is invalid (use integer 0–${ANTHROPIC_HTTP_RETRIES_CAP.toLocaleString()}); using default ${anthropicHttpRetriesFallback().toLocaleString()}.`,
  );
}

export function clearInvalidAnthropicHttpRetriesWarnDedupeForTests(): void {
  warnedInvalidAnthropicHttpRetries.clear();
}

/**
 * Extra 5xx/524 attempts inside LLMClient.complete for Anthropic (index 0..N → N+1 HTTP tries).
 * WHY default 4: custom Cloudflare proxies often 524 on large Messages POSTs; one shot dumps HTML and kills the run.
 */
export function getAnthropicHttpMaxRetries(): number {
  const raw = process.env.PRR_ANTHROPIC_HTTP_RETRIES?.trim();
  if (raw != null && raw !== '') {
    if (!/^\d+$/.test(raw)) {
      warnInvalidAnthropicHttpRetriesOnce(raw);
      return anthropicHttpRetriesFallback();
    }
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n <= ANTHROPIC_HTTP_RETRIES_CAP) return n;
    warnInvalidAnthropicHttpRetriesOnce(raw);
    return anthropicHttpRetriesFallback();
  }
  return anthropicHttpRetriesFallback();
}

/** Backoff between Anthropic gateway retries. 524 is an origin timeout — wait longer than a blip 500. */
export function getAnthropicRetryBackoffMs(): number[] {
  const raw = process.env.PRR_ANTHROPIC_RETRY_BACKOFF_MS?.trim();
  if (raw) {
    const parts = raw.split(',').map((s) => Number(s.trim()));
    if (parts.length > 0 && parts.every((n) => Number.isFinite(n) && n >= 0)) return parts;
  }
  return [15_000, 30_000, 45_000, 60_000];
}

/**
 * Parse Retry-After (seconds or HTTP-date). Cap 120s.
 * WHY: 429 without honoring the header burns the remaining quota; unbounded wait looks hung.
 */
export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header?.trim()) return undefined;
  const sec = Number(header.trim());
  if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1000, 120_000);
  const when = Date.parse(header);
  if (!Number.isNaN(when)) return Math.min(Math.max(0, when - Date.now()), 120_000);
  return undefined;
}

/** WHY: Cloudflare 524 bodies are full HTML; dumping 800 chars hides the actual status. */
export function summarizeAnthropicErrorBody(raw: string): string {
  const t = raw.trim();
  if (!t) return '(empty body)';
  if (/<!DOCTYPE/i.test(t) || /<html[\s>]/i.test(t)) {
    const title = t.match(/<title[^>]*>([^<]+)/i)?.[1]?.replace(/\s+/g, ' ').trim();
    const cf = t.match(/\b(52[0-4]:\s*[^\n<]+)/i)?.[1]?.trim();
    return title || cf || 'HTML error page (Cloudflare/gateway timeout)';
  }
  return t.slice(0, 400).replace(/\s+/g, ' ').trim();
}

/**
 * Numeric statuses worth another POST.
 * WHY include 52x/529: Cloudflare/Anthropic overload, not application 4xx.
 * WHY 0: fetch threw (network); treat like 5xx, not like 401.
 */
export function isRetryableAnthropicHttpStatus(status: number): boolean {
  if (status === 0 || status === 408 || status === 425 || status === 429) return true;
  if (status === 529) return true;
  if (status >= 500 && status <= 599) return true;
  return false;
}

export class AnthropicHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(opts: { status: number; url: string; body: string; retryAfterMs?: number }) {
    const summary = summarizeAnthropicErrorBody(opts.body);
    super(`Anthropic messages HTTP ${opts.status} at ${opts.url}: ${summary}`);
    this.name = 'AnthropicHttpError';
    this.status = opts.status;
    // WHY HTML ⇒ retryable: some proxies return 200 + error page; numeric 5xx alone would still kill the run.
    this.retryable =
      isRetryableAnthropicHttpStatus(opts.status) || /<!DOCTYPE|<html[\s>]/i.test(opts.body);
    // WHY Retry-After only for 429: Cloudflare 524 HTML often sends Retry-After: 120;
    // waiting 8 minutes then POSTing the same oversized body 524s again.
    this.retryAfterMs = opts.status === 429 ? opts.retryAfterMs : undefined;
  }
}

/**
 * Shared predicate for LLMClient + llm-api.
 * WHY AbortError is false: user/signal cancel must not become another 60s sleep.
 * WHY 401 regex excludes 52x: "HTTP 524" must not match as auth.
 */
export function isRetryableAnthropicFailure(e: unknown): boolean {
  if (e instanceof AnthropicHttpError) return e.retryable;
  if (e instanceof Error && (e.name === 'AbortError' || /aborted/i.test(e.message))) return false;
  const status = (e as { status?: number })?.status;
  if (typeof status === 'number') {
    if (status === 401 || status === 403 || status === 404 || status === 400 || status === 413) return false;
    if (isRetryableAnthropicHttpStatus(status)) return true;
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/401|403|invalid.?api.?key|authentication/i.test(msg) && !/\b52[0-4]\b/.test(msg)) return false;
  return /408|425|429|500|502|503|504|52[0-4]|529|overloaded|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|network/i.test(
    msg
  );
}

/** WHY default stream: Cloudflare 524 is origin silence (~100s). SSE sends bytes before generation finishes. */
export function shouldStreamAnthropicMessages(): boolean {
  const raw = process.env.PRR_ANTHROPIC_STREAM?.trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  return true;
}

type AnthropicMessageJson = {
  content?: Array<{ type?: string; text?: string; thinking?: string }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
};

function resultFromAnthropicJson(json: AnthropicMessageJson): AnthropicMessagesHttpResult {
  const content = (json.content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('');
  const usage = json.usage ?? {};
  return {
    content,
    usage: {
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheCreationInputTokens: usage.cache_creation_input_tokens || undefined,
      cacheReadInputTokens: usage.cache_read_input_tokens || undefined,
    },
  };
}

/**
 * Parse Anthropic Messages SSE (`stream: true`).
 * WHY: custom CF proxies 524 if the origin holds the JSON until decode completes.
 */
export function parseAnthropicMessagesSse(raw: string): AnthropicMessagesHttpResult {
  let content = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheCreationInputTokens: number | undefined;
  let cacheReadInputTokens: number | undefined;
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('');
    if (!data || data === '[DONE]') continue;
    let ev: {
      type?: string;
      error?: { message?: string };
      delta?: { type?: string; text?: string };
      usage?: { input_tokens?: number; output_tokens?: number };
      message?: AnthropicMessageJson;
    };
    try {
      ev = JSON.parse(data) as typeof ev;
    } catch {
      continue;
    }
    if (ev.type === 'error') {
      throw new AnthropicHttpError({
        status: 500,
        url: 'sse',
        body: ev.error?.message || data,
      });
    }
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
      content += ev.delta.text;
    }
    if (ev.type === 'message_start' && ev.message?.usage) {
      inputTokens = ev.message.usage.input_tokens ?? inputTokens;
      cacheCreationInputTokens = ev.message.usage.cache_creation_input_tokens || undefined;
      cacheReadInputTokens = ev.message.usage.cache_read_input_tokens || undefined;
    }
    if (ev.type === 'message_delta' && ev.usage) {
      outputTokens = ev.usage.output_tokens ?? outputTokens;
    }
  }
  return {
    content,
    usage: {
      inputTokens,
      outputTokens,
      cacheCreationInputTokens,
      cacheReadInputTokens,
    },
  };
}

/**
 * One Messages POST (no retry here).
 * WHY retries live in LLMClient / llm-api: AbortSignal and 429 outer loops already exist there;
 * duplicating sleep in fetch would stack delays and ignore complete() cancellation.
 * WHY stream by default: Cloudflare 524 is no bytes from origin for ~100s; JSON-until-done loses that race.
 */
export async function postAnthropicMessages(opts: {
  token: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<AnthropicMessagesHttpResult> {
  const url = `${getAnthropicApiBaseUrl()}/v1/messages`;
  const stream = opts.body.stream === false ? false : shouldStreamAnthropicMessages();
  const payload: Record<string, unknown> = { ...opts.body };
  if (stream) payload.stream = true;
  else delete payload.stream;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: anthropicRequestHeaders(opts.token),
      body: JSON.stringify(payload),
      signal: opts.signal,
    });
  } catch (e) {
    if (opts.signal?.aborted || (e instanceof Error && e.name === 'AbortError')) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw new AnthropicHttpError({
      status: 0,
      url,
      body: `network error: ${msg}`,
    });
  }
  const text = await res.text();
  if (!res.ok) {
    throw new AnthropicHttpError({
      status: res.status,
      url,
      body: text,
      retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
    });
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    let json: AnthropicMessageJson;
    try {
      json = JSON.parse(text) as AnthropicMessageJson;
    } catch {
      throw new AnthropicHttpError({
        status: res.status,
        url,
        body: text || '(non-JSON success body)',
      });
    }
    return resultFromAnthropicJson(json);
  }
  if (stream || trimmed.includes('event:') || trimmed.includes('data:')) {
    return parseAnthropicMessagesSse(text);
  }
  throw new AnthropicHttpError({
    status: res.status,
    url,
    body: text || '(non-JSON success body)',
  });
}

/**
 * Output token ceiling for Messages API. Required field; keep it high so reasoning and
 * structured XML are not truncated. You pay for generated tokens, not this budget.
 * WHY 64K: current Sonnet/Haiku/Opus output cap. Opus + extended thinking may use 128K.
 * WHY 4K only for original claude-3 (not 3.5): those models 400 above 4096.
 */
export function getAnthropicMaxOutputTokens(model: string, thinkingBudget?: number): number {
  if (/claude-3-haiku|claude-3-sonnet|claude-3-opus/.test(model) && !/claude-3-5|claude-3\.5/.test(model)) {
    return 4096;
  }
  if (thinkingBudget && model.includes('opus')) return 128_000;
  return 64_000;
}

/** Rotation when GET /v1/models fails: pin env models first, then official snapshots. */
export function getAnthropicRotationFallbackModels(configuredModel?: string): string[] {
  const pinned = [
    configuredModel,
    process.env.PRR_LLM_MODEL,
    process.env.PRR_VERIFIER_MODEL,
    process.env.PRR_FINAL_AUDIT_MODEL,
  ]
    .map((s) => s?.trim())
    .filter((s): s is string => !!s);
  const extras = [DEFAULT_ANTHROPIC_MODEL, 'claude-haiku-4-5-20251001'];
  const out: string[] = [];
  for (const id of [...pinned, ...extras]) {
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}
