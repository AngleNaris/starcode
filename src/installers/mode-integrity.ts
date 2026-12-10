import { createHash } from 'node:crypto';

const FOOTER = /\n<!-- starcode:generated-sha256 ([a-f0-9]{64}) -->\n?$/;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function sealModeContent(content: string): string {
  const body = content.replace(FOOTER, '');
  return `${body}\n<!-- starcode:generated-sha256 ${hash(body)} -->\n`;
}

export function assertModeUnmodified(
  existing: string | null,
  replacement: string,
): void {
  if (existing === null || existing === replacement) return;
  const footer = FOOTER.exec(existing);
  if (footer && hash(existing.slice(0, footer.index)) === footer[1]) return;
  // Exact current unsigned output may be adopted. Unknown historic output is
  // preserved: a managed marker alone cannot prove the user never edited it.
  if (existing === replacement.replace(FOOTER, '')) return;
  throw new Error(
    'STARCODE_MODE_USER_MODIFIED: original preserved; inspect the staged candidate and merge explicitly',
  );
}

const SCRIPT_FOOTER = /\n\/\/ starcode:generated-sha256 ([a-f0-9]{64})\n?$/;
export function sealScriptContent(content: string): string {
  const body = content.replace(SCRIPT_FOOTER, '');
  return `${body}\n// starcode:generated-sha256 ${hash(body)}\n`;
}
export function assertScriptUnmodified(
  existing: string | null,
  replacement: string,
): void {
  if (
    existing === null ||
    existing === replacement ||
    existing === replacement.replace(SCRIPT_FOOTER, '')
  )
    return;
  const footer = SCRIPT_FOOTER.exec(existing);
  if (footer && hash(existing.slice(0, footer.index)) === footer[1]) return;
  throw new Error(
    'STARCODE_HOOK_USER_MODIFIED: original preserved; merge explicitly',
  );
}
