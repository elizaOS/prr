import { describe, it, expect } from 'vitest';
import { applyMergeOrderSection, extractMergeOrderList } from '../tools/pr-plan/merge-order.js';
import { resolveMergeExecPlanPath, resolveMergePlanIo } from '../tools/pr-plan/paths.js';
import { DEFAULT_MERGE_PLAN_PATH, DEFAULT_SPLIT_PLAN_PATH } from '../tools/pr-plan/types.js';

describe('applyMergeOrderSection', () => {
  it('replaces an existing Merge order section and keeps splits', () => {
    const src = [
      '## Split',
      '### 1. A',
      '## Merge order',
      '1. old',
      '## Validation',
      'ok',
      '',
    ].join('\n');
    const out = applyMergeOrderSection(src, '1. Split 2\n2. Split 1');
    expect(out).toContain('## Split\n### 1. A');
    expect(out).toContain('## Merge order\n\n1. Split 2\n2. Split 1\n');
    expect(out).toContain('## Validation');
    expect(out).not.toContain('1. old');
  });

  it('appends Merge order when missing', () => {
    const out = applyMergeOrderSection('## Split\n', '1. Split 1');
    expect(out).toMatch(/## Merge order\n\n1\. Split 1\n$/);
  });
});

describe('extractMergeOrderList', () => {
  it('renumbers and drops preamble', () => {
    const raw = 'Here you go:\n\n1. Split 2 — infra\n2. Split 1 — app\nThanks';
    expect(extractMergeOrderList(raw)).toBe('1. Split 2 — infra\n2. Split 1 — app');
  });

  it('throws when there is no numbered list', () => {
    expect(() => extractMergeOrderList('nope')).toThrow(/numbered/);
  });
});

describe('resolveMergePlanIo', () => {
  const opts = { verbose: false, maxPatchChars: 120000, pill: false };

  it('defaults write path to .merge-plan.md, not .split-plan.md', () => {
    const io = resolveMergePlanIo(opts, () => false);
    expect(io.outputPath).toBe(DEFAULT_MERGE_PLAN_PATH);
    expect(io.sourcePlanPath).toBeNull();
    expect(io.outputPath).not.toBe(DEFAULT_SPLIT_PLAN_PATH);
  });

  it('may read .split-plan.md but still writes .merge-plan.md', () => {
    const io = resolveMergePlanIo(opts, p => p === DEFAULT_SPLIT_PLAN_PATH);
    expect(io.outputPath).toBe(DEFAULT_MERGE_PLAN_PATH);
    expect(io.sourcePlanPath).toBe(DEFAULT_SPLIT_PLAN_PATH);
  });

  it('explicit -o .split-plan.md is the only way to write that file', () => {
    const io = resolveMergePlanIo({ ...opts, output: DEFAULT_SPLIT_PLAN_PATH }, () => false);
    expect(io.outputPath).toBe(DEFAULT_SPLIT_PLAN_PATH);
  });
});

describe('resolveMergeExecPlanPath', () => {
  it('prefers .merge-plan.md when present', () => {
    expect(resolveMergeExecPlanPath(undefined, p => p === DEFAULT_MERGE_PLAN_PATH)).toBe(
      DEFAULT_MERGE_PLAN_PATH
    );
  });

  it('falls back to .split-plan.md', () => {
    expect(resolveMergeExecPlanPath(undefined, () => false)).toBe(DEFAULT_SPLIT_PLAN_PATH);
  });
});
