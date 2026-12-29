import { existsSync } from 'node:fs';
import path from 'node:path';
import { readSafeProjectTextFile } from './code-quality-config.js';
import {
  checkSavedCoverageThreshold,
  executeToolArgv,
  isBinaryAvailable,
  resolveLocalOrPathBin,
} from './code-quality-runner.js';
import {
  QUALITY_TOOL_DIMENSIONS,
  type QualityCoverageGap,
  type QualityPolicyConfig,
  type QualityToolCheckResult,
  type QualityToolDimension,
  type RawQualityFinding,
} from './code-quality-types.js';

export { buildExecutionPolicyChecks } from './code-quality-runner.js';
export { scanDependencySecurity } from './code-quality-security.js';

interface DiscoveredToolSpec {
  dimension: QualityToolDimension;
  ecosystem: string;
  argv: string[] | null;
  available: boolean;
  configured: boolean;
  detail: string;
}

interface FallbackBinOption {
  bin: string;
  args: string[];
  configFiles?: string[];
}

interface NodeDiscoveryContext {
  projectRoot: string;
  scripts: Record<string, string>;
  pm: string;
  pmAvail: boolean;
  hasVue: boolean;
}

const GAP_STATUSES = new Set([
  'unconfigured',
  'tool_unavailable',
  'configured_not_run',
]);

export async function inspectAndRunProjectTools(input: {
  projectRoot: string;
  policy: QualityPolicyConfig;
  runTools: boolean;
  selectedTools?: readonly QualityToolDimension[];
  timeoutMs?: number;
}): Promise<{
  toolChecks: QualityToolCheckResult[];
  coverageGaps: QualityCoverageGap[];
  findings: RawQualityFinding[];
}> {
  const discovered = await discoverProjectToolSpecs(
    input.projectRoot,
    input.policy,
  );
  const selected = new Set(input.selectedTools ?? QUALITY_TOOL_DIMENSIONS);
  const toolChecks: QualityToolCheckResult[] = [];
  const coverageGaps: QualityCoverageGap[] = [];
  const findings: RawQualityFinding[] = [];
  const requiredSet = new Set(input.policy.gate.requiredTools);

  for (const spec of discovered) {
    if (!selected.has(spec.dimension)) continue;
    const outcome = await evaluateSingleToolSpec({
      spec,
      projectRoot: input.projectRoot,
      runTools: input.runTools,
      timeoutMs: input.timeoutMs ?? 120_000,
    });
    toolChecks.push(outcome);
    recordToolGapsAndFindings({
      outcome,
      requiredSet,
      policy: input.policy,
      coverageGaps,
      findings,
    });
  }

  await checkSavedCoverageThreshold(
    input.projectRoot,
    input.policy,
    toolChecks,
    findings,
  );
  return { toolChecks, coverageGaps, findings };
}

function recordToolGapsAndFindings(input: {
  outcome: QualityToolCheckResult;
  requiredSet: ReadonlySet<QualityToolDimension>;
  policy: QualityPolicyConfig;
  coverageGaps: QualityCoverageGap[];
  findings: RawQualityFinding[];
}): void {
  const { outcome } = input;
  if (GAP_STATUSES.has(outcome.status)) {
    const gapStatus = outcome.status as QualityCoverageGap['status'];
    input.coverageGaps.push({
      dimension: `${outcome.ecosystem}:${outcome.dimension}`,
      status: gapStatus,
      detail: outcome.detail,
    });
    if (
      input.requiredSet.has(outcome.dimension) &&
      input.policy.gate.failOnMissingRequiredTools &&
      outcome.status !== 'configured_not_run'
    ) {
      input.findings.push({
        ruleId: 'toolchain-check',
        category: 'toolchain',
        severity: 'P1',
        file: '.',
        line: 1,
        symbol: outcome.dimension,
        metric: 1,
        threshold: 0,
        message: `Required tool "${outcome.dimension}" is ${outcome.status}: ${outcome.detail}`,
        suggestion: `Install or configure "${outcome.dimension}" or update quality-policy.json.`,
      });
    }
  }
  if (outcome.status === 'failed') {
    input.findings.push({
      ruleId: 'toolchain-check',
      category: 'toolchain',
      severity: 'P0',
      file: '.',
      line: 1,
      symbol: outcome.dimension,
      metric: outcome.exitCode ?? 1,
      threshold: 0,
      message: `Project ${outcome.dimension} check (${outcome.ecosystem}) failed: ${outcome.detail}`,
      suggestion: `Fix errors reported by "${(outcome.argv ?? []).join(' ')}" and rerun.`,
    });
  }
}

