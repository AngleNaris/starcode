import type { DetectedBraceFunction } from './code-quality-frontend.js';
import type { LexToken } from './code-quality-lexer.js';

const OPEN_GROUPS = new Set(['(', '[', '{']);
const CLOSE_GROUPS = new Set([')', ']', '}']);

export const JS_NEST_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'do',
  'switch',
  'try',
  'catch',
]);
export const RUST_NEST_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'loop',
  'match',
]);

const NON_METHOD_KEYWORDS = new Set([
  'function',
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'new',
  'typeof',
  'import',
  'export',
]);
const METHOD_MODIFIERS = new Set([
  'async',
  'static',
  'public',
  'private',
  'protected',
  'readonly',
  'override',
  'get',
  'set',
]);
const METHOD_PREV_TOKENS = new Set(['{', '}', ';', ',']);
const TYPE_CONTINUATION_PREV = new Set([':', '|', '&']);
const RETURN_TYPE_TERMINATORS = new Set(['{', '=>', ';']);
const TEST_DSL_CALLEES = new Set([
  'describe',
  'suite',
  'context',
  'it',
  'test',
  'beforeAll',
  'afterAll',
  'beforeEach',
  'afterEach',
]);

export function buildMatchingBraceMap(
  tokens: readonly LexToken[],
): Map<number, number> {
  const stack: number[] = [];
  const pairs = new Map<number, number>();
  for (let i = 0; i < tokens.length; i += 1) {
    const val = tokens[i]?.value ?? '';
    if (OPEN_GROUPS.has(val)) stack.push(i);
    else if (CLOSE_GROUPS.has(val)) {
      const open = stack.pop();
      if (open !== undefined) pairs.set(open, i);
    }
  }
  return pairs;
}

export function detectBraceFunctions(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  flavor: 'js' | 'rust',
  isTestFile = false,
): DetectedBraceFunction[] {
  const out: DetectedBraceFunction[] = [];
  const seenBodies = new Set<number>();
  for (let i = 0; i < tokens.length; i += 1) {
    if (!tokens[i]) continue;
    const candidate =
      flavor === 'rust'
        ? tryMatchRustFn(tokens, bracePairs, i)
        : tryMatchJsFunction(tokens, bracePairs, i);
    if (!candidate || seenBodies.has(candidate.bodyStartIdx)) continue;
    if (isTestFile && isTestRunnerCallback(tokens, bracePairs, candidate)) {
      continue;
    }
    seenBodies.add(candidate.bodyStartIdx);
    out.push(candidate);
  }
  return out;
}

function isTestRunnerCallback(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  candidate: DetectedBraceFunction,
): boolean {
  if (candidate.name !== '<arrow>' && candidate.name !== '<anonymous>') {
    return false;
  }
  const callOpen = findDirectEnclosingCallParen(tokens, bracePairs, candidate);
  if (callOpen === null) return false;
  const callee = resolveCalleeRootBeforeParen(tokens, callOpen);
  return callee !== null && TEST_DSL_CALLEES.has(callee);
}

function findDirectEnclosingCallParen(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  candidate: DetectedBraceFunction,
): number | null {
  let bestOpen: number | null = null;
  for (const [open, close] of bracePairs) {
    if (open >= candidate.bodyStartIdx || close <= candidate.bodyEndIdx) {
      continue;
    }
    const val = tokens[open]?.value;
    if (val === '(' && (bestOpen === null || open > bestOpen)) {
      bestOpen = open;
    }
  }
  if (bestOpen === null) return null;
  for (let i = bestOpen + 1; i < candidate.bodyStartIdx; i += 1) {
    if (
      tokens[i]?.value === '{' &&
      (bracePairs.get(i) ?? 0) > candidate.bodyEndIdx
    ) {
      return null;
    }
  }
  return bestOpen;
}

function resolveCalleeRootBeforeParen(
  tokens: readonly LexToken[],
  openParen: number,
): string | null {
  let idx = openParen - 1;
  if (tokens[idx]?.value === ')') {
    while (idx >= 0 && tokens[idx]?.value !== '(') idx -= 1;
    idx -= 1;
  }
  while (idx >= 2 && tokens[idx - 1]?.value === '.') {
    idx -= 2;
  }
  const tok = tokens[idx];
  return tok ? tok.value : null;
}

function tryMatchRustFn(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  idx: number,
): DetectedBraceFunction | null {
  if (tokens[idx]?.value !== 'fn') return null;
  const nameTok = tokens[idx + 1];
  if (!nameTok || nameTok.kind !== 'ident') return null;
  let cursor = idx + 2;
  if (tokens[cursor]?.value === '<') cursor = skipAngleGenerics(tokens, cursor);
  if (tokens[cursor]?.value !== '(') return null;
  const closeParen = bracePairs.get(cursor);
  if (closeParen === undefined) return null;
  let bodyIdx = closeParen + 1;
  while (bodyIdx < tokens.length && tokens[bodyIdx]?.value !== '{') {
    if (tokens[bodyIdx]?.value === ';') return null;
    bodyIdx += 1;
  }
  const bodyEnd = bracePairs.get(bodyIdx);
  if (bodyEnd === undefined) return null;
  return {
    name: nameTok.value,
    startLine: tokens[idx]?.line ?? nameTok.line,
    endLine: tokens[bodyEnd]?.line ?? nameTok.line,
    paramCount: countBraceParams(tokens, cursor, closeParen, 'rust'),
    bodyStartIdx: bodyIdx,
    bodyEndIdx: bodyEnd,
  };
}

