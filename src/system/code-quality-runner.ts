import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExecutionCheck } from '../context/execution-ledger.js';
import type {
  QualityPolicyConfig,
  QualityToolCheckResult,
  QualityToolDimension,
  RawQualityFinding,
} from './code-quality-types.js';

export function executeToolArgv(input: {
  projectRoot: string;
  dimension: QualityToolDimension;
  ecosystem: string;
  argv: string[];
  timeoutMs: number;
}): Promise<QualityToolCheckResult> {
  const started = Date.now();
  const resolved = resolveSpawnTarget(input.projectRoot, input.argv);
  return new Promise((resolve) => {
    execFile(
      resolved.command,
      resolved.args,
      {
        cwd: input.projectRoot,
        timeout: input.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        shell: resolved.useShell,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolve(
          formatSpawnOutcome({
            input,
            durationMs: Date.now() - started,
            error,
            stdout,
            stderr,
          }),
        );
      },
    );
  });
}

function formatSpawnOutcome(params: {
  input: {
    dimension: QualityToolDimension;
    ecosystem: string;
    argv: string[];
  };
  durationMs: number;
  error: Error | null;
  stdout: string;
  stderr: string;
}): QualityToolCheckResult {
  const { input, durationMs, error, stdout, stderr } = params;
  if (!error) {
    return {
      dimension: input.dimension,
      ecosystem: input.ecosystem,
      status: 'passed',
      argv: input.argv,
      exitCode: 0,
      durationMs,
      detail: summarizeToolOutput(stdout, stderr, 'Passed'),
    };
  }
  const errObj = error as NodeJS.ErrnoException & { code?: number | string };
  if (errObj.code === 'ENOENT') {
    return {
      dimension: input.dimension,
      ecosystem: input.ecosystem,
      status: 'tool_unavailable',
      argv: input.argv,
      exitCode: null,
      durationMs,
      detail: `Executable "${input.argv[0] ?? ''}" was not found.`,
    };
  }
  const code = typeof errObj.code === 'number' ? errObj.code : 1;
  return {
    dimension: input.dimension,
    ecosystem: input.ecosystem,
    status: 'failed',
    argv: input.argv,
    exitCode: code,
    durationMs,
    detail: summarizeToolOutput(stderr, stdout, `Exited with code ${code}`),
  };
}

function resolveSpawnTarget(
  projectRoot: string,
  argv: string[],
): { command: string; args: string[]; useShell: boolean } {
  const head = argv[0] ?? '';
  const tail = argv.slice(1);
  if (head === 'npm') {
    const npmCli = resolveNpmCliJs();
    if (npmCli) {
      return {
        command: process.execPath,
        args: [npmCli, ...tail],
        useShell: false,
      };
    }
  }
  const localOrPath = resolveLocalOrPathBin(projectRoot, head) ?? head;
  const isWinCmd =
    process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(localOrPath);
  if (isWinCmd) {
    for (const arg of [localOrPath, ...tail]) {
      if (/[&|<>^%\r\n\0]/.test(arg)) {
        throw new Error('STARCODE_QUALITY_TOOL_ARGV_UNSAFE');
      }
    }
  }
  return { command: localOrPath, args: tail, useShell: isWinCmd };
}

export function resolveNpmCliJs(): string | null {
  if (process.env.npm_execpath && existsSync(process.env.npm_execpath)) {
    return process.env.npm_execpath;
  }
  const adjacent = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  return existsSync(adjacent) ? adjacent : null;
}

