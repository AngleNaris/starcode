import type {
  FileQualitySummary,
  QualityThresholds,
  RawQualityFinding,
} from './code-quality-types.js';

interface PyLogicalLine {
  line: number;
  endLine: number;
  indent: number;
  tokens: string[];
}

interface PyFuncSpan {
  name: string;
  startLine: number;
  endLine: number;
  indent: number;
  paramCount: number;
  lines: PyLogicalLine[];
}

const PY_BRANCH_HEADS = new Set([
  'if',
  'elif',
  'for',
  'while',
  'except',
  'case',
]);
const PY_NEST_HEADS = new Set(['if', 'for', 'while', 'try', 'with', 'match']);
const PY_JUMP_HEADS = new Set(['return', 'raise', 'break', 'continue']);
const PY_OPEN_GROUPS = new Set(['(', '[', '{']);
const PY_CLOSE_GROUPS = new Set([')', ']', '}']);
const PY_INLINE_SPACES = new Set(['\r', ' ', '\t']);

interface PyScanState {
  source: string;
  pos: number;
  line: number;
  bracketDepth: number;
  currentIndent: number;
  currentStart: number;
  currentTokens: string[];
  out: PyLogicalLine[];
}

export function analyzePythonSource(input: {
  file: string;
  source: string;
  totalLines: number;
  thresholds: QualityThresholds;
}): { findings: RawQualityFinding[]; summary: FileQualitySummary } {
  const logical = extractPythonLogicalLines(input.source);
  const functions = collectPythonFunctions(logical, input.totalLines);
  const findings: RawQualityFinding[] = [];
  let maxFnLines = 0;
  let maxNest = 0;
  let maxParams = 0;
  let maxCc = 1;

  for (const fn of functions) {
    const length = fn.endLine - fn.startLine + 1;
    const nest = computePythonNesting(fn);
    const cc = computePythonCyclomatic(fn);
    maxFnLines = Math.max(maxFnLines, length);
    maxNest = Math.max(maxNest, nest);
    maxParams = Math.max(maxParams, fn.paramCount);
    maxCc = Math.max(maxCc, cc);
    emitPythonFunctionFindings(findings, input.file, fn, {
      length,
      nest,
      cc,
      thresholds: input.thresholds,
    });
  }

  findings.push(...detectPythonUnusedImports(input.file, logical));
  findings.push(...detectPythonEmptyExceptAndUnreachable(input.file, logical));

  return {
    findings,
    summary: {
      file: input.file,
      language: 'python',
      lines: input.totalLines,
      functionCount: functions.length,
      maxFunctionLines: maxFnLines,
      maxNestingDepth: maxNest,
      maxParameters: maxParams,
      maxCyclomaticComplexity: functions.length ? maxCc : 1,
      maxHookCount: 0,
      maxUseStateCount: 0,
      maxUseEffectCount: 0,
    },
  };
}

function extractPythonLogicalLines(source: string): PyLogicalLine[] {
  const st: PyScanState = {
    source,
    pos: 0,
    line: 1,
    bracketDepth: 0,
    currentIndent: -1,
    currentStart: 1,
    currentTokens: [],
    out: [],
  };
  while (st.pos < source.length) {
    ensurePythonLineIndent(st);
    const ch = source[st.pos] ?? '';
    if (consumePythonLineBreakOrSpace(st, ch)) continue;
    if (consumePythonCommentOrString(st, ch)) continue;
    consumePythonSymbolOrPunct(st, ch);
  }
  flushPythonLogicalLine(st, st.line);
  return st.out;
}

function flushPythonLogicalLine(st: PyScanState, endLine: number): void {
  if (st.currentTokens.length === 0) return;
  st.out.push({
    line: st.currentStart,
    endLine,
    indent: Math.max(0, st.currentIndent),
    tokens: st.currentTokens,
  });
  st.currentTokens = [];
  st.currentIndent = -1;
}

function ensurePythonLineIndent(st: PyScanState): void {
  if (st.currentIndent >= 0 || st.bracketDepth !== 0) return;
  let indent = 0;
  while (st.source[st.pos] === ' ' || st.source[st.pos] === '\t') {
    indent += st.source[st.pos] === '\t' ? 4 : 1;
    st.pos += 1;
  }
  st.currentIndent = indent;
  st.currentStart = st.line;
}

