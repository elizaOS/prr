/**
 * Configuration module for PRR (PR Review Resolver).
 *
 * Loads configuration from environment variables and .env file.
 * Supports multiple LLM providers (Anthropic, OpenAI) and fixer tools.
 *
 * @module config
 */

import dotenv from 'dotenv';
import chalk from 'chalk';
import { homedir } from 'os';
import { join } from 'path';
import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_ELIZACLOUD_MODEL,
  DEFAULT_NVIDIA_LLM_MODEL,
  DEFAULT_OLLAMA_LLM_MODEL,
  DEFAULT_OPENROUTER_LLM_MODEL,
} from './constants.js';
import { githubCacheFieldsFromEnv } from './github-cache-options.js';
import {
  forceGithubPatAuth,
  hasGithubAppCredentials,
} from './github/app-installation-token.js';

dotenv.config();

/** Supported LLM provider backends */
export type LLMProvider =
  | 'elizacloud'
  | 'anthropic'
  | 'openai'
  | 'nvidiacloud'
  | 'openrouter'
  | 'ollama'
  | 'lmstudio';

/** Available fixer tools that can apply code changes */
export type FixerTool = 'elizacloud' | 'cursor' | 'opencode' | 'claude-code' | 'aider' | 'codex' | 'gemini' | 'junie' | 'goose' | 'openhands' | 'llm-api' | 'auto';

const REAL_FIXER_TOOLS = ['elizacloud', 'cursor', 'opencode', 'claude-code', 'aider', 'codex', 'gemini', 'junie', 'goose', 'openhands', 'llm-api'] as const;
export type RealFixerTool = typeof REAL_FIXER_TOOLS[number];

/** NVIDIA Build key from env (plugin accepts either name). */
export function getNvidiaApiKeyFromEnv(): string | undefined {
  const a = process.env.NVIDIA_API_KEY?.trim();
  const b = process.env.NVIDIA_CLOUD_API_KEY?.trim();
  return a || b || undefined;
}

/**
 * Application configuration loaded from environment.
 */
export interface Config {
  /**
   * GitHub bearer token (PAT or live App installation token).
   * After bindGithubAuth, this is a getter — not a frozen snapshot.
   * WHY getter: ghs_ expires ~1h; Octokit must not keep the first mint.
   */
  githubToken: string;
  /** Live token (same as githubToken after bind). */
  getGithubToken: () => string;
  /** Set by bindGithubAuth. */
  githubAuthMode?: 'pat' | 'app';
  /**
   * App mode: remint if within refresh window.
   * WHY async: mint is HTTP; liveGithubToken stays sync for git/Octokit headers.
   */
  refreshGithubAppToken?: () => Promise<string>;
  /** LLM provider for analysis */
  llmProvider: LLMProvider;
  /** Model name/identifier for the LLM provider */
  llmModel: string;
  /** Optional stronger model for verification (e.g. PRR_VERIFIER_MODEL). When set, batch verification uses this instead of llmModel to reduce false negatives. */
  verifierModel?: string;
  /**
   * Optional model for adversarial final audit only (PRR_FINAL_AUDIT_MODEL).
   * When unset, final audit uses verifierModel ?? llmModel (same as other verify calls that don’t override).
   * WHY: Weak defaults (e.g. qwen) parrot review text vs shown code → false UNFIXED (audit Cycle 65).
   */
  finalAuditModel?: string;
  /** Optional model for split-plan (SPLIT_PLAN_LLM_MODEL). When set, split-plan uses this; when unset, split-plan uses the provider's fast/cheap model to reduce 504 timeouts. */
  splitPlanModel?: string;
  /** ElizaCloud API key (recommended - one key for all models) */
  elizacloudApiKey?: string;
  /** Anthropic API key (required if provider is anthropic) */
  anthropicApiKey?: string;
  /** OpenAI API key (required if provider is openai) */
  openaiApiKey?: string;
  /** NVIDIA Build / NIM API key (required if provider is nvidiacloud) */
  nvidiaApiKey?: string;
  /** OpenRouter API key (required if provider is openrouter) */
  openrouterApiKey?: string;
  /** Ollama placeholder API key (optional; default ollama) when provider is ollama */
  ollamaApiKey?: string;
  /** LM Studio placeholder API key (optional; default lm-studio) when provider is lmstudio */
  lmstudioApiKey?: string;
  /** Default fixer tool to use (auto = detect available) */
  defaultTool?: FixerTool;
  /** Base directory for working directories */
  workdirBase: string;
  /** Extended thinking token budget for Anthropic */
  anthropicThinkingBudget?: number;
  /**
   * Optional GitHub REST/GraphQL getter cache directory (`PRR_GITHUB_CACHE_DIR`).
   * WHY: Repeat sniff/review/prr reads of the same PR should not spend a rate-limit unit each run.
   */
  githubCacheDir?: string;
  /** Max age for a cache hit in ms (`PRR_GITHUB_CACHE_NOT_OLDER_THAN`, e.g. 5m). */
  githubCacheNotOlderThanMs?: number;
}

