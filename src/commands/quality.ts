import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import type { ProofFile } from '../context/delivery-proof.js';
import {
  DEFAULT_POLICY_REL_PATH,
  assertSafeLocalFile,
  defaultQualityPolicy,
  loadQualityBaseline,
  loadQualityPolicy,
  saveQualityBaseline,
} from '../system/code-quality-config.js';
import { buildExecutionPolicyChecks } from '../system/code-quality-tools.js';
import {
  QUALITY_SEVERITY_RANK,
  QUALITY_TOOL_DIMENSIONS,
  type QualityFailOn,
  type QualityReport,
  type QualityScopeMode,
  type QualityToolDimension,
} from '../system/code-quality-types.js';
import {
  formatQualityReportText,
  runCodeQualityCheck,
} from '../system/code-quality.js';
import { localBytes } from '../system/managed-probe.js';

export const QUALITY_EXIT_OK = 0;
export const QUALITY_EXIT_BLOCKED = 1;
export const QUALITY_EXIT_INVALID = 2;

export interface QualityCliOptions {
  scope?: string;
  base?: string;
  file?: string[];
  failOn?: string;
  config?: string;
  baseline?: string;
  noBaseline?: boolean;
  runTools?: boolean;
  tools?: string;
  write?: boolean;
  ratchet?: boolean;
  reason?: string;
  force?: boolean;
  emitExecutionChecks?: boolean;
  json?: boolean;
}

export async function qualityCommand(
  rootDir: string,
  action = 'check',
  options: QualityCliOptions = {},
): Promise<number> {
  try {
    if (action === 'init') {
      return await handleQualityInit(rootDir, options);
    }
    if (action === 'baseline') {
      return await handleQualityBaseline(rootDir, options);
    }
    if (action === 'check') {
      return await handleQualityCheck(rootDir, options);
    }
    throw new Error(
      `STARCODE_QUALITY_ACTION_INVALID: unknown action "${action}" (expected check, baseline, or init)`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) {
      console.log(JSON.stringify({ error: message }, null, 2));
    } else {
      console.error(`✗  ${message}`);
    }
    return QUALITY_EXIT_INVALID;
  }
}

async function handleQualityInit(
  rootDir: string,
  options: QualityCliOptions,
): Promise<number> {
  const targetRel = options.config ?? DEFAULT_POLICY_REL_PATH;
  const safe = await assertSafeLocalFile(rootDir, targetRel, false);
  if (existsSync(safe.absPath) && !options.force) {
    throw new Error(
      `STARCODE_QUALITY_CONFIG_EXISTS: ${safe.relPath} already exists (pass --force to overwrite)`,
    );
  }
  const policy = defaultQualityPolicy();
  await mkdir(path.dirname(safe.absPath), { recursive: true });
  await writeFile(safe.absPath, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  if (options.json) {
    console.log(
      JSON.stringify(
        { status: 'initialized', path: safe.relPath, policy },
        null,
        2,
      ),
    );
  } else {
    console.log(`Initialized Starcode quality policy at ${safe.relPath}`);
  }
  return QUALITY_EXIT_OK;
}

async function handleQualityBaseline(
  rootDir: string,
  options: QualityCliOptions,
): Promise<number> {
  const existing = await loadBaselineAllowingNewWrite(
    rootDir,
    options.baseline,
    Boolean(options.write && !options.ratchet),
  );
  if (!options.write && !options.ratchet) {
    return reportExistingBaseline(existing, Boolean(options.json));
  }
  const checkOutput = await runCodeQualityCheck(rootDir, {
    scope: 'all',
    configPath: options.config,
    ignoreBaseline: true,
    includeToolInspection: false,
  });
  const saved = await saveQualityBaseline({
    projectRoot: rootDir,
    findings: checkOutput.rawFindings,
    targetPath: options.baseline ?? existing.baselinePath ?? undefined,
    ratchetOnly: Boolean(options.ratchet && !options.write),
    existing: existing.baseline,
    reason: options.reason,
  });
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          status: options.ratchet ? 'ratcheted' : 'recorded',
          path: saved.path,
          summary: saved.baseline.summary,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `Saved quality baseline to ${saved.path} (${saved.baseline.summary.totalEntries} entries across ${saved.baseline.summary.filesWithDebt} files).`,
    );
  }
  return QUALITY_EXIT_OK;
}

async function loadBaselineAllowingNewWrite(
  rootDir: string,
  explicitPath: string | undefined,
  allowMissingExplicit: boolean,
): Promise<Awaited<ReturnType<typeof loadQualityBaseline>>> {
  try {
    return await loadQualityBaseline(rootDir, explicitPath);
  } catch (error) {
    if (
      allowMissingExplicit &&
      error instanceof Error &&
      error.message.startsWith('STARCODE_QUALITY_BASELINE_NOT_FOUND:')
    ) {
      return { baseline: null, baselinePath: null };
    }
    throw error;
  }
}

