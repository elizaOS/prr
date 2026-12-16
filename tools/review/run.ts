/**
 * Review runner: fetch PR + patches, LLM findings, optional GitHub review post.
 * WHY not clone: GitHub listFiles patches are enough for a first-pass review; prr clones when it must edit.
 */
import chalk from 'chalk';
import ora from 'ora';
import { writeFileSync } from 'fs';
import type { Config } from '../../shared/config.js';
import type { ReviewOptions } from './cli.js';
import { githubApiForConfig } from '../prr/github/api.js';
import { githubCacheOptionsFromConfig } from '../../shared/github-cache-options.js';
import { parsePRUrl } from '../prr/github/types.js';
import { LLMClient } from '../prr/llm/client.js';
import { debug, formatNumber } from '../../shared/logger.js';
import {
  compileRepoGuidesWithLlm,
  loadOrCompileRepoGuides,
  repoGuidesCacheRoot,
} from './repo-guides.js';
import { formatRelatedIssueLines, loadRelatedIssueDigests } from '../plan-merges/related-issues.js';
import {
  extractReviewSummary,
  filterFindingsToPrFiles,
  formatFindingsMarkdown,
  parseReviewFindings,
  sortFindings,
  type ReviewFinding,
} from './parse-findings.js';
import { formatReviewCommentsDigest } from './comment-digest.js';
import {
  applySniffClose,
  formatSniffMarkdown,
  parseSniffResult,
  sniffUnsureNoGuides,
  type SniffResult,
} from './parse-sniff.js';

const SKIP_PATH =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|Cargo\.lock|go\.sum|poetry\.lock)$/i;

const SYSTEM_PROMPT = `You are a senior engineer doing a maintainer first-pass on a GitHub pull request. You see the PR title, description, existing review/agent comments, unified diffs, and a compiled repo PR dial from AGENTS.md / CONTRIBUTORS.md (or CONTRIBUTING.md). You do NOT fix code.

The dial is the repo's main control for whether a PR is worth keeping open. Apply it:
- If the dial says this class of PR should be closed (coverage inventory, wrong base, no evidence, speculative), say so in the Summary and do not invent code bugs to fill the review.
- If the dial marks an area as protected / human-only, say that in the Summary instead of rubber-stamping.
- Only flag real defects in the diff: bugs, security, data loss, broken APIs, missing error handling that will fail in production, races, incorrect logic. Skip style nits and churn.

Rules:
- Every finding MUST cite a path that appears in the diffs. LINE is the line number in the new file (RIGHT side) when you can see it in the hunk headers; otherwise LINE: none.
- Do not invent files, APIs, or behavior that is not in the diff, description, or dial.
- If the PR looks sound against both the diff and the dial, output exactly: NONE

Output format (no other wrapping):

Optional one short paragraph starting with:
## Summary

Then zero or more blocks:

FINDING
SEVERITY: critical|high|medium|low
FILE: path/from/diff
LINE: 123
TITLE: short title
BODY: 2–8 sentences. Explain WHY this is wrong and what a correct fix looks like. Do not restate the diff.
END
`;

const SNIFF_DESIRE_PROMPT = `You are doing a maintainer first-pass (sniff) DESIRE check. You see title, description, related_issues/related_prs, file names (not diffs), existing comments, and the compiled repo dial from AGENTS.md / CONTRIBUTORS.md / CONTRIBUTING.md. You do NOT fix code. You do NOT judge bugs.

Desired is the dial (the spec), not taste:
- Ask only: does this PR match the dial's keep-open / close / protected rules?
- If the dial does not say to reject this class of PR, do not invent "maintainers would not want this".
- If the dial is empty or missing, answer DESIRED: unsure.
- Do not mention code defects. File names are enough to see coverage-inventory, wrong-base, speculative spray, missing evidence.
- If related_issues lists a GitHub Issue, treat issue-linkage as satisfied even without Fixes in the body. related_prs are other PRs, not issue cards.

DESIRED must be exactly one of:
- yes — the dial allows this class of change
- no — the dial says this class should not stay open
- unsure — protected / cannot tell from the dial

If DESIRED is no, VERDICT must be close and NOTE is for the submitter (why + what to do). If unsure, VERDICT must be needs_human.

Output format:

DESIRED: yes|no|unsure
VERDICT: keep_open|close|needs_human
WHY: one or two sentences citing the dial when possible
NOTE:
markdown for the submitter (required when DESIRED is no)
END_NOTE
`;

function buildPatchPrompt(
  files: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>,
  maxFiles: number,
  maxPatchChars: number
): { text: string; included: number; omitted: number } {
  const usable = files.filter((f) => f.patch && !SKIP_PATH.test(f.filename));
  const selected = usable.slice(0, maxFiles);
  const parts: string[] = [];
  let used = 0;
  let included = 0;
  for (const f of selected) {
    const header = `\n--- ${f.filename} (${f.status} +${f.additions}/-${f.deletions}) ---\n`;
    let patch = f.patch ?? '';
    const budget = maxPatchChars - used - header.length;
    if (budget < 200) break;
    if (patch.length > budget) {
      patch = patch.slice(0, budget) + '\n… (patch truncated)\n';
    }
    parts.push(header + patch);
    used += header.length + patch.length;
    included += 1;
  }
  const omitted = files.length - included;
  return { text: parts.join('') || '(no text patches)', included, omitted };
}

