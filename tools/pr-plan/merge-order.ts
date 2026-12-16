/**
 * Splice ## Merge order into an existing plan markdown file.
 * WHY: merge-plan refreshes order without rewriting ## Split (split-exec still needs files/branches).
 */
export function applyMergeOrderSection(planMarkdown: string, mergeOrderBody: string): string {
  const trimmed = mergeOrderBody.trim();
  const orderBlock = `## Merge order\n\n${trimmed}\n`;
  const start = planMarkdown.search(/^##\s+Merge order\s*$/im);
  if (start < 0) {
    return `${planMarkdown.trimEnd()}\n\n${orderBlock}`;
  }
  const afterHeader = planMarkdown.slice(start);
  const restRel = afterHeader.search(/\n##\s+(?!Merge order)/i);
  const end = restRel >= 0 ? start + restRel : planMarkdown.length;
  const rest = restRel >= 0 ? planMarkdown.slice(end).replace(/^\n+/, '\n') : '';
  return `${planMarkdown.slice(0, start)}${orderBlock}${rest}`;
}

/** Keep numbered list lines from an LLM reply; drop preamble. */
export function extractMergeOrderList(raw: string): string {
  const lines = raw.trim().split('\n');
  const items: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*\d+\.\s+(.+)$/);
    if (m) items.push(`${items.length + 1}. ${m[1].trim()}`);
  }
  if (items.length === 0) {
    throw new Error('merge-plan: model did not return a numbered ## Merge order list');
  }
  return items.join('\n');
}
