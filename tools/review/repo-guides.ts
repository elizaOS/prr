/**
 * Fetch AGENTS.md + CONTRIBUTORS.md (and CONTRIBUTING.md) from the PR base branch,
 * compile a compact maintainer "dial", and cache until those files change.
 * WHY content-hash not TTL: policy docs change rarely; re-LLM on a 5m GitHub cache miss would waste tokens.
 * WHY base branch: the repo's dial lives on the merge target, not a PR that may rewrite the guides.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { debug } from '../../shared/logger.js';
import type { GitHubAPI } from '../prr/github/api.js';
import type { LLMClient } from '../prr/llm/client.js';

/** Primary dial files, then CONTRIBUTING.md because most repos use that name instead of CONTRIBUTORS.md. */
export const REPO_GUIDE_PATHS = ['AGENTS.md', 'CONTRIBUTORS.md', 'CONTRIBUTING.md'] as const;

const COMPILE_SYSTEM = `You compile a repository's maintainer PR dial from AGENTS.md and CONTRIBUTORS.md / CONTRIBUTING.md.

This dial is the main control surface for an automated first-pass reviewer (keep the PR open vs close vs human). Extract only rules that change how PRs are handled. Do not invent policy. If a source file is missing, say so in one line.

Output markdown with exactly these headings (omit a section only if empty):

## Keep open when
## Close / not worth keeping when
## Protected / needs human
## Tests and evidence
## Other rules

Be compact (aim under 2,000 words). Quote short phrases from the sources when they are the actual rule.`;

const MAX_CHARS_PER_FILE = 40_000;
/** Retry LLM compile after this if the last cache write was a 429/503 fallback. */
const FALLBACK_RETRY_MS = 15 * 60 * 1000;
const inflightGuides = new Map<string, Promise<CompiledRepoGuides>>();

export interface CompiledRepoGuides {
  compiled: string;
  sourceHashes: Record<string, string>;
  cacheHit: boolean;
  presentPaths: string[];
  /** LLM compile failed; prompt uses clipped source files instead. */
  usedFallback?: boolean;
}

interface CacheFile {
  sourceHashes: Record<string, string>;
  compiled: string;
  compiledAt: string;
  /** True when we stored raw files because the compile LLM failed (429/503). */
  fallback?: boolean;
}

export function hashGuideContent(content: string | null): string {
  if (content == null) return 'absent';
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function hashGuideSources(sources: Array<{ path: string; content: string | null }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of sources) {
    out[s.path] = hashGuideContent(s.content);
  }
  return out;
}

export function hashesEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function safeSegment(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || '_';
}

export function repoGuidesCacheRoot(githubCacheDir?: string): string {
  if (githubCacheDir?.trim()) {
    return join(githubCacheDir.trim(), 'repo-guides');
  }
  return join(homedir(), '.prr', 'repo-guides');
}

export function repoGuidesCachePath(cacheRoot: string, owner: string, repo: string): string {
  return join(cacheRoot, safeSegment(owner), safeSegment(repo), 'compiled.json');
}

export function readFreshCompiled(
  cachePath: string,
  sourceHashes: Record<string, string>
): { compiled: string; fallback: boolean } | undefined {
  if (!existsSync(cachePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as CacheFile;
    if (!parsed.compiled || typeof parsed.compiled !== 'string') return undefined;
    if (!parsed.sourceHashes || !hashesEqual(parsed.sourceHashes, sourceHashes)) return undefined;
    if (parsed.fallback) {
      const at = Date.parse(parsed.compiledAt);
      if (!Number.isFinite(at) || Date.now() - at > FALLBACK_RETRY_MS) return undefined;
    }
    return { compiled: parsed.compiled, fallback: parsed.fallback === true };
  } catch {
    return undefined;
  }
}

export function writeCompiledCache(
  cachePath: string,
  sourceHashes: Record<string, string>,
  compiled: string,
  fallback = false
): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  const body: CacheFile = {
    sourceHashes,
    compiled,
    compiledAt: new Date().toISOString(),
    ...(fallback ? { fallback: true } : {}),
  };
  const tmp = `${cachePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(body, null, 2), 'utf8');
  renameSync(tmp, cachePath);
}

function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  return `${s.slice(0, n)}\n… (truncated)\n`;
}

/** Uncompiled dial so sniff can continue when the compile model is 429/503. */
export function fallbackDialFromSources(sources: Array<{ path: string; content: string | null }>): string {
  const present = sources.filter((s) => s.content);
  if (present.length === 0) return '';
  const parts = present.map((s) => `### ${s.path}\n${clip(s.content!, 8_000)}`);
  return `(Compile LLM unavailable — using source excerpts)\n\n${parts.join('\n\n')}`;
}

