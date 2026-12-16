/**
 * merge-plan runner: refresh ## Merge order (or write a Route-to plan from open PRs).
 * Shares GitHub + LLM wiring with split-plan; does not re-split files.
 */
import { readFileSync } from 'fs';
import ora from 'ora';
import type { Config } from '../../shared/config.js';
import { debug, formatNumber } from '../../shared/logger.js';
import { githubApiForConfig } from '../prr/github/api.js';
import { parsePRUrl } from '../prr/github/types.js';
import { getCheapModelForProvider, LLMClient } from '../prr/llm/client.js';
import { parsePlanFile } from '../split-exec/parse-plan.js';
import { type PlanToolOptions } from './types.js';
import { applyMergeOrderSection, extractMergeOrderList } from './merge-order.js';
import { resolveMergePlanIo } from './paths.js';

function capOpenPrs(
  openPRs: Array<{ number: number; title: string; body: string; branch: string; author: string }>
): typeof openPRs {
  return openPRs.slice(0, 20).map(p => ({
    ...p,
    body: p.body.slice(0, 500) + (p.body.length > 500 ? '…' : ''),
  }));
}

function formatOpenPrs(
  openPRs: Array<{ number: number; title: string; body: string; branch: string; author: string }>
): string {
  if (openPRs.length === 0) return '  (none)';
  return openPRs
    .map(p => `  #${p.number}: "${p.title}" (branch: ${p.branch}, by @${p.author})\n    Description: ${p.body}`)
    .join('\n\n');
}

export async function runMergePlan(
  prUrl: string,
  config: Config,
  options: PlanToolOptions
): Promise<string> {
  const github = githubApiForConfig(config);
  const llm = new LLMClient(config);
  const spinner = ora();
  const { owner, repo, number } = parsePRUrl(prUrl);
  const { outputPath, sourcePlanPath } = resolveMergePlanIo(options);
  const model =
    config.splitPlanModel ?? getCheapModelForProvider(config.llmProvider) ?? config.llmModel;

  spinner.start('Fetching PR info...');
  const prInfo = await github.getPRInfo(owner, repo, number);
  spinner.succeed(`PR: ${prInfo.title}`);

  spinner.start('Fetching open PRs...');
  const openPRs = capOpenPrs(await github.getOpenPRs(owner, repo, prInfo.baseBranch, number));
  spinner.succeed(`${formatNumber(openPRs.length)} open PRs on ${prInfo.baseBranch}`);

  if (options.verbose) {
    debug('merge-plan', { openPRs: openPRs.length, outputPath, sourcePlanPath, model });
  }

  if (sourcePlanPath) {
    try {
      const existingRaw = readFileSync(sourcePlanPath, 'utf-8');
      const parsed = parsePlanFile(sourcePlanPath);
      spinner.start(
        sourcePlanPath === outputPath
          ? 'Phase: Merge order (existing merge plan)…'
          : `Phase: Merge order (from ${sourcePlanPath}; writing ${outputPath})…`
      );
      const splitLines = parsed.splits
        .map(s => {
          const dest = s.newBranch ? `New PR \`${s.newBranch}\`` : `Route to PR #${s.routeToPrNumber}`;
          return `- Split ${s.index}: ${s.title} (${dest})`;
        })
        .join('\n');
      const userPrompt = `Source PR: #${prInfo.number} "${prInfo.title}"
Branch: ${prInfo.branch} -> ${prInfo.baseBranch}

Existing splits (do not add or remove; only order them for merge):
${splitLines || '(none)'}

Open PRs targeting ${prInfo.baseBranch} (live GitHub; showing up to 20):
${formatOpenPrs(openPRs)}

Existing merge order:
${parsed.mergeOrder.length > 0 ? parsed.mergeOrder.map((l, i) => `${i + 1}. ${l}`).join('\n') : '(none)'}

Output ONLY a numbered list for ## Merge order (e.g. "1. Split 2 — reason"). Dependents after dependencies. Prefer live open PRs that match split branches.`;
      const systemPrompt =
        'You are a senior engineer. Output ONLY a numbered merge-order list. No YAML, no ## headings, no Split section.';
      const response = await llm.complete(userPrompt, systemPrompt, { model, max504Retries: 3 });
      spinner.succeed('Merge order updated');
      const list = extractMergeOrderList(response.content);
      return applyMergeOrderSection(existingRaw, list);
    } catch (err) {
      debug('merge-plan: source plan not usable; generating from open PRs', {
        path: sourcePlanPath,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  spinner.start('Phase: Merge plan from open PRs…');
  const userPrompt = `Target PR: #${prInfo.number} "${prInfo.title}"
Branch: ${prInfo.branch} -> ${prInfo.baseBranch}
Description:
${prInfo.body || '(no description)'}

Open PRs targeting ${prInfo.baseBranch} (candidates to merge as a stack; showing up to 20):
${formatOpenPrs(openPRs)}

Produce a merge plan in this markdown shape (YAML frontmatter + sections). For each PR that belongs in this stack, one ### split with **Route to:** PR #N and **New PR:** \`head-branch\`. Then ## Merge order (dependencies first).
Omit unrelated open PRs. Do not invent branches that are not in the list.

---
source_branch: ${prInfo.branch}
target_branch: ${prInfo.baseBranch}
---

# Merge Plan for PR #${prInfo.number}: ${prInfo.title}

## Split

### 1. ...
- **Route to:** PR #N
- **New PR:** \`branch\`

## Merge order

1. Split 1 — ...
`;
  const systemPrompt =
    'You are a senior engineer ordering pull requests for merge. Use the exact markdown structure. Only include real open PRs from the list.';
  const response = await llm.complete(userPrompt, systemPrompt, { model, max504Retries: 3 });
  spinner.succeed('Done');

  const generatedAt = new Date().toISOString();
  const sourcePr = `https://github.com/${prInfo.owner}/${prInfo.repo}/pull/${prInfo.number}`;
  const raw = response.content.trim().replace(/\n*```\s*$/, '');
  const firstDash = raw.indexOf('---');
  const secondDash = firstDash >= 0 ? raw.indexOf('---', firstDash + 3) : -1;
  const body = firstDash >= 0 && secondDash > firstDash ? raw.slice(secondDash + 3).trim() : raw;
  return `---
source_pr: ${sourcePr}
source_branch: ${prInfo.branch}
target_branch: ${prInfo.baseBranch}
generated_at: ${generatedAt}
---

${body}
`;
}