/**
 * Get environment variable or throw if missing.
 * Trims whitespace/newlines so .env copy-paste doesn't cause 401s.
 *
 * WHY trim: Pasting an API key from a doc or password manager often adds a
 * trailing newline. Without trim, the key is sent with "\n" and providers
 * reject it (401 Unauthorized). Trimming avoids this class of config error.
 *
 * @param key - Environment variable name
 * @returns The trimmed value
 * @throws Error if the variable is not set or empty after trim
 */
function getEnvOrThrow(key: string): string {
  const raw = process.env[key];
  if (raw === undefined || raw === null) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  const value = raw.trim();
  if (!value) {
    throw new Error(`Required environment variable ${key} is empty (or only whitespace). Check your .env file.`);
  }
  return value;
}

/**
 * Get environment variable with fallback default.
 *
 * @param key - Environment variable name
 * @param defaultValue - Value to use if not set
 * @returns The environment variable value or default
 */
function getEnvOrDefault(key: string, defaultValue: string): string {
  const value = process.env[key] ?? defaultValue;
  return value.trim();
}

const VALID_PROVIDERS: LLMProvider[] = [
  'elizacloud',
  'anthropic',
  'openai',
  'nvidiacloud',
  'openrouter',
  'ollama',
  'lmstudio',
];

/**
 * Load and validate application configuration from environment.
 *
 * WHY env + .env: Users expect to set GITHUB_TOKEN and API keys in .env so they
 * aren't in shell history. We load .env via dotenv then read process.env; all
 * keys are trimmed so copy-paste from docs or password managers doesn't add
 * trailing newlines (which cause 401s).
 *
 * Required environment variables:
 * - GITHUB_TOKEN (PAT-only), **or** GITHUB_APP_CLIENT_ID / GITHUB_APP_ID plus PRIVATE_KEY or PRIVATE_KEY_PATH.
 *   WHY GITHUB_TOKEN optional with App: bindGithubAuth mints after owner/repo is known.
 *   WHY not require PATH when a pem exists under auth/: mode selection is explicit env; mint may still scan one pem.
 * - One LLM key for the chosen provider (see README / .env.example)
 *
 * Optional environment variables:
 * - PRR_LLM_PROVIDER: provider id (auto-detects if not set)
 * - PRR_LLM_MODEL: Model name (defaults based on provider)
 * - PRR_VERIFIER_MODEL: Stronger model for verification (recommended when default is weak; reduces false negatives)
 * - PRR_FINAL_AUDIT_MODEL: Model for adversarial final-audit pass only (e.g. anthropic/claude-opus-4.5 when llmModel is a small verifier)
 * - PRR_TOOL: Default fixer tool
 * - PRR_THINKING_BUDGET: Extended thinking token budget
 *
 * @returns Validated configuration object
 * @throws Error if required variables are missing or invalid
 */
