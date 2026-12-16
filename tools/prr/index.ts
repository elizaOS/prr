#!/usr/bin/env node
/**
 * PRR entry point: CLI wiring, config load, signal handling, resolver run.
 *
 * WHY initOutputLog() before other console output: We tee console output to ./output.log
 * so every run has a full audit trail; the first tee’d lines are PRR version/revision
 * (see shared/prr-runtime-meta.ts), then log paths.
 * WHY closeOutputLog() before every return/exit: Flush and close the log file
 * so the user can read it immediately; without it the last lines may be lost.
 * WHY API keys on process.env: Spawned fixer tools (Codex, llm-api, etc.) read
 * OPENAI_API_KEY etc. from the environment; loadConfig() may have loaded from
 * .env into config but children don't see config, so we mirror to process.env.
 */

import chalk from 'chalk';
import { loadConfig } from '../../shared/config.js';
import { bindGithubAuth } from '../../shared/github/resolve-token.js';
import { GITHUB_AUTH_NEEDS } from '../../shared/github/app-permissions.js';
import { createCLI, parseArgs } from './cli.js';
import {
  validateElizaCloudKey,
  fetchAvailableElizaCloudModels,
  validateAnthropicKey,
  validateOpenAIKey,
  validateNvidiaCloudKey,
  validateOpenRouterKey,
  validateOllamaReachable,
  validateLmStudioReachable,
} from './llm/client.js';
import { applyCustomAnthropicGatewayCredentialEnv, isCustomAnthropicGateway } from '../../shared/llm/anthropic-gateway.js';
import { ELIZACLOUD_FALLBACK_MODEL, getEffectiveElizacloudSkipModelIds, getEffectiveMaxConcurrentLLM } from '../../shared/constants.js';
import { applyGithubCacheCliEnv } from './github/github-api-cache.js';
import { parsePRUrl } from './github/types.js';
import { PRResolver } from './resolver.js';
import { printToolStatus, checkPrrUpdate, updateAllTools } from './upgrade.js';
import { tidyAllLessons } from './state/lessons-prune.js';
import { initOutputLog, closeOutputLog, getOutputLogPath, getPromptLogPath, debug, setPillEnabled, formatNumber } from '../../shared/logger.js';
import { runPillAfterClosedLogs } from '../pill/after-close-logs.js';
import {
  formatPrrStartupVersionLine,
  shouldSuggestPrrGitShaInCi,
} from '../../shared/prr-runtime-meta.js';
import { isFailureExitReason } from './ui/reporter.js';
import {
  isWeakElizacloudBatchVerifierModelId,
  pickStrongElizaCloudAuditFallback,
} from './elizacloud-final-audit-fallback.js';

// Start output log tee immediately — captures all console output to ./output.log in CWD
try {
  initOutputLog({});
  // First tee'd lines: tool version/revision (package.json + git in prr root, or PRR_GIT_SHA / PRR_SOURCE_COMMIT).
  console.log(chalk.gray(`  ${formatPrrStartupVersionLine()}`));
  if (shouldSuggestPrrGitShaInCi()) {
    console.log(
      chalk.gray(
        `  CI: prr package dir has no .git (normal when prr is a subfolder of another repo). Set PRR_GIT_SHA to the prr commit for reproducible logs; GITHUB_SHA is the host repo, not prr.`,
      ),
    );
  }
  // WHY print at startup: Logs are written to process.cwd(); if the user ran prr from elsewhere they need to see where to find them.
  const outPath = getOutputLogPath();
  const promptPath = getPromptLogPath();
  if (outPath) console.log(chalk.gray(`  Output log:  ${outPath}`));
  if (promptPath) {
    console.log(
      chalk.gray(
        `  Prompts log: ${promptPath} (full prompts when in-process LLM runs; use PRR_DEBUG_PROMPTS=1 for ~/.prr/debug files)`,
      ),
    );
  }
} catch (err) {
  // Non-fatal: log tee unavailable (e.g., read-only CWD), continue without it
  console.warn('Warning: Could not initialize output log:', err);
}

let resolver: PRResolver | null = null;
let isShuttingDown = false;

async function closeOutputLogAndPill(): Promise<void> {
  await closeOutputLog();
  await runPillAfterClosedLogs();
}

async function handleShutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    // Second signal - force exit
    console.log(chalk.red('\nForce exit.'));
    await closeOutputLogAndPill();
    process.exit(1);
  }
  
  isShuttingDown = true;
  
  if (resolver) {
    await resolver.gracefulShutdown();
  }
  
  const logPath = getOutputLogPath();
  if (logPath) {
    console.log(chalk.gray(`\n📄 Full output log: ${logPath}`));
  }
  await closeOutputLogAndPill();

  // Compute signal-specific exit code (128 + signal number)
  // SIGINT (2) -> 130, SIGTERM (15) -> 143
  const signalCodes: Record<string, number> = {
    'SIGINT': 130,   // 128 + 2
    'SIGTERM': 143,  // 128 + 15
    'SIGHUP': 129,   // 128 + 1
    'SIGQUIT': 131,  // 128 + 3
  };
  const exitCode = signalCodes[signal] ?? 128;
  
  process.exit(exitCode);
}