async function discoverProjectToolSpecs(
  projectRoot: string,
  policy: QualityPolicyConfig,
): Promise<DiscoveredToolSpec[]> {
  const specs: DiscoveredToolSpec[] = [];
  const hasNode = existsSync(path.join(projectRoot, 'package.json'));
  const hasRust = existsSync(path.join(projectRoot, 'Cargo.toml'));
  const hasPython =
    existsSync(path.join(projectRoot, 'pyproject.toml')) ||
    existsSync(path.join(projectRoot, 'requirements.txt'));

  if (hasNode) specs.push(...(await discoverNodeTools(projectRoot)));
  if (hasRust) specs.push(...discoverRustTools(projectRoot));
  if (hasPython) specs.push(...discoverPythonTools(projectRoot));

  if (!hasNode && !hasRust && !hasPython) {
    for (const dim of QUALITY_TOOL_DIMENSIONS) {
      specs.push({
        dimension: dim,
        ecosystem: 'generic',
        argv: null,
        available: false,
        configured: false,
        detail:
          'No supported project manifest (package.json, Cargo.toml, pyproject.toml) detected.',
      });
    }
  }
  return applyPolicyToolOverrides(projectRoot, specs, policy);
}

async function discoverNodeTools(
  projectRoot: string,
): Promise<DiscoveredToolSpec[]> {
  const pkgText =
    (await readSafeProjectTextFile(projectRoot, 'package.json')) ?? '{}';
  let pkg: {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } = {};
  try {
    pkg = JSON.parse(pkgText) as typeof pkg;
  } catch {
    // Malformed package.json leaves script discovery empty without crashing.
  }
  const pm = detectNodePackageManager(projectRoot);
  return buildNodeToolSpecList({
    projectRoot,
    scripts: pkg.scripts ?? {},
    pm,
    pmAvail: isBinaryAvailable(projectRoot, pm),
    hasVue: Boolean(pkg.dependencies?.vue || pkg.devDependencies?.vue),
  });
}

function buildNodeToolSpecList(
  ctx: NodeDiscoveryContext,
): DiscoveredToolSpec[] {
  const typecheckFallbacks: FallbackBinOption[] = ctx.hasVue
    ? [
        { bin: 'vue-tsc', args: ['--noEmit'], configFiles: ['tsconfig.json'] },
        { bin: 'tsc', args: ['--noEmit'], configFiles: ['tsconfig.json'] },
      ]
    : [{ bin: 'tsc', args: ['--noEmit'], configFiles: ['tsconfig.json'] }];

  return [
    resolveNodeScriptOrBin(ctx, 'lint', ['lint'], NODE_LINT_FALLBACKS),
    resolveNodeScriptOrBin(
      ctx,
      'format',
      ['format:check', 'check:format'],
      NODE_FORMAT_FALLBACKS,
    ),
    resolveNodeScriptOrBin(
      ctx,
      'typecheck',
      ['typecheck', 'check:types', 'type-check'],
      typecheckFallbacks,
    ),
    resolveNodeScriptOrBin(ctx, 'build', ['build'], []),
    resolveNodeScriptOrBin(ctx, 'test', ['test'], NODE_TEST_FALLBACKS),
    resolveNodeScriptOrBin(ctx, 'coverage', ['test:coverage', 'coverage'], []),
    discoverNodeSecurityAudit(ctx.projectRoot, ctx.pm, ctx.pmAvail),
  ];
}

