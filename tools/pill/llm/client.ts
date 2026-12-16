/**
 * LLM client for pill: story-read / assembly LLM calls and audit **`chat.completions`** (or Anthropic messages).
 * Supports Anthropic, OpenAI, ElizaCloud, NVIDIA Cloud, OpenRouter.
 * WHY **`openAiCompatMaxOutputFields`**: NVIDIA and OpenRouter **`/v1/chat/completions`** stacks typically
 * expect **`max_tokens`**; ElizaCloud/OpenAI use **`max_completion_tokens`** — shared helper keeps pill aligned
 * with PRR transport and **`llm-api`** (**`shared/llm/openai-compat-chat-params.ts`**).
 */
import type Anthropic from '@anthropic-ai/sdk';
import { createAnthropicClient, getAnthropicApiBaseUrl, isCustomAnthropicGateway, postAnthropicMessages, getAnthropicMaxOutputTokens } from '../../../shared/llm/anthropic-gateway.js';
import OpenAI from 'openai';
import type { PillConfig } from '../types.js';
import { openAiChatCompletionContentToString } from '../../../shared/llm/openai-chat-content.js';
import { openAiCompatMaxOutputFields } from '../../../shared/llm/openai-compat-chat-params.js';
import { createLmStudioOpenAIClient } from '../../../shared/llm/lmstudio.js';
import { createNvidiaCloudOpenAIClient } from '../../../shared/llm/nvidiacloud.js';
import { createOllamaOpenAIClient } from '../../../shared/llm/ollama.js';
import { createOpenRouterOpenAIClient } from '../../../shared/llm/openrouter.js';
import {
  LMSTUDIO_OPENAI_COMPAT_BASE_URL,
  NVIDIA_API_BASE_URL,
  OLLAMA_OPENAI_COMPAT_BASE_URL,
  OPENROUTER_API_BASE_URL,
} from '../../../shared/constants.js';
import { debugPrompt, debugPromptError, debugResponse } from '../logger.js';

const ELIZACLOUD_API_BASE_URL = 'https://elizacloud.ai/api/v1';

const OPENAI_CHAT_URL = 'https://api.openai.com/v1/chat/completions';

/** Build a short, safe summary of the request body for error messages.
 * WHY: On 500/timeout, logging full prompt would be huge and might contain PII; length + model + short preview is enough to debug. */
function roughBodySummary(prompt: string, model: string, maxPreview = 200): string {
  const len = prompt.length;
  let preview = len <= maxPreview ? prompt : prompt.slice(0, maxPreview) + '...';
  preview = preview.replace(/\s+/g, ' ').trim();
  return `length: ${len} chars, model: ${model}. Preview: ${preview}`;
}

/** Append response headers to error message; when requestContext is provided, include URL and rough POST body.
 * WHY URL + body on 500: debugging provider failures (e.g. gateway 500) without a proxy; knowing which URL and
 * what we sent (length, model, preview) makes it easier to correlate with provider logs or retry safely. */
function formatErrorWithHeaders(
  err: unknown,
  requestContext?: { url: string; method: string; bodySummary?: string }
): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const parts: string[] = [msg];
  if (requestContext) {
    parts.push(`\nRequest URL: ${requestContext.url}`);
    parts.push(`Request method: ${requestContext.method}`);
    if (requestContext.bodySummary) {
      parts.push(`Request body (rough): ${requestContext.bodySummary}`);
    }
  }
  const withHeaders = err as { headers?: { forEach?(cb: (v: string, k: string) => void): void } | Record<string, string> };
  const raw = withHeaders?.headers;
  if (raw) {
    const lines: string[] = [];
    try {
      if (typeof (raw as { forEach?: (cb: (v: string, k: string) => void) => void }).forEach === 'function') {
        (raw as { forEach: (cb: (v: string, k: string) => void) => void }).forEach((v, k) => lines.push(`${k}: ${v}`));
      } else if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) lines.push(`${k}: ${v}`);
      }
    } catch {
      // ignore
    }
    if (lines.length) parts.push('\nResponse headers:\n' + lines.join('\n'));
  }
  const out = parts.join('\n');
  return new Error(out);
}

function sanitizeForJson(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD'
  );
}

/** ElizaCloud: OpenAI-compatible API with X-API-Key header. */
function createElizaCloudOpenAIClient(apiKey: string): OpenAI {
  const key = apiKey.trim();
  const elizaFetch = (input: string | URL | Request, init?: RequestInit) => {
    const opts = init ?? {};
    const headers = new Headers(opts.headers ?? {});
    headers.delete('Authorization');
    headers.set('X-API-Key', key);
    return fetch(input, { ...opts, headers });
  };
  return new OpenAI({
    apiKey: key,
    baseURL: ELIZACLOUD_API_BASE_URL,
    fetch: elizaFetch as any,
  });
}

