import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hashGuideSources,
  hashesEqual,
  loadOrCompileRepoGuides,
  readFreshCompiled,
  writeCompiledCache,
  repoGuidesCachePath,
} from '../tools/review/repo-guides.js';

describe('repo guide compile cache', () => {
  it('treats missing files as absent hashes and hits after compile', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'prr-guides-'));
    const files: Record<string, string | null> = {
      'AGENTS.md': '# Agents\nClose coverage-only PRs.\n',
      'CONTRIBUTORS.md': null,
      'CONTRIBUTING.md': '# Contributing\nPRs target develop.\n',
    };
    const github = {
      getFileContent: async (_o: string, _r: string, _b: string, path: string) => files[path] ?? null,
    };
    let compiles = 0;
    const compile = async () => {
      compiles += 1;
      return '## Close / not worth keeping when\n- coverage-only PRs';
    };

    const first = await loadOrCompileRepoGuides({
      github,
      owner: 'o',
      repo: 'r',
      branch: 'develop',
      cacheRoot,
      compile,
    });
    expect(first.cacheHit).toBe(false);
    expect(first.presentPaths).toEqual(['AGENTS.md', 'CONTRIBUTING.md']);
    expect(compiles).toBe(1);

    const second = await loadOrCompileRepoGuides({
      github,
      owner: 'o',
      repo: 'r',
      branch: 'develop',
      cacheRoot,
      compile,
    });
    expect(second.cacheHit).toBe(true);
    expect(second.compiled).toContain('coverage-only');
    expect(compiles).toBe(1);
  });

  it('recompiles when a guide file changes', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'prr-guides-'));
    let agents = 'v1';
    const github = {
      getFileContent: async (_o: string, _r: string, _b: string, path: string) =>
        path === 'AGENTS.md' ? agents : null,
    };
    let compiles = 0;
    const compile = async () => {
      compiles += 1;
      return `compiled-${agents}`;
    };

    await loadOrCompileRepoGuides({
      github,
      owner: 'o',
      repo: 'r',
      branch: 'main',
      cacheRoot,
      compile,
    });
    agents = 'v2';
    const next = await loadOrCompileRepoGuides({
      github,
      owner: 'o',
      repo: 'r',
      branch: 'main',
      cacheRoot,
      compile,
    });
    expect(next.cacheHit).toBe(false);
    expect(next.compiled).toBe('compiled-v2');
    expect(compiles).toBe(2);
  });

  it('hashesEqual is order-insensitive on the same keys', () => {
    const a = hashGuideSources([
      { path: 'AGENTS.md', content: 'x' },
      { path: 'CONTRIBUTORS.md', content: null },
    ]);
    const b = hashGuideSources([
      { path: 'CONTRIBUTORS.md', content: null },
      { path: 'AGENTS.md', content: 'x' },
    ]);
    expect(hashesEqual(a, b)).toBe(true);
    expect(hashesEqual(a, { ...a, 'AGENTS.md': 'other' })).toBe(false);
  });

  it('readFreshCompiled rejects mismatched hashes', () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'prr-guides-'));
    const path = repoGuidesCachePath(cacheRoot, 'o', 'r');
    writeCompiledCache(path, { 'AGENTS.md': 'aaa' }, 'old');
    expect(readFreshCompiled(path, { 'AGENTS.md': 'aaa' })?.compiled).toBe('old');
    expect(readFreshCompiled(path, { 'AGENTS.md': 'bbb' })).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8')).compiled).toBe('old');
  });

  it('falls back to source excerpts when compile throws and does not retry while cached', async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), 'prr-guides-'));
    const github = {
      getFileContent: async (_o: string, _r: string, _b: string, path: string) =>
        path === 'AGENTS.md' ? 'Close speculative PRs.\n' : null,
    };
    let compiles = 0;
    const compile = async () => {
      compiles += 1;
      throw new Error('Anthropic messages HTTP 503');
    };
    const first = await loadOrCompileRepoGuides({
      github,
      owner: 'o',
      repo: 'r',
      branch: 'develop',
      cacheRoot,
      compile,
    });
    expect(first.usedFallback).toBe(true);
    expect(first.compiled).toContain('Close speculative');
    expect(compiles).toBe(1);

    const second = await loadOrCompileRepoGuides({
      github,
      owner: 'o',
      repo: 'r',
      branch: 'develop',
      cacheRoot,
      compile,
    });
    expect(second.cacheHit).toBe(true);
    expect(second.usedFallback).toBe(true);
    expect(compiles).toBe(1);
  });
});