function consumePythonLineBreakOrSpace(st: PyScanState, ch: string): boolean {
  if (ch === '\n') {
    if (st.bracketDepth === 0) flushPythonLogicalLine(st, st.line);
    st.line += 1;
    st.pos += 1;
    return true;
  }
  if (PY_INLINE_SPACES.has(ch)) {
    st.pos += 1;
    return true;
  }
  const next = st.source[st.pos + 1];
  if (ch === '\\' && (next === '\n' || next === '\r')) {
    st.pos += next === '\r' && st.source[st.pos + 2] === '\n' ? 3 : 2;
    st.line += 1;
    return true;
  }
  return false;
}

function consumePythonCommentOrString(st: PyScanState, ch: string): boolean {
  if (ch === '#') {
    const start = st.pos;
    while (st.pos < st.source.length && st.source[st.pos] !== '\n') st.pos += 1;
    if (
      /noqa/i.test(st.source.slice(start, st.pos)) &&
      st.currentTokens.length > 0
    ) {
      st.currentTokens.push('#noqa');
    }
    return true;
  }
  const isStringStart =
    ch === '"' ||
    ch === "'" ||
    /^[rRbBfFuU]{1,2}['"]/.test(st.source.slice(st.pos, st.pos + 3));
  if (!isStringStart) return false;
  const advanced = skipPythonString(st.source, st.pos, st.line);
  st.pos = advanced.pos;
  st.line = advanced.line;
  st.currentTokens.push('""');
  return true;
}

function consumePythonSymbolOrPunct(st: PyScanState, ch: string): void {
  if (PY_OPEN_GROUPS.has(ch)) st.bracketDepth += 1;
  else if (PY_CLOSE_GROUPS.has(ch)) {
    st.bracketDepth = Math.max(0, st.bracketDepth - 1);
  }
  if (/[A-Za-z_]/.test(ch)) {
    const start = st.pos;
    st.pos += 1;
    while (
      st.pos < st.source.length &&
      /[A-Za-z0-9_]/.test(st.source[st.pos] ?? '')
    ) {
      st.pos += 1;
    }
    st.currentTokens.push(st.source.slice(start, st.pos));
    return;
  }
  st.currentTokens.push(ch);
  st.pos += 1;
}

function skipPythonString(
  source: string,
  startPos: number,
  startLine: number,
): { pos: number; line: number } {
  let pos = startPos;
  let line = startLine;
  while (pos < source.length && /[rRbBfFuU]/.test(source[pos] ?? '')) pos += 1;
  const quote = source[pos] ?? '"';
  const triple = source.slice(pos, pos + 3) === quote.repeat(3);
  const delim = triple ? quote.repeat(3) : quote;
  pos += delim.length;
  while (pos < source.length) {
    if (source[pos] === '\\') {
      if (source[pos + 1] === '\n') line += 1;
      pos += 2;
      continue;
    }
    if (source.startsWith(delim, pos)) {
      return { pos: pos + delim.length, line };
    }
    if (source[pos] === '\n') {
      line += 1;
      if (!triple) return { pos: pos + 1, line };
    }
    pos += 1;
  }
  return { pos, line };
}

function collectPythonFunctions(
  lines: readonly PyLogicalLine[],
  totalLines: number,
): PyFuncSpan[] {
  const result: PyFuncSpan[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const row = lines[i];
    if (!row) continue;
    const defIdx =
      row.tokens[0] === 'def'
        ? 0
        : row.tokens[0] === 'async' && row.tokens[1] === 'def'
          ? 1
          : -1;
    if (defIdx < 0) continue;
    const name = row.tokens[defIdx + 1] ?? '<anonymous>';
    const paramCount = countPythonParams(row.tokens.slice(defIdx + 2));
    const bodyLines: PyLogicalLine[] = [];
    let endLine = row.endLine;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next) continue;
      if (next.indent <= row.indent) break;
      bodyLines.push(next);
      endLine = Math.min(totalLines, next.endLine);
    }
    result.push({
      name,
      startLine: row.line,
      endLine,
      indent: row.indent,
      paramCount,
      lines: bodyLines,
    });
  }
  return result;
}

function countPythonParams(tokens: readonly string[]): number {
  if (tokens[0] !== '(') return 0;
  const segments = splitPythonParamSegments(tokens);
  return segments.filter(isCountablePythonParam).length;
}

