import type { CommentSpan, LexToken } from './code-quality-lexer.js';
import type {
  QualityThresholds,
  RawQualityFinding,
} from './code-quality-types.js';

export interface DetectedBraceFunction {
  name: string;
  startLine: number;
  endLine: number;
  paramCount: number;
  bodyStartIdx: number;
  bodyEndIdx: number;
}

const OPEN_GROUPS = new Set(['(', '[', '{']);
const CLOSE_GROUPS = new Set([')', ']', '}']);
const JUMP_KEYWORDS = new Set(['return', 'throw', 'break', 'continue']);
const JS_HOISTED_AFTER_JUMP = new Set([
  'function',
  'type',
  'interface',
  'case',
  'default',
]);
const RUST_ITEMS_AFTER_JUMP = new Set([
  'fn',
  'struct',
  'enum',
  'type',
  'const',
  'static',
  'mod',
  'impl',
  'trait',
  'use',
]);
const AFTER_JUMP_MODIFIERS = new Set(['pub', 'async', 'export']);
const VUE_REACTIVITY_PRIMITIVES = new Set([
  'ref',
  'shallowRef',
  'reactive',
  'shallowReactive',
  'computed',
  'watch',
  'watchEffect',
]);
const DEP_ARRAY_HOOKS = new Set([
  'useEffect',
  'useLayoutEffect',
  'useMemo',
  'useCallback',
]);
const CALL_FOLLOWERS = new Set(['(', '<']);
const STATEMENT_BOUNDARIES = new Set(['{', ';', '}']);
const RUST_IMPORT_BOUNDARIES = new Set([',', '}']);

export function findNextFunctionBody(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  idx: number,
): number | null {
  if (tokens[idx]?.value === '=>') {
    return tokens[idx + 1]?.value === '{' ? idx + 1 : null;
  }
  const limit = Math.min(tokens.length, idx + 40);
  for (let i = idx + 1; i < limit; i += 1) {
    const val = tokens[i]?.value;
    if (val === '(') {
      i = bracePairs.get(i) ?? i;
      continue;
    }
    if (val === '{') return i;
    if (val === ';') return null;
  }
  return null;
}

export function evaluateJsComponentAndHooks(input: {
  file: string;
  tokens: readonly LexToken[];
  bracePairs: ReadonlyMap<number, number>;
  fn: DetectedBraceFunction;
  lines: number;
  thresholds: QualityThresholds;
  findings: RawQualityFinding[];
}): { hookTotal: number; useStateCount: number; useEffectCount: number } {
  const counts = countFunctionHooks(input.tokens, input.bracePairs, input.fn);
  const hasJsxExt = /\.(tsx|jsx)$/i.test(input.file);
  const isPascal = /^[A-Z][A-Za-z0-9_]*$/.test(input.fn.name);
  if (
    isPascal &&
    (hasJsxExt || counts.hookTotal > 0) &&
    input.lines > input.thresholds.maxComponentLines
  ) {
    emitComponentSizeFinding(input, input.lines);
  }
  emitHookSprawlFindings({
    findings: input.findings,
    file: input.file,
    fn: input.fn,
    counts,
    thresholds: input.thresholds,
  });
  return counts;
}

function countFunctionHooks(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  fn: DetectedBraceFunction,
): { hookTotal: number; useStateCount: number; useEffectCount: number } {
  let hookTotal = 0;
  let useStateCount = 0;
  let useEffectCount = 0;
  for (let i = fn.bodyStartIdx + 1; i < fn.bodyEndIdx; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.value === 'function' || tok.value === '=>') {
      const inner = findNextFunctionBody(tokens, bracePairs, i);
      if (inner !== null && inner < fn.bodyEndIdx) {
        i = bracePairs.get(inner) ?? i;
        continue;
      }
    }
    if (!isHookCallToken(tok, tokens[i + 1])) continue;
    hookTotal += 1;
    if (tok.value === 'useState') useStateCount += 1;
    if (tok.value === 'useEffect' || tok.value === 'useLayoutEffect') {
      useEffectCount += 1;
    }
  }
  return { hookTotal, useStateCount, useEffectCount };
}

function isHookCallToken(tok: LexToken, next: LexToken | undefined): boolean {
  return (
    tok.kind === 'ident' &&
    /^use[A-Z0-9]\w*$/.test(tok.value) &&
    CALL_FOLLOWERS.has(next?.value ?? '')
  );
}

