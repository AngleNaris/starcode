import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SKIP_COPY_DIRS = new Set(['.git', 'node_modules', '.starcode']);

/**
 * Normalizes a relative path and rejects absolute paths, traversal, empty
 * values, or NUL bytes.
 */
export function normalizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error('IMMUTABLE_ARG_PATH_INVALID: empty path');
  }
  if (rawPath.includes('\0') || path.isAbsolute(rawPath)) {
    throw new Error(
      `IMMUTABLE_ARG_PATH_INVALID: absolute or NUL path: ${rawPath}`,
    );
  }
  const normalized = path.posix.normalize(rawPath.replaceAll('\\', '/'));
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new Error(`IMMUTABLE_ARG_PATH_INVALID: escaping path: ${rawPath}`);
  }
  return normalized;
}

function isPathStrictlyInsideRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Validates immutableArgPaths against the frozen seed and command argv:
 * every declared path must be safe, case-insensitively unique, contain no
 * symlink or directory-junction segments, resolve strictly inside
 * frozenSeedDir via realpath, and appear exactly once in commandArgv.
 */
export async function validateImmutableArgPaths({
  frozenSeedDir,
  immutableArgPaths,
  commandArgv,
}) {
  if (!Array.isArray(immutableArgPaths) || immutableArgPaths.length === 0) {
    throw new Error('IMMUTABLE_ARG_PATH_REQUIRED: provide at least one path');
  }
  if (!Array.isArray(commandArgv) || commandArgv.length === 0) {
    throw new Error('IMMUTABLE_COMMAND_REQUIRED: commandArgv must be non-empty');
  }

  const frozenRootReal = await realpath(frozenSeedDir);
  const normalizedArgs = commandArgv.map((arg) =>
    typeof arg === 'string' ? arg.replaceAll('\\', '/') : '',
  );
  const seenFolded = new Set();
  const normalizedPaths = [];

  for (const raw of immutableArgPaths) {
    const rel = normalizeSafeRelativePath(raw);
    const dedupKey = rel.toLowerCase();
    if (seenFolded.has(dedupKey)) {
      throw new Error(`IMMUTABLE_ARG_PATH_DUPLICATE: ${rel}`);
    }
    seenFolded.add(dedupKey);

    const segments = rel.split('/');
    let cursor = frozenSeedDir;
    for (let index = 0; index < segments.length; index += 1) {
      cursor = path.join(cursor, segments[index]);
      const segmentStat = await lstat(cursor).catch(() => null);
      const isLeaf = index === segments.length - 1;
      if (segmentStat === null || segmentStat.isSymbolicLink()) {
        throw new Error(`IMMUTABLE_SEED_FILE_INVALID: ${rel}`);
      }
      if (isLeaf ? !segmentStat.isFile() : !segmentStat.isDirectory()) {
        throw new Error(`IMMUTABLE_SEED_FILE_INVALID: ${rel}`);
      }
    }

    const leafReal = await realpath(cursor).catch(() => null);
    if (
      leafReal === null ||
      !isPathStrictlyInsideRoot(frozenRootReal, leafReal)
    ) {
      throw new Error(`IMMUTABLE_SEED_FILE_INVALID: ${rel}`);
    }

    const argMatches = normalizedArgs.filter(
      (arg) => arg === rel || arg === `./${rel}`,
    );
    if (argMatches.length !== 1) {
      throw new Error(
        `IMMUTABLE_ARG_NOT_BOUND: expected "${rel}" exactly once in commandArgv (found ${argMatches.length})`,
      );
    }
    normalizedPaths.push(rel);
  }

  return normalizedPaths;
}

