import { open } from 'node:fs/promises';
import path from 'node:path';
import type { PreseasonIssue } from './preseason.js';

export const OVERLOAD_SOFT_LINE_THRESHOLD = 800;
export const OVERLOAD_STRONG_LINE_THRESHOLD = 1200;
export const OVERLOAD_CRITICAL_LINE_THRESHOLD = 2500;
export const MAX_OVERLOAD_ISSUES = 5;

const STREAM_CHUNK_BYTES = 64 * 1024;

export const OVERLOAD_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
  '.rs',
  '.py',
  '.go',
  '.css',
  '.scss',
]);

interface FileLineCount {
  file: string;
  lines: number;
}

export function countCodeLines(content: string): number {
  if (content.length === 0) return 0;
  const normalized = content.endsWith('\r\n')
    ? content.slice(0, -2)
    : content.endsWith('\n')
      ? content.slice(0, -1)
      : content;
  if (normalized.length === 0) return 0;
  return normalized.split(/\r?\n/).length;
}

/**
 * Counts lines in a source file using fixed-size chunked reads without loading
 * large files into a single string. Returns null for binary files (any NUL byte)
 * or unreadable paths so generated/binary artifacts disguised as code are skipped.
 */
export async function countFileCodeLines(
  filePath: string,
): Promise<number | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, 'r');
    const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let totalBytes = 0;
    let newlines = 0;
    let firstByte = -1;
    let secondByte = -1;
    let lastByte = -1;

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      if (chunk.includes(0)) {
        return null;
      }
      if (totalBytes === 0 && bytesRead >= 1) {
        firstByte = chunk[0] ?? -1;
        if (bytesRead >= 2) secondByte = chunk[1] ?? -1;
      } else if (totalBytes === 1 && bytesRead >= 1) {
        secondByte = chunk[0] ?? -1;
      }
      for (let i = 0; i < bytesRead; i += 1) {
        if (chunk[i] === 0x0a) newlines += 1;
      }
      totalBytes += bytesRead;
      lastByte = chunk[bytesRead - 1] ?? -1;
    }

    if (totalBytes === 0) return 0;
    if (totalBytes === 1 && firstByte === 0x0a) return 0;
    if (totalBytes === 2 && firstByte === 0x0d && secondByte === 0x0a) return 0;
    return lastByte === 0x0a ? newlines : newlines + 1;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function isOverloadScanCandidate(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.includes('.min.')) return false;
  if (lower.startsWith('tests/fixtures/') || lower.includes('/fixtures/')) {
    return false;
  }
  return OVERLOAD_SOURCE_EXTENSIONS.has(path.extname(lower));
}

export async function scanOverloadedFiles(
  projectRoot: string,
  files: readonly string[],
): Promise<PreseasonIssue[]> {
  const hits: FileLineCount[] = [];
  for (const file of files) {
    if (!isOverloadScanCandidate(file)) continue;
    const lines = await countFileCodeLines(path.join(projectRoot, file));
    if (lines !== null && lines >= OVERLOAD_SOFT_LINE_THRESHOLD) {
      hits.push({ file, lines });
    }
  }

  hits.sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));

  return hits.slice(0, MAX_OVERLOAD_ISSUES).map((hit, index) => {
    const critical = hit.lines >= OVERLOAD_CRITICAL_LINE_THRESHOLD;
    const strong = hit.lines >= OVERLOAD_STRONG_LINE_THRESHOLD;
    const severity = critical ? 'P0' : strong ? 'P1' : 'P2';
    const tier = critical ? 'critical' : strong ? 'strong' : 'soft';
    const threshold = critical
      ? OVERLOAD_CRITICAL_LINE_THRESHOLD
      : strong
        ? OVERLOAD_STRONG_LINE_THRESHOLD
        : OVERLOAD_SOFT_LINE_THRESHOLD;
    return {
      id: `architecture-overload-${tier}-${index + 1}`,
      severity,
      type: 'architecture',
      title: `Overloaded file (${tier} pressure: >=${threshold} lines)`,
      file: hit.file,
      detail: `${hit.file} has ${hit.lines} lines (>=${threshold} ${tier} complexity pressure threshold).`,
      recommendation:
        critical || strong
          ? 'Classify edit intent before touching this file; extract a cohesive owner or split responsibilities instead of growing it in place.'
          : 'Avoid adding new responsibilities in place; prefer wiring-only/local fixes or extract a focused helper when editing this file.',
    };
  });
}