const NODE_LINT_FALLBACKS: FallbackBinOption[] = [
  {
    bin: 'biome',
    args: ['check', '.'],
    configFiles: ['biome.json', 'biome.jsonc'],
  },
  {
    bin: 'eslint',
    args: ['.'],
    configFiles: [
      'eslint.config.js',
      'eslint.config.mjs',
      '.eslintrc.js',
      '.eslintrc.json',
    ],
  },
];

const NODE_FORMAT_FALLBACKS: FallbackBinOption[] = [
  {
    bin: 'biome',
    args: ['format', '.'],
    configFiles: ['biome.json', 'biome.jsonc'],
  },
  {
    bin: 'prettier',
    args: ['--check', '.'],
    configFiles: ['.prettierrc', '.prettierrc.json', 'prettier.config.js'],
  },
];

const NODE_TEST_FALLBACKS: FallbackBinOption[] = [
  {
    bin: 'vitest',
    args: ['run'],
    configFiles: ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js'],
  },
];

function resolveNodeScriptOrBin(
  ctx: NodeDiscoveryContext,
  dimension: QualityToolDimension,
  scriptNames: readonly string[],
  fallbackBins: readonly FallbackBinOption[],
): DiscoveredToolSpec {
  for (const s of scriptNames) {
    const val = ctx.scripts[s];
    if (val && !val.includes('no test specified')) {
      return {
        dimension,
        ecosystem: 'node',
        argv: [ctx.pm, 'run', s],
        available: ctx.pmAvail,
        configured: true,
        detail: ctx.pmAvail
          ? `Configured via package.json script "${s}".`
          : `Script "${s}" exists but "${ctx.pm}" is not available in PATH.`,
      };
    }
  }
  return resolveNodeFallbackBin(ctx.projectRoot, dimension, fallbackBins);
}

function resolveNodeFallbackBin(
  projectRoot: string,
  dimension: QualityToolDimension,
  fallbackBins: readonly FallbackBinOption[],
): DiscoveredToolSpec {
  for (const fb of fallbackBins) {
    const cfgOk =
      !fb.configFiles ||
      fb.configFiles.some((f) => existsSync(path.join(projectRoot, f)));
    if (!cfgOk) continue;
    const resolved = resolveLocalOrPathBin(projectRoot, fb.bin);
    return {
      dimension,
      ecosystem: 'node',
      argv: [resolved ?? fb.bin, ...fb.args],
      available: Boolean(resolved),
      configured: true,
      detail: resolved
        ? `Auto-detected ${fb.bin}.`
        : `Config for ${fb.bin} found, but binary "${fb.bin}" is not installed.`,
    };
  }
  return {
    dimension,
    ecosystem: 'node',
    argv: null,
    available: false,
    configured: false,
    detail: `No ${dimension} script or tool configuration found in Node project.`,
  };
}

function discoverNodeSecurityAudit(
  projectRoot: string,
  pm: string,
  pmAvail: boolean,
): DiscoveredToolSpec {
  const lockfiles = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
  const hasLock = lockfiles.some((f) => existsSync(path.join(projectRoot, f)));
  if (!hasLock) {
    return {
      dimension: 'security_audit',
      ecosystem: 'node',
      argv: null,
      available: false,
      configured: false,
      detail: 'No lockfile found for dependency vulnerability audit.',
    };
  }
  const argv =
    pm === 'yarn'
      ? ['yarn', 'npm', 'audit', '--severity', 'high']
      : [pm, 'audit', '--audit-level=high'];
  return {
    dimension: 'security_audit',
    ecosystem: 'node',
    argv,
    available: pmAvail,
    configured: true,
    detail: pmAvail
      ? `Lockfile vulnerability audit via ${pm}.`
      : `Lockfile present, but ${pm} binary is unavailable.`,
  };
}

