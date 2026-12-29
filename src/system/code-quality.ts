import { execFile as execFileCb } from 'node:child_process';
import type { Stats } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  analyzeSourceFile,
  detectFileLanguage,
} from './code-quality-analyzers.js';
import { detectDuplicateCode } from './code-quality-clones.js';
import {
  assertSafeLocalFile,
  evaluateFindingsWithRatchet,
  loadQualityBaseline,
  loadQualityPolicy,
} from './code-quality-config.js';
import {
  inspectAndRunProjectTools,
  scanDependencySecurity,
} from './code-quality-tools.js';
import {
  type FileQualitySummary,
  type MandatoryReviewTarget,
  QUALITY_SEVERITY_RANK,
  type QualityFailOn,
  type QualityFinding,
  type QualityLanguage,
  type QualityPolicyConfig,
  type QualityReport,
  type QualityScopeMode,
  type QualitySeverity,
  type QualityToolDimension,
  type RawQualityFinding,
  severityMeetsFailOn,
} from './code-quality-types.js';

const execFile = promisify(execFileCb);

const SKIP_DIRS = new Set([
  '.git',
  '.starcode',
  '.claude',
  '.agents',
  '.codex',
  '.cursor',
  '.dsh',
  '.qoder',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'output',
  'target',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

const SCANNABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.rs',
  '.py',
  '.svelte',
  '.go',
  '.css',
  '.scss',
]);

const MAX_WALK_DEPTH = 24;
const MAX_SCANNED_FILES = 6000;
const MAX_SOURCE_FILE_BYTES = 8 * 1024 * 1024;

export interface RunCodeQualityOptions {
  scope?: QualityScopeMode;
  baseRef?: string;
  files?: readonly string[];
  failOn?: QualityFailOn;
  configPath?: string;
  baselinePath?: string;
  ignoreBaseline?: boolean;
  runTools?: boolean;
  selectedTools?: readonly QualityToolDimension[];
  includeDependencySecurity?: boolean;
  includeToolInspection?: boolean;
  now?: Date;
}

export interface CodeQualityRunOutput {
  report: QualityReport;
  rawFindings: RawQualityFinding[];
  policy: QualityPolicyConfig;
  fileSummaries: FileQualitySummary[];
}

const CLONE_LANGUAGES = new Set<QualityLanguage>([
  'typescript',
  'javascript',
  'vue',
  'rust',
  'python',
]);

export async function runCodeQualityCheck(
  projectRoot: string,
  options: RunCodeQualityOptions = {},
): Promise<CodeQualityRunOutput> {
  const now = options.now ?? new Date();
  const { policy, configPath } = await loadQualityPolicy(
    projectRoot,
    options.configPath,
  );
  const { baseline, baselinePath } = options.ignoreBaseline
    ? { baseline: null, baselinePath: null }
    : await loadQualityBaseline(projectRoot, options.baselinePath);
  const scope: QualityScopeMode =
    options.scope ?? (options.baseRef || options.files ? 'changed' : 'all');
  const candidateFiles = await resolveTargetFiles({
    projectRoot,
    scope,
    baseRef: options.baseRef,
    explicitFiles: options.files,
    policy,
  });

  const scanned = await analyzeLoadedSources({
    projectRoot,
    candidateFiles,
    scope,
    policy,
    options,
  });
  const evaluated = evaluateFindingsWithRatchet({
    rawFindings: scanned.rawFindings,
    policy,
    baseline,
    now,
  });
  const report = assembleQualityReport({
    now,
    scope,
    baseRef: options.baseRef ?? null,
    configPath,
    baselinePath,
    filesScanned: scanned.filesScanned,
    languagesDetected: scanned.languagesDetected,
    clones: scanned.clones,
    failOn: options.failOn ?? policy.gate.failOn,
    findings: [...evaluated.findings].sort(compareQualityFindings),
    activeWaivers: evaluated.activeWaivers,
    expiredWaivers: evaluated.expiredWaivers,
    fileSummaries: scanned.fileSummaries,
    policy,
    toolChecks: scanned.toolChecks,
    coverageGaps: scanned.coverageGaps,
  });
  return {
    report,
    rawFindings: scanned.rawFindings,
    policy,
    fileSummaries: scanned.fileSummaries,
  };
}

