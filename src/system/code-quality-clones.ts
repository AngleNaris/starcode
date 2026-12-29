import { createHash } from 'node:crypto';
import type {
  QualityThresholds,
  RawQualityFinding,
} from './code-quality-types.js';

interface NormalizedLine {
  lineNo: number;
  norm: string;
  tokenCount: number;
  idents: string[];
}

interface WindowHit {
  file: string;
  startIndex: number;
  startLine: number;
  endLine: number;
  tokenCount: number;
}

export interface CloneAnalysisResult {
  duplicatedLines: number;
  totalCodeLines: number;
  percent: number;
  clonePairs: number;
  findings: RawQualityFinding[];
}

export function detectDuplicateCode(input: {
  files: ReadonlyArray<{ file: string; source: string }>;
  thresholds: QualityThresholds;
}): CloneAnalysisResult {
  const windowSize = Math.max(6, input.thresholds.minDuplicateLines);
  const minTokens = Math.max(20, input.thresholds.minDuplicateTokens);
  const perFile = new Map<string, NormalizedLine[]>();
  const buckets = new Map<string, WindowHit[]>();
  let totalCodeLines = 0;

  for (const entry of input.files) {
    const lines = normalizeSourceForClones(entry.source);
    perFile.set(entry.file, lines);
    totalCodeLines += lines.length;
    if (lines.length < windowSize) continue;

    for (let i = 0; i <= lines.length - windowSize; i += 1) {
      const slice = lines.slice(i, i + windowSize);
      const tokenCount = slice.reduce((acc, row) => acc + row.tokenCount, 0);
      if (tokenCount < minTokens) continue;
      const distinctIdents = new Set(slice.flatMap((row) => row.idents));
      if (distinctIdents.size < 6) continue;
      const digest = createHash('sha1')
        .update(slice.map((row) => row.norm).join('\n'))
        .digest('hex')
        .slice(0, 16);
      const list = buckets.get(digest) ?? [];
      list.push({
        file: entry.file,
        startIndex: i,
        startLine: slice[0]?.lineNo ?? 1,
        endLine: slice[slice.length - 1]?.lineNo ?? 1,
        tokenCount,
      });
      buckets.set(digest, list);
    }
  }

  return summarizeCloneBuckets({
    buckets,
    perFile,
    windowSize,
    totalCodeLines,
    thresholds: input.thresholds,
  });
}

interface RawClonePair {
  aFile: string;
  aStartIdx: number;
  bFile: string;
  bStartIdx: number;
}