export function buildCompileUserPrompt(sources: Array<{ path: string; content: string | null }>): string {
  const parts = sources.map((s) => {
    if (s.content == null) return `### ${s.path}\n(missing)\n`;
    return `### ${s.path}\n${clip(s.content, MAX_CHARS_PER_FILE)}\n`;
  });
  return `Compile the maintainer PR dial from these source files:\n\n${parts.join('\n')}`;
}

export async function loadOrCompileRepoGuides(params: {
  github: Pick<GitHubAPI, 'getFileContent'>;
  owner: string;
  repo: string;
  branch: string;
  cacheRoot: string;
  compile: (userPrompt: string) => Promise<string>;
}): Promise<CompiledRepoGuides> {
  const inflightKey = `${params.owner}/${params.repo}/${params.branch}:${params.cacheRoot}`;
  const existing = inflightGuides.get(inflightKey);
  if (existing) return existing;
  const pending = loadOrCompileRepoGuidesOnce(params).finally(() => {
    inflightGuides.delete(inflightKey);
  });
  inflightGuides.set(inflightKey, pending);
  return pending;
}

async function loadOrCompileRepoGuidesOnce(params: {
  github: Pick<GitHubAPI, 'getFileContent'>;
  owner: string;
  repo: string;
  branch: string;
  cacheRoot: string;
  compile: (userPrompt: string) => Promise<string>;
}): Promise<CompiledRepoGuides> {
  const sources: Array<{ path: string; content: string | null }> = [];
  for (const path of REPO_GUIDE_PATHS) {
    const content = await params.github.getFileContent(params.owner, params.repo, params.branch, path);
    sources.push({ path, content: content && content.trim() ? content : null });
  }
  const sourceHashes = hashGuideSources(sources);
  const presentPaths = sources.filter((s) => s.content != null).map((s) => s.path);
  const cachePath = repoGuidesCachePath(params.cacheRoot, params.owner, params.repo);

  if (presentPaths.length === 0) {
    debug('Repo guides: none of AGENTS.md / CONTRIBUTORS.md / CONTRIBUTING.md on branch', {
      owner: params.owner,
      repo: params.repo,
      branch: params.branch,
    });
    return { compiled: '', sourceHashes, cacheHit: false, presentPaths };
  }

  const cached = readFreshCompiled(cachePath, sourceHashes);
  if (cached !== undefined) {
    debug('Repo guides: compiled cache hit', { cachePath, presentPaths, fallback: cached.fallback });
    return {
      compiled: cached.compiled,
      sourceHashes,
      cacheHit: true,
      presentPaths,
      usedFallback: cached.fallback,
    };
  }

  try {
    const compiled = (await params.compile(buildCompileUserPrompt(sources))).trim();
    if (compiled) {
      writeCompiledCache(cachePath, sourceHashes, compiled, false);
    }
    debug('Repo guides: compiled and cached', { cachePath, presentPaths, chars: compiled.length });
    return { compiled, sourceHashes, cacheHit: false, presentPaths };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    debug('Repo guides: compile failed, using source excerpts', { msg });
    const compiled = fallbackDialFromSources(sources);
    if (compiled) {
      writeCompiledCache(cachePath, sourceHashes, compiled, true);
    }
    return { compiled, sourceHashes, cacheHit: false, presentPaths, usedFallback: true };
  }
}

export function compileRepoGuidesWithLlm(llm: Pick<LLMClient, 'complete'>, model?: string) {
  return async (userPrompt: string): Promise<string> => {
    const res = await llm.complete(userPrompt, COMPILE_SYSTEM, {
      model,
      phase: 'repo-guides-compile',
    });
    return res.content.trim();
  };
}