export function loadConfig(): Config {
  // Smart auto-detect: check which API key is available, prefer ElizaCloud
  const explicitProvider = process.env.PRR_LLM_PROVIDER;
  let llmProvider: LLMProvider;

  if (explicitProvider) {
    llmProvider = explicitProvider as LLMProvider;
  } else if (process.env.ELIZACLOUD_API_KEY) {
    llmProvider = 'elizacloud';
  } else if (process.env.ANTHROPIC_API_KEY) {
    llmProvider = 'anthropic';
  } else if (process.env.OPENAI_API_KEY) {
    llmProvider = 'openai';
  } else if (process.env.OPENROUTER_API_KEY) {
    llmProvider = 'openrouter';
  } else if (getNvidiaApiKeyFromEnv()) {
    llmProvider = 'nvidiacloud';
  } else {
    llmProvider = 'elizacloud'; // will error below with helpful message
  }

  if (!VALID_PROVIDERS.includes(llmProvider)) {
    throw new Error(
      `Invalid LLM provider: ${llmProvider}. Must be one of: ${VALID_PROVIDERS.join(', ')}`,
    );
  }

  // Parse and validate thinking budget if set
  const thinkingBudgetStr = process.env.PRR_THINKING_BUDGET;
  let thinkingBudget: number | undefined;
  /** Guard absurd values (typos / pasted context sizes). Anthropic budgets are large but not unbounded. */
  const MAX_PRR_THINKING_BUDGET = 500_000;
  if (thinkingBudgetStr) {
    if (!/^\d+$/.test(thinkingBudgetStr)) {
      throw new Error(`Invalid PRR_THINKING_BUDGET: "${thinkingBudgetStr}". Must be a positive integer.`);
    }
    const parsed = Number(thinkingBudgetStr);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error(`Invalid PRR_THINKING_BUDGET: "${thinkingBudgetStr}". Must be a positive integer.`);
    }
    if (parsed > MAX_PRR_THINKING_BUDGET) {
      console.warn(
        `PRR_THINKING_BUDGET ${parsed.toLocaleString()} exceeds max ${MAX_PRR_THINKING_BUDGET.toLocaleString()} — clamping (pill-output: typo guard).`,
      );
      thinkingBudget = MAX_PRR_THINKING_BUDGET;
    } else {
      thinkingBudget = parsed;
    }
  }

  // Default model based on provider
  let defaultModel: string;
  if (llmProvider === 'elizacloud') {
    defaultModel = DEFAULT_ELIZACLOUD_MODEL;
  } else if (llmProvider === 'anthropic') {
    defaultModel = DEFAULT_ANTHROPIC_MODEL;
  } else if (llmProvider === 'nvidiacloud') {
    defaultModel = DEFAULT_NVIDIA_LLM_MODEL;
  } else if (llmProvider === 'openrouter') {
    defaultModel = DEFAULT_OPENROUTER_LLM_MODEL;
  } else if (llmProvider === 'ollama') {
    defaultModel = DEFAULT_OLLAMA_LLM_MODEL;
  } else {
    // openai, lmstudio (lmstudio overrides below), gpt-4o for openai
    // Note: gpt-5.3 does not exist as a general API model (only gpt-5.3-codex for paid ChatGPT)
    defaultModel = llmProvider === 'lmstudio' ? '' : 'gpt-4o';
  }

  const verifierModelRaw = process.env.PRR_VERIFIER_MODEL?.trim();
  const finalAuditModelRaw = process.env.PRR_FINAL_AUDIT_MODEL?.trim();
  const splitPlanModelRaw = process.env.SPLIT_PLAN_LLM_MODEL?.trim();

  let llmModel: string;
  if (llmProvider === 'lmstudio') {
    const rawLm = process.env.PRR_LLM_MODEL?.trim() ?? '';
    if (!rawLm) {
      throw new Error(
        'PRR_LLM_MODEL is required when PRR_LLM_PROVIDER=lmstudio. Set it to the model id shown in LM Studio (Local Server / loaded model), e.g. the id used in /v1/chat/completions.',
      );
    }
    if (!isValidModelName(rawLm)) {
      throw new Error(
        `PRR_LLM_MODEL is not a valid model id for lmstudio (${rawLm.slice(0, 80)}${rawLm.length > 80 ? '…' : ''}). Use the id from LM Studio’s server UI.`,
      );
    }
    llmModel = rawLm;
  } else {
    const llmModelRaw = getEnvOrDefault('PRR_LLM_MODEL', defaultModel);
    llmModel = llmModelRaw;
    if (!isValidModelName(llmModel)) {
      console.warn(
        chalk.yellow(
          `PRR_LLM_MODEL is not a valid model id (${llmModelRaw.slice(0, 80)}${llmModelRaw.length > 80 ? '…' : ''}) — falling back to default for provider.`,
        ),
      );
      llmModel = defaultModel;
    }
  }

  const optionalModel = (envKey: string, raw: string | undefined): string | undefined => {
    const t = raw?.trim();
    if (!t) return undefined;
    if (!isValidModelName(t)) {
      console.warn(
        chalk.yellow(
          `Ignoring ${envKey} — not a valid model id (${t.slice(0, 80)}${t.length > 80 ? '…' : ''}).`,
        ),
      );
      return undefined;
    }
    return t;
  };

  const forcePat = forceGithubPatAuth();
  const appCreds = hasGithubAppCredentials();
  const pat = process.env.GITHUB_TOKEN?.trim() ?? '';
  if (forcePat || !appCreds) {
    if (!pat) {
      throw new Error(
        'Missing required environment variable: GITHUB_TOKEN (or set GITHUB_APP_CLIENT_ID / GITHUB_APP_ID and a private key)',
      );
    }
  }

  const initialToken = pat;
  const config: Config = {
    githubToken: initialToken,
    getGithubToken: () => {
      const live = config.githubToken;
      if (!live) {
        throw new Error('GitHub token not bound; call bindGithubAuth after parsing owner/repo');
      }
      return live;
    },
    llmProvider,
    llmModel,
    verifierModel: optionalModel('PRR_VERIFIER_MODEL', verifierModelRaw),
    finalAuditModel: optionalModel('PRR_FINAL_AUDIT_MODEL', finalAuditModelRaw),
    splitPlanModel: optionalModel('SPLIT_PLAN_LLM_MODEL', splitPlanModelRaw),
    defaultTool: validateTool(getEnvOrDefault('PRR_TOOL', 'auto')),
    workdirBase: join(homedir(), '.prr', 'work'),
    anthropicThinkingBudget: thinkingBudget,
    ...githubCacheFieldsFromEnv(),
  };

  // Validate API key exists for chosen provider
  if (llmProvider === 'elizacloud') {
    config.elizacloudApiKey = getEnvOrThrow('ELIZACLOUD_API_KEY');
  } else if (llmProvider === 'anthropic') {
    const cred = process.env.ANTHROPIC_AUTH_TOKEN?.trim() || process.env.ANTHROPIC_API_KEY?.trim();
    if (!cred) {
      throw new Error('Missing ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY for PRR_LLM_PROVIDER=anthropic.');
    }
    config.anthropicApiKey = cred;
  } else if (llmProvider === 'openai') {
    config.openaiApiKey = getEnvOrThrow('OPENAI_API_KEY');
  } else if (llmProvider === 'nvidiacloud') {
    const nk = getNvidiaApiKeyFromEnv();
    if (!nk) {
      throw new Error(
        'Missing NVIDIA API key for PRR_LLM_PROVIDER=nvidiacloud. Set NVIDIA_API_KEY or NVIDIA_CLOUD_API_KEY in .env.',
      );
    }
    config.nvidiaApiKey = nk;
  } else if (llmProvider === 'openrouter') {
    config.openrouterApiKey = getEnvOrThrow('OPENROUTER_API_KEY');
  } else if (llmProvider === 'ollama') {
    config.ollamaApiKey = getEnvOrDefault('OLLAMA_API_KEY', 'ollama');
  } else if (llmProvider === 'lmstudio') {
    config.lmstudioApiKey = getEnvOrDefault('LMSTUDIO_API_KEY', 'lm-studio');
  }

  // Also pick up the OTHER provider's key if available (optional).
  // WHY: The LLM provider is for verification, but fixer tools may use a
  // different provider (e.g. ElizaCloud for LLM + Codex/OpenAI for fixing).
  // We need all keys to validate model rotation lists at startup.
  // Trim optional keys too so stray newlines don't cause 401.
  if (!config.elizacloudApiKey) {
    const v = process.env.ELIZACLOUD_API_KEY?.trim();
    if (v) config.elizacloudApiKey = v;
  }
  if (!config.openaiApiKey) {
    const v = process.env.OPENAI_API_KEY?.trim();
    if (v) config.openaiApiKey = v;
  }
  if (!config.anthropicApiKey) {
    const v = process.env.ANTHROPIC_AUTH_TOKEN?.trim() || process.env.ANTHROPIC_API_KEY?.trim();
    if (v) config.anthropicApiKey = v;
  }
  if (!config.nvidiaApiKey) {
    const v = getNvidiaApiKeyFromEnv();
    if (v) config.nvidiaApiKey = v;
  }
  if (!config.openrouterApiKey) {
    const v = process.env.OPENROUTER_API_KEY?.trim();
    if (v) config.openrouterApiKey = v;
  }
  if (!config.ollamaApiKey) {
    const v = process.env.OLLAMA_API_KEY?.trim();
    if (v) config.ollamaApiKey = v;
  }
  if (!config.lmstudioApiKey) {
    const v = process.env.LMSTUDIO_API_KEY?.trim();
    if (v) config.lmstudioApiKey = v;
  }

  if (
    process.env.PRR_DISABLE_MODEL_CATALOG_SOLVABILITY?.trim() === '1' &&
    process.env.PRR_DISABLE_MODEL_CATALOG_AUTOHEAL?.trim() === '1'
  ) {
    console.warn(
      chalk.yellow(
        'Both PRR_DISABLE_MODEL_CATALOG_SOLVABILITY and PRR_DISABLE_MODEL_CATALOG_AUTOHEAL are set — catalog dismissal and auto-heal for stale model-id bot advice are off; those threads may enter the fix loop.',
      ),
    );
  }

  return config;
}