function emitComponentSizeFinding(
  input: {
    file: string;
    fn: DetectedBraceFunction;
    thresholds: QualityThresholds;
    findings: RawQualityFinding[];
  },
  lines: number,
): void {
  const { fn, thresholds, file } = input;
  input.findings.push({
    ruleId: 'component-size',
    category: 'component',
    severity: lines > thresholds.maxComponentLinesCritical ? 'P0' : 'P1',
    file,
    line: fn.startLine,
    endLine: fn.endLine,
    symbol: fn.name,
    metric: lines,
    threshold: thresholds.maxComponentLines,
    message: `UI component "${fn.name}" is ${lines} lines (max ${thresholds.maxComponentLines}).`,
    suggestion: `Split "${fn.name}" into presentational sub-components and dedicated domain hooks.`,
  });
}

function emitHookSprawlFindings(input: {
  findings: RawQualityFinding[];
  file: string;
  fn: DetectedBraceFunction;
  counts: { hookTotal: number; useStateCount: number; useEffectCount: number };
  thresholds: QualityThresholds;
}): void {
  const { counts, thresholds, fn } = input;
  if (!exceedsHookThresholds(counts, thresholds)) return;
  input.findings.push({
    ruleId: 'hook-sprawl',
    category: 'component',
    severity: isCriticalHookSprawl(counts, thresholds) ? 'P0' : 'P1',
    file: input.file,
    line: fn.startLine,
    endLine: fn.endLine,
    symbol: fn.name,
    metric: counts.hookTotal,
    threshold: thresholds.maxHooksPerComponent,
    message: `"${fn.name}" declares ${counts.hookTotal} hooks (${counts.useStateCount} useState, ${counts.useEffectCount} useEffect; thresholds: total<=${thresholds.maxHooksPerComponent}, useState<=${thresholds.maxUseStatePerComponent}, useEffect<=${thresholds.maxUseEffectPerComponent}).`,
    suggestion:
      'Consolidate related state into useReducer/custom domain hooks and extract independent sub-components.',
  });
}

function exceedsHookThresholds(
  counts: { hookTotal: number; useStateCount: number; useEffectCount: number },
  t: QualityThresholds,
): boolean {
  if (counts.hookTotal > t.maxHooksPerComponent) return true;
  if (counts.useStateCount > t.maxUseStatePerComponent) return true;
  return counts.useEffectCount > t.maxUseEffectPerComponent;
}

function isCriticalHookSprawl(
  counts: { hookTotal: number; useStateCount: number; useEffectCount: number },
  t: QualityThresholds,
): boolean {
  if (counts.hookTotal >= t.maxHooksPerComponentCritical) return true;
  if (counts.useStateCount >= t.maxUseStatePerComponentCritical) return true;
  return counts.useEffectCount >= t.maxUseEffectPerComponentCritical;
}

export function analyzeVueSetupReactivity(
  file: string,
  tokens: readonly LexToken[],
  startLine: number,
  thresholds: QualityThresholds,
): { count: number; findings: RawQualityFinding[] } {
  let count = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      tok?.kind === 'ident' &&
      VUE_REACTIVITY_PRIMITIVES.has(tok.value) &&
      CALL_FOLLOWERS.has(tokens[i + 1]?.value ?? '')
    ) {
      count += 1;
    }
  }
  if (count <= thresholds.maxHooksPerComponent) {
    return { count, findings: [] };
  }
  return {
    count,
    findings: [
      {
        ruleId: 'hook-sprawl',
        category: 'component',
        severity:
          count >= thresholds.maxHooksPerComponentCritical ? 'P0' : 'P1',
        file,
        line: startLine,
        symbol: '<script setup>',
        metric: count,
        threshold: thresholds.maxHooksPerComponent,
        message: `Vue <script setup> declares ${count} reactive/watch primitives (max ${thresholds.maxHooksPerComponent}).`,
        suggestion:
          'Extract domain state and watchers into dedicated Vue composables (use*).',
      },
    ],
  };
}

export function detectJsHookDepLengths(
  file: string,
  tokens: readonly LexToken[],
  thresholds: QualityThresholds,
): RawQualityFinding[] {
  const findings: RawQualityFinding[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok.kind !== 'ident' || !DEP_ARRAY_HOOKS.has(tok.value)) {
      continue;
    }
    if (tokens[i + 1]?.value !== '(') continue;
    const depCount = countSecondArgArrayElements(tokens, i + 1);
    if (depCount === null || depCount <= thresholds.maxHookDependencies) {
      continue;
    }
    findings.push({
      ruleId: 'hook-deps-length',
      category: 'component',
      severity: depCount >= thresholds.maxHookDependenciesError ? 'P1' : 'P2',
      file,
      line: tok.line,
      symbol: tok.value,
      metric: depCount,
      threshold: thresholds.maxHookDependencies,
      message: `${tok.value} dependency array has ${depCount} dependencies (max ${thresholds.maxHookDependencies}).`,
      suggestion:
        'Group coupled state into a reducer/store or extract a focused custom hook to reduce dependency fan-in.',
    });
  }
  return findings;
}