function splitPythonParamSegments(tokens: readonly string[]): string[][] {
  let depth = 0;
  const segments: string[][] = [];
  let current: string[] = [];
  for (const tok of tokens) {
    if (PY_OPEN_GROUPS.has(tok)) {
      depth += 1;
      if (depth === 1 && tok === '(') continue;
    } else if (PY_CLOSE_GROUPS.has(tok)) {
      depth -= 1;
      if (depth === 0 && tok === ')') break;
    }
    if (depth === 1 && tok === ',') {
      segments.push(current);
      current = [];
      continue;
    }
    current.push(tok);
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function isCountablePythonParam(seg: readonly string[]): boolean {
  const first = seg.find((t) => t !== '*');
  if (!first || first === '/') return false;
  return first !== 'self' && first !== 'cls';
}

function computePythonNesting(fn: PyFuncSpan): number {
  const indentStack: number[] = [];
  let maxDepth = 0;
  for (const row of fn.lines) {
    while (indentStack.length > 0 && (indentStack.at(-1) ?? 0) >= row.indent) {
      indentStack.pop();
    }
    const head = row.tokens[0] ?? '';
    const isAsyncControl =
      head === 'async' && (row.tokens[1] === 'for' || row.tokens[1] === 'with');
    if (PY_NEST_HEADS.has(head) || isAsyncControl) {
      indentStack.push(row.indent);
      maxDepth = Math.max(maxDepth, indentStack.length);
    }
  }
  return maxDepth;
}

function computePythonCyclomatic(fn: PyFuncSpan): number {
  let cc = 1;
  for (const row of fn.lines) {
    const head =
      row.tokens[0] === 'async' ? (row.tokens[1] ?? '') : (row.tokens[0] ?? '');
    if (PY_BRANCH_HEADS.has(head)) cc += 1;
    for (let i = 1; i < row.tokens.length; i += 1) {
      const tok = row.tokens[i];
      if (tok === 'and' || tok === 'or' || tok === 'if') cc += 1;
    }
  }
  return cc;
}

function emitPythonFunctionFindings(
  findings: RawQualityFinding[],
  file: string,
  fn: PyFuncSpan,
  metrics: {
    length: number;
    nest: number;
    cc: number;
    thresholds: QualityThresholds;
  },
): void {
  const { thresholds: t } = metrics;
  if (metrics.length > t.maxFunctionLines) {
    findings.push(
      makePyFinding(file, fn, {
        ruleId: 'function-length',
        category: 'size',
        severity: metrics.length > t.maxFunctionLinesCritical ? 'P0' : 'P1',
        metric: metrics.length,
        threshold: t.maxFunctionLines,
        message: `Function "${fn.name}" is ${metrics.length} lines (max ${t.maxFunctionLines}).`,
        suggestion: `Extract cohesive sub-steps from "${fn.name}" into focused helper functions.`,
      }),
    );
  }
  if (metrics.nest > t.maxNestingDepth) {
    findings.push(
      makePyFinding(file, fn, {
        ruleId: 'max-nesting',
        category: 'complexity',
        severity: metrics.nest > t.maxNestingDepthCritical ? 'P0' : 'P1',
        metric: metrics.nest,
        threshold: t.maxNestingDepth,
        message: `Function "${fn.name}" reaches control-flow nesting depth ${metrics.nest} (max ${t.maxNestingDepth}).`,
        suggestion:
          'Use early returns/guard clauses or extract inner loops/branches.',
      }),
    );
  }
  emitPythonParamAndCcFindings(findings, file, fn, metrics);
}

function emitPythonParamAndCcFindings(
  findings: RawQualityFinding[],
  file: string,
  fn: PyFuncSpan,
  metrics: { cc: number; thresholds: QualityThresholds },
): void {
  const { thresholds: t } = metrics;
  if (fn.paramCount > t.maxParameters) {
    findings.push(
      makePyFinding(file, fn, {
        ruleId: 'max-params',
        category: 'complexity',
        severity: fn.paramCount > t.maxParametersCritical ? 'P0' : 'P1',
        metric: fn.paramCount,
        threshold: t.maxParameters,
        message: `Function "${fn.name}" takes ${fn.paramCount} parameters (max ${t.maxParameters}).`,
        suggestion:
          'Group related parameters into a dataclass, TypedDict, or options object.',
      }),
    );
  }
  if (metrics.cc > t.maxCyclomaticComplexity) {
    findings.push(
      makePyFinding(file, fn, {
        ruleId: 'cyclomatic-complexity',
        category: 'complexity',
        severity: metrics.cc > t.maxCyclomaticComplexityCritical ? 'P0' : 'P1',
        metric: metrics.cc,
        threshold: t.maxCyclomaticComplexity,
        message: `Function "${fn.name}" has cyclomatic complexity ${metrics.cc} (max ${t.maxCyclomaticComplexity}).`,
        suggestion:
          'Split branching dispatch or state transitions into smaller single-purpose functions.',
      }),
    );
  }
}

function makePyFinding(
  file: string,
  fn: PyFuncSpan,
  spec: Omit<RawQualityFinding, 'file' | 'line' | 'endLine' | 'symbol'>,
): RawQualityFinding {
  return {
    ...spec,
    file,
    line: fn.startLine,
    endLine: fn.endLine,
    symbol: fn.name,
  };
}

function detectPythonUnusedImports(
  file: string,
  lines: readonly PyLogicalLine[],
): RawQualityFinding[] {
  if (file.endsWith('__init__.py')) return [];
  const hasDunderAll = lines.some((r) => r.tokens[0] === '__all__');
  if (hasDunderAll) return [];
  const imported: Array<{ name: string; line: number }> = [];
  const usedCounts = new Map<string, number>();

  for (const row of lines) {
    if (row.tokens[0] === 'import' || row.tokens[0] === 'from') {
      if (row.tokens.includes('#noqa') || row.tokens.includes('__future__')) {
        continue;
      }
      for (const name of parsePythonImportNames(row.tokens)) {
        if (!name.startsWith('_')) imported.push({ name, line: row.line });
      }
      continue;
    }
    for (const tok of row.tokens) {
      if (/^[A-Za-z_]/.test(tok)) {
        usedCounts.set(tok, (usedCounts.get(tok) ?? 0) + 1);
      }
    }
  }
  return imported
    .filter((item) => (usedCounts.get(item.name) ?? 0) === 0)
    .map((item) => ({
      ruleId: 'unused-import' as const,
      category: 'dead-code' as const,
      severity: 'P2' as const,
      file,
      line: item.line,
      symbol: item.name,
      metric: 1,
      threshold: 0,
      message: `Unused Python import "${item.name}".`,
      suggestion: `Remove unused import "${item.name}" or re-export explicitly via __all__.`,
    }));
}

function parsePythonImportNames(tokens: readonly string[]): string[] {
  const impIdx = tokens.indexOf('import');
  if (impIdx < 0) return [];
  const after = tokens.slice(impIdx + 1).filter((t) => t !== '(' && t !== ')');
  if (after.includes('*')) return [];
  const groups: string[][] = [];
  let cur: string[] = [];
  for (const tok of after) {
    if (tok === ',') {
      if (cur.length) groups.push(cur);
      cur = [];
    } else cur.push(tok);
  }
  if (cur.length) groups.push(cur);
  const names: string[] = [];
  for (const g of groups) {
    const asIdx = g.indexOf('as');
    const local = asIdx >= 0 ? g[asIdx + 1] : g[0];
    if (local && /^[A-Za-z_]/.test(local)) names.push(local);
  }
  return names;
}

function detectPythonEmptyExceptAndUnreachable(
  file: string,
  lines: readonly PyLogicalLine[],
): RawQualityFinding[] {
  const findings: RawQualityFinding[] = [];
  for (let i = 0; i < lines.length - 1; i += 1) {
    const cur = lines[i];
    const next = lines[i + 1];
    if (!cur || !next) continue;
    if (
      cur.tokens[0] === 'except' &&
      next.indent > cur.indent &&
      next.tokens.length === 1 &&
      next.tokens[0] === 'pass'
    ) {
      const afterNext = lines[i + 2];
      if (!afterNext || afterNext.indent <= cur.indent) {
        findings.push({
          ruleId: 'empty-catch',
          category: 'dead-code',
          severity: 'P1',
          file,
          line: cur.line,
          metric: 1,
          threshold: 0,
          message:
            'Silent "except ...: pass" swallows errors without handling.',
          suggestion:
            'Handle or re-raise the specific exception, or log/document the recovery boundary.',
        });
      }
    }
    if (
      PY_JUMP_HEADS.has(cur.tokens[0] ?? '') &&
      next.indent === cur.indent &&
      !['except', 'finally', 'elif', 'else', 'case'].includes(
        next.tokens[0] ?? '',
      )
    ) {
      findings.push({
        ruleId: 'unreachable-code',
        category: 'dead-code',
        severity: 'P1',
        file,
        line: next.line,
        metric: 1,
        threshold: 0,
        message: `Unreachable statement after "${cur.tokens[0]}".`,
        suggestion:
          'Remove dead statements placed after an unconditional jump.',
      });
    }
  }
  return findings;
}
