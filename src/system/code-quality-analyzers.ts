import path from 'node:path';
import {
  type DetectedBraceFunction,
  analyzeVueSetupReactivity,
  detectBraceUnreachable,
  detectEmptyCatchBlocks,
  detectJsHookDepLengths,
  detectJsUnusedImports,
  detectRustUnusedImports,
  evaluateJsComponentAndHooks,
  findNextFunctionBody,
} from './code-quality-frontend.js';
import {
  type LexToken,
  extractVueSections,
  tokenizeBraceLanguage,
} from './code-quality-lexer.js';
import { analyzePythonSource } from './code-quality-python.js';
import {
  JS_NEST_KEYWORDS,
  RUST_NEST_KEYWORDS,
  buildMatchingBraceMap,
  detectBraceFunctions,
} from './code-quality-signatures.js';
import type {
  FileQualitySummary,
  QualityLanguage,
  QualityThresholds,
  RawQualityFinding,
} from './code-quality-types.js';

const EXTENSION_LANGUAGE_MAP = new Map<string, QualityLanguage>([
  ['.ts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.mts', 'typescript'],
  ['.cts', 'typescript'],
  ['.js', 'javascript'],
  ['.jsx', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.vue', 'vue'],
  ['.rs', 'rust'],
  ['.py', 'python'],
  ['.svelte', 'svelte'],
  ['.go', 'go'],
  ['.css', 'css'],
  ['.scss', 'css'],
  ['.less', 'css'],
]);

const CC_BRANCH_TOKENS = new Set([
  'if',
  'for',
  'while',
  'case',
  'catch',
  '&&',
  '||',
  '??',
]);

export function detectFileLanguage(filePath: string): QualityLanguage {
  return (
    EXTENSION_LANGUAGE_MAP.get(path.extname(filePath).toLowerCase()) ?? 'other'
  );
}

export function analyzeSourceFile(input: {
  file: string;
  source: string;
  thresholds: QualityThresholds;
}): { findings: RawQualityFinding[]; summary: FileQualitySummary } {
  const language = detectFileLanguage(input.file);
  const totalLines = countNormalizedLines(input.source);
  const findings: RawQualityFinding[] = [];
  emitFileSizeFinding(findings, input.file, totalLines, input.thresholds);

  if (language === 'python') {
    const py = analyzePythonSource({
      file: input.file,
      source: input.source,
      totalLines,
      thresholds: input.thresholds,
    });
    return { findings: [...findings, ...py.findings], summary: py.summary };
  }
  if (language === 'vue') {
    return analyzeVueFile(input, totalLines, findings);
  }
  if (
    language === 'typescript' ||
    language === 'javascript' ||
    language === 'rust'
  ) {
    const analyzed = analyzeBraceBlock({
      file: input.file,
      language,
      flavor: language === 'rust' ? 'rust' : 'js',
      source: input.source,
      startLine: 1,
      totalLines,
      thresholds: input.thresholds,
    });
    return {
      findings: [...findings, ...analyzed.findings],
      summary: analyzed.summary,
    };
  }
  return {
    findings,
    summary: emptySummary(input.file, language, totalLines),
  };
}

function countNormalizedLines(content: string): number {
  if (!content.length) return 0;
  const trimmed = content.endsWith('\r\n')
    ? content.slice(0, -2)
    : content.endsWith('\n')
      ? content.slice(0, -1)
      : content;
  return trimmed.length ? trimmed.split(/\r?\n/).length : 0;
}

function emitFileSizeFinding(
  findings: RawQualityFinding[],
  file: string,
  lines: number,
  thresholds: QualityThresholds,
): void {
  if (lines < thresholds.maxFileLinesWarn) return;
  const severity =
    lines >= thresholds.maxFileLinesCritical
      ? 'P0'
      : lines >= thresholds.maxFileLinesError
        ? 'P1'
        : 'P2';
  const threshold =
    severity === 'P0'
      ? thresholds.maxFileLinesCritical
      : severity === 'P1'
        ? thresholds.maxFileLinesError
        : thresholds.maxFileLinesWarn;
  findings.push({
    ruleId: 'file-size',
    category: 'size',
    severity,
    file,
    line: 1,
    endLine: lines,
    metric: lines,
    threshold,
    message: `File has ${lines} lines (threshold ${threshold}, ${severity}).`,
    suggestion:
      'Split cohesive domain modules, sub-components, or state hooks instead of growing a monolithic file.',
  });
}

function analyzeVueFile(
  input: { file: string; source: string; thresholds: QualityThresholds },
  totalLines: number,
  findings: RawQualityFinding[],
): { findings: RawQualityFinding[]; summary: FileQualitySummary } {
  const sfc = extractVueSections(input.source);
  if (totalLines > input.thresholds.maxComponentLines) {
    findings.push({
      ruleId: 'component-size',
      category: 'component',
      severity:
        totalLines > input.thresholds.maxComponentLinesCritical ? 'P0' : 'P1',
      file: input.file,
      line: 1,
      endLine: totalLines,
      symbol: path.basename(input.file, '.vue'),
      metric: totalLines,
      threshold: input.thresholds.maxComponentLines,
      message: `Vue SFC has ${totalLines} lines (max ${input.thresholds.maxComponentLines}).`,
      suggestion:
        'Extract child components and composables to keep SFC responsibilities focused.',
    });
  }
  const summary = emptySummary(input.file, 'vue', totalLines);
  for (const block of sfc.scripts) {
    const sub = analyzeBraceBlock({
      file: input.file,
      language: 'vue',
      flavor: 'js',
      source: block.content,
      startLine: block.startLine,
      totalLines,
      thresholds: input.thresholds,
      extraUsedIdents: sfc.templateIdentifiers,
      isVueSetup: block.isSetup,
    });
    findings.push(...sub.findings);
    mergeFileSummary(summary, sub.summary);
  }
  return { findings, summary };
}

function mergeFileSummary(
  target: FileQualitySummary,
  source: FileQualitySummary,
): void {
  target.functionCount += source.functionCount;
  target.maxFunctionLines = Math.max(
    target.maxFunctionLines,
    source.maxFunctionLines,
  );
  target.maxNestingDepth = Math.max(
    target.maxNestingDepth,
    source.maxNestingDepth,
  );
  target.maxParameters = Math.max(target.maxParameters, source.maxParameters);
  target.maxCyclomaticComplexity = Math.max(
    target.maxCyclomaticComplexity,
    source.maxCyclomaticComplexity,
  );
  target.maxHookCount = Math.max(target.maxHookCount, source.maxHookCount);
}

interface BraceBlockInput {
  file: string;
  language: QualityLanguage;
  flavor: 'js' | 'rust';
  source: string;
  startLine: number;
  totalLines: number;
  thresholds: QualityThresholds;
  extraUsedIdents?: ReadonlySet<string>;
  isVueSetup?: boolean;
}

function analyzeBraceBlock(input: BraceBlockInput): {
  findings: RawQualityFinding[];
  summary: FileQualitySummary;
} {
  const lexed = tokenizeBraceLanguage(
    input.source,
    input.flavor,
    input.startLine,
  );
  const bracePairs = buildMatchingBraceMap(lexed.tokens);
  const isTestFile =
    /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(
      input.file,
    );
  const functions = detectBraceFunctions(
    lexed.tokens,
    bracePairs,
    input.flavor,
    isTestFile,
  );
  const findings: RawQualityFinding[] = [];
  const summary = emptySummary(input.file, input.language, input.totalLines);
  summary.functionCount = functions.length;

  for (const fn of functions) {
    recordFunctionMetrics(summary, {
      file: input.file,
      flavor: input.flavor,
      tokens: lexed.tokens,
      bracePairs,
      fn,
      thresholds: input.thresholds,
      findings,
    });
  }
  collectBlockLevelFindings({ input, lexed, bracePairs, findings, summary });
  return { findings, summary };
}

function collectBlockLevelFindings(ctx: {
  input: BraceBlockInput;
  lexed: ReturnType<typeof tokenizeBraceLanguage>;
  bracePairs: ReadonlyMap<number, number>;
  findings: RawQualityFinding[];
  summary: FileQualitySummary;
}): void {
  const { input, lexed, bracePairs, findings, summary } = ctx;
  if (input.isVueSetup) {
    const vueHooks = analyzeVueSetupReactivity(
      input.file,
      lexed.tokens,
      input.startLine,
      input.thresholds,
    );
    findings.push(...vueHooks.findings);
    summary.maxHookCount = Math.max(summary.maxHookCount, vueHooks.count);
  }
  if (input.flavor === 'js') {
    findings.push(
      ...detectJsUnusedImports(input.file, lexed.tokens, input.extraUsedIdents),
      ...detectJsHookDepLengths(input.file, lexed.tokens, input.thresholds),
      ...detectEmptyCatchBlocks(
        input.file,
        lexed.tokens,
        lexed.comments,
        bracePairs,
      ),
    );
  } else {
    findings.push(...detectRustUnusedImports(input.file, lexed.tokens));
  }
  findings.push(
    ...detectBraceUnreachable(input.file, lexed.tokens, input.flavor),
  );
}

function recordFunctionMetrics(
  summary: FileQualitySummary,
  input: {
    file: string;
    flavor: 'js' | 'rust';
    tokens: readonly LexToken[];
    bracePairs: ReadonlyMap<number, number>;
    fn: DetectedBraceFunction;
    thresholds: QualityThresholds;
    findings: RawQualityFinding[];
  },
): void {
  const { fn, thresholds, findings, file } = input;
  const lines = fn.endLine - fn.startLine + 1;
  const { nesting, cyclomatic } = measureBraceBodyComplexity(
    input.tokens,
    input.bracePairs,
    fn,
    input.flavor,
  );
  emitFunctionSizeAndNesting({
    file,
    fn,
    lines,
    nesting,
    thresholds,
    findings,
  });
  emitFunctionParamsAndCc({ file, fn, cyclomatic, thresholds, findings });
  const hooks =
    input.flavor === 'js'
      ? evaluateJsComponentAndHooks({
          file,
          tokens: input.tokens,
          bracePairs: input.bracePairs,
          fn,
          lines,
          thresholds,
          findings,
        })
      : { hookTotal: 0, useStateCount: 0, useEffectCount: 0 };

  summary.maxFunctionLines = Math.max(summary.maxFunctionLines, lines);
  summary.maxNestingDepth = Math.max(summary.maxNestingDepth, nesting);
  summary.maxParameters = Math.max(summary.maxParameters, fn.paramCount);
  summary.maxCyclomaticComplexity = Math.max(
    summary.maxCyclomaticComplexity,
    cyclomatic,
  );
  summary.maxHookCount = Math.max(summary.maxHookCount, hooks.hookTotal);
  summary.maxUseStateCount = Math.max(
    summary.maxUseStateCount,
    hooks.useStateCount,
  );
  summary.maxUseEffectCount = Math.max(
    summary.maxUseEffectCount,
    hooks.useEffectCount,
  );
}

function emitFunctionSizeAndNesting(input: {
  file: string;
  fn: DetectedBraceFunction;
  lines: number;
  nesting: number;
  thresholds: QualityThresholds;
  findings: RawQualityFinding[];
}): void {
  const { file, fn, lines, nesting, thresholds: t, findings } = input;
  if (lines > t.maxFunctionLines) {
    findings.push(
      buildFnFinding(file, fn, {
        ruleId: 'function-length',
        category: 'size',
        severity: lines > t.maxFunctionLinesCritical ? 'P0' : 'P1',
        metric: lines,
        threshold: t.maxFunctionLines,
        message: `Function "${fn.name}" is ${lines} lines (max ${t.maxFunctionLines}).`,
        suggestion: `Extract cohesive sub-routines or state modules from "${fn.name}".`,
      }),
    );
  }
  if (nesting > t.maxNestingDepth) {
    findings.push(
      buildFnFinding(file, fn, {
        ruleId: 'max-nesting',
        category: 'complexity',
        severity: nesting > t.maxNestingDepthCritical ? 'P0' : 'P1',
        metric: nesting,
        threshold: t.maxNestingDepth,
        message: `Function "${fn.name}" reaches nesting depth ${nesting} (max ${t.maxNestingDepth}).`,
        suggestion:
          'Flatten nested conditionals/loops with guard clauses or helper functions.',
      }),
    );
  }
}

function emitFunctionParamsAndCc(input: {
  file: string;
  fn: DetectedBraceFunction;
  cyclomatic: number;
  thresholds: QualityThresholds;
  findings: RawQualityFinding[];
}): void {
  const { file, fn, cyclomatic, thresholds: t, findings } = input;
  if (fn.paramCount > t.maxParameters) {
    findings.push(
      buildFnFinding(file, fn, {
        ruleId: 'max-params',
        category: 'complexity',
        severity: fn.paramCount > t.maxParametersCritical ? 'P0' : 'P1',
        metric: fn.paramCount,
        threshold: t.maxParameters,
        message: `Function "${fn.name}" takes ${fn.paramCount} parameters (max ${t.maxParameters}).`,
        suggestion: 'Consolidate parameters into a typed options/input object.',
      }),
    );
  }
  if (cyclomatic > t.maxCyclomaticComplexity) {
    findings.push(
      buildFnFinding(file, fn, {
        ruleId: 'cyclomatic-complexity',
        category: 'complexity',
        severity: cyclomatic > t.maxCyclomaticComplexityCritical ? 'P0' : 'P1',
        metric: cyclomatic,
        threshold: t.maxCyclomaticComplexity,
        message: `Function "${fn.name}" has cyclomatic complexity ${cyclomatic} (max ${t.maxCyclomaticComplexity}).`,
        suggestion:
          'Decompose complex branching into smaller focused handlers or dispatch tables.',
      }),
    );
  }
}

function buildFnFinding(
  file: string,
  fn: DetectedBraceFunction,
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

function measureBraceBodyComplexity(
  tokens: readonly LexToken[],
  bracePairs: ReadonlyMap<number, number>,
  fn: DetectedBraceFunction,
  flavor: 'js' | 'rust',
): { nesting: number; cyclomatic: number } {
  const nestSet = flavor === 'rust' ? RUST_NEST_KEYWORDS : JS_NEST_KEYWORDS;
  const controlCloses: number[] = [];
  let maxNest = 0;
  let cc = 1;
  let pendingControl = false;
  let parenDepth = 0;

  for (let i = fn.bodyStartIdx + 1; i < fn.bodyEndIdx; i += 1) {
    popExpiredControlScopes(controlCloses, i);
    const tok = tokens[i];
    if (!tok) continue;
    const skipped = skipNestedFunctionBody({
      tokens,
      bracePairs,
      fn,
      flavor,
      idx: i,
    });
    if (skipped !== null) {
      i = skipped;
      pendingControl = false;
      continue;
    }
    parenDepth = updateParenDepth(parenDepth, tok.value);
    if (isCyclomaticBranchToken(tokens, i, flavor, parenDepth)) cc += 1;
    if (nestSet.has(tok.value)) {
      if (!(tok.value === 'if' && tokens[i - 1]?.value === 'else')) {
        pendingControl = true;
      }
      continue;
    }
    if (pendingControl && parenDepth === 0) {
      maxNest = consumePendingControl({
        bracePairs,
        controlCloses,
        tok,
        idx: i,
        maxNest,
      });
      if (tok.value === '{' || tok.value === ';') pendingControl = false;
    }
  }
  return { nesting: maxNest, cyclomatic: cc };
}

function popExpiredControlScopes(controlCloses: number[], idx: number): void {
  while (
    controlCloses.length > 0 &&
    idx >= (controlCloses.at(-1) ?? Number.MAX_SAFE_INTEGER)
  ) {
    controlCloses.pop();
  }
}

function skipNestedFunctionBody(ctx: {
  tokens: readonly LexToken[];
  bracePairs: ReadonlyMap<number, number>;
  fn: DetectedBraceFunction;
  flavor: 'js' | 'rust';
  idx: number;
}): number | null {
  const { tokens, bracePairs, fn, flavor, idx } = ctx;
  if (idx <= fn.bodyStartIdx + 1) return null;
  const val = tokens[idx]?.value;
  const isFnMarker =
    val === 'function' || val === '=>' || (flavor === 'rust' && val === 'fn');
  if (!isFnMarker) return null;
  const innerBrace = findNextFunctionBody(tokens, bracePairs, idx);
  if (innerBrace === null || innerBrace >= fn.bodyEndIdx) return null;
  return bracePairs.get(innerBrace) ?? idx;
}

function updateParenDepth(current: number, val: string): number {
  if (val === '(') return current + 1;
  if (val === ')') return Math.max(0, current - 1);
  return current;
}

function isCyclomaticBranchToken(
  tokens: readonly LexToken[],
  idx: number,
  flavor: 'js' | 'rust',
  parenDepth: number,
): boolean {
  const val = tokens[idx]?.value ?? '';
  if (CC_BRANCH_TOKENS.has(val)) return true;
  if (val === '?' && tokens[idx + 1]?.value !== ':') return true;
  return flavor === 'rust' && val === '=>' && parenDepth === 0;
}

function consumePendingControl(ctx: {
  bracePairs: ReadonlyMap<number, number>;
  controlCloses: number[];
  tok: LexToken;
  idx: number;
  maxNest: number;
}): number {
  if (ctx.tok.value !== '{') return ctx.maxNest;
  const close = ctx.bracePairs.get(ctx.idx);
  if (close === undefined) return ctx.maxNest;
  ctx.controlCloses.push(close);
  return Math.max(ctx.maxNest, ctx.controlCloses.length);
}

function emptySummary(
  file: string,
  language: QualityLanguage,
  lines: number,
): FileQualitySummary {
  return {
    file,
    language,
    lines,
    functionCount: 0,
    maxFunctionLines: 0,
    maxNestingDepth: 0,
    maxParameters: 0,
    maxCyclomaticComplexity: 1,
    maxHookCount: 0,
    maxUseStateCount: 0,
    maxUseEffectCount: 0,
  };
}