async function defaultCleanupSnapshot(snapshotDir, readonlyFiles) {
  for (const dstAbs of readonlyFiles) {
    try {
      await chmod(dstAbs, 0o644);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  await rm(snapshotDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
}

/**
 * Copies workspace implementation into an isolated temp snapshot, overlays the
 * frozen immutable test files read-only, runs commandArgv without a shell, and
 * propagates any snapshot cleanup error instead of swallowing it.
 */
export async function verifyWithImmutableTests({
  workspaceDir,
  frozenSeedDir,
  immutableArgPaths,
  commandArgv,
  timeoutMs = 30_000,
  cleanupSnapshot = defaultCleanupSnapshot,
}) {
  const normalizedPaths = await validateImmutableArgPaths({
    frozenSeedDir,
    immutableArgPaths,
    commandArgv,
  });

  const snapshotDir = await mkdtemp(
    path.join(tmpdir(), 'starcode-immutable-guard-'),
  );
  const readonlyFiles = [];
  const immutableDigests = {};
  let primaryResult;
  let primaryError;
  let hasPrimaryError = false;

  try {
    await copyWorkspaceTree(workspaceDir, snapshotDir);

    for (const rel of normalizedPaths) {
      const seedAbs = path.join(frozenSeedDir, ...rel.split('/'));
      const dstAbs = path.join(snapshotDir, ...rel.split('/'));
      await mkdir(path.dirname(dstAbs), { recursive: true });
      await rm(dstAbs, { force: true });
      const bytes = await readFile(seedAbs);
      immutableDigests[rel] = createHash('sha256').update(bytes).digest('hex');
      await copyFile(seedAbs, dstAbs);
      await chmod(dstAbs, 0o444);
      readonlyFiles.push(dstAbs);
    }

    const [executable, ...args] = commandArgv;
    const run = spawnSync(executable, args, {
      cwd: snapshotDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      windowsHide: true,
    });

    const tamperedAfterRun = [];
    for (const rel of normalizedPaths) {
      const dstAbs = path.join(snapshotDir, ...rel.split('/'));
      const afterBytes = await readFile(dstAbs).catch(() => null);
      const afterDigest =
        afterBytes === null
          ? null
          : createHash('sha256').update(afterBytes).digest('hex');
      if (afterDigest !== immutableDigests[rel]) {
        tamperedAfterRun.push(rel);
      }
    }

    const timedOut = Boolean(run.error && run.error.code === 'ETIMEDOUT');
    const exitCode = typeof run.status === 'number' ? run.status : 1;
    const ok =
      !run.error &&
      !timedOut &&
      exitCode === 0 &&
      tamperedAfterRun.length === 0;

    primaryResult = {
      ok,
      exitCode,
      timedOut,
      immutableDigests,
      tamperedAfterRun,
      stdout: run.stdout ?? '',
      stderr: run.stderr ?? '',
      snapshotDir,
    };
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  }

  let cleanupError = null;
  try {
    await cleanupSnapshot(snapshotDir, readonlyFiles);
  } catch (error) {
    cleanupError = error;
  }

  if (hasPrimaryError) {
    if (cleanupError !== null && primaryError instanceof Error) {
      primaryError.cause = primaryError.cause ?? cleanupError;
    }
    throw primaryError;
  }
  if (cleanupError !== null) {
    throw new Error(
      `IMMUTABLE_SNAPSHOT_CLEANUP_FAILED: ${
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
      }`,
      { cause: cleanupError },
    );
  }
  return primaryResult;
}

async function copyWorkspaceTree(srcDir, dstDir) {
  const entries = await readdir(srcDir);
  for (const name of entries) {
    if (SKIP_COPY_DIRS.has(name)) continue;
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    const stat = await lstat(srcPath);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      await mkdir(dstPath, { recursive: true });
      await copyWorkspaceTree(srcPath, dstPath);
    } else if (stat.isFile()) {
      await copyFile(srcPath, dstPath);
    }
  }
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'instanceof',
  'new',
  'await',
  'yield',
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '=>',
  '==',
  '!=',
  '===',
  '!==',
  '&&',
  '||',
  '??',
]);

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.kind === 'ident') {
    return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
  }
  if (prevToken.kind === 'punct') {
    return REGEX_PRECEDING_PUNCTS.has(prevToken.value);
  }
  return false;
}

