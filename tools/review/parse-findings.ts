/**
 * Parse structured review findings from the LLM.
 * WHY a block format: JSON often fails on unescaped markdown; FINDING/END is greppable and recoverable.
 */

export type ReviewSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface ReviewFinding {
  severity: ReviewSeverity;
  file: string;
  line: number | null;
  title: string;
  body: string;
}

const SEVERITIES: ReviewSeverity[] = ['critical', 'high', 'medium', 'low'];

function parseSeverity(raw: string): ReviewSeverity {
  const s = raw.trim().toLowerCase();
  if (s === 'crit' || s === 'blocker') return 'critical';
  if (SEVERITIES.includes(s as ReviewSeverity)) return s as ReviewSeverity;
  if (s === 'info' || s === 'nit') return 'low';
  return 'medium';
}

function parseLine(raw: string | undefined): number | null {
  if (raw == null || raw.trim() === '' || raw.trim().toLowerCase() === 'none') return null;
  const n = parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Extract FINDING … END blocks. Also accepts a leading ## Summary (or SUMMARY:) blob stored separately by the caller.
 */
export function parseReviewFindings(text: string): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  const re = /(?:^|\n)FINDING\s*\n([\s\S]*?)(?:\nEND\b)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const block = m[1] ?? '';
    const severity = parseSeverity(field(block, 'SEVERITY') ?? 'medium');
    const file = (field(block, 'FILE') ?? '').trim();
    const line = parseLine(field(block, 'LINE'));
    const title = (field(block, 'TITLE') ?? '').trim() || 'Finding';
    const body = remainingBody(block).trim();
    if (!file && !body && title === 'Finding') continue;
    findings.push({ severity, file, line, title, body: body || title });
  }
  return findings;
}

export function extractReviewSummary(text: string): string {
  const trimmed = text.trim();
  if (/^NONE\s*$/i.test(trimmed)) return '';
  const before = trimmed.split(/\nFINDING\s*\n/i)[0] ?? '';
  return before.replace(/^##\s*Summary\s*/i, '').replace(/^SUMMARY:\s*/i, '').trim();
}

function field(block: string, name: string): string | undefined {
  const re = new RegExp(`^${name}:\\s*(.*)$`, 'im');
  const m = block.match(re);
  return m?.[1];
}

function remainingBody(block: string): string {
  const bodyMatch = block.match(/^BODY:\s*([\s\S]*)$/im);
  if (bodyMatch) return bodyMatch[1]!.trim();
  const lines = block.split('\n');
  const skip = /^(SEVERITY|FILE|LINE|TITLE|BODY):/i;
  return lines.filter((l) => !skip.test(l.trim())).join('\n');
}

const SEVERITY_RANK: Record<ReviewSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export function sortFindings(findings: ReviewFinding[]): ReviewFinding[] {
  return [...findings].sort((a, b) => {
    const d = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (d !== 0) return d;
    const fp = a.file.localeCompare(b.file);
    if (fp !== 0) return fp;
    return (a.line ?? 0) - (b.line ?? 0);
  });
}

export function filterFindingsToPrFiles(
  findings: ReviewFinding[],
  filenames: Set<string>
): { kept: ReviewFinding[]; droppedUnknownPath: number } {
  const kept: ReviewFinding[] = [];
  let droppedUnknownPath = 0;
  for (const f of findings) {
    if (!f.file || filenames.has(f.file)) {
      kept.push(f);
    } else {
      droppedUnknownPath += 1;
    }
  }
  return { kept, droppedUnknownPath };
}

export function formatFindingsMarkdown(
  summary: string,
  findings: ReviewFinding[],
  meta: { owner: string; repo: string; number: number; title: string }
): string {
  const lines: string[] = [
    `# Review: ${meta.owner}/${meta.repo}#${meta.number}`,
    '',
    `**${meta.title}**`,
    '',
  ];
  if (summary) {
    lines.push('## Summary', '', summary, '');
  }
  if (findings.length === 0) {
    lines.push('No findings.');
    return lines.join('\n');
  }
  lines.push(`## Findings (${findings.length.toLocaleString()})`, '');
  for (const f of findings) {
    const loc = f.file ? (f.line != null ? `${f.file}:${f.line}` : f.file) : '(no path)';
    lines.push(`### [${f.severity}] ${f.title}`, '', `\`${loc}\``, '', f.body, '');
  }
  return lines.join('\n').trimEnd() + '\n';
}