function reportExistingBaseline(
  existing: Awaited<ReturnType<typeof loadQualityBaseline>>,
  asJson: boolean,
): number {
  if (!existing.baseline) {
    if (asJson) {
      console.log(
        JSON.stringify(
          { status: 'absent', baselinePath: null, entries: 0 },
          null,
          2,
        ),
      );
    } else {
      console.log(
        'No quality baseline exists yet. Use `starcode quality baseline --write` to record legacy debt.',
      );
    }
    return QUALITY_EXIT_OK;
  }
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          status: 'present',
          baselinePath: existing.baselinePath,
          baseline: existing.baseline,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `Quality baseline: ${existing.baselinePath} (${existing.baseline.summary.totalEntries} entries across ${existing.baseline.summary.filesWithDebt} files)`,
    );
  }
  return QUALITY_EXIT_OK;
}

async function handleQualityCheck(
  rootDir: string,
  options: QualityCliOptions,
): Promise<number> {
  const scope = parseScopeOption(options.scope, options.base, options.file);
  const failOn = parseFailOnOption(options.failOn);
  const selectedTools = parseToolsCsv(options.tools);

  const { report } = await runCodeQualityCheck(rootDir, {
    scope,
    ...(options.base ? { baseRef: options.base } : {}),
    ...(options.file && options.file.length > 0 ? { files: options.file } : {}),
    ...(failOn ? { failOn } : {}),
    ...(options.config ? { configPath: options.config } : {}),
    ...(options.baseline ? { baselinePath: options.baseline } : {}),
    ignoreBaseline: Boolean(options.noBaseline),
    runTools: Boolean(options.runTools),
    ...(selectedTools ? { selectedTools } : {}),
  });

  const executionChecks = options.emitExecutionChecks
    ? buildExecutionPolicyChecks(report.toolChecks)
    : undefined;

  if (options.json) {
    console.log(
      JSON.stringify(
        executionChecks ? { ...report, executionChecks } : report,
        null,
        2,
      ),
    );
  } else {
    console.log(formatQualityReportText(report));
  }
  return report.gate.passed ? QUALITY_EXIT_OK : QUALITY_EXIT_BLOCKED;
}

export interface QualityProbeInput {
  head: string;
  changeDigest: string;
  base?: string;
  files?: string[];
  config?: string;
  baseline?: string;
  runTools?: boolean;
  tools?: QualityToolDimension[];
  failOn?: QualityFailOn;
}

export interface QualityProbeReportPayload {
  version: 1;
  head: string;
  changeDigest: string;
  report: QualityReport;
}

export async function runQualityProbe(
  rootDir: string,
  input: unknown,
): Promise<{
  report: ProofFile;
  gate: QualityReport['gate'];
  summary: QualityReport['summary'];
  mandatoryReviewTargets: QualityReport['mandatoryReviewTargets'];
  coverageGaps: QualityReport['coverageGaps'];
}> {
  const parsed = validateQualityProbeInput(input);
  const { report } = await runCodeQualityCheck(rootDir, {
    scope: parsed.files || parsed.base ? 'changed' : 'all',
    ...(parsed.base ? { baseRef: parsed.base } : {}),
    ...(parsed.files ? { files: parsed.files } : {}),
    ...(parsed.config ? { configPath: parsed.config } : {}),
    ...(parsed.baseline ? { baselinePath: parsed.baseline } : {}),
    ...(parsed.failOn ? { failOn: parsed.failOn } : {}),
    runTools: Boolean(parsed.runTools),
    ...(parsed.tools ? { selectedTools: parsed.tools } : {}),
  });

  const directory = `.starcode/local/quality-probes/${randomUUID()}`;
  const reportRelPath = `${directory}/report.json`;
  const payload: QualityProbeReportPayload = {
    version: 1,
    head: parsed.head,
    changeDigest: parsed.changeDigest,
    report,
  };
  const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await mkdir(path.join(rootDir, directory), { recursive: true });
  await writeFile(path.join(rootDir, reportRelPath), bytes, { flag: 'wx' });

  if (!report.gate.passed) {
    throw new Error(
      `STARCODE_QUALITY_PROBE_FAILED: ${report.gate.blockingCount} blocking finding(s) (${report.gate.reasons.slice(0, 3).join('; ')})`,
    );
  }
  return {
    report: { path: reportRelPath, sha256 },
    gate: report.gate,
    summary: report.summary,
    mandatoryReviewTargets: report.mandatoryReviewTargets,
    coverageGaps: report.coverageGaps,
  };
}