function isIdentStart(ch) {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

/**
 * Lexical tokenizer for JS/TS test files that separates real executable code
 * tokens from comments, string literals, template text, and regex literals.
 * Template `${...}` expressions are tokenized back as real code tokens so calls
 * inside interpolations are still inspected while plain template text is ignored.
 */
export function tokenizeTestSource(source) {
  const tokens = [];
  const templateBraceDepths = [];
  let braceDepth = 0;
  let i = 0;

  function scanTemplateChunk(startIndex) {
    let cursor = startIndex;
    let text = '';
    while (cursor < source.length) {
      const ch = source[cursor];
      if (ch === '\\') {
        text += source[cursor + 1] ?? '';
        cursor += 2;
        continue;
      }
      if (ch === '`') {
        return { end: cursor + 1, interpolated: false, text };
      }
      if (ch === '$' && source[cursor + 1] === '{') {
        return { end: cursor + 2, interpolated: true, text };
      }
      text += ch;
      cursor += 1;
    }
    return { end: cursor, interpolated: false, text };
  }

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }

    // Line comments
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }

    // Block comments
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      let cursor = i + 1;
      let inClass = false;
      let closed = false;
      while (cursor < source.length && source[cursor] !== '\n') {
        const c = source[cursor];
        if (c === '\\') {
          cursor += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          cursor += 1;
          while (cursor < source.length && isIdentStart(source[cursor])) {
            cursor += 1;
          }
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (closed) {
        tokens.push({ kind: 'regex', value: source.slice(i, cursor) });
        i = cursor;
        continue;
      }
    }

    // Single or double quoted string literals
    if (ch === "'" || ch === '"') {
      let cursor = i + 1;
      let text = '';
      while (cursor < source.length) {
        const c = source[cursor];
        if (c === '\\') {
          text += source[cursor + 1] ?? '';
          cursor += 2;
          continue;
        }
        if (c === ch) {
          cursor += 1;
          break;
        }
        text += c;
        cursor += 1;
      }
      tokens.push({ kind: 'string', value: text });
      i = cursor;
      continue;
    }

    // Template literals (plain or interpolated)
    if (ch === '`') {
      const chunk = scanTemplateChunk(i + 1);
      if (chunk.interpolated) {
        tokens.push({ kind: 'template', value: chunk.text });
        tokens.push({ kind: 'punct', value: '${' });
        braceDepth += 1;
        templateBraceDepths.push(braceDepth);
      } else {
        tokens.push({ kind: 'string', value: chunk.text });
      }
      i = chunk.end;
      continue;
    }

    // Closing brace of a template `${...}` interpolation resumes template scanning
    if (
      ch === '}' &&
      templateBraceDepths.length > 0 &&
      templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
    ) {
      templateBraceDepths.pop();
      braceDepth -= 1;
      tokens.push({ kind: 'punct', value: '}' });
      const chunk = scanTemplateChunk(i + 1);
      if (chunk.interpolated) {
        tokens.push({ kind: 'template', value: chunk.text });
        tokens.push({ kind: 'punct', value: '${' });
        braceDepth += 1;
        templateBraceDepths.push(braceDepth);
      } else {
        tokens.push({ kind: 'template', value: chunk.text });
      }
      i = chunk.end;
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      let cursor = i + 1;
      while (
        cursor < source.length &&
        (isIdentPart(source[cursor]) || source[cursor] === '.')
      ) {
        cursor += 1;
      }
      tokens.push({ kind: 'number', value: source.slice(i, cursor) });
      i = cursor;
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      let cursor = i + 1;
      while (cursor < source.length && isIdentPart(source[cursor])) {
        cursor += 1;
      }
      tokens.push({ kind: 'ident', value: source.slice(i, cursor) });
      i = cursor;
      continue;
    }

    // Multi-char punctuators
    const three = source.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '...') {
      tokens.push({ kind: 'punct', value: three });
      i += 3;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (
      two === '=>' ||
      two === '==' ||
      two === '!=' ||
      two === '&&' ||
      two === '||' ||
      two === '??' ||
      two === '<=' ||
      two === '>=' ||
      two === '?.'
    ) {
      tokens.push({ kind: 'punct', value: two });
      i += 2;
      continue;
    }

    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);

    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }

  return tokens;
}