function tryMatchJsFunction(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  idx: number,
): DetectedBraceFunction | null {
  const tok = tokens[idx];
  if (!tok) return null;
  if (tok.value === 'function') {
    return matchJsFunctionKeyword(tokens, bracePairs, idx);
  }
  if (tok.value === '=>') {
    return tryMatchArrowFunction(tokens, bracePairs, idx);
  }
  if (!isCandidateMethodIdentifier(tok, tokens[idx - 1])) return null;
  if (!isLikelyMethodContext(tokens, idx)) return null;
  let cur = idx + 1;
  if (tokens[cur]?.value === '<') cur = skipAngleGenerics(tokens, cur);
  return finishJsSignature({
    tokens,
    bracePairs,
    startIdx: idx,
    parenIdx: cur,
    name: tok.value,
  });
}

function matchJsFunctionKeyword(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  idx: number,
): DetectedBraceFunction | null {
  let cur = tokens[idx + 1]?.value === '*' ? idx + 2 : idx + 1;
  let name = '<anonymous>';
  if (tokens[cur]?.kind === 'ident') {
    name = tokens[cur]?.value ?? name;
    cur += 1;
  } else {
    name = inferAssignedName(tokens, idx) ?? name;
  }
  if (tokens[cur]?.value === '<') cur = skipAngleGenerics(tokens, cur);
  return finishJsSignature({
    tokens,
    bracePairs,
    startIdx: idx,
    parenIdx: cur,
    name,
  });
}

function isCandidateMethodIdentifier(
  tok: LexToken,
  prev: LexToken | undefined,
): boolean {
  const prevVal = prev?.value ?? '';
  if (prevVal === '.' || prevVal === 'new' || prevVal === 'function') {
    return false;
  }
  if (NON_METHOD_KEYWORDS.has(tok.value) || JS_NEST_KEYWORDS.has(tok.value)) {
    return false;
  }
  return tok.kind === 'ident' || tok.kind === 'keyword';
}

function isLikelyMethodContext(
  tokens: readonly LexToken[],
  idx: number,
): boolean {
  let k = idx - 1;
  while (k >= 0 && METHOD_MODIFIERS.has(tokens[k]?.value ?? '')) {
    k -= 1;
  }
  return METHOD_PREV_TOKENS.has(tokens[k]?.value ?? '');
}

function finishJsSignature(input: {
  tokens: readonly LexToken[];
  bracePairs: ReadonlyMap<number, number>;
  startIdx: number;
  parenIdx: number;
  name: string;
}): DetectedBraceFunction | null {
  const { tokens, bracePairs, startIdx, parenIdx, name } = input;
  if (tokens[parenIdx]?.value !== '(') return null;
  const closeParen = bracePairs.get(parenIdx);
  if (closeParen === undefined) return null;
  let bodyIdx = closeParen + 1;
  if (tokens[bodyIdx]?.value === ':') {
    bodyIdx = skipJsReturnType(tokens, bracePairs, bodyIdx + 1);
  }
  if (tokens[bodyIdx]?.value !== '{') return null;
  const bodyEnd = bracePairs.get(bodyIdx);
  if (bodyEnd === undefined) return null;
  return {
    name,
    startLine: tokens[startIdx]?.line ?? 1,
    endLine: tokens[bodyEnd]?.line ?? 1,
    paramCount: countBraceParams(tokens, parenIdx, closeParen, 'js'),
    bodyStartIdx: bodyIdx,
    bodyEndIdx: bodyEnd,
  };
}

function tryMatchArrowFunction(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  arrowIdx: number,
): DetectedBraceFunction | null {
  const bodyIdx = arrowIdx + 1;
  if (tokens[bodyIdx]?.value !== '{') return null;
  const bodyEnd = bracePairs.get(bodyIdx);
  if (bodyEnd === undefined) return null;
  let sigStart = arrowIdx - 1;
  let paramCount = 0;
  if (tokens[sigStart]?.kind === 'ident') {
    paramCount = 1;
  } else {
    const parenOpen = findArrowOpenParen(tokens, bracePairs, arrowIdx);
    if (parenOpen === null) return null;
    const parenClose = bracePairs.get(parenOpen) ?? parenOpen;
    paramCount = countBraceParams(tokens, parenOpen, parenClose, 'js');
    sigStart = rewindArrowPrefix(tokens, parenOpen);
  }
  return {
    name: inferAssignedName(tokens, sigStart) ?? '<arrow>',
    startLine: tokens[sigStart]?.line ?? tokens[arrowIdx]?.line ?? 1,
    endLine: tokens[bodyEnd]?.line ?? 1,
    paramCount,
    bodyStartIdx: bodyIdx,
    bodyEndIdx: bodyEnd,
  };
}