export async function runReview(
  input: string,
  config: Config,
  options: ReviewOptions
): Promise<{
  markdown: string;
  findings: ReviewFinding[];
  posted: boolean;
  sniff?: SniffResult;
  sniffClosed?: boolean;
  sniffNote?: string;
}> {
  const { owner, repo, number } = parsePRUrl(input);
  const github = githubApiForConfig(config);
  const llm = new LLMClient(config);
  const spinner = ora();

  spinner.start('Fetching PR…');
  const prInfo = await github.getPRInfo(owner, repo, number);
  spinner.succeed(`PR: ${prInfo.title}`);

  spinner.start('Resolving related issues…');
  const relatedByNumber = await loadRelatedIssueDigests(github, owner, repo, [
    { number, title: prInfo.title, body: prInfo.body, branch: prInfo.branch },
  ]);
  spinner.succeed('Related issues');

  let commentsDigest = { text: '(comment fetch skipped — sniff is metadata-only)', included: 0, total: 0 };
  // WHY skip comments on sniff: desire is dial + file names; comments doubled GitHub traffic and are not the first-pass signal.
  if (!options.sniff) {
    spinner.start('Fetching review and agent comments…');
    try {
      const comments = await github.getReviewComments(owner, repo, number);
      commentsDigest = formatReviewCommentsDigest(comments);
      spinner.succeed(
        `${formatNumber(commentsDigest.total)} comment(s)` +
          (commentsDigest.included < commentsDigest.total
            ? ` (${formatNumber(commentsDigest.included)} in prompt)`
            : '')
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      spinner.warn(`Could not fetch comments: ${msg}`);
      commentsDigest = { text: `(failed to fetch comments: ${msg})`, included: 0, total: 0 };
    }
  }

  spinner.start('Loading AGENTS.md / CONTRIBUTORS.md…');
  const ghCache = githubCacheOptionsFromConfig(config);
  const guides = await loadOrCompileRepoGuides({
    github,
    owner,
    repo,
    branch: prInfo.baseBranch,
    cacheRoot: repoGuidesCacheRoot(ghCache?.dir),
    compile: compileRepoGuidesWithLlm(llm, config.llmModel),
  });
  if (guides.presentPaths.length === 0) {
    spinner.warn('No AGENTS.md / CONTRIBUTORS.md / CONTRIBUTING.md on the base branch');
  } else if (guides.usedFallback) {
    spinner.warn(
      `Repo dial from source files (compile LLM failed; ${guides.presentPaths.join(', ')})`
    );
  } else if (guides.cacheHit) {
    spinner.succeed(`Repo dial cached (${guides.presentPaths.join(', ')})`);
  } else {
    spinner.succeed(`Repo dial compiled (${guides.presentPaths.join(', ')})`);
  }

  const dialBlock = `Repo maintainer dial (compiled from ${guides.presentPaths.length ? guides.presentPaths.join(', ') : 'no guide files found'} on ${prInfo.baseBranch}; cache ${guides.cacheHit ? 'hit' : 'miss'}):
${guides.compiled || '(no compiled dial)'}`;

  const header = `Repository: ${owner}/${repo}
PR #${number}
Branch: ${prInfo.branch} → ${prInfo.baseBranch}
HEAD: ${prInfo.headSha}

Title: ${prInfo.title}

${formatRelatedIssueLines(relatedByNumber.get(number))}

Description:
${prInfo.body || '(no description)'}

${dialBlock}

Existing review / agent comments (${formatNumber(commentsDigest.total)} fetched; ${formatNumber(commentsDigest.included)} in prompt):
${commentsDigest.text}`;

  let files: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }> = [];
  let sniff: SniffResult | undefined;
  let raw = '';

  // WHY sniff has no patches: first-pass is desire vs the dial; FINDING review is the non-sniff path.
  if (options.sniff) {
    spinner.start('Fetching file names…');
    files = await github.getPRFiles(owner, repo, number);
    spinner.succeed(`${formatNumber(files.length)} file(s)`);
    const fileList = files
      .slice(0, options.maxFiles)
      .map((f) => `- ${f.filename} (${f.status} +${f.additions}/-${f.deletions})`)
      .join('\n');

    if (guides.presentPaths.length === 0) {
      sniff = sniffUnsureNoGuides();
      raw = `DESIRED: unsure\nVERDICT: needs_human\nWHY: ${sniff.why}\n`;
      spinner.warn(sniff.why);
    } else {
      spinner.start('Desire check…');
      const desireUser = `Sniff DESIRE (is this wanted per the repo dial?). Do not judge diffs.

${header}

Files (names only; no patches):
${fileList || '(no files)'}
`;
      const desireRes = await llm.complete(desireUser, SNIFF_DESIRE_PROMPT, {
        model: config.llmModel,
        phase: 'sniff-desire',
      });
      sniff = parseSniffResult(desireRes.content.trim(), 'desire');
      raw = desireRes.content.trim();
      spinner.succeed(`Desired: ${sniff.desired}`);
    }
  } else {
    spinner.start('Fetching file patches…');
    files = await github.getPRFilesWithPatches(owner, repo, number);
    spinner.succeed(`${formatNumber(files.length)} file(s)`);
    const patchBlock = buildPatchPrompt(files, options.maxFiles, options.maxPatchChars);
    debug('Review patch budget', {
      included: patchBlock.included,
      omitted: patchBlock.omitted,
      chars: patchBlock.text.length,
    });
    const userPrompt = `Review this pull request.

${header}

Files in this PR: ${formatNumber(files.length)} (patches included: ${formatNumber(patchBlock.included)}; omitted/truncated: ${formatNumber(patchBlock.omitted)})

Patches:
${patchBlock.text}
`;
    spinner.start('Reviewing with LLM…');
    const response = await llm.complete(userPrompt, SYSTEM_PROMPT, {
      model: config.llmModel,
      phase: 'review',
    });
    spinner.succeed('Review complete');
    raw = response.content.trim();
  }
  if (options.sniff) {
    const sniffResult = sniff ?? parseSniffResult(raw);
    const markdown = formatSniffMarkdown({
      owner,
      repo,
      number,
      title: prInfo.title,
      sniff: sniffResult,
    });
    let posted = false;
    let sniffClosed = false;
    let sniffNote: string | undefined;
    if (sniffResult.verdict === 'close') {
      spinner.start(options.post ? 'Posting close note, then closing PR…' : 'Close note (not posted; pass --post)…');
      try {
        const applied = await applySniffClose({
          github,
          owner,
          repo,
          prNumber: number,
          sniff: sniffResult,
          post: options.post,
        });
        sniffNote = applied.commentBody;
        sniffClosed = applied.closed;
        posted = applied.noted;
        if (applied.closed) {
          spinner.succeed('Posted close note and closed the PR');
        } else {
          spinner.succeed('Close note ready (GitHub unchanged without --post)');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        spinner.fail(`Close aborted — PR left open because the submitter note could not be posted: ${msg}`);
        throw err;
      }
    }
    // WHY skip parseReviewFindings: sniff output is DESIRED/VERDICT, not FINDING blocks.
    return { markdown, findings: [], posted, sniff: sniffResult, sniffClosed, sniffNote };
  }

  const filenames = new Set(files.map((f) => f.filename));
  const parsed = parseReviewFindings(raw);
  const { kept, droppedUnknownPath } = filterFindingsToPrFiles(parsed, filenames);
  if (droppedUnknownPath > 0) {
    console.log(
      chalk.yellow(
        `Dropped ${formatNumber(droppedUnknownPath)} finding(s) whose FILE was not in the PR file list.`
      )
    );
  }
  const findings = sortFindings(kept);
  const summary = extractReviewSummary(raw);
  const markdown = formatFindingsMarkdown(summary, findings, {
    owner,
    repo,
    number,
    title: prInfo.title,
  });

  let posted = false;

  if (options.post) {
    spinner.start('Posting GitHub review…');
    const inline = findings
      .filter((f) => f.file && f.line != null)
      .slice(0, options.maxInline)
      .map((f) => ({
        path: f.file,
        line: f.line as number,
        body: `**[${f.severity}] ${f.title}**\n\n${f.body}`,
      }));
    const body =
      (summary ? `${summary}\n\n` : '') +
      (findings.length === 0
        ? 'Automated review found no issues in the provided diffs.'
        : `Automated review: ${formatNumber(findings.length)} finding(s). Inline comments attached when a LINE was available.`);
    try {
      await github.submitPullRequestReviewWithComments({
        owner,
        repo,
        prNumber: number,
        commitId: prInfo.headSha,
        event: options.event,
        body,
        comments: inline,
      });
      spinner.succeed(
        `Posted ${options.event} review (${formatNumber(inline.length)} inline comment(s))`
      );
      posted = true;
    } catch (err) {
      spinner.fail('Inline review failed; posting summary-only review');
      const msg = err instanceof Error ? err.message : String(err);
      debug('Review post with comments failed', { msg });
      await github.submitPullRequestReview(owner, repo, number, options.event, body);
      console.log(chalk.gray(`Posted summary-only review after inline failure: ${msg}`));
      posted = true;
    }
  }

  return { markdown, findings, posted };
}

export function writeOutput(content: string, outputPath: string): void {
  writeFileSync(outputPath, content, 'utf-8');
  console.log(chalk.gray(`Written to ${outputPath}`));
}