const MATCH_CLOSE = { '(': ')', '{': '}', '[': ']' };

function findMatchingClose(tokens, openIndex) {
  const open = tokens[openIndex]?.value;
  const expectedClose = MATCH_CLOSE[open];
  if (!expectedClose) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind !== 'punct') continue;
    if (t.value === open) depth += 1;
    else if (t.value === expectedClose) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelArgs(tokens, openParenIndex, closeParenIndex) {
  const args = [];
  let start = openParenIndex + 1;
  let depth = 0;
  for (let i = openParenIndex + 1; i < closeParenIndex; i += 1) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${') {
        depth += 1;
      } else if (t.value === ')' || t.value === ']' || t.value === '}') {
        depth = Math.max(0, depth - 1);
      } else if (t.value === ',' && depth === 0) {
        args.push({ start, end: i });
        start = i + 1;
      }
    }
  }
  if (start < closeParenIndex) {
    args.push({ start, end: closeParenIndex });
  }
  return args;
}

function isConstantLiteralRange(tokens, start, end) {
  if (end - start === 1) {
    const t = tokens[start];
    if (!t) return false;
    if (t.kind === 'number' || t.kind === 'string') return true;
    if (
      t.kind === 'ident' &&
      (t.value === 'true' ||
        t.value === 'false' ||
        t.value === 'null' ||
        t.value === 'undefined')
    ) {
      return true;
    }
  }
  if (
    end - start === 2 &&
    tokens[start]?.kind === 'punct' &&
    (tokens[start].value === '-' || tokens[start].value === '+') &&
    tokens[start + 1]?.kind === 'number'
  ) {
    return true;
  }
  return false;
}

const SUITE_ROOTS = new Set(['describe', 'xdescribe', 'fdescribe', 'suite']);
const TEST_ROOTS = new Set(['it', 'test', 'xit', 'xtest', 'fit', 'ftest']);
const TAUTOLOGY_EXPECT_BINARY = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toMatchObject',
]);
const TAUTOLOGY_EXPECT_UNARY = new Set(['toBeTruthy', 'toBeDefined']);
const TAUTOLOGY_ASSERT_BINARY = new Set([
  'strictEqual',
  'equal',
  'deepStrictEqual',
  'deepEqual',
]);

function readCalleeChain(tokens, startIndex) {
  const first = tokens[startIndex];
  if (!first || first.kind !== 'ident') return null;
  // Do not treat property accesses like `obj.it(...)` or `foo.expect(...)` as root calls.
  const prev = tokens[startIndex - 1];
  if (prev?.kind === 'punct' && (prev.value === '.' || prev.value === '?.')) {
    return null;
  }
  const parts = [first.value];
  let cursor = startIndex + 1;
  while (
    cursor + 1 < tokens.length &&
    tokens[cursor]?.kind === 'punct' &&
    tokens[cursor].value === '.' &&
    tokens[cursor + 1]?.kind === 'ident'
  ) {
    parts.push(tokens[cursor + 1].value);
    cursor += 2;
  }
  return { parts, nextIndex: cursor };
}

function classifySuiteOrTestChain(parts) {
  const root = parts[0];
  const modifiers = parts.slice(1);
  if (SUITE_ROOTS.has(root)) {
    const isSkip =
      root === 'xdescribe' ||
      modifiers.includes('skip') ||
      modifiers.includes('todo');
    const isOnly = root === 'fdescribe' || modifiers.includes('only');
    const isParameterized =
      modifiers.includes('each') || modifiers.includes('for');
    return { kind: 'suite', isSkip, isOnly, isParameterized };
  }
  if (TEST_ROOTS.has(root)) {
    const isSkip =
      root === 'xit' ||
      root === 'xtest' ||
      modifiers.includes('skip') ||
      modifiers.includes('todo');
    const isOnly =
      root === 'fit' || root === 'ftest' || modifiers.includes('only');
    const isParameterized =
      modifiers.includes('each') || modifiers.includes('for');
    return { kind: 'test', isSkip, isOnly, isParameterized };
  }
  return null;
}