// Set up signal handlers
process.on('SIGINT', () => {
  handleShutdown('SIGINT').catch(err => {
    console.error('Error during shutdown:', err);
    process.exit(1);
  });
});
process.on('SIGTERM', () => {
  handleShutdown('SIGTERM').catch(err => {
    console.error('Error during shutdown:', err);
    process.exit(1);
  });
});

async function main(): Promise<void> {
  try {
    // Parse CLI arguments
    const program = createCLI();
    const { prUrl, options } = parseArgs(program);
    applyGithubCacheCliEnv({
      dir: options.githubCacheDir,
      notOlderThan: options.githubCacheNotOlderThan,
    });
    setPillEnabled(options.pill);

    // Handle --check-tools mode (exit after showing status)
    if (options.checkTools) {
      await printToolStatus();
      await checkPrrUpdate();
      await closeOutputLogAndPill();
      return;
    }

    // Handle --update-tools mode (update all installed tools and exit)
    if (options.updateTools) {
      await updateAllTools();
      await closeOutputLogAndPill();
      return;
    }

    // Handle --tidy-lessons mode (clean up all lesson files and exit)
    if (options.tidyLessons) {
      await tidyAllLessons();
      await closeOutputLogAndPill();
      // Review: early exits are designed to bypass further processing when specific flags are used
      return;
    }

    // Load configuration
    const config = loadConfig();
    const { owner, repo } = parsePRUrl(prUrl);
    await bindGithubAuth(config, {
      owner,
      repo,
      needs: GITHUB_AUTH_NEEDS.prr,
      toolLabel: 'prr',
    });
    applyCustomAnthropicGatewayCredentialEnv();

    // Ensure API keys from config are visible to child processes (e.g. Codex, llm-api).
    // WHY: Spawned fixers read OPENAI_API_KEY etc. from process.env; they don't have access to our config object.
    if (config.openaiApiKey) process.env.OPENAI_API_KEY = config.openaiApiKey;
    if (isCustomAnthropicGateway()) {
      if (config.anthropicApiKey) process.env.ANTHROPIC_AUTH_TOKEN = config.anthropicApiKey;
      delete process.env.ANTHROPIC_API_KEY;
    } else if (config.anthropicApiKey) {
      process.env.ANTHROPIC_API_KEY = config.anthropicApiKey;
    }
    if (config.elizacloudApiKey) process.env.ELIZACLOUD_API_KEY = config.elizacloudApiKey;
    if (config.nvidiaApiKey) {
      process.env.NVIDIA_API_KEY = config.nvidiaApiKey;
      process.env.NVIDIA_CLOUD_API_KEY = config.nvidiaApiKey;
    }
    if (config.openrouterApiKey) process.env.OPENROUTER_API_KEY = config.openrouterApiKey;
    if (config.ollamaApiKey) process.env.OLLAMA_API_KEY = config.ollamaApiKey;
    if (config.lmstudioApiKey) process.env.LMSTUDIO_API_KEY = config.lmstudioApiKey;

    if (config.llmProvider === 'anthropic' && config.anthropicApiKey) {
      await validateAnthropicKey(config.anthropicApiKey);
    }

    // Fail fast if OpenAI key is invalid (only when OpenAI is the active LLM provider)
    if (config.llmProvider === 'openai' && config.openaiApiKey) {
      await validateOpenAIKey(config.openaiApiKey);
    }

    if (config.llmProvider === 'nvidiacloud' && config.nvidiaApiKey) {
      await validateNvidiaCloudKey(config.nvidiaApiKey);
    }
    if (config.llmProvider === 'openrouter' && config.openrouterApiKey) {
      await validateOpenRouterKey(config.openrouterApiKey);
    }
    if (config.llmProvider === 'ollama' && config.ollamaApiKey) {
      await validateOllamaReachable(config.ollamaApiKey);
    }
    if (config.llmProvider === 'lmstudio' && config.lmstudioApiKey) {
      await validateLmStudioReachable(config.lmstudioApiKey);
    }

    // Fail fast if ElizaCloud key is invalid; use an available model if default isn't listed
    if (config.llmProvider === 'elizacloud' && config.elizacloudApiKey) {
      await validateElizaCloudKey(config.elizacloudApiKey);
      const available = await fetchAvailableElizaCloudModels(config.elizacloudApiKey);
      if (available.size > 0 && !available.has(config.llmModel)) {
        const skipSet = new Set<string>(getEffectiveElizacloudSkipModelIds());
        const PREFERRED_ELIZACLOUD_MODELS = [
          'anthropic/claude-sonnet-4-5-20250929',
          ELIZACLOUD_FALLBACK_MODEL,
          // Short names for gateways that don't use owner/ prefix
          'claude-sonnet-4-5-20250929',
          'claude-3-5-sonnet-20241022',
          'claude-3-5-haiku-20241022',
        ];
        const chosen = PREFERRED_ELIZACLOUD_MODELS.find(m => available.has(m) && !skipSet.has(m))
          ?? Array.from(available).filter(m => !skipSet.has(m)).sort()[0]
          ?? Array.from(available).sort()[0];
        config.llmModel = chosen;
        // WHY: Distinguish "no model configured" from "configured model unavailable" (pill-output audit).
        const userSetModel = process.env.PRR_LLM_MODEL?.trim();
        if (userSetModel) {
          console.warn(chalk.yellow(`  Configured model unavailable; using: ${chosen}. Set PRR_LLM_MODEL to pin.`));
        } else {
          console.warn(chalk.yellow(`  No model configured; defaulting to: ${chosen}. Set PRR_LLM_MODEL to pin.`));
        }
      }
      // Cycle 82: gateway substitution (or explicit weak PRR_LLM_MODEL) must not drive adversarial final audit —
      // same id causes false UNFIXED re-queues (AGENTS / README: pin PRR_FINAL_AUDIT_MODEL).
      if (available.size > 0) {
        const skipSet = new Set<string>(getEffectiveElizacloudSkipModelIds());
        const strong = pickStrongElizaCloudAuditFallback(available, skipSet);
        if (
          strong &&
          isWeakElizacloudBatchVerifierModelId(config.llmModel) &&
          !process.env.PRR_FINAL_AUDIT_MODEL?.trim() &&
          !config.finalAuditModel
        ) {
          config.finalAuditModel = strong;
          console.warn(
            chalk.yellow(
              `  Analysis model ${config.llmModel} is weak for adversarial final audit — using ${strong} (PRR_FINAL_AUDIT_MODEL unset). Set PRR_FINAL_AUDIT_MODEL to override.`,
            ),
          );
        }
      }
    }

    // Note: If neither options.tool nor config.defaultTool is set,
    // the resolver will auto-detect the available CLI tool.
    // We only set options.tool from config if it's explicitly configured.
    if (!options.tool && config.defaultTool) {
      options.tool = config.defaultTool;
    }

    const maxConcurrent = getEffectiveMaxConcurrentLLM();
    console.log(chalk.gray(`  LLM concurrency: ${maxConcurrent === 1 ? '1 (default)' : maxConcurrent} — set PRR_MAX_CONCURRENT_LLM to tune`));

    // Create and run resolver
    resolver = new PRResolver(config, options);
    await resolver.run(prUrl);

    const logPath = getOutputLogPath();
    if (logPath) {
      console.log(chalk.gray(`\n📄 Full output log: ${logPath}`));
    }
    await closeOutputLogAndPill();

    const strictFinalAudit =
      process.env.PRR_STRICT_FINAL_AUDIT?.trim() === 'true' || process.env.PRR_STRICT_FINAL_AUDIT === '1';
    if (resolver && strictFinalAudit && resolver.getAuditOverrideCount() > 0) {
      console.warn(
        chalk.yellow(
          `\nStrict final audit: ${formatNumber(resolver.getAuditOverrideCount())} issue(s) kept verified despite audit UNFIXED — exiting with code 2 (PRR_STRICT_FINAL_AUDIT).`,
        ),
      );
      process.exit(2);
    }

    const strictFinalAuditUncertain =
      process.env.PRR_STRICT_FINAL_AUDIT_UNCERTAIN?.trim() === 'true' ||
      process.env.PRR_STRICT_FINAL_AUDIT_UNCERTAIN === '1';
    if (resolver && strictFinalAuditUncertain && resolver.getFinalAuditUncertainCount() > 0) {
      console.warn(
        chalk.yellow(
          `\nStrict final audit (uncertain): ${formatNumber(resolver.getFinalAuditUncertainCount())} issue(s) passed via UNCERTAIN or truncation guard — exiting with code 2 (PRR_STRICT_FINAL_AUDIT_UNCERTAIN).`,
        ),
      );
      process.exit(2);
    }

    if (isFailureExitReason(resolver.getExitReason())) {
      process.exit(1);
    }
  } catch (error) {
    resolver?.abortRun();
    if (error instanceof Error) {
      console.error(chalk.red('\nError:'), error.message);
      
      if (error.message.includes('Missing required environment variable')) {
        console.error(chalk.gray('\nMake sure you have a .env file with the required variables.'));
        console.error(chalk.gray('See .env.example for reference.'));
      }
    } else {
      console.error(chalk.red('\nUnknown error:'), error);
    }
    const logPath = getOutputLogPath();
    if (logPath) {
      console.error(chalk.gray(`\n📄 Full output log: ${logPath}`));
    }
    await closeOutputLogAndPill();
    process.exit(1);
  }
}

main();
