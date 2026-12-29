export type BraceTokenKind =
  | 'ident'
  | 'keyword'
  | 'punct'
  | 'string'
  | 'number';

export interface LexToken {
  kind: BraceTokenKind;
  value: string;
  line: number;
}

export interface CommentSpan {
  startLine: number;
  endLine: number;
  text: string;
}

export interface BraceLexResult {
  tokens: LexToken[];
  comments: CommentSpan[];
}

const JS_KEYWORDS = new Set([
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'default',
  'do',
  'else',
  'export',
  'extends',
  'finally',
  'for',
  'from',
  'function',
  'if',
  'import',
  'in',
  'interface',
  'let',
  'new',
  'of',
  'return',
  'static',
  'switch',
  'throw',
  'try',
  'type',
  'typeof',
  'var',
  'void',
  'while',
  'yield',
]);

const RUST_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'const',
  'continue',
  'crate',
  'else',
  'enum',
  'extern',
  'fn',
  'for',
  'if',
  'impl',
  'in',
  'let',
  'loop',
  'match',
  'mod',
  'move',
  'mut',
  'pub',
  'ref',
  'return',
  'self',
  'Self',
  'static',
  'struct',
  'super',
  'trait',
  'type',
  'unsafe',
  'use',
  'where',
  'while',
]);

const REGEX_PREV_KEYWORDS = new Set([
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

const REGEX_PREV_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '==',
  '===',
  '!=',
  '!==',
  '!',
  '&&',
  '||',
  '??',
  '?',
  '+',
  '-',
  '*',
  '%',
  '=>',
]);

interface CursorState {
  src: string;
  pos: number;
  line: number;
  flavor: 'js' | 'rust';
  tokens: LexToken[];
  comments: CommentSpan[];
}

export function tokenizeBraceLanguage(
  source: string,
  flavor: 'js' | 'rust',
  startLine = 1,
): BraceLexResult {
  const state: CursorState = {
    src: source,
    pos: 0,
    line: startLine,
    flavor,
    tokens: [],
    comments: [],
  };
  lexRange(state, null);
  return { tokens: state.tokens, comments: state.comments };
}

const HORIZONTAL_WHITESPACE = new Set(['\r', ' ', '\t', '\f']);

function lexRange(
  state: CursorState,
  stopAtBraceDepthZero: boolean | null,
): void {
  let braceDepth = 1;
  while (state.pos < state.src.length) {
    const ch = state.src[state.pos] ?? '';
    if (consumeWhitespaceOrComment(state, ch)) continue;
    if (tryLexSpecialLiteral(state, ch)) continue;
    if (stopAtBraceDepthZero) {
      braceDepth = updateTemplateBraceDepth(braceDepth, ch);
      if (braceDepth === 0) {
        state.pos += 1;
        return;
      }
    }
    lexAtomToken(state, ch);
  }
}

function consumeWhitespaceOrComment(state: CursorState, ch: string): boolean {
  if (ch === '\n') {
    state.line += 1;
    state.pos += 1;
    return true;
  }
  if (HORIZONTAL_WHITESPACE.has(ch)) {
    state.pos += 1;
    return true;
  }
  return tryLexComment(state);
}

function tryLexSpecialLiteral(state: CursorState, ch: string): boolean {
  if (state.flavor === 'rust' && tryLexRustRawStringOrLifetime(state)) {
    return true;
  }
  if (ch === '"' || ch === "'") {
    lexQuotedString(state, ch);
    return true;
  }
  if (state.flavor === 'js' && ch === '`') {
    lexTemplateLiteral(state);
    return true;
  }
  return (
    state.flavor === 'js' &&
    ch === '/' &&
    canStartRegex(state.tokens) &&
    tryLexJsRegex(state)
  );
}

function updateTemplateBraceDepth(depth: number, ch: string): number {
  if (ch === '{') return depth + 1;
  if (ch === '}') return depth - 1;
  return depth;
}

function lexAtomToken(state: CursorState, ch: string): void {
  if (isIdentStart(ch)) {
    lexIdentifier(state);
    return;
  }
  if (ch >= '0' && ch <= '9') {
    lexNumber(state);
    return;
  }
  lexPunctuation(state);
}