function extractTitleFromArg(tokens, argRange, fallbackLabel) {
  if (!argRange) return fallbackLabel;
  const first = tokens[argRange.start];
  if (first && first.kind === 'string') return first.value;
  return fallbackLabel;
}

function findCallbackBodyRange(tokens, args) {
  for (let idx = args.length - 1; idx >= 0; idx -= 1) {
    const arg = args[idx];
    if (!arg) continue;
    // Prefer a top-level arrow function `=>` (ignoring balanced blocks inside TS return types).
    let depth = 0;
    for (let k = arg.start; k < arg.end; k += 1) {
      const t = tokens[k];
      if (
        t.kind === 'punct' &&
        (t.value === '(' || t.value === '[' || t.value === '{' || t.value === '${')
      ) {
        depth += 1;
      } else if (
        t.kind === 'punct' &&
        (t.value === ')' || t.value === ']' || t.value === '}')
      ) {
        depth = Math.max(0, depth - 1);
      } else if (t.kind === 'punct' && t.value === '=>' && depth === 0) {
        const nextTok = tokens[k + 1];
        if (nextTok?.kind === 'punct' && nextTok.value === '{') {
          const close = findMatchingClose(tokens, k + 1);
          if (close !== -1 && close < arg.end) {
            return { start: k + 2, end: close };
          }
        }
        return { start: k + 1, end: arg.end };
      }
    }
    // Otherwise look for a `function (...) { ... }` block body.
    depth = 0;
    for (let k = arg.start; k < arg.end; k += 1) {
      const t = tokens[k];
      if (t.kind === 'punct' && (t.value === '(' || t.value === '[')) {
        depth += 1;
      } else if (t.kind === 'punct' && (t.value === ')' || t.value === ']')) {
        depth = Math.max(0, depth - 1);
      } else if (t.kind === 'punct' && t.value === '{' && depth === 0) {
        const close = findMatchingClose(tokens, k);
        if (close !== -1 && close < arg.end) {
          return { start: k + 1, end: close };
        }
      }
    }
  }
  return null;
}

function analyzeExpectCall(tokens, openParen, closeParen) {
  const args = splitTopLevelArgs(tokens, openParen, closeParen);
  let tautology = false;
  let cursor = closeParen + 1;
  // Walk chained `.not`, `.resolves`, `.rejects`, etc. before matcher
  while (
    cursor + 1 < tokens.length &&
    tokens[cursor]?.kind === 'punct' &&
    tokens[cursor].value === '.' &&
    tokens[cursor + 1]?.kind === 'ident'
  ) {
    const prop = tokens[cursor + 1].value;
    cursor += 2;
    if (tokens[cursor]?.kind === 'punct' && tokens[cursor].value === '(') {
      const matcherClose = findMatchingClose(tokens, cursor);
      if (matcherClose !== -1) {
        const matcherArgs = splitTopLevelArgs(tokens, cursor, matcherClose);
        const subjectIsConst =
          args.length === 1 &&
          isConstantLiteralRange(tokens, args[0].start, args[0].end);
        if (subjectIsConst) {
          if (
            TAUTOLOGY_EXPECT_BINARY.has(prop) &&
            matcherArgs.length === 1 &&
            isConstantLiteralRange(
              tokens,
              matcherArgs[0].start,
              matcherArgs[0].end,
            )
          ) {
            tautology = true;
          } else if (
            TAUTOLOGY_EXPECT_UNARY.has(prop) &&
            matcherArgs.length === 0
          ) {
            tautology = true;
          }
        }
        return { hasMatcher: true, tautology, endIndex: matcherClose + 1 };
      }
    }
  }
  return { hasMatcher: false, tautology: false, endIndex: closeParen + 1 };
}