interface MergedIndexSpan {
  aFile: string;
  bFile: string;
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

function summarizeCloneBuckets(input: {
  buckets: ReadonlyMap<string, WindowHit[]>;
  perFile: ReadonlyMap<string, NormalizedLine[]>;
  windowSize: number;
  totalCodeLines: number;
  thresholds: QualityThresholds;
}): CloneAnalysisResult {
  const duplicatedLineMarks = new Set<string>();
  const rawPairs: RawClonePair[] = [];

  for (const hits of input.buckets.values()) {
    if (hits.length < 2 || hits.length > 32) continue;
    markBucketDuplicatedLines(
      hits,
      input.perFile,
      input.windowSize,
      duplicatedLineMarks,
    );
    collectBucketClonePairs(hits, input.windowSize, rawPairs);
  }

  const merged = mergeAdjacentClonePairs(
    rawPairs,
    input.perFile,
    input.windowSize,
  );
  const duplicatedLines = duplicatedLineMarks.size;
  const percent =
    input.totalCodeLines > 0
      ? Math.round((duplicatedLines / input.totalCodeLines) * 1000) / 10
      : 0;
  return {
    duplicatedLines,
    totalCodeLines: input.totalCodeLines,
    percent,
    clonePairs: merged.length,
    findings: buildCloneFindings(merged, percent, input.thresholds),
  };
}

function markBucketDuplicatedLines(
  hits: readonly WindowHit[],
  perFile: ReadonlyMap<string, NormalizedLine[]>,
  windowSize: number,
  marks: Set<string>,
): void {
  for (const hit of hits) {
    const rows = perFile.get(hit.file) ?? [];
    for (let k = hit.startIndex; k < hit.startIndex + windowSize; k += 1) {
      const lineNo = rows[k]?.lineNo;
      if (lineNo !== undefined) marks.add(`${hit.file}:${lineNo}`);
    }
  }
}

function collectBucketClonePairs(
  hits: readonly WindowHit[],
  windowSize: number,
  rawPairs: RawClonePair[],
): void {
  const anchor = hits[0];
  if (!anchor) return;
  for (let i = 1; i < hits.length; i += 1) {
    const peer = hits[i];
    if (!peer) continue;
    if (
      peer.file === anchor.file &&
      Math.abs(peer.startIndex - anchor.startIndex) < windowSize
    ) {
      continue;
    }
    rawPairs.push({
      aFile: anchor.file,
      aStartIdx: anchor.startIndex,
      bFile: peer.file,
      bStartIdx: peer.startIndex,
    });
  }
}

interface MergedClone {
  aFile: string;
  aStartLine: number;
  aEndLine: number;
  bFile: string;
  bStartLine: number;
  bEndLine: number;
  normLines: number;
}

function mergeAdjacentClonePairs(
  pairs: readonly RawClonePair[],
  perFile: ReadonlyMap<string, NormalizedLine[]>,
  windowSize: number,
): MergedClone[] {
  const sorted = [...pairs].sort(compareRawClonePairs);
  const merged: MergedIndexSpan[] = [];
  for (const p of sorted) {
    const prev = merged.at(-1);
    if (prev && canExtendCloneSpan(prev, p)) {
      prev.aEnd = Math.max(prev.aEnd, p.aStartIdx + windowSize - 1);
      prev.bEnd = Math.max(prev.bEnd, p.bStartIdx + windowSize - 1);
      continue;
    }
    merged.push({
      aFile: p.aFile,
      bFile: p.bFile,
      aStart: p.aStartIdx,
      aEnd: p.aStartIdx + windowSize - 1,
      bStart: p.bStartIdx,
      bEnd: p.bStartIdx + windowSize - 1,
    });
  }
  return deduplicateMergedClones(merged, perFile);
}

function compareRawClonePairs(x: RawClonePair, y: RawClonePair): number {
  const fileCmp =
    x.aFile.localeCompare(y.aFile) || x.bFile.localeCompare(y.bFile);
  if (fileCmp !== 0) return fileCmp;
  return x.aStartIdx - y.aStartIdx || x.bStartIdx - y.bStartIdx;
}

function canExtendCloneSpan(prev: MergedIndexSpan, p: RawClonePair): boolean {
  if (prev.aFile !== p.aFile || prev.bFile !== p.bFile) return false;
  if (p.aStartIdx > prev.aEnd || p.bStartIdx > prev.bEnd) return false;
  return p.aStartIdx - prev.aStart === p.bStartIdx - prev.bStart;
}

function deduplicateMergedClones(
  merged: readonly MergedIndexSpan[],
  perFile: ReadonlyMap<string, NormalizedLine[]>,
): MergedClone[] {
  const deduped: MergedClone[] = [];
  for (const item of merged) {
    const aRows = perFile.get(item.aFile) ?? [];
    const bRows = perFile.get(item.bFile) ?? [];
    const aStartLine = aRows[item.aStart]?.lineNo ?? 1;
    const bStartLine = bRows[item.bStart]?.lineNo ?? 1;
    const bEndLine = bRows[item.bEnd]?.lineNo ?? bStartLine;
    const overlaps = deduped.some(
      (d) =>
        d.bFile === item.bFile &&
        bStartLine <= d.bEndLine &&
        bEndLine >= d.bStartLine,
    );
    if (overlaps) continue;
    deduped.push({
      aFile: item.aFile,
      aStartLine,
      aEndLine: aRows[item.aEnd]?.lineNo ?? aStartLine,
      bFile: item.bFile,
      bStartLine,
      bEndLine,
      normLines: item.aEnd - item.aStart + 1,
    });
  }
  return deduped;
}

function buildCloneFindings(
  merged: readonly MergedClone[],
  percent: number,
  thresholds: QualityThresholds,
): RawQualityFinding[] {
  const highRatio = percent > thresholds.maxDuplicationPercent;
  return merged.slice(0, 25).map((clone) => {
    const spanLines = Math.max(
      clone.normLines,
      clone.bEndLine - clone.bStartLine + 1,
    );
    const severity = spanLines >= 30 || highRatio ? 'P1' : 'P2';
    return {
      ruleId: 'duplicate-code' as const,
      category: 'duplication' as const,
      severity,
      file: clone.bFile,
      line: clone.bStartLine,
      endLine: clone.bEndLine,
      symbol: `${clone.aFile}:${clone.aStartLine}-${clone.aEndLine}`,
      metric: spanLines,
      threshold: thresholds.minDuplicateLines,
      message: `Duplicate code block (${spanLines} lines) matches ${clone.aFile}:${clone.aStartLine}-${clone.aEndLine} (overall duplication ${percent}%).`,
      suggestion:
        'Extract shared domain logic into a single reusable helper/component instead of copy-pasting blocks.',
    };
  });
}

function normalizeSourceForClones(source: string): NormalizedLine[] {
  const rawLines = source.split(/\r?\n/);
  const result: NormalizedLine[] = [];
  let inBlockComment = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    let line = rawLines[i] ?? '';
    if (inBlockComment) {
      const closeIdx = line.indexOf('*/');
      if (closeIdx < 0) continue;
      line = line.slice(closeIdx + 2);
      inBlockComment = false;
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const openIdx = line.indexOf('/*');
    if (openIdx >= 0) {
      line = line.slice(0, openIdx);
      inBlockComment = true;
    }
    line = line
      .replace(/\/\/.*$/, '')
      .replace(/#.*$/, '')
      .trim();
    if (!line) continue;
    if (/^(?:import\b|from\b|use\b|export\s+\*\s+from\b)/.test(line)) continue;
    if (/^[{}()[\];,]+$/.test(line)) continue;

    const tokens = line.match(/[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+|[^\s]/g) ?? [];
    if (tokens.length < 3) continue;
    const idents = tokens.filter((t) => /^[A-Za-z_$]/.test(t));
    result.push({
      lineNo: i + 1,
      norm: tokens.join(' '),
      tokenCount: tokens.length,
      idents,
    });
  }
  return result;
}