function countSecondArgArrayElements(
  tokens: readonly LexToken[],
  openParenIdx: number,
): number | null {
  const span = locateSecondCallArgument(tokens, openParenIdx);
  if (!span || tokens[span.secondArgStart]?.value !== '[') return null;
  return countArrayLiteralItems(
    tokens,
    span.secondArgStart,
    span.closeParenIdx,
  );
}

function locateSecondCallArgument(
  tokens: readonly LexToken[],
  openParenIdx: number,
): { secondArgStart: number; closeParenIdx: number } | null {
  let depth = 0;
  let secondArgStart = -1;
  for (let i = openParenIdx; i < tokens.length; i += 1) {
    const v = tokens[i]?.value ?? '';
    if (OPEN_GROUPS.has(v)) depth += 1;
    else if (CLOSE_GROUPS.has(v)) {
      depth -= 1;
      if (depth === 0 && v === ')') {
        return secondArgStart >= 0
          ? { secondArgStart, closeParenIdx: i }
          : null;
      }
    } else if (depth === 1 && v === ',' && secondArgStart < 0) {
      secondArgStart = i + 1;
    }
  }
  return null;
}

function countArrayLiteralItems(
  tokens: readonly LexToken[],
  arrayOpenIdx: number,
  limitIdx: number,
): number {
  let arrDepth = 0;
  let commas = 0;
  let hasItem = false;
  for (let i = arrayOpenIdx; i < limitIdx; i += 1) {
    const v = tokens[i]?.value ?? '';
    if (OPEN_GROUPS.has(v)) arrDepth += 1;
    else if (CLOSE_GROUPS.has(v)) {
      arrDepth -= 1;
      if (arrDepth === 0 && v === ']') break;
    } else if (arrDepth === 1 && v === ',') commas += 1;
    else if (arrDepth === 1) hasItem = true;
  }
  return hasItem ? commas + 1 : 0;
}

export function detectJsUnusedImports(
  file: string,
  tokens: readonly LexToken[],
  extraUsedIdents?: ReadonlySet<string>,
): RawQualityFinding[] {
  const { imported, importSpanIndices } = collectJsImportBindings(file, tokens);
  if (imported.length === 0) return [];
  const used = collectNonImportIdentifiers(
    tokens,
    importSpanIndices,
    extraUsedIdents,
  );
  return imported
    .filter((item) => !used.has(item.name))
    .map((item) => ({
      ruleId: 'unused-import' as const,
      category: 'dead-code' as const,
      severity: 'P2' as const,
      file,
      line: item.line,
      symbol: item.name,
      metric: 1,
      threshold: 0,
      message: `Unused import "${item.name}".`,
      suggestion: `Remove unused import "${item.name}".`,
    }));
}

function collectJsImportBindings(
  file: string,
  tokens: readonly LexToken[],
): {
  imported: Array<{ name: string; line: number }>;
  importSpanIndices: Set<number>;
} {
  const imported: Array<{ name: string; line: number }> = [];
  const importSpanIndices = new Set<number>();
  const isJsx = /\.(tsx|jsx)$/i.test(file);
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isStaticJsImportStart(tokens, i)) continue;
    const parsed = parseJsImportClause(tokens, i);
    for (let k = i; k <= parsed.endIdx; k += 1) importSpanIndices.add(k);
    for (const b of parsed.bindings) {
      if (b.name.startsWith('_') || (b.name === 'React' && isJsx)) continue;
      imported.push({ name: b.name, line: b.line });
    }
    i = parsed.endIdx;
  }
  return { imported, importSpanIndices };
}

function isStaticJsImportStart(
  tokens: readonly LexToken[],
  idx: number,
): boolean {
  const cur = tokens[idx];
  if (cur?.value !== 'import') return false;
  const next = tokens[idx + 1];
  if (
    !next ||
    next.value === '(' ||
    next.value === '.' ||
    next.kind === 'string'
  ) {
    return false;
  }
  const prev = tokens[idx - 1];
  if (!prev) return true;
  if (prev.value === '.') return false;
  return (
    STATEMENT_BOUNDARIES.has(prev.value) ||
    prev.value === 'export' ||
    prev.line < cur.line
  );
}

