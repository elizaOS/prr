/**
 * Anthropic gateway: origin/auth, HTML 524 summarization, retry predicates.
 * WHY these tests: a 524 HTML dump used to abort review/verify; predicates must not treat 401 as retryable or 524 as auth.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ANTHROPIC_API_DEFAULT_BASE_URL,
  AnthropicHttpError,
  anthropicRequestHeaders,
  getAnthropicApiBaseUrl,
  getAnthropicHttpMaxRetries,
  getAnthropicRotationFallbackModels,
  getAnthropicMaxOutputTokens,
  isCustomAnthropicGateway,
  isExplicitAnthropicProvider,
  isRetryableAnthropicFailure,
  isRetryableAnthropicHttpStatus,
  normalizeAnthropicBaseUrl,
  parseRetryAfterMs,
  parseAnthropicMessagesSse,
  postAnthropicMessages,
  summarizeAnthropicErrorBody,
} from '../shared/llm/anthropic-gateway.js';
import { fetchAvailableAnthropicModels } from '../tools/prr/llm/provider-probes.js';
import { LLMAPIRunner } from '../shared/runners/llm-api.js';

const ENV_KEYS = [
  'PRR_LLM_PROVIDER',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ELIZACLOUD_API_KEY',
  'PRR_LLM_MODEL',
  'PRR_VERIFIER_MODEL',
  'PRR_FINAL_AUDIT_MODEL',
  'PRR_ANTHROPIC_HTTP_RETRIES',
  'CI',
] as const;

const original: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let origFetch: typeof globalThis.fetch | undefined;

describe('anthropic custom ANTHROPIC_BASE_URL', () => {
  beforeAll(() => {
    for (const k of ENV_KEYS) original[k] = process.env[k];
    origFetch = globalThis.fetch;
  });

  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      const v = original[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (origFetch) globalThis.fetch = origFetch;
  });

  it('normalizes trailing /v1 on ANTHROPIC_BASE_URL', () => {
    expect(normalizeAnthropicBaseUrl('https://gateway.example.test/v1/')).toBe(
      'https://gateway.example.test',
    );
  });

  it('custom origin uses Bearer and a non-SDK User-Agent', () => {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.test';
    const h = anthropicRequestHeaders('tok');
    expect(h.authorization).toBe('Bearer tok');
    expect(h['x-api-key']).toBeUndefined();
    expect(h['user-agent']).toBe('prr');
  });

  it('official origin uses x-api-key', () => {
    const h = anthropicRequestHeaders('sk-ant-test');
    expect(h['x-api-key']).toBe('sk-ant-test');
    expect(h.authorization).toBeUndefined();
  });

  it('uses ANTHROPIC_BASE_URL when set', () => {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.test/v1';
    expect(getAnthropicApiBaseUrl()).toBe('https://gateway.example.test');
    expect(isCustomAnthropicGateway()).toBe(true);
  });

  it('max_tokens stays a high ceiling except original claude-3', () => {
    expect(getAnthropicMaxOutputTokens('claude-sonnet-5')).toBe(64_000);
    expect(getAnthropicMaxOutputTokens('claude-opus-4-8', 10_000)).toBe(128_000);
    expect(getAnthropicMaxOutputTokens('claude-3-haiku-20240307')).toBe(4096);
  });

  it('defaults to the official Anthropic origin', () => {
    expect(getAnthropicApiBaseUrl()).toBe(ANTHROPIC_API_DEFAULT_BASE_URL);
    expect(isCustomAnthropicGateway()).toBe(false);
  });

  it('rotation fallback pins env models then official snapshots', () => {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.test';
    process.env.PRR_LLM_MODEL = 'my-proxy-sonnet';
    const list = getAnthropicRotationFallbackModels('my-proxy-sonnet');
    expect(list[0]).toBe('my-proxy-sonnet');
    expect(list).toContain('claude-sonnet-4-5-20250929');
  });

  it('fetchAvailableAnthropicModels uses ANTHROPIC_BASE_URL when set', async () => {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.test';
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ data: [{ id: 'custom-sonnet' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const ids = await fetchAvailableAnthropicModels('proxy-key');
    expect(ids.has('custom-sonnet')).toBe(true);
    expect(seen[0]).toMatch(/^https:\/\/gateway\.example\.test\/v1\/models/);
  });

  it('fetchAvailableAnthropicModels uses the official origin when ANTHROPIC_BASE_URL is unset', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ data: [], has_more: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    await fetchAvailableAnthropicModels('sk-ant-test');
    expect(seen[0]).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models/);
  });

  it('llm-api treats explicit anthropic as anthropic and does not fall through to ElizaCloud', async () => {
    process.env.PRR_LLM_PROVIDER = 'anthropic';
    process.env.ANTHROPIC_API_KEY = 'ant-key';
    process.env.ELIZACLOUD_API_KEY = 'eliza-should-not-win';
    const r = new LLMAPIRunner();
    const st = await r.checkStatus();
    expect(st.ready).toBe(true);
    expect(r.provider).toBe('anthropic');
    expect(isExplicitAnthropicProvider('anthropic')).toBe(true);
  });

  it('summarizes Cloudflare HTML instead of dumping the page', () => {
    const html = `<!DOCTYPE html><title>shad0w.xyz | 524: A timeout occurred</title><body>huge`;
    expect(summarizeAnthropicErrorBody(html)).toMatch(/524/);
    expect(summarizeAnthropicErrorBody(html)).not.toMatch(/DOCTYPE/);
  });

  it('treats 524 as retryable and 401 as not', () => {
    expect(isRetryableAnthropicHttpStatus(524)).toBe(true);
    expect(isRetryableAnthropicHttpStatus(401)).toBe(false);
    const e524 = new AnthropicHttpError({
      status: 524,
      url: 'https://example.test/v1/messages',
      body: '<!DOCTYPE html><title>524: A timeout occurred</title>',
    });
    expect(e524.message).toMatch(/524/);
    expect(e524.message).not.toMatch(/DOCTYPE/);
    expect(isRetryableAnthropicFailure(e524)).toBe(true);
    const e401 = new AnthropicHttpError({
      status: 401,
      url: 'https://example.test/v1/messages',
      body: '{"error":"no"}',
    });
    expect(isRetryableAnthropicFailure(e401)).toBe(false);
  });

  it('ignores Retry-After on 524 (not 429)', () => {
    const e = new AnthropicHttpError({
      status: 524,
      url: 'https://example.test/v1/messages',
      body: '524',
      retryAfterMs: 120_000,
    });
    expect(e.retryAfterMs).toBeUndefined();
    const r = new AnthropicHttpError({
      status: 429,
      url: 'https://example.test/v1/messages',
      body: 'rate',
      retryAfterMs: 12_000,
    });
    expect(r.retryAfterMs).toBe(12_000);
  });

  it('parses Messages SSE text deltas', () => {
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"usage":{"input_tokens":11}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"#1 DESIRED: yes"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","usage":{"output_tokens":4}}',
      '',
    ].join('\n');
    const r = parseAnthropicMessagesSse(sse);
    expect(r.content).toBe('#1 DESIRED: yes');
    expect(r.usage.inputTokens).toBe(11);
    expect(r.usage.outputTokens).toBe(4);
  });

  it('parseRetryAfterMs reads seconds', () => {
    expect(parseRetryAfterMs('12')).toBe(12_000);
  });

  it('getAnthropicHttpMaxRetries defaults to 4', () => {
    delete process.env.PRR_ANTHROPIC_HTTP_RETRIES;
    delete process.env.CI;
    expect(getAnthropicHttpMaxRetries()).toBe(4);
    process.env.PRR_ANTHROPIC_HTTP_RETRIES = '0';
    expect(getAnthropicHttpMaxRetries()).toBe(0);
  });

  it('postAnthropicMessages throws AnthropicHttpError without HTML dump', async () => {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.test';
    globalThis.fetch = (async () =>
      new Response('<!DOCTYPE html><html><title>shad0w.xyz | 524: A timeout occurred</title></html>', {
        status: 524,
        headers: { 'content-type': 'text/html' },
      })) as typeof fetch;
    await expect(postAnthropicMessages({ token: 'tok', body: { model: 'x' } })).rejects.toMatchObject({
      name: 'AnthropicHttpError',
      status: 524,
      retryable: true,
    });
    try {
      await postAnthropicMessages({ token: 'tok', body: { model: 'x' } });
    } catch (e) {
      expect(String(e)).toMatch(/524/);
      expect(String(e)).not.toMatch(/<!DOCTYPE/i);
    }
  });
});