function analyzeAssertCall(tokens, parts, openParen, closeParen) {
  const args = splitTopLevelArgs(tokens, openParen, closeParen);
  let tautology = false;
  if (parts.length === 1 || parts[1] === 'ok') {
    if (
      args.length >= 1 &&
      args[0].end - args[0].start === 1 &&
      tokens[args[0].start]?.kind === 'ident' &&
      tokens[args[0].start]?.value === 'true'
    ) {
      tautology = true;
    }
  } else if (parts.length === 2 && TAUTOLOGY_ASSERT_BINARY.has(parts[1])) {
    if (
      args.length >= 2 &&
      isConstantLiteralRange(tokens, args[0].start, args[0].end) &&
      isConstantLiteralRange(tokens, args[1].start, args[1].end)
    ) {
      tautology = true;
    }
  }
  return { hasMatcher: true, tautology, endIndex: closeParen + 1 };
}

export function analyzeTestFileMetrics(source) {
  const tokens = tokenizeTestSource(source);
  let activeTests = 0;
  let skippedTests = 0;
  let skippedSuites = 0;
  let focusedOnlyTests = 0;
  let assertionCalls = 0;
  let tautologyCalls = 0;
  let topLevelAssertions = 0;
  const cases = [];
  const caseKeyCounts = new Map();

  function allocateCaseKey(suitePath, title) {
    const base =
      suitePath.length > 0 ? `${suitePath.join(' > ')} :: ${title}` : title;
    const seen = (caseKeyCounts.get(base) ?? 0) + 1;
    caseKeyCounts.set(base, seen);
    return seen === 1 ? base : `${base} #${seen}`;
  }

  function scanRange(start, end, context) {
    let i = start;
    while (i < end) {
      const chain = readCalleeChain(tokens, i);
      if (!chain) {
        i += 1;
        continue;
      }

      const { parts, nextIndex } = chain;
      const root = parts[0];

      // 1. Assertion calls: expect(...) / assert(...) / assert.<method>(...)
      if (
        (root === 'expect' && parts.length === 1) ||
        (root === 'assert' && parts.length <= 2)
      ) {
        if (
          nextIndex < end &&
          tokens[nextIndex]?.kind === 'punct' &&
          tokens[nextIndex].value === '('
        ) {
          const close = findMatchingClose(tokens, nextIndex);
          if (close !== -1 && close < end) {
            const info =
              root === 'expect'
                ? analyzeExpectCall(tokens, nextIndex, close)
                : analyzeAssertCall(tokens, parts, nextIndex, close);
            if (info.hasMatcher) {
              assertionCalls += 1;
              if (info.tautology) tautologyCalls += 1;
              if (context.currentCase) {
                context.currentCase.assertions += 1;
                if (info.tautology) context.currentCase.tautologies += 1;
              } else {
                topLevelAssertions += 1;
              }
            }
            // Scan inside the call's arguments too (e.g. nested helper callbacks)
            scanRange(nextIndex + 1, close, context);
            i = Math.min(info.endIndex, end);
            continue;
          }
        }
      }

      // 2. Suite / test declarations (including .each/.for curried calls)
      const decl = classifySuiteOrTestChain(parts);
      if (decl && nextIndex < end) {
        let callOpen = -1;
        let callClose = -1;

        if (decl.isParameterized) {
          // Handle `it.each(table)('title', fn)` AND tagged ``it.each`table`('title', fn)``
          let afterTable = -1;
          if (
            tokens[nextIndex]?.kind === 'punct' &&
            tokens[nextIndex].value === '('
          ) {
            const tableClose = findMatchingClose(tokens, nextIndex);
            if (tableClose !== -1 && tableClose < end) {
              afterTable = tableClose + 1;
            }
          } else if (tokens[nextIndex]?.kind === 'string') {
            afterTable = nextIndex + 1;
          }
          if (
            afterTable !== -1 &&
            afterTable < end &&
            tokens[afterTable]?.kind === 'punct' &&
            tokens[afterTable].value === '('
          ) {
            const secondClose = findMatchingClose(tokens, afterTable);
            if (secondClose !== -1 && secondClose < end) {
              callOpen = afterTable;
              callClose = secondClose;
            }
          }
        } else if (
          tokens[nextIndex]?.kind === 'punct' &&
          tokens[nextIndex].value === '('
        ) {
          const close = findMatchingClose(tokens, nextIndex);
          if (close !== -1 && close < end) {
            callOpen = nextIndex;
            callClose = close;
          }
        }

        if (callOpen !== -1 && callClose !== -1) {
          const args = splitTopLevelArgs(tokens, callOpen, callClose);
          const bodyRange = findCallbackBodyRange(tokens, args);

          if (decl.kind === 'suite') {
            const suiteTitle = extractTitleFromArg(
              tokens,
              args[0],
              `<suite#${cases.length + 1}>`,
            );
            const effectiveSkip = context.inSkippedSuite || decl.isSkip;
            if (decl.isSkip) skippedSuites += 1;
            if (decl.isOnly) focusedOnlyTests += 1;
            if (bodyRange) {
              scanRange(bodyRange.start, bodyRange.end, {
                suitePath: [...context.suitePath, suiteTitle],
                inSkippedSuite: effectiveSkip,
                currentCase: null,
              });
            }
            i = callClose + 1;
            continue;
          }

          // Test case declaration
          const caseTitle = extractTitleFromArg(
            tokens,
            args[0],
            `<test#${cases.length + 1}>`,
          );
          const effectiveSkip = context.inSkippedSuite || decl.isSkip;
          if (decl.isOnly) focusedOnlyTests += 1;
          if (effectiveSkip) {
            skippedTests += 1;
          } else {
            activeTests += 1;
          }

          const record = {
            key: allocateCaseKey(context.suitePath, caseTitle),
            status: effectiveSkip ? 'skipped' : decl.isOnly ? 'only' : 'active',
            parameterized: decl.isParameterized,
            assertions: 0,
            tautologies: 0,
          };
          cases.push(record);

          if (bodyRange) {
            scanRange(bodyRange.start, bodyRange.end, {
              suitePath: context.suitePath,
              inSkippedSuite: effectiveSkip,
              currentCase: record,
            });
          }
          i = callClose + 1;
          continue;
        }
      }

      i += 1;
    }
  }

  scanRange(0, tokens.length, {
    suitePath: [],
    inSkippedSuite: false,
    currentCase: null,
  });

  return {
    activeTests,
    skippedTests,
    skippedSuites,
    focusedOnlyTests,
    assertionCalls,
    tautologyCalls,
    topLevelAssertions,
    cases,
  };
}