function parseJsImportClause(
  tokens: readonly LexToken[],
  startIdx: number,
): {
  endIdx: number;
  bindings: Array<{ name: string; line: number }>;
} {
  const bindings: Array<{ name: string; line: number }> = [];
  let i = startIdx + 1;
  if (tokens[i]?.value === 'type' && tokens[i + 1]?.value !== 'from') i += 1;
  let inNamed = false;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.value === 'from' && !inNamed) {
      return { endIdx: finishJsFromClause(tokens, i), bindings };
    }
    if (tok.value === ';') return { endIdx: i, bindings };
    if (tok.value === '{' || tok.value === '}') {
      inNamed = tok.value === '{';
      i += 1;
      continue;
    }
    i = consumeJsImportBinding(tokens, i, inNamed, bindings);
  }
  return { endIdx: i, bindings };
}

function finishJsFromClause(
  tokens: readonly LexToken[],
  fromIdx: number,
): number {
  let end = fromIdx + 1;
  if (tokens[end]?.kind === 'string') end += 1;
  if (tokens[end]?.value === ';') end += 1;
  return end - 1;
}

function consumeJsImportBinding(
  tokens: readonly LexToken[],
  idx: number,
  inNamed: boolean,
  bindings: Array<{ name: string; line: number }>,
): number {
  const tok = tokens[idx];
  if (!tok) return idx + 1;
  const alias = tokens[idx + 2];
  if (
    tok.value === '*' &&
    tokens[idx + 1]?.value === 'as' &&
    alias?.kind === 'ident'
  ) {
    bindings.push({ name: alias.value, line: alias.line });
    return idx + 3;
  }
  if (!inNamed) {
    if (tok.kind === 'ident')
      bindings.push({ name: tok.value, line: tok.line });
    return idx + 1;
  }
  if (tok.value === 'type' && tokens[idx + 1]?.kind === 'ident') return idx + 1;
  if (tok.kind === 'ident' || tok.kind === 'keyword') {
    if (tokens[idx + 1]?.value === 'as' && alias?.kind === 'ident') {
      bindings.push({ name: alias.value, line: alias.line });
      return idx + 3;
    }
    bindings.push({ name: tok.value, line: tok.line });
  }
  return idx + 1;
}

export function detectRustUnusedImports(
  file: string,
  tokens: readonly LexToken[],
): RawQualityFinding[] {
  const { imported, useIndices } = collectRustUseBindings(tokens);
  if (!imported.length) return [];
  const used = collectNonImportIdentifiers(tokens, useIndices);
  return imported
    .filter((item) => !used.has(item.name))
    .map((item) => ({
      ruleId: 'unused-import' as const,
      category: 'dead-code' as const,
      severity: 'P2' as const,
      file,
      line: item.line,
      symbol: item.name,
      metric: 1,
      threshold: 0,
      message: `Unused Rust import "${item.name}".`,
      suggestion: `Remove unused "use" binding "${item.name}".`,
    }));
}

function collectRustUseBindings(tokens: readonly LexToken[]): {
  imported: Array<{ name: string; line: number }>;
  useIndices: Set<number>;
} {
  const imported: Array<{ name: string; line: number }> = [];
  const useIndices = new Set<number>();
  for (let i = 0; i < tokens.length; i += 1) {
    const prev = tokens[i - 1]?.value;
    if (tokens[i]?.value !== 'use' || prev === 'pub' || prev === ']') continue;
    const end = findRustUseStatementEnd(tokens, i + 1);
    for (let k = i; k <= end; k += 1) useIndices.add(k);
    extractRustUseSliceBindings(tokens.slice(i + 1, end), imported);
    i = end;
  }
  return { imported, useIndices };
}