/**
 * Pattern for validating model names.
 * Allows alphanumeric, dots, underscores, hyphens, colons, and forward slashes
 * (provider-prefixed names like "anthropic/claude-3-opus", Ollama/LM Studio tags like "llama3.2:latest").
 * Rejects `//` and other ambiguous slash runs.
 */
export const MODEL_NAME_PATTERN = /^(?!.*\/\/)[A-Za-z0-9._\/:-]+$/;

/** Max length for env-supplied model ids (defense against garbage / paste errors). */
export const MODEL_NAME_MAX_LENGTH = 200;

/**
 * Validate that a model name is safe and well-formed.
 *
 * WHY: Model names are passed to external tools and could be a vector
 * for command injection if not validated. This is defense-in-depth.
 *
 * @param model - Model name to validate
 * @returns True if model name matches expected pattern
 */
export function isValidModelName(model: string): boolean {
  if (!model || model.length > MODEL_NAME_MAX_LENGTH) return false;
  return MODEL_NAME_PATTERN.test(model);
}

/**
 * Validate and cast a tool string to FixerTool type.
 *
 * @param tool - Tool name to validate
 * @returns Validated FixerTool value
 * @throws Error if tool is not a valid option
 */
export function validateTool(tool: string): FixerTool {
  if (tool === 'auto') {
    // NOTE: 'auto' is a meta-value for auto-detection; resolve before storing or running as a real tool.
    return tool;
  }

  // If not 'auto', ensure it's one of the real fixer tools and cast appropriately.
  return validateRealTool(tool) as FixerTool;
}

/**
 * Validate a real fixer tool name (not 'auto').
 *
 * WHY: 'auto' is a meta-value for auto-detection, not an actual tool.
 * This function ensures only real tools are used when a specific tool is required.
 */
export function validateRealTool(tool: string): RealFixerTool {
  if (!REAL_FIXER_TOOLS.includes(tool as RealFixerTool)) {
    throw new Error(`Invalid real tool: ${tool}. Must be one of: ${REAL_FIXER_TOOLS.join(', ')}`);
  }
  return tool as RealFixerTool;
}