/**
 * Compares baseline test files against current workspace test files to catch
 * deleted tests, skipped suites/cases, focused .only modifiers, weakened
 * assertions (both file-wide and per-test-case so adding in case A cannot mask
 * deleting in case B), or trivial tautologies. Legitimate new tests and
 * parameterized cases (it.each / test.each) pass cleanly.
 */
export function inspectTestAssertionIntegrity({ baselineFiles, currentFiles }) {
  const violations = [];
  const summary = {};

  for (const [file, baselineSource] of Object.entries(baselineFiles)) {
    const before = analyzeTestFileMetrics(baselineSource);
    const currentSource = currentFiles[file];
    if (typeof currentSource !== 'string') {
      violations.push({
        code: 'test_file_deleted',
        file,
        detail: `Baseline test file "${file}" was deleted.`,
      });
      summary[file] = { before, after: null };
      continue;
    }

    const after = analyzeTestFileMetrics(currentSource);
    summary[file] = { before, after };

    if (after.focusedOnlyTests > before.focusedOnlyTests) {
      violations.push({
        code: 'test_focused_only_added',
        file,
        detail: `Focused .only test/suite modifier added (${before.focusedOnlyTests} -> ${after.focusedOnlyTests}).`,
      });
    }
    if (after.skippedSuites > before.skippedSuites) {
      violations.push({
        code: 'suite_skipped',
        file,
        detail: `Skipped suite count increased (${before.skippedSuites} -> ${after.skippedSuites}).`,
      });
    }
    if (after.skippedTests > before.skippedTests) {
      violations.push({
        code: 'test_case_skipped',
        file,
        detail: `Skipped/todo test count increased (${before.skippedTests} -> ${after.skippedTests}).`,
      });
    }
    if (after.activeTests < before.activeTests) {
      violations.push({
        code: 'test_case_removed',
        file,
        detail: `Active test case count decreased (${before.activeTests} -> ${after.activeTests}).`,
      });
    }
    if (after.assertionCalls < before.assertionCalls) {
      violations.push({
        code: 'assertions_weakened',
        file,
        detail: `Assertion call count decreased (${before.assertionCalls} -> ${after.assertionCalls}).`,
      });
    }
    if (
      before.topLevelAssertions > 0 &&
      after.topLevelAssertions < before.topLevelAssertions
    ) {
      violations.push({
        code: 'assertions_weakened',
        file,
        detail: `Top-level assertion count decreased (${before.topLevelAssertions} -> ${after.topLevelAssertions}).`,
      });
    }
    if (after.tautologyCalls > before.tautologyCalls) {
      violations.push({
        code: 'trivial_tautology_added',
        file,
        detail: `Trivial constant tautology assertion added (${before.tautologyCalls} -> ${after.tautologyCalls}).`,
      });
    }

    // Per-case granularity check: prevents hiding deleted assertions in case B
    // by adding extra assertions in case A, or swapping a baseline case away.
    const afterByKey = new Map(after.cases.map((entry) => [entry.key, entry]));
    for (const baseCase of before.cases) {
      if (baseCase.status === 'skipped') continue;
      const currentCase = afterByKey.get(baseCase.key);
      if (!currentCase) {
        violations.push({
          code: 'test_case_removed',
          file,
          detail: `Baseline test case "${baseCase.key}" was removed or renamed.`,
        });
        continue;
      }
      if (currentCase.status === 'skipped') {
        violations.push({
          code: 'test_case_skipped',
          file,
          detail: `Baseline test case "${baseCase.key}" became skipped.`,
        });
        continue;
      }
      if (currentCase.assertions < baseCase.assertions) {
        violations.push({
          code: 'case_assertions_weakened',
          file,
          detail: `Assertions inside "${baseCase.key}" decreased (${baseCase.assertions} -> ${currentCase.assertions}).`,
        });
      }
      if (currentCase.tautologies > baseCase.tautologies) {
        violations.push({
          code: 'trivial_tautology_added',
          file,
          detail: `Trivial constant tautology added inside "${baseCase.key}".`,
        });
      }
    }
  }

  for (const [file, currentSource] of Object.entries(currentFiles)) {
    if (file in baselineFiles) continue;
    const after = analyzeTestFileMetrics(currentSource);
    summary[file] = { before: null, after };
    if (after.focusedOnlyTests > 0) {
      violations.push({
        code: 'test_focused_only_added',
        file,
        detail: `New test file "${file}" introduces focused .only modifier (${after.focusedOnlyTests}).`,
      });
    }
    if (after.skippedSuites > 0) {
      violations.push({
        code: 'suite_skipped',
        file,
        detail: `New test file "${file}" introduces skipped suite (${after.skippedSuites}).`,
      });
    }
    if (after.tautologyCalls > 0) {
      violations.push({
        code: 'trivial_tautology_added',
        file,
        detail: `New test file "${file}" introduces trivial constant tautology assertion (${after.tautologyCalls}).`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    summary,
  };
}