function findRustUseStatementEnd(
  tokens: readonly LexToken[],
  startIdx: number,
): number {
  let end = startIdx;
  let braceDepth = 0;
  while (end < tokens.length) {
    const v = tokens[end]?.value;
    if (v === '{') braceDepth += 1;
    else if (v === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (v === ';' && braceDepth === 0) break;
    end += 1;
  }
  return end;
}

function extractRustUseSliceBindings(
  slice: readonly LexToken[],
  imported: Array<{ name: string; line: number }>,
): void {
  if (slice.some((t) => t.value === '*')) return;
  for (let s = 0; s < slice.length; s += 1) {
    const cur = slice[s];
    const next = slice[s + 1];
    if (!cur) continue;
    if (cur.value === 'as' && next?.kind === 'ident' && next.value !== '_') {
      imported.push({ name: next.value, line: next.line });
      s += 1;
      continue;
    }
    const atBoundary = !next || RUST_IMPORT_BOUNDARIES.has(next.value);
    if (cur.kind === 'ident' && cur.value !== 'self' && atBoundary) {
      imported.push({ name: cur.value, line: cur.line });
    }
  }
}

function collectNonImportIdentifiers(
  tokens: readonly LexToken[],
  excludedIndices: ReadonlySet<number>,
  extraUsedIdents?: ReadonlySet<string>,
): Set<string> {
  const used = new Set<string>(extraUsedIdents ?? []);
  for (let i = 0; i < tokens.length; i += 1) {
    if (excludedIndices.has(i)) continue;
    const tok = tokens[i];
    if (tok && (tok.kind === 'ident' || tok.kind === 'keyword')) {
      used.add(tok.value);
    }
  }
  return used;
}

export function detectEmptyCatchBlocks(
  file: string,
  tokens: readonly LexToken[],
  comments: readonly CommentSpan[],
  bracePairs: ReadonlyMap<number, number>,
): RawQualityFinding[] {
  const findings: RawQualityFinding[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i]?.value !== 'catch') continue;
    let bodyOpen = i + 1;
    if (tokens[bodyOpen]?.value === '(') {
      bodyOpen = (bracePairs.get(bodyOpen) ?? bodyOpen) + 1;
    }
    if (tokens[bodyOpen]?.value !== '{') continue;
    const bodyClose = bracePairs.get(bodyOpen);
    if (bodyClose !== bodyOpen + 1) continue;
    const startLine = tokens[bodyOpen]?.line ?? 1;
    const endLine = tokens[bodyClose]?.line ?? startLine;
    if (hasCommentInRange(comments, startLine, endLine)) continue;
    findings.push({
      ruleId: 'empty-catch',
      category: 'dead-code',
      severity: 'P1',
      file,
      line: tokens[i]?.line ?? startLine,
      metric: 1,
      threshold: 0,
      message:
        'Empty catch block silently swallows errors without explanation.',
      suggestion:
        'Handle or rethrow the error with context, or add an explicit comment explaining why ignoring is safe.',
    });
  }
  return findings;
}

function hasCommentInRange(
  comments: readonly CommentSpan[],
  startLine: number,
  endLine: number,
): boolean {
  return comments.some(
    (c) =>
      c.startLine >= startLine && c.endLine <= endLine && c.text.length > 0,
  );
}

export function detectBraceUnreachable(
  file: string,
  tokens: readonly LexToken[],
  flavor: 'js' | 'rust',
): RawQualityFinding[] {
  const findings: RawQualityFinding[] = [];
  const allowed =
    flavor === 'rust' ? RUST_ITEMS_AFTER_JUMP : JS_HOISTED_AFTER_JUMP;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || !JUMP_KEYWORDS.has(tok.value)) continue;
    const prev = tokens[i - 1]?.value;
    if (prev && !STATEMENT_BOUNDARIES.has(prev)) continue;
    const semiIdx = findJumpStatementEnd(tokens, i + 1);
    if (semiIdx < 0) continue;
    const next = tokens[semiIdx + 1];
    if (!isUnreachableFollower(next, allowed)) continue;
    findings.push({
      ruleId: 'unreachable-code',
      category: 'dead-code',
      severity: 'P1',
      file,
      line: next.line,
      metric: 1,
      threshold: 0,
      message: `Unreachable code after "${tok.value}" statement.`,
      suggestion:
        'Remove unreachable statements following an unconditional control-flow jump.',
    });
    i = semiIdx + 1;
  }
  return findings;
}

function findJumpStatementEnd(
  tokens: readonly LexToken[],
  startIdx: number,
): number {
  let depth = 0;
  for (let k = startIdx; k < tokens.length; k += 1) {
    const v = tokens[k]?.value ?? '';
    if (OPEN_GROUPS.has(v)) depth += 1;
    else if (CLOSE_GROUPS.has(v)) {
      if (depth === 0 && v === '}') return -1;
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && v === ';') {
      return k;
    }
  }
  return -1;
}

function isUnreachableFollower(
  next: LexToken | undefined,
  allowed: ReadonlySet<string>,
): next is LexToken {
  if (!next || next.value === '}') return false;
  return !allowed.has(next.value) && !AFTER_JUMP_MODIFIERS.has(next.value);
}