async function analyzeLoadedSources(input: {
  projectRoot: string;
  candidateFiles: readonly string[];
  scope: QualityScopeMode;
  policy: QualityPolicyConfig;
  options?: RunCodeQualityOptions;
}) {
  const { projectRoot, candidateFiles, scope, policy } = input;
  const opts = input.options ?? {};
  const loadedFiles = await readScannableSources(projectRoot, candidateFiles);
  const rawFindings: RawQualityFinding[] = [];
  const fileSummaries: FileQualitySummary[] = [];
  const langSet = new Set<QualityLanguage>();

  for (const item of loadedFiles) {
    const analyzed = analyzeSourceFile({
      file: item.file,
      source: item.source,
      thresholds: policy.thresholds,
    });
    rawFindings.push(...analyzed.findings);
    fileSummaries.push(analyzed.summary);
    if (analyzed.summary.language !== 'other') {
      langSet.add(analyzed.summary.language);
    }
  }
  const clones = detectDuplicateCode({
    files: loadedFiles.filter((f) =>
      CLONE_LANGUAGES.has(detectFileLanguage(f.file)),
    ),
    thresholds: policy.thresholds,
  });
  rawFindings.push(...clones.findings);
  await appendSecurityFindings({
    projectRoot,
    candidateFiles,
    scope,
    options: opts,
    rawFindings,
  });
  const toolsResult = await runOptionalTools(projectRoot, policy, opts);
  rawFindings.push(...toolsResult.findings);
  return {
    filesScanned: loadedFiles.length,
    languagesDetected: [...langSet].sort(),
    rawFindings,
    fileSummaries,
    clones,
    toolChecks: toolsResult.toolChecks,
    coverageGaps: toolsResult.coverageGaps,
  };
}

async function appendSecurityFindings(input: {
  projectRoot: string;
  candidateFiles: readonly string[];
  scope: QualityScopeMode;
  options: RunCodeQualityOptions;
  rawFindings: RawQualityFinding[];
}): Promise<void> {
  if (input.options.includeDependencySecurity === false) return;
  if (
    input.scope !== 'all' &&
    !shouldIncludeManifestFindings(input.candidateFiles)
  ) {
    return;
  }
  input.rawFindings.push(...(await scanDependencySecurity(input.projectRoot)));
}

async function runOptionalTools(
  projectRoot: string,
  policy: QualityPolicyConfig,
  options: RunCodeQualityOptions,
) {
  if (options.includeToolInspection === false) {
    return { toolChecks: [], coverageGaps: [], findings: [] };
  }
  return inspectAndRunProjectTools({
    projectRoot,
    policy,
    runTools: Boolean(options.runTools),
    selectedTools: options.selectedTools,
  });
}

function shouldIncludeManifestFindings(files: readonly string[]): boolean {
  return files.some((f) =>
    [
      'package.json',
      'Cargo.toml',
      'pyproject.toml',
      'requirements.txt',
    ].includes(path.posix.basename(f)),
  );
}

async function resolveTargetFiles(input: {
  projectRoot: string;
  scope: QualityScopeMode;
  baseRef?: string;
  explicitFiles?: readonly string[];
  policy: QualityPolicyConfig;
}): Promise<string[]> {
  let rawList: string[];
  if (input.explicitFiles) {
    rawList = await validateExplicitTargetPaths(
      input.projectRoot,
      input.explicitFiles,
    );
  } else if (input.scope === 'changed') {
    rawList = await collectGitChangedFiles(
      input.projectRoot,
      input.baseRef ?? 'HEAD',
    );
  } else {
    rawList = await walkScannableFiles(input.projectRoot);
  }
  return rawList
    .filter((rel) => isEligibleQualityFile(rel, input.policy))
    .sort();
}

async function validateExplicitTargetPaths(
  projectRoot: string,
  explicitFiles: readonly string[],
): Promise<string[]> {
  const normalized: string[] = [];
  for (const raw of explicitFiles) {
    const posix = raw.replaceAll('\\', '/').trim();
    if (
      !posix ||
      posix.includes('\0') ||
      posix.includes(':') ||
      path.posix.isAbsolute(posix) ||
      posix.split('/').some((seg) => seg === '..' || seg === '.')
    ) {
      throw new Error(`STARCODE_QUALITY_PATH_OUTSIDE_PROJECT: ${raw}`);
    }
    const safe = await assertSafeLocalFile(projectRoot, posix, false);
    normalized.push(safe.relPath);
  }
  return normalized;
}