export interface LLMResponse {
  content: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export class LLMClient {
  private provider: PillConfig['llmProvider'];
  private model: string;
  private anthropic: Anthropic | null = null;
  private anthropicToken: string | null = null;
  private openai: OpenAI | null = null;

  constructor(config: PillConfig) {
    this.provider = config.llmProvider;
    this.model = config.auditModel;
    if (config.llmProvider === 'anthropic') {
      if (!config.anthropicApiKey) throw new Error('Anthropic API key required but not set');
      this.anthropicToken = config.anthropicApiKey;
      if (!isCustomAnthropicGateway()) {
        this.anthropic = createAnthropicClient(config.anthropicApiKey);
      }
    } else if (config.llmProvider === 'elizacloud') {
      if (!config.elizacloudApiKey) throw new Error('ElizaCloud API key required but not set');
      this.openai = createElizaCloudOpenAIClient(config.elizacloudApiKey);
    } else if (config.llmProvider === 'openai') {
      if (!config.openaiApiKey) throw new Error('OpenAI API key required but not set');
      this.openai = new OpenAI({ apiKey: config.openaiApiKey });
    } else if (config.llmProvider === 'nvidiacloud') {
      if (!config.nvidiaApiKey) throw new Error('NVIDIA API key required but not set');
      this.openai = createNvidiaCloudOpenAIClient(config.nvidiaApiKey);
    } else if (config.llmProvider === 'openrouter') {
      if (!config.openrouterApiKey) throw new Error('OpenRouter API key required but not set');
      this.openai = createOpenRouterOpenAIClient(config.openrouterApiKey);
    } else if (config.llmProvider === 'ollama') {
      this.openai = createOllamaOpenAIClient(config.ollamaApiKey ?? 'ollama');
    } else if (config.llmProvider === 'lmstudio') {
      this.openai = createLmStudioOpenAIClient(config.lmstudioApiKey ?? 'lm-studio');
    }
  }

  async complete(
    prompt: string,
    systemPrompt?: string,
    options?: { model?: string }
  ): Promise<LLMResponse> {
    prompt = sanitizeForJson(prompt);
    if (systemPrompt) systemPrompt = sanitizeForJson(systemPrompt);
    const chosenModel = options?.model ?? this.model;

    const fullPrompt = systemPrompt ? `[SYSTEM]\n${systemPrompt}\n\n[USER]\n${prompt}` : prompt;
    const promptSlug = debugPrompt(`pill-${this.provider}`, fullPrompt, { model: chosenModel });

    const is429 = (e: unknown) => (e as { status?: number })?.status === 429;
    const is5xx = (e: unknown) => {
      const s = (e as { status?: number })?.status;
      return s && s >= 500 && s < 600;
    };
    /** Fetch/TLS/socket failures before a normal HTTP response (OpenAI SDK often says "Connection error"). */
    const isTransientConnectionError = (e: unknown): boolean => {
      if (is429(e)) return false;
      const status = (e as { status?: number })?.status;
      if (typeof status === 'number' && status >= 400 && status < 500) return false;
      if (is5xx(e)) return false;
      const msg = e instanceof Error ? e.message : String(e);
      const node = e as NodeJS.ErrnoException;
      const c = node?.cause as NodeJS.ErrnoException | undefined;
      const codes = [node?.code, c?.code].filter(Boolean) as string[];
      if (codes.some((x) => /^(ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|EPIPE)$/i.test(x)))
        return true;
      return /connection error|fetch failed|socket hang up|network request failed|TLS|certificate/i.test(msg);
    };

    const nvidiaBase = (process.env.NVIDIA_BASE_URL?.trim() || NVIDIA_API_BASE_URL).replace(/\/$/, '');
    const openrouterBase = (process.env.OPENROUTER_BASE_URL?.trim() || OPENROUTER_API_BASE_URL).replace(/\/$/, '');
    const ollamaBase = (process.env.OLLAMA_BASE_URL?.trim() || OLLAMA_OPENAI_COMPAT_BASE_URL).replace(/\/$/, '');
    const lmstudioBase = (process.env.LMSTUDIO_BASE_URL?.trim() || LMSTUDIO_OPENAI_COMPAT_BASE_URL).replace(
      /\/$/,
      '',
    );
    const requestUrl =
      this.provider === 'anthropic'
        ? `${getAnthropicApiBaseUrl()}/v1/messages`
        : this.provider === 'elizacloud'
          ? `${ELIZACLOUD_API_BASE_URL}/chat/completions`
          : this.provider === 'nvidiacloud'
            ? `${nvidiaBase}/chat/completions`
            : this.provider === 'openrouter'
              ? `${openrouterBase}/chat/completions`
              : this.provider === 'ollama'
                ? `${ollamaBase}/chat/completions`
                : this.provider === 'lmstudio'
                  ? `${lmstudioBase}/chat/completions`
                  : OPENAI_CHAT_URL;
    const requestContext = {
      url: requestUrl,
      method: 'POST',
      bodySummary: roughBodySummary(fullPrompt, chosenModel),
    };

    const max429Retries = this.provider === 'elizacloud' ? 3 : 2;
    const backoffMs =
      this.provider === 'elizacloud' ? [60_000, 60_000, 60_000] : [2000, 4000, 8000];
    let lastErr: unknown;

    for (let attempt = 0; attempt <= max429Retries; attempt++) {
      try {
        let response: LLMResponse | undefined;
        const maxTransientAttempts = 3;
        transient: for (let transientTry = 0; transientTry < maxTransientAttempts; transientTry++) {
          try {
            for (let retry5xx = 0; retry5xx <= 1; retry5xx++) {
              try {
                response =
                  this.provider === 'anthropic'
                    ? await this.completeAnthropic(prompt, systemPrompt, chosenModel)
                    : await this.completeOpenAI(prompt, systemPrompt, chosenModel);
                break;
              } catch (e) {
                if (retry5xx < 1 && is5xx(e)) {
                  await new Promise((r) => setTimeout(r, 10_000));
                  continue;
                }
                throw e;
              }
            }
            break transient;
          } catch (e) {
            if (transientTry < maxTransientAttempts - 1 && isTransientConnectionError(e)) {
              const waitMs = 2000 * (transientTry + 1);
              await new Promise((r) => setTimeout(r, waitMs));
              continue;
            }
            throw e;
          }
        }
        if (!response) throw new Error('LLM request failed');

        debugResponse(promptSlug, `pill-${this.provider}`, response.content, {
          model: chosenModel,
          usage: response.usage,
        });
        return response;
      } catch (err) {
        lastErr = err;
        if (is429(err) && attempt < max429Retries) {
          const wait = backoffMs[attempt] ?? 8000;
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        debugPromptError(promptSlug, `pill-${this.provider}`, msg.slice(0, 12_000), { model: chosenModel });
        throw formatErrorWithHeaders(err, requestContext);
      }
    }
    throw formatErrorWithHeaders(lastErr, requestContext);
  }

  private async completeAnthropic(
    prompt: string,
    systemPrompt?: string,
    model?: string
  ): Promise<LLMResponse> {
    const chosenModel = model ?? this.model;
    if (isCustomAnthropicGateway()) {
      const token = this.anthropicToken || '';
      if (!token) throw new Error('Anthropic API key required but not set');
      // Throws AnthropicHttpError (summarized HTML). WHY no 15s–60s loop here: pill chunks audits; PRR/review own that schedule.
      const http = await postAnthropicMessages({
        token,
        body: {
          model: chosenModel,
          max_tokens: getAnthropicMaxOutputTokens(chosenModel),
          system: systemPrompt ?? 'You are a helpful assistant.',
          messages: [{ role: 'user', content: prompt }],
        },
      });
      return { content: http.content, usage: http.usage };
    }
    if (!this.anthropic) throw new Error('Anthropic client not initialized');
    const response = await this.anthropic.messages.create({
      model: chosenModel,
      max_tokens: 16384,
      system: systemPrompt ?? 'You are a helpful assistant.',
      messages: [{ role: 'user', content: prompt }],
    });
    const content = response.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return {
      content,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
    };
  }

  private async completeOpenAI(
    prompt: string,
    systemPrompt?: string,
    model?: string
  ): Promise<LLMResponse> {
    if (!this.openai) throw new Error('OpenAI client not initialized');
    const chosenModel = model ?? this.model;
    const messages: OpenAI.ChatCompletionMessageParam[] = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: prompt });
    const response = await this.openai.chat.completions.create({
      model: chosenModel,
      messages,
      ...openAiCompatMaxOutputFields(16_384, this.provider),
    });
    const content = openAiChatCompletionContentToString(response.choices[0]?.message?.content);
    return {
      content,
      usage: response.usage
        ? {
            inputTokens: response.usage.prompt_tokens,
            outputTokens: response.usage.completion_tokens,
          }
        : undefined,
    };
  }
}