function discoverRustTools(projectRoot: string): DiscoveredToolSpec[] {
  const cargo = isBinaryAvailable(projectRoot, 'cargo');
  const cargoAudit = isBinaryAvailable(projectRoot, 'cargo-audit');
  const cargoLlvmCov = isBinaryAvailable(projectRoot, 'cargo-llvm-cov');
  return [
    makeRustSpec(
      'lint',
      ['cargo', 'clippy', '--all-targets', '--', '-D', 'warnings'],
      cargo,
      'Rust clippy lints.',
    ),
    makeRustSpec(
      'format',
      ['cargo', 'fmt', '--all', '--', '--check'],
      cargo,
      'Rust rustfmt check.',
    ),
    makeRustSpec(
      'typecheck',
      ['cargo', 'check', '--all-targets'],
      cargo,
      'Rust cargo check.',
    ),
    makeRustSpec('build', ['cargo', 'build'], cargo, 'Rust cargo build.'),
    makeRustSpec('test', ['cargo', 'test'], cargo, 'Rust cargo test.'),
    makeRustOptionalSpec(
      'coverage',
      ['cargo', 'llvm-cov', '--no-report'],
      cargo && cargoLlvmCov,
      cargoLlvmCov
        ? 'cargo-llvm-cov coverage.'
        : 'cargo-llvm-cov not installed; Rust coverage not covered.',
    ),
    makeRustOptionalSpec(
      'security_audit',
      ['cargo', 'audit'],
      cargo && cargoAudit,
      cargoAudit
        ? 'cargo-audit Advisory DB scan.'
        : 'cargo-audit not installed; Cargo.lock CVE scan not covered.',
    ),
  ];
}

function makeRustSpec(
  dimension: QualityToolDimension,
  argv: string[],
  cargoAvail: boolean,
  okDetail: string,
): DiscoveredToolSpec {
  return makeRustOptionalSpec(
    dimension,
    argv,
    cargoAvail,
    cargoAvail ? okDetail : 'cargo binary not found in PATH.',
  );
}

function makeRustOptionalSpec(
  dimension: QualityToolDimension,
  argv: string[],
  available: boolean,
  detail: string,
): DiscoveredToolSpec {
  return {
    dimension,
    ecosystem: 'rust',
    argv,
    available,
    configured: true,
    detail,
  };
}

function discoverPythonTools(projectRoot: string): DiscoveredToolSpec[] {
  const py = detectPythonInterpreter(projectRoot);
  const bin = (name: string, args: string[], label: string) => {
    const resolved = resolveLocalOrPathBin(projectRoot, name);
    return resolved ? { argv: [resolved, ...args], label } : null;
  };
  return [
    pickPythonPairTool(
      'lint',
      bin('ruff', ['check', '.'], 'Python ruff check.'),
      bin('flake8', ['.'], 'Python flake8.'),
      'Neither ruff nor flake8 is installed.',
    ),
    pickPythonPairTool(
      'format',
      bin('ruff', ['format', '--check', '.'], 'Python ruff format --check.'),
      bin('black', ['--check', '.'], 'Python black --check.'),
      'Neither ruff nor black formatter is installed.',
    ),
    pickPythonPairTool(
      'typecheck',
      bin('pyright', [], 'Python pyright.'),
      bin('mypy', ['.'], 'Python mypy.'),
      'Neither pyright nor mypy typechecker is installed.',
    ),
    pickPythonPairTool(
      'test',
      py
        ? {
            argv: [py, '-I', '-m', 'pytest', '-q'],
            label: `Python pytest via ${py}.`,
          }
        : null,
      null,
      'Python interpreter not found in PATH.',
    ),
    unconfiguredPythonCoverageSpec(),
    pickPythonPairTool(
      'security_audit',
      bin('pip-audit', [], 'Python pip-audit.'),
      null,
      'pip-audit not installed; Python dependency CVE audit not covered.',
    ),
  ];
}