function tryLexComment(state: CursorState): boolean {
  const { src, pos } = state;
  const next = src[pos + 1];
  if (src[pos] === '/' && next === '/') {
    const startLine = state.line;
    let end = pos + 2;
    while (end < src.length && src[end] !== '\n') end += 1;
    state.comments.push({
      startLine,
      endLine: state.line,
      text: src.slice(pos + 2, end).trim(),
    });
    state.pos = end;
    return true;
  }
  if (src[pos] === '/' && next === '*') {
    const startLine = state.line;
    const startText = pos + 2;
    state.pos += 2;
    let depth = 1;
    while (state.pos < src.length && depth > 0) {
      if (src[state.pos] === '\n') state.line += 1;
      if (
        state.flavor === 'rust' &&
        src[state.pos] === '/' &&
        src[state.pos + 1] === '*'
      ) {
        depth += 1;
        state.pos += 2;
        continue;
      }
      if (src[state.pos] === '*' && src[state.pos + 1] === '/') {
        depth -= 1;
        state.pos += 2;
        continue;
      }
      state.pos += 1;
    }
    state.comments.push({
      startLine,
      endLine: state.line,
      text: src.slice(startText, Math.max(startText, state.pos - 2)).trim(),
    });
    return true;
  }
  return false;
}

function tryLexRustRawStringOrLifetime(state: CursorState): boolean {
  return tryLexRustRawString(state) || tryLexRustLifetime(state);
}

function tryLexRustRawString(state: CursorState): boolean {
  const { src, pos } = state;
  const isByteRaw = src[pos] === 'b' && src[pos + 1] === 'r';
  if (src[pos] !== 'r' && !isByteRaw) return false;
  let cursor = isByteRaw ? pos + 2 : pos + 1;
  let hashes = 0;
  while (src[cursor] === '#') {
    hashes += 1;
    cursor += 1;
  }
  if (src[cursor] !== '"') return false;
  const tokenLine = state.line;
  cursor += 1;
  const closing = `"${'#'.repeat(hashes)}`;
  while (cursor < src.length && !src.startsWith(closing, cursor)) {
    if (src[cursor] === '\n') state.line += 1;
    cursor += 1;
  }
  state.pos = Math.min(src.length, cursor + closing.length);
  state.tokens.push({ kind: 'string', value: '""', line: tokenLine });
  return true;
}

function tryLexRustLifetime(state: CursorState): boolean {
  const { src, pos } = state;
  if (src[pos] !== "'" || !isIdentStart(src[pos + 1] ?? '')) return false;
  let end = pos + 2;
  while (end < src.length && isIdentContinue(src[end] ?? '')) end += 1;
  if (src[end] === "'") return false;
  state.pos = end;
  return true;
}

function lexQuotedString(state: CursorState, quote: string): void {
  const tokenLine = state.line;
  state.pos += 1;
  while (state.pos < state.src.length) {
    const ch = state.src[state.pos] ?? '';
    if (ch === '\\') {
      if (state.src[state.pos + 1] === '\n') state.line += 1;
      state.pos += 2;
      continue;
    }
    if (ch === '\n') {
      state.line += 1;
      state.pos += 1;
      if (state.flavor === 'js') break;
      continue;
    }
    state.pos += 1;
    if (ch === quote) break;
  }
  state.tokens.push({ kind: 'string', value: '""', line: tokenLine });
}

function lexTemplateLiteral(state: CursorState): void {
  const tokenLine = state.line;
  state.tokens.push({ kind: 'string', value: '``', line: tokenLine });
  state.pos += 1;
  while (state.pos < state.src.length) {
    const ch = state.src[state.pos] ?? '';
    if (ch === '\\') {
      if (state.src[state.pos + 1] === '\n') state.line += 1;
      state.pos += 2;
      continue;
    }
    if (ch === '\n') {
      state.line += 1;
      state.pos += 1;
      continue;
    }
    if (ch === '$' && state.src[state.pos + 1] === '{') {
      state.pos += 2;
      lexRange(state, true);
      continue;
    }
    state.pos += 1;
    if (ch === '`') break;
  }
}