function rewindArrowPrefix(
  tokens: readonly LexToken[],
  parenOpen: number,
): number {
  let sigStart = parenOpen;
  if (tokens[sigStart - 1]?.value === '>') {
    sigStart = rewindAngleGenerics(tokens, sigStart - 1);
  }
  if (tokens[sigStart - 1]?.value === 'async') sigStart -= 1;
  return sigStart;
}

function findArrowOpenParen(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  arrowIdx: number,
): number | null {
  for (let i = arrowIdx - 1; i >= Math.max(0, arrowIdx - 80); i -= 1) {
    if (tokens[i]?.value !== '(') continue;
    const close = bracePairs.get(i);
    if (close === undefined || close >= arrowIdx) continue;
    if (close === arrowIdx - 1) return i;
    if (
      tokens[close + 1]?.value === ':' &&
      skipJsReturnType(tokens, bracePairs, close + 2) === arrowIdx
    ) {
      return i;
    }
  }
  return null;
}

function inferAssignedName(
  tokens: readonly LexToken[],
  fnStartIdx: number,
): string | null {
  for (let i = fnStartIdx - 1; i >= Math.max(0, fnStartIdx - 12); i -= 1) {
    const val = tokens[i]?.value;
    if (val === '=' || val === ':') {
      const prev = tokens[i - 1];
      if (prev?.kind === 'ident') return prev.value;
    }
    if (val === ';' || val === '{' || val === '}') break;
  }
  return null;
}

function skipAngleGenerics(tokens: readonly LexToken[], start: number): number {
  let depth = 0;
  for (let i = start; i < Math.min(tokens.length, start + 120); i += 1) {
    const v = tokens[i]?.value;
    if (v === '<') depth += 1;
    else if (v === '>') {
      depth -= 1;
      if (depth === 0) return i + 1;
    } else if (v === ';' || v === '{') break;
  }
  return start;
}

function rewindAngleGenerics(
  tokens: readonly LexToken[],
  closeIdx: number,
): number {
  let depth = 0;
  for (let i = closeIdx; i >= Math.max(0, closeIdx - 80); i -= 1) {
    const v = tokens[i]?.value;
    if (v === '>') depth += 1;
    else if (v === '<') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return closeIdx;
}

function skipJsReturnType(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  start: number,
): number {
  let angle = 0;
  const limit = Math.min(tokens.length, start + 120);
  for (let i = start; i < limit; i += 1) {
    const v = tokens[i]?.value ?? '';
    if (v === '(' || v === '[') {
      i = bracePairs.get(i) ?? i;
      continue;
    }
    if (v === '<') {
      angle += 1;
      continue;
    }
    if (v === '>' && angle > 0) {
      angle -= 1;
      continue;
    }
    if (angle === 0 && isReturnTypeEndToken(tokens, i, v)) return i;
    if (v === '{') i = bracePairs.get(i) ?? i;
  }
  return start;
}

function isReturnTypeEndToken(
  tokens: readonly LexToken[],
  idx: number,
  val: string,
): boolean {
  if (!RETURN_TYPE_TERMINATORS.has(val)) return false;
  if (val !== '{') return true;
  return !TYPE_CONTINUATION_PREV.has(tokens[idx - 1]?.value ?? '');
}

function countBraceParams(
  tokens: readonly LexToken[],
  openParen: number,
  closeParen: number,
  flavor: 'js' | 'rust',
): number {
  if (closeParen <= openParen + 1) return 0;
  const segments = splitTopLevelParamSegments(tokens, openParen, closeParen);
  return segments.filter((seg) => !isImplicitReceiverParam(seg, flavor)).length;
}

function splitTopLevelParamSegments(
  tokens: readonly LexToken[],
  openParen: number,
  closeParen: number,
): LexToken[][] {
  let depth = 0;
  let angle = 0;
  const segments: LexToken[][] = [];
  let cur: LexToken[] = [];
  for (let i = openParen + 1; i < closeParen; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (OPEN_GROUPS.has(tok.value)) depth += 1;
    else if (CLOSE_GROUPS.has(tok.value)) depth = Math.max(0, depth - 1);
    else if (tok.value === '<') angle += 1;
    else if (tok.value === '>' && angle > 0) angle -= 1;
    if (depth === 0 && angle === 0 && tok.value === ',') {
      if (cur.length) segments.push(cur);
      cur = [];
      continue;
    }
    cur.push(tok);
  }
  if (cur.length) segments.push(cur);
  return segments;
}

function isImplicitReceiverParam(
  seg: readonly LexToken[],
  flavor: 'js' | 'rust',
): boolean {
  const firstIdent = seg.find(
    (t) => t.kind === 'ident' || t.kind === 'keyword',
  );
  if (!firstIdent) return false;
  if (flavor === 'rust') return seg.some((t) => t.value === 'self');
  return firstIdent.value === 'this';
}