function unconfiguredPythonCoverageSpec(): DiscoveredToolSpec {
  return {
    dimension: 'coverage',
    ecosystem: 'python',
    argv: null,
    available: false,
    configured: false,
    detail:
      'No explicit Python coverage runner configured in quality-policy.json.',
  };
}

function detectPythonInterpreter(projectRoot: string): string | null {
  if (isBinaryAvailable(projectRoot, 'python')) return 'python';
  if (isBinaryAvailable(projectRoot, 'python3')) return 'python3';
  return null;
}

function pickPythonPairTool(
  dimension: QualityToolDimension,
  primary: { argv: string[]; label: string } | null,
  secondary: { argv: string[]; label: string } | null,
  missingDetail: string,
): DiscoveredToolSpec {
  const chosen = primary ?? secondary;
  return {
    dimension,
    ecosystem: 'python',
    argv: chosen ? chosen.argv : null,
    available: Boolean(chosen),
    configured: Boolean(chosen),
    detail: chosen ? chosen.label : missingDetail,
  };
}

function applyPolicyToolOverrides(
  projectRoot: string,
  specs: DiscoveredToolSpec[],
  policy: QualityPolicyConfig,
): DiscoveredToolSpec[] {
  const byDim = new Map<string, DiscoveredToolSpec>();
  for (const s of specs) {
    byDim.set(`${s.ecosystem}:${s.dimension}`, s);
  }
  for (const [dim, override] of Object.entries(policy.tools) as Array<
    [
      QualityToolDimension,
      NonNullable<QualityPolicyConfig['tools'][QualityToolDimension]>,
    ]
  >) {
    if (override.disabled) {
      for (const [k, v] of byDim) {
        if (v.dimension === dim) byDim.delete(k);
      }
      continue;
    }
    const firstBin = override.argv?.[0];
    if (override.argv && firstBin) {
      const avail =
        existsSync(path.resolve(projectRoot, firstBin)) ||
        isBinaryAvailable(projectRoot, firstBin);
      byDim.set(`custom:${dim}`, {
        dimension: dim,
        ecosystem: 'custom',
        argv: override.argv,
        available: avail,
        configured: true,
        detail: `Configured in quality-policy.json (${override.argv.join(' ')}).`,
      });
    }
  }
  return [...byDim.values()];
}

async function evaluateSingleToolSpec(input: {
  spec: DiscoveredToolSpec;
  projectRoot: string;
  runTools: boolean;
  timeoutMs: number;
}): Promise<QualityToolCheckResult> {
  const { spec } = input;
  if (!spec.configured || !spec.argv) {
    return buildStaticToolResult(spec, 'unconfigured', null, spec.detail);
  }
  if (!spec.available) {
    return buildStaticToolResult(
      spec,
      'tool_unavailable',
      spec.argv,
      spec.detail,
    );
  }
  if (!input.runTools) {
    return buildStaticToolResult(
      spec,
      'configured_not_run',
      spec.argv,
      `${spec.detail} (pass --run-tools to execute)`,
    );
  }
  return executeToolArgv({
    projectRoot: input.projectRoot,
    dimension: spec.dimension,
    ecosystem: spec.ecosystem,
    argv: spec.argv,
    timeoutMs: input.timeoutMs,
  });
}

function buildStaticToolResult(
  spec: DiscoveredToolSpec,
  status: QualityToolCheckResult['status'],
  argv: string[] | null,
  detail: string,
): QualityToolCheckResult {
  return {
    dimension: spec.dimension,
    ecosystem: spec.ecosystem,
    status,
    argv,
    exitCode: null,
    durationMs: null,
    detail,
  };
}

function detectNodePackageManager(projectRoot: string): string {
  if (existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(projectRoot, 'yarn.lock'))) return 'yarn';
  if (
    existsSync(path.join(projectRoot, 'bun.lock')) ||
    existsSync(path.join(projectRoot, 'bun.lockb'))
  ) {
    return 'bun';
  }
  return 'npm';
}