function canStartRegex(tokens: readonly LexToken[]): boolean {
  const prev = tokens.at(-1);
  if (!prev) return true;
  if (prev.kind === 'keyword') return REGEX_PREV_KEYWORDS.has(prev.value);
  if (prev.kind === 'punct') return REGEX_PREV_PUNCT.has(prev.value);
  return false;
}

function tryLexJsRegex(state: CursorState): boolean {
  const { src, pos } = state;
  let cursor = pos + 1;
  let inClass = false;
  while (cursor < src.length) {
    const ch = src[cursor] ?? '';
    if (ch === '\n' || ch === '\r') return false;
    if (ch === '\\') {
      cursor += 2;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      cursor += 1;
      while (cursor < src.length && /[a-z]/i.test(src[cursor] ?? '')) {
        cursor += 1;
      }
      state.tokens.push({ kind: 'string', value: '//', line: state.line });
      state.pos = cursor;
      return true;
    }
    cursor += 1;
  }
  return false;
}

function lexIdentifier(state: CursorState): void {
  const start = state.pos;
  state.pos += 1;
  while (
    state.pos < state.src.length &&
    isIdentContinue(state.src[state.pos] ?? '')
  ) {
    state.pos += 1;
  }
  const value = state.src.slice(start, state.pos);
  const keywords = state.flavor === 'rust' ? RUST_KEYWORDS : JS_KEYWORDS;
  state.tokens.push({
    kind: keywords.has(value) ? 'keyword' : 'ident',
    value,
    line: state.line,
  });
}

function lexNumber(state: CursorState): void {
  const line = state.line;
  state.pos += 1;
  while (
    state.pos < state.src.length &&
    /[0-9a-fA-FxXoObB_.]/.test(state.src[state.pos] ?? '')
  ) {
    state.pos += 1;
  }
  state.tokens.push({ kind: 'number', value: '0', line });
}

const MULTI_CHAR_OPS = [
  '===',
  '!==',
  '...',
  '=>',
  '&&',
  '||',
  '??',
  '==',
  '!=',
  '<=',
  '>=',
  '->',
  '::',
  '?.',
];

function lexPunctuation(state: CursorState): void {
  for (const op of MULTI_CHAR_OPS) {
    if (state.src.startsWith(op, state.pos)) {
      state.tokens.push({ kind: 'punct', value: op, line: state.line });
      state.pos += op.length;
      return;
    }
  }
  const value = state.src[state.pos] ?? '';
  state.tokens.push({ kind: 'punct', value, line: state.line });
  state.pos += 1;
}

export interface VueScriptBlock {
  content: string;
  startLine: number;
  isSetup: boolean;
}

export interface VueExtractedSfc {
  scripts: VueScriptBlock[];
  templateIdentifiers: Set<string>;
}

export function extractVueSections(source: string): VueExtractedSfc {
  const scripts: VueScriptBlock[] = [];
  const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const match of source.matchAll(scriptRegex)) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const matchIndex = match.index ?? 0;
    const tagHeaderLen = match[0].indexOf('>') + 1;
    const prefix = source.slice(0, matchIndex + tagHeaderLen);
    const startLine = prefix.split('\n').length;
    scripts.push({
      content: body,
      startLine,
      isSetup: /\bsetup\b/i.test(attrs),
    });
  }
  const templateIdentifiers = new Set<string>();
  const tplRegex = /<template\b[^>]*>([\s\S]*?)<\/template>/gi;
  for (const match of source.matchAll(tplRegex)) {
    const cleaned = (match[1] ?? '').replace(/<!--[\s\S]*?-->/g, ' ');
    for (const idMatch of cleaned.matchAll(/[A-Za-z_$][A-Za-z0-9_$-]*/g)) {
      const raw = idMatch[0];
      templateIdentifiers.add(raw);
      if (raw.includes('-')) {
        const camel = raw.replace(/-([a-zA-Z0-9])/g, (_, c: string) =>
          c.toUpperCase(),
        );
        templateIdentifiers.add(camel);
        templateIdentifiers.add(
          camel.slice(0, 1).toUpperCase() + camel.slice(1),
        );
      }
    }
  }
  return { scripts, templateIdentifiers };
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  );
}

function isIdentContinue(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}