export async function verifyQualityProbeReceipt(
  rootDir: string,
  ref: ProofFile,
  expected: { head: string; changeDigest: string },
): Promise<QualityReport> {
  if (
    !/^\.starcode\/local\/quality-probes\/[a-f0-9-]+\/report\.json$/.test(
      ref.path,
    )
  ) {
    throw new Error('STARCODE_QUALITY_PROOF_PATH_INVALID');
  }
  const bytes = await localBytes(rootDir, ref.path, 16 * 1024 * 1024);
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== ref.sha256) {
    throw new Error('STARCODE_PROOF_FILE_CHANGED');
  }
  const parsed = JSON.parse(
    bytes.toString('utf8'),
  ) as Partial<QualityProbeReportPayload>;
  if (
    parsed.version !== 1 ||
    parsed.head !== expected.head ||
    parsed.changeDigest !== expected.changeDigest ||
    !parsed.report ||
    parsed.report.schemaVersion !== 1
  ) {
    throw new Error('STARCODE_QUALITY_PROOF_STALE');
  }
  if (!parsed.report.gate?.passed || parsed.report.gate.blockingCount > 0) {
    throw new Error('STARCODE_QUALITY_PROOF_FAILED');
  }
  const { policy } = await loadQualityPolicy(rootDir);
  assertReceiptGateNotWeakened(parsed.report.gate.failOn, policy.gate.failOn);
  return parsed.report;
}

function assertReceiptGateNotWeakened(
  receiptFailOn: QualityFailOn,
  policyFailOn: QualityFailOn,
): void {
  if (receiptFailOn === 'none') {
    throw new Error(
      'STARCODE_QUALITY_PROOF_WEAK_GATE: failOn=none is rejected',
    );
  }
  if (policyFailOn === 'none') return;
  if (
    QUALITY_SEVERITY_RANK[receiptFailOn] < QUALITY_SEVERITY_RANK[policyFailOn]
  ) {
    throw new Error(
      `STARCODE_QUALITY_PROOF_WEAK_GATE: receipt failOn=${receiptFailOn} is weaker than policy failOn=${policyFailOn}`,
    );
  }
}

const PROBE_INPUT_KEYS = new Set([
  'head',
  'changeDigest',
  'base',
  'files',
  'config',
  'baseline',
  'runTools',
  'tools',
  'failOn',
]);

function validateQualityProbeInput(raw: unknown): QualityProbeInput {
  const obj = assertQualityProbeRecord(raw);
  const head = String(obj.head ?? '');
  const changeDigest = String(obj.changeDigest ?? '');
  if (
    !/^[a-f0-9]{40,64}$/.test(head) ||
    !/^sha256:[a-f0-9]{64}$/.test(changeDigest)
  ) {
    throw new Error('STARCODE_QUALITY_PROBE_BINDING_INVALID');
  }
  const files = parseOptionalProbeFiles(obj.files);
  const failOn =
    obj.failOn !== undefined
      ? parseFailOnOption(String(obj.failOn))
      : undefined;
  const tools = parseOptionalProbeTools(obj.tools);
  return buildQualityProbeInput(obj, {
    head,
    changeDigest,
    files,
    failOn,
    tools,
  });
}

function assertQualityProbeRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('STARCODE_QUALITY_PROBE_INPUT_INVALID');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!PROBE_INPUT_KEYS.has(key)) {
      throw new Error(
        `STARCODE_QUALITY_PROBE_INPUT_INVALID: unknown key ${key}`,
      );
    }
  }
  return obj;
}

function parseOptionalProbeFiles(val: unknown): string[] | undefined {
  if (val === undefined) return undefined;
  const valid =
    Array.isArray(val) &&
    val.every((f) => typeof f === 'string' && f.trim() && !f.includes('\0'));
  if (!valid) throw new Error('STARCODE_QUALITY_PROBE_INPUT_INVALID: files');
  return val as string[];
}

function parseOptionalProbeTools(
  val: unknown,
): QualityToolDimension[] | undefined {
  if (val === undefined) return undefined;
  const csv = Array.isArray(val) ? val.join(',') : String(val);
  return parseToolsCsv(csv);
}

function buildQualityProbeInput(
  obj: Record<string, unknown>,
  core: {
    head: string;
    changeDigest: string;
    files?: string[];
    failOn?: QualityFailOn;
    tools?: QualityToolDimension[];
  },
): QualityProbeInput {
  return {
    head: core.head,
    changeDigest: core.changeDigest,
    ...(typeof obj.base === 'string' && obj.base.trim()
      ? { base: obj.base.trim() }
      : {}),
    ...(core.files ? { files: core.files } : {}),
    ...(typeof obj.config === 'string' ? { config: obj.config } : {}),
    ...(typeof obj.baseline === 'string' ? { baseline: obj.baseline } : {}),
    ...(typeof obj.runTools === 'boolean' ? { runTools: obj.runTools } : {}),
    ...(core.tools ? { tools: core.tools } : {}),
    ...(core.failOn ? { failOn: core.failOn } : {}),
  };
}