export async function checkSavedCoverageThreshold(
  projectRoot: string,
  policy: QualityPolicyConfig,
  toolChecks: QualityToolCheckResult[],
  findings: RawQualityFinding[],
): Promise<void> {
  const pct = await readCoveragePercentage(projectRoot);
  if (pct !== null) {
    const covCheck = toolChecks.find((c) => c.dimension === 'coverage');
    if (covCheck) covCheck.coveragePercent = pct;
  }
  const minCov = policy.gate.minCoveragePercent;
  if (minCov === null) return;
  if (pct === null) {
    if (policy.gate.failOnMissingRequiredTools) {
      findings.push({
        ruleId: 'coverage-threshold',
        category: 'toolchain',
        severity: 'P1',
        file: 'coverage',
        line: 1,
        metric: 0,
        threshold: minCov,
        message: `Coverage minimum ${minCov}% is configured, but no coverage report (coverage-summary.json / lcov.info) was found.`,
        suggestion:
          'Run the project coverage command so coverage artifacts are generated.',
      });
    }
    return;
  }
  if (pct < minCov) {
    findings.push({
      ruleId: 'coverage-threshold',
      category: 'toolchain',
      severity: 'P1',
      file: 'coverage',
      line: 1,
      metric: pct,
      threshold: minCov,
      message: `Line coverage ${pct}% is below configured minimum ${minCov}%.`,
      suggestion:
        'Add meaningful behavioral tests for uncovered branches and modules.',
    });
  }
}

async function readCoveragePercentage(
  projectRoot: string,
): Promise<number | null> {
  const summaryJson = path.join(
    projectRoot,
    'coverage',
    'coverage-summary.json',
  );
  if (existsSync(summaryJson)) {
    try {
      const parsed = JSON.parse(await readFile(summaryJson, 'utf8')) as {
        total?: { lines?: { pct?: number } };
      };
      const pct = parsed.total?.lines?.pct;
      if (typeof pct === 'number' && Number.isFinite(pct)) return pct;
    } catch {
      // Malformed coverage-summary.json falls back to lcov.info parsing.
    }
  }
  const lcovPath = path.join(projectRoot, 'coverage', 'lcov.info');
  if (!existsSync(lcovPath)) return null;
  const text = await readFile(lcovPath, 'utf8').catch(() => '');
  let lf = 0;
  let lh = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('LF:')) lf += Number(line.slice(3)) || 0;
    else if (line.startsWith('LH:')) lh += Number(line.slice(3)) || 0;
  }
  return lf > 0 ? Math.round((lh / lf) * 1000) / 10 : null;
}

export function buildExecutionPolicyChecks(
  toolChecks: readonly QualityToolCheckResult[],
  acceptanceId = 'AC-1',
): ExecutionCheck[] {
  const checks: ExecutionCheck[] = [];
  for (const item of toolChecks) {
    if (!item.argv || !item.argv.length) continue;
    if (item.status === 'unconfigured' || item.status === 'tool_unavailable') {
      continue;
    }
    checks.push({
      id: `${item.ecosystem}-${item.dimension}`,
      acceptanceIds: [acceptanceId],
      argv: item.argv,
      cwd: '.',
      surface: 'component',
    });
  }
  return checks;
}

export function resolveLocalOrPathBin(
  projectRoot: string,
  bin: string,
): string | null {
  const exts =
    process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  const localHit = findProjectLocalBin(projectRoot, bin, exts);
  if (localHit) return localHit;
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function findProjectLocalBin(
  projectRoot: string,
  bin: string,
  exts: readonly string[],
): string | null {
  for (const ext of exts) {
    const candidates = [
      path.join(projectRoot, 'node_modules', '.bin', `${bin}${ext}`),
      path.join(projectRoot, '.venv', 'Scripts', `${bin}${ext}`),
      path.join(projectRoot, '.venv', 'bin', `${bin}${ext}`),
    ];
    const found = candidates.find((c) => existsSync(c));
    if (found) return found;
  }
  return null;
}

export function isBinaryAvailable(projectRoot: string, bin: string): boolean {
  if (bin === 'npm' && resolveNpmCliJs()) return true;
  return resolveLocalOrPathBin(projectRoot, bin) !== null;
}

function summarizeToolOutput(
  primary: string,
  secondary: string,
  fallback: string,
): string {
  const raw = (primary.trim() || secondary.trim()).replace(/\s+/g, ' ');
  return raw ? raw.slice(0, 240) : fallback;
}