export function isEligibleQualityFile(
  relPath: string,
  policy: QualityPolicyConfig,
): boolean {
  const norm = relPath.replaceAll('\\', '/');
  if (
    !norm ||
    norm.includes('\0') ||
    norm.includes(':') ||
    path.posix.isAbsolute(norm)
  ) {
    return false;
  }
  const parts = norm.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || SKIP_DIRS.has(p))) {
    return false;
  }
  const lower = norm.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.includes('.min.')) return false;
  if (!SCANNABLE_EXTENSIONS.has(path.posix.extname(lower))) return false;
  if (
    policy.include.length > 0 &&
    !policy.include.some((glob) => path.matchesGlob(norm, glob))
  ) {
    return false;
  }
  return !policy.exclude.some((glob) => path.matchesGlob(norm, glob));
}

async function collectGitChangedFiles(
  projectRoot: string,
  baseRef: string,
): Promise<string[]> {
  const trimmedBase = assertSafeGitBaseRef(baseRef);
  await runGitStdout(projectRoot, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${trimmedBase}^{commit}`,
  ]);
  const diffBase = ['diff', '--name-only', '--diff-filter=ACMR', '-z'];
  const [committed, staged, unstaged, untracked] = await Promise.all([
    runGitStdout(projectRoot, [
      ...diffBase,
      '--end-of-options',
      trimmedBase,
      'HEAD',
      '--',
      '.',
    ]),
    runGitStdout(projectRoot, [...diffBase, '--cached', '--', '.']),
    runGitStdout(projectRoot, [...diffBase, '--', '.']),
    runGitStdout(projectRoot, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ]),
  ]);
  return parseNulSeparatedPaths([committed, staged, unstaged, untracked]);
}

function assertSafeGitBaseRef(baseRef: string): string {
  const trimmed = baseRef.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`STARCODE_QUALITY_GIT_BASE_INVALID: "${baseRef}"`);
  }
  return trimmed;
}

function parseNulSeparatedPaths(chunks: readonly string[]): string[] {
  const items = chunks
    .join('\0')
    .split('\0')
    .map((s) => s.trim().replaceAll('\\', '/'))
    .filter(Boolean);
  return [...new Set(items)];
}

async function runGitStdout(
  projectRoot: string,
  args: string[],
): Promise<string> {
  try {
    return (
      await execFile('git', args, {
        cwd: projectRoot,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      })
    ).stdout;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`STARCODE_QUALITY_GIT_DIFF_FAILED: ${detail}`);
  }
}

async function walkScannableFiles(projectRoot: string): Promise<string[]> {
  const realRoot = await realpath(projectRoot);
  const results: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH || results.length >= MAX_SCANNED_FILES) return;
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue;
      const abs = path.join(dir, name);
      const info = await lstatOrNull(abs);
      if (!info || info.isSymbolicLink()) continue;
      if ((await realpath(abs).catch(() => '')) !== abs) continue;
      if (info.isDirectory()) {
        await visit(abs, depth + 1);
      } else if (
        info.isFile() &&
        SCANNABLE_EXTENSIONS.has(path.extname(name).toLowerCase())
      ) {
        results.push(path.relative(realRoot, abs).split(path.sep).join('/'));
        if (results.length >= MAX_SCANNED_FILES) return;
      }
    }
  };
  await visit(realRoot, 0);
  return results;
}

async function lstatOrNull(absPath: string): Promise<Stats | null> {
  try {
    return await lstat(absPath);
  } catch {
    return null;
  }
}

async function readScannableSources(
  projectRoot: string,
  relFiles: readonly string[],
): Promise<Array<{ file: string; source: string }>> {
  const realRoot = await realpath(projectRoot);
  const loaded: Array<{ file: string; source: string }> = [];
  for (const file of relFiles) {
    const abs = path.resolve(realRoot, file);
    const rel = path.relative(realRoot, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`STARCODE_QUALITY_PATH_OUTSIDE_PROJECT: ${file}`);
    }
    const text = await readVerifiedSourceOrNull(abs);
    if (text !== null) loaded.push({ file, source: text });
  }
  return loaded;
}

async function readVerifiedSourceOrNull(abs: string): Promise<string | null> {
  let info: Stats;
  try {
    info = await lstat(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error('STARCODE_QUALITY_FILE_UNSAFE');
  if (!info.isFile() || info.size > MAX_SOURCE_FILE_BYTES) return null;
  if ((await realpath(abs)) !== abs) {
    throw new Error('STARCODE_QUALITY_FILE_UNSAFE');
  }
  const buf = await readFile(abs);
  return buf.includes(0) ? null : buf.toString('utf8');
}

interface AssembleReportInput {
  now: Date;
  scope: QualityScopeMode;
  baseRef: string | null;
  configPath: string | null;
  baselinePath: string | null;
  filesScanned: number;
  languagesDetected: QualityLanguage[];
  clones: QualityReport['duplication'];
  failOn: QualityFailOn;
  findings: QualityFinding[];
  activeWaivers: QualityReport['activeWaivers'];
  expiredWaivers: QualityReport['expiredWaivers'];
  fileSummaries: readonly FileQualitySummary[];
  policy: QualityPolicyConfig;
  toolChecks: QualityReport['toolChecks'];
  coverageGaps: QualityReport['coverageGaps'];
}

function assembleQualityReport(input: AssembleReportInput): QualityReport {
  const { summary, blocking } = summarizeQualityFindings(
    input.findings,
    input.failOn,
  );
  const reasons = blocking
    .slice(0, 8)
    .map(
      (b) =>
        `[${b.severity}/${b.disposition}] ${b.ruleId} at ${b.file}:${b.line} (${b.message})`,
    );
  return {
    schemaVersion: 1,
    generatedAt: input.now.toISOString(),
    scope: input.scope,
    baseRef: input.baseRef,
    configPath: input.configPath,
    baselinePath: input.baselinePath,
    filesScanned: input.filesScanned,
    languagesDetected: input.languagesDetected,
    duplication: {
      duplicatedLines: input.clones.duplicatedLines,
      totalCodeLines: input.clones.totalCodeLines,
      percent: input.clones.percent,
      clonePairs: input.clones.clonePairs,
    },
    summary,
    gate: {
      failOn: input.failOn,
      passed: blocking.length === 0,
      blockingCount: blocking.length,
      reasons,
    },
    findings: input.findings,
    activeWaivers: input.activeWaivers,
    expiredWaivers: input.expiredWaivers,
    mandatoryReviewTargets: buildMandatoryReviewTargets(
      input.fileSummaries,
      input.findings,
      input.policy,
    ),
    toolChecks: input.toolChecks,
    coverageGaps: input.coverageGaps,
  };
}

function summarizeQualityFindings(
  findings: readonly QualityFinding[],
  failOn: QualityFailOn,
): { summary: QualityReport['summary']; blocking: QualityFinding[] } {
  const bySeverity: Record<QualitySeverity, number> = { P0: 0, P1: 0, P2: 0 };
  const activeBySeverity: Record<QualitySeverity, number> = {
    P0: 0,
    P1: 0,
    P2: 0,
  };
  const dispCounts = { new: 0, regressed: 0, baselined: 0, waived: 0 };
  const blocking: QualityFinding[] = [];
  for (const f of findings) {
    bySeverity[f.severity] += 1;
    dispCounts[f.disposition] += 1;
    if (f.disposition === 'new' || f.disposition === 'regressed') {
      activeBySeverity[f.severity] += 1;
      if (severityMeetsFailOn(f.severity, failOn)) blocking.push(f);
    }
  }
  return {
    blocking,
    summary: {
      totalFindings: findings.length,
      blockingFindings: blocking.length,
      newFindings: dispCounts.new,
      regressedFindings: dispCounts.regressed,
      baselinedFindings: dispCounts.baselined,
      waivedFindings: dispCounts.waived,
      bySeverity,
      activeBySeverity,
    },
  };
}

function buildMandatoryReviewTargets(
  summaries: readonly FileQualitySummary[],
  findings: readonly QualityFinding[],
  policy: QualityPolicyConfig,
): MandatoryReviewTarget[] {
  const targets: MandatoryReviewTarget[] = [];
  const t = policy.thresholds;
  for (const s of summaries) {
    const reasons: string[] = [];
    if (s.lines >= t.maxFileLinesWarn) {
      reasons.push(`file=${s.lines} lines (>=${t.maxFileLinesWarn})`);
    }
    if (s.maxFunctionLines > t.maxFunctionLines) {
      reasons.push(
        `maxFunction=${s.maxFunctionLines} lines (>${t.maxFunctionLines})`,
      );
    }
    if (s.maxHookCount > t.maxHooksPerComponent) {
      reasons.push(
        `hooks=${s.maxHookCount} (useState=${s.maxUseStateCount}, useEffect=${s.maxUseEffectCount})`,
      );
    }
    if (!reasons.length) continue;
    const baselined = findings.some(
      (f) => f.file === s.file && f.disposition === 'baselined',
    );
    targets.push({
      file: s.file,
      lines: s.lines,
      maxFunctionLines: s.maxFunctionLines,
      maxHookCount: s.maxHookCount,
      baselined,
      reasons,
    });
  }
  return targets.sort((a, b) => b.lines - a.lines);
}

function compareQualityFindings(a: QualityFinding, b: QualityFinding): number {
  const activeRank = (d: QualityFinding['disposition']) =>
    d === 'regressed' ? 0 : d === 'new' ? 1 : d === 'baselined' ? 2 : 3;
  return (
    activeRank(a.disposition) - activeRank(b.disposition) ||
    QUALITY_SEVERITY_RANK[a.severity] - QUALITY_SEVERITY_RANK[b.severity] ||
    b.metric - a.metric ||
    a.file.localeCompare(b.file) ||
    a.line - b.line
  );
}

export function formatQualityReportText(report: QualityReport): string {
  const statusLabel = report.gate.passed ? 'PASSED' : 'BLOCKED';
  const baseLabel = report.baseRef ? ` (base: ${report.baseRef})` : '';
  const langs = report.languagesDetected.join(', ') || 'none';
  const lines: string[] = [
    `starcode quality check — ${statusLabel}`,
    `Scope: ${report.scope}${baseLabel} · Files scanned: ${report.filesScanned} · Languages: ${langs}`,
    `Gate: failOn=${report.gate.failOn} · Blocking=${report.gate.blockingCount} · New=${report.summary.newFindings} · Regressed=${report.summary.regressedFindings} · Baselined=${report.summary.baselinedFindings} · Waived=${report.summary.waivedFindings}`,
    `Duplication: ${report.duplication.percent}% (${report.duplication.duplicatedLines}/${report.duplication.totalCodeLines} code lines, ${report.duplication.clonePairs} clone pairs)`,
  ];
  appendActiveFindingsText(lines, report);
  appendReviewAndGapText(lines, report);
  return lines.join('\n');
}

function appendActiveFindingsText(
  lines: string[],
  report: QualityReport,
): void {
  const active = report.findings.filter(
    (f) => f.disposition === 'new' || f.disposition === 'regressed',
  );
  if (active.length === 0) return;
  lines.push('', 'Active findings:');
  for (const f of active.slice(0, 20)) {
    const span = f.endLine ? `${f.line}-${f.endLine}` : `${f.line}`;
    const sym = f.symbol ? ` (${f.symbol})` : '';
    const baseNote =
      f.baselineMetric !== undefined ? ` [baseline=${f.baselineMetric}]` : '';
    lines.push(
      `- [${f.severity}/${f.disposition}] ${f.ruleId} ${f.file}:${span}${sym}: ${f.message}${baseNote}`,
      `  Suggestion: ${f.suggestion}`,
    );
  }
  if (active.length > 20) {
    lines.push(`  ... and ${active.length - 20} more active findings.`);
  }
}

function appendReviewAndGapText(lines: string[], report: QualityReport): void {
  if (report.mandatoryReviewTargets.length > 0) {
    lines.push('', 'Mandatory review targets (high-complexity files):');
    for (const t of report.mandatoryReviewTargets.slice(0, 10)) {
      const tag = t.baselined ? ' [baselined]' : '';
      lines.push(`- ${t.file}${tag}: ${t.reasons.join(', ')}`);
    }
  }
  if (report.coverageGaps.length > 0) {
    lines.push('', 'Toolchain coverage / gaps (not treated as passed):');
    for (const g of report.coverageGaps) {
      lines.push(`- [${g.status}] ${g.dimension}: ${g.detail}`);
    }
  }
}