export function registerQualityCommands(program: Command): void {
  registerMainQualityCommand(program);
  registerProbeQualityCommand(program);
}

function registerMainQualityCommand(program: Command): void {
  program
    .command('quality [action]')
    .description(
      'Run multi-language code quality gate, manage ratchet baseline, or initialize policy (check, baseline, init)',
    )
    .option('--scope <mode>', 'Scan scope: all or changed')
    .option('--base <ref>', 'Git base ref for changed-file quality comparison')
    .option(
      '--file <path>',
      'Explicit repository-relative file to check (repeatable)',
      (val: string, prev: string[] = []) => [...prev, val],
    )
    .option(
      '--fail-on <severity>',
      'Blocking severity gate: P0, P1, P2, or none (default: policy or P1)',
    )
    .option('--config <path>', 'Explicit project-local quality policy JSON')
    .option('--baseline <path>', 'Explicit project-local quality baseline JSON')
    .option('--no-baseline', 'Ignore recorded baseline debt during gate check')
    .option(
      '--run-tools',
      'Execute detected project lint, format, typecheck, build, test, coverage, and audit tools',
    )
    .option('--tools <csv>', 'Comma-separated tool dimensions')
    .option('--write', 'baseline action: record current debt snapshot')
    .option('--ratchet', 'baseline action: tighten existing baseline')
    .option('--reason <text>', 'Audit reason when recording a baseline')
    .option('--force', 'init action: overwrite existing quality policy file')
    .option(
      '--emit-execution-checks',
      'Include detected execution-policy check contracts in JSON output',
    )
    .option('--json', 'Output structured JSON report')
    .action(async (action, opts, cmd: Command) => {
      process.exitCode = await invokeQualityAction(action, opts, cmd);
    });
}

function invokeQualityAction(
  action: string | undefined,
  opts: Omit<QualityCliOptions, 'baseline'> & { baseline?: string | boolean },
  cmd: Command,
): Promise<number> {
  const rawArgs =
    cmd.parent && 'rawArgs' in cmd.parent && Array.isArray(cmd.parent.rawArgs)
      ? cmd.parent.rawArgs
      : [];
  const noBaseline =
    rawArgs.includes('--no-baseline') || opts.baseline === false;
  return qualityCommand(process.cwd(), action ?? 'check', {
    ...opts,
    baseline: typeof opts.baseline === 'string' ? opts.baseline : undefined,
    noBaseline,
  });
}

function registerProbeQualityCommand(program: Command): void {
  program
    .command('probe-quality')
    .description(
      'Capture a tamper-evident code quality and toolchain receipt bound to HEAD and changeDigest',
    )
    .requiredOption(
      '--file <path>',
      'JSON input with head, changeDigest, optional base/files/runTools/tools/failOn',
    )
    .option('--json', 'Output as JSON')
    .action(async (opts: { file: string }) => {
      try {
        const raw = JSON.parse(await readFile(opts.file, 'utf8')) as unknown;
        console.log(
          JSON.stringify(await runQualityProbe(process.cwd(), raw), null, 2),
        );
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
}

function parseScopeOption(
  scope: string | undefined,
  base: string | undefined,
  files: string[] | undefined,
): QualityScopeMode {
  if (scope === undefined) {
    return base || (files && files.length > 0) ? 'changed' : 'all';
  }
  if (scope !== 'all' && scope !== 'changed') {
    throw new Error(
      `STARCODE_QUALITY_SCOPE_INVALID: "${scope}" (expected all or changed)`,
    );
  }
  return scope;
}

function parseFailOnOption(
  failOn: string | undefined,
): QualityFailOn | undefined {
  if (failOn === undefined) return undefined;
  const normalized =
    failOn.toLowerCase() === 'none' ? 'none' : failOn.toUpperCase();
  if (!['P0', 'P1', 'P2', 'none'].includes(normalized)) {
    throw new Error(
      `STARCODE_QUALITY_FAIL_ON_INVALID: "${failOn}" (expected P0, P1, P2, or none)`,
    );
  }
  return normalized as QualityFailOn;
}

function parseToolsCsv(
  csv: string | undefined,
): QualityToolDimension[] | undefined {
  if (!csv) return undefined;
  const parts = csv
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  for (const p of parts) {
    if (!QUALITY_TOOL_DIMENSIONS.includes(p as QualityToolDimension)) {
      throw new Error(`STARCODE_QUALITY_TOOL_UNKNOWN: "${p}"`);
    }
  }
  return parts as QualityToolDimension[];
}
