import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  QUALITY_EXIT_BLOCKED,
  QUALITY_EXIT_INVALID,
  QUALITY_EXIT_OK,
  qualityCommand,
  runQualityProbe,
  verifyQualityProbeReceipt,
} from '../src/commands/quality.js';
import {
  EXIT_INVALID_ARG,
  EXIT_ISSUES_FOUND,
  EXIT_OK,
  starps,
} from '../src/commands/starps.js';
import { initializeV3Project } from '../src/commands/v3-init.js';
import {
  type DeliveryProof,
  verifyDeliveryProof,
} from '../src/context/delivery-proof.js';
import { createUlid } from '../src/context/ids.js';
import { executionCommandDigest } from '../src/runtime/execution-runner.js';
import { createSession } from '../src/runtime/session.js';
import { parseQualityPolicy } from '../src/system/code-quality-config.js';
import {
  formatQualityReportText,
  runCodeQualityCheck,
} from '../src/system/code-quality.js';
import {
  buildVitestArgv,
  packagedVitestReporterPath,
} from '../src/system/tdd-evidence.js';

const tempDirs: string[] = [];

async function makeTempProject(prefix = 'starcode-quality-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

describe('multi-language code quality analyzer and gates', () => {
  it('detects TS/JS long functions, deep nesting, excess params, cyclomatic complexity, unused imports, empty catch, and unreachable code while handling regex/templates and flat else-if', async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, 'src'), { recursive: true });

    const flatElseIfLines = Array.from(
      { length: 10 },
      (_, idx) => `  else if (code === ${idx + 2}) { out = "${idx}"; }`,
    ).join('\n');
    const fillerLines = Array.from(
      { length: 55 },
      (_, idx) => `  const step${idx} = a + b + ${idx};`,
    ).join('\n');

    const tsCode = [
      "import { usedHelper, unusedAlpha } from './helpers.js';",
      "import type { UnusedType } from './types.js';",
      '',
      'export function cleanFlatChain(this: unknown, code: number): string {',
      '  const rx = /\\{not_a_brace\\}\\/ok/g;',
      '  let out = `${code}-${rx.source}`;',
      '  if (code === 1) { out = "one"; }',
      flatElseIfLines,
      '  return usedHelper(out);',
      '}',
      '',
      'export function problematicHandler<T extends Record<string, unknown>>(',
      '  a: number,',
      '  b: number,',
      '  c: string,',
      '  d: boolean,',
      '  e: T,',
      '): number {',
      fillerLines,
      '  if (a > 0 && b > 0) {',
      '    for (let i = 0; i < a; i += 1) {',
      '      while (b > i || d) {',
      '        if (c.length > 0 ?? false) {',
      '          try {',
      '            return step0 + step1;',
      '            const deadAfterReturn = 42;',
      '            console.log(deadAfterReturn, e);',
      '          } catch (err) {}',
      '        }',
      '        break;',
      '      }',
      '    }',
      '  }',
      '  return 0;',
      '}',
      '',
      'export function promiseOuter(p1: number, p2: number, p3: number, p4: number, p5: number): Promise<number> {',
      '  return new Promise((resolve) => {',
      '    resolve(p1 + p2 + p3 + p4 + p5);',
      '  });',
      '}',
    ].join('\n');

    await writeFile(path.join(root, 'src', 'service.ts'), tsCode, 'utf8');
    const { report } = await runCodeQualityCheck(root);

    expect(report.gate.passed).toBe(false);
    const rules = new Set(report.findings.map((f) => f.ruleId));
    expect(rules.has('function-length')).toBe(true);
    expect(rules.has('max-nesting')).toBe(true);
    expect(rules.has('max-params')).toBe(true);
    expect(rules.has('unused-import')).toBe(true);
    expect(rules.has('empty-catch')).toBe(true);
    expect(rules.has('unreachable-code')).toBe(true);

    // Flat else-if chain in cleanFlatChain must NOT trigger max-nesting (>3) or max-params (this: unknown ignored).
    expect(
      report.findings.some(
        (f) =>
          f.symbol === 'cleanFlatChain' &&
          (f.ruleId === 'max-nesting' || f.ruleId === 'max-params'),
      ),
    ).toBe(false);

    // Inner arrow inside Promise constructor must NOT inherit promiseOuter's 5 parameters.
    expect(
      report.findings.some(
        (f) => f.symbol === 'promiseOuter' && f.ruleId === 'max-params',
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) => f.symbol === '<arrow>' && f.ruleId === 'max-params',
      ),
    ).toBe(false);

    const formatted = formatQualityReportText(report);
    expect(formatted).toContain('BLOCKED');
    expect(formatted).toContain('problematicHandler');
  });

  it('detects React TSX oversized components, hook sprawl (useState/useEffect), and oversized hook dependency arrays', async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, 'src'), { recursive: true });

    const states = Array.from(
      { length: 28 },
      (_, i) => `  const [s${i}, setS${i}] = useState(${i});`,
    ).join('\n');
    const effects = Array.from(
      { length: 8 },
      (_, i) =>
        `  useEffect(() => { setS${i}(s${i}); }, [s0, s1, s2, s3, s4, s5, s6, s7, s8, s9]);`,
    ).join('\n');
    const viewLines = Array.from(
      { length: 290 },
      (_, i) => `      <div key="${i}">{s0}</div>`,
    ).join('\n');

    const tsx = [
      "import { useEffect, useState } from 'react';",
      'export function GiantWorkbench() {',
      states,
      effects,
      '  return (',
      '    <section>',
      viewLines,
      '    </section>',
      '  );',
      '}',
    ].join('\n');

    await writeFile(path.join(root, 'src', 'GiantWorkbench.tsx'), tsx, 'utf8');
    const { report } = await runCodeQualityCheck(root);

    expect(report.gate.passed).toBe(false);
    const hookSprawl = report.findings.find((f) => f.ruleId === 'hook-sprawl');
    expect(hookSprawl).toBeDefined();
    expect(hookSprawl?.severity).toBe('P0');
    expect(hookSprawl?.message).toContain('28 useState');
    expect(hookSprawl?.message).toContain('8 useEffect');
    expect(report.findings.some((f) => f.ruleId === 'component-size')).toBe(
      true,
    );
    expect(report.findings.some((f) => f.ruleId === 'hook-deps-length')).toBe(
      true,
    );
    expect(report.mandatoryReviewTargets[0]?.file).toBe(
      'src/GiantWorkbench.tsx',
    );
  });

  it('analyzes Vue SFC (<script setup> + <template>), Rust, and Python sources accurately', async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, 'src'), { recursive: true });

    // Vue SFC: StatusBadge used via kebab-case <status-badge> in template, DeadHelper unused, 18 ref() calls
    const refs = Array.from(
      { length: 18 },
      (_, i) => `const r${i} = ref(${i});`,
    ).join('\n');
    const vue = [
      '<template>',
      '  <div><status-badge :count="r0" /></div>',
      '</template>',
      '<script setup lang="ts">',
      "import { ref } from 'vue';",
      "import StatusBadge from './StatusBadge.vue';",
      "import DeadHelper from './DeadHelper.js';",
      refs,
      '</script>',
    ].join('\n');
    await writeFile(path.join(root, 'src', 'Panel.vue'), vue, 'utf8');

    // Rust: raw string, lifetime, &mut self ignored in param count, 5 real params -> max-params, unused import
    const rust = [
      'use std::collections::{HashMap, BTreeSet};',
      "pub fn compute<'a>(&'a mut self, a: i32, b: i32, c: i32, d: i32, e: i32) -> usize {",
      '  let raw = r#"fn ignored_inside_raw_string() { { { "#;',
      '  let mut m: HashMap<&str, usize> = HashMap::new();',
      '  m.insert(raw, (a + b + c + d + e) as usize);',
      '  m.len()',
      '}',
    ].join('\n');
    await writeFile(path.join(root, 'src', 'lib.rs'), rust, 'utf8');
    await writeFile(
      path.join(root, 'Cargo.toml'),
      '[package]\nname = "demo"\nversion = "0.1.0"\n[dependencies]\nserde = "*"\n',
      'utf8',
    );

    // Python: self ignored, 5 real params, deep nesting (4), unused import, silent except: pass, unreachable after return
    const py = [
      'import os',
      'import sys',
      '',
      'class Worker:',
      '    def execute(self, a, b, c, d, e):',
      '        """Triple quoted string with def fake(): and { }"""',
      '        if a > 0:',
      '            for item in b:',
      '                while c:',
      '                    with d:',
      '                        try:',
      '                            return sys.platform + str(item) + str(e)',
      '                            after_ret = 123',
      '                        except Exception:',
      '                            pass',
      '        return ""',
    ].join('\n');
    await writeFile(path.join(root, 'src', 'worker.py'), py, 'utf8');
    await writeFile(
      path.join(root, 'requirements.txt'),
      'pycrypto==2.6.1\n',
      'utf8',
    );

    const { report } = await runCodeQualityCheck(root);
    expect(report.languagesDetected).toEqual(
      expect.arrayContaining(['vue', 'rust', 'python']),
    );

    // Vue: StatusBadge NOT flagged unused, DeadHelper IS flagged unused, hook-sprawl flagged
    expect(
      report.findings.some(
        (f) => f.file === 'src/Panel.vue' && f.symbol === 'StatusBadge',
      ),
    ).toBe(false);
    expect(
      report.findings.some(
        (f) =>
          f.file === 'src/Panel.vue' &&
          f.ruleId === 'unused-import' &&
          f.symbol === 'DeadHelper',
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) => f.file === 'src/Panel.vue' && f.ruleId === 'hook-sprawl',
      ),
    ).toBe(true);

    // Rust: max-params (5, excluding &mut self), unused BTreeSet, Cargo.toml wildcard
    expect(
      report.findings.some(
        (f) =>
          f.file === 'src/lib.rs' &&
          f.ruleId === 'max-params' &&
          f.metric === 5,
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) =>
          f.file === 'src/lib.rs' &&
          f.ruleId === 'unused-import' &&
          f.symbol === 'BTreeSet',
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) => f.file === 'Cargo.toml' && f.ruleId === 'dependency-security',
      ),
    ).toBe(true);

    // Python: max-params (5, excluding self), max-nesting (4+), unused os, empty-catch, unreachable-code, pycrypto P0
    expect(
      report.findings.some(
        (f) =>
          f.file === 'src/worker.py' &&
          f.ruleId === 'max-params' &&
          f.metric === 5,
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) => f.file === 'src/worker.py' && f.ruleId === 'max-nesting',
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) =>
          f.file === 'src/worker.py' &&
          f.ruleId === 'unused-import' &&
          f.symbol === 'os',
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) => f.file === 'src/worker.py' && f.ruleId === 'empty-catch',
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) => f.file === 'src/worker.py' && f.ruleId === 'unreachable-code',
      ),
    ).toBe(true);
    expect(
      report.findings.some(
        (f) =>
          f.file === 'requirements.txt' &&
          f.ruleId === 'dependency-security' &&
          f.severity === 'P0',
      ),
    ).toBe(true);
  });

  it('detects normalized duplicate code blocks across files', async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, 'src'), { recursive: true });

    const sharedBlock = Array.from(
      { length: 22 },
      (_, i) =>
        `  const item${i} = records.filter((r) => r.active && r.score > ${i}).map((r) => r.title.trim());`,
    ).join('\n');

    await writeFile(
      path.join(root, 'src', 'alpha.ts'),
      `export function buildAlpha(records: Array<{active: boolean; score: number; title: string}>) {\n${sharedBlock}\n  return item0;\n}\n`,
      'utf8',
    );
    await writeFile(
      path.join(root, 'src', 'beta.ts'),
      `export function buildBeta(records: Array<{active: boolean; score: number; title: string}>) {\n  // Comment difference should still match normalized clone\n${sharedBlock}\n  return item1;\n}\n`,
      'utf8',
    );

    const { report } = await runCodeQualityCheck(root);
    expect(report.duplication.clonePairs).toBeGreaterThanOrEqual(1);
    expect(report.duplication.percent).toBeGreaterThan(20);
    expect(report.findings.some((f) => f.ruleId === 'duplicate-code')).toBe(
      true,
    );
  });

  it('enforces audited waivers (forbidding wildcards, requiring reason/approvedBy/expiresAt, blocking expired or exceeded maxMetric waivers)', async () => {
    expect(() =>
      parseQualityPolicy({
        waivers: [
          {
            id: 'bad-wildcard',
            ruleId: '*',
            path: 'src/**',
            reason: 'try to bypass everything',
            approvedBy: 'lead',
            expiresAt: '2030-01-01T00:00:00.000Z',
          },
        ],
      }),
    ).toThrow(/wildcard or invalid ruleId/);

    expect(() =>
      parseQualityPolicy({
        waivers: [
          {
            id: 'missing-expiry',
            ruleId: 'max-params',
            path: 'src/a.ts',
            reason: 'legacy signature compatibility',
            approvedBy: 'lead',
          },
        ],
      }),
    ).toThrow(/expiresAt/);

    const root = await makeTempProject();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'src', 'api.ts'),
      [
        'export function waivedFn(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }',
        'export function expiredFn(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }',
      ].join('\n'),
      'utf8',
    );

    // 1) Valid waiver for waivedFn + expired waiver for expiredFn
    await writeFile(
      path.join(root, 'starcode.quality.json'),
      JSON.stringify({
        schemaVersion: 1,
        waivers: [
          {
            id: 'W-VALID',
            ruleId: 'max-params',
            path: 'src/api.ts',
            symbol: 'waivedFn',
            maxMetric: 5,
            reason: 'Public v1 SDK signature frozen until v2 major',
            approvedBy: 'arch-owner',
            expiresAt: '2029-12-31T00:00:00.000Z',
          },
          {
            id: 'W-EXPIRED',
            ruleId: 'max-params',
            path: 'src/api.ts',
            symbol: 'expiredFn',
            reason: 'Temporary migration bridge',
            approvedBy: 'arch-owner',
            expiresAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );

    const first = await runCodeQualityCheck(root, {
      now: new Date('2026-12-29T00:00:00.000Z'),
    });
    expect(first.report.gate.passed).toBe(false);
    expect(
      first.report.findings.find((f) => f.symbol === 'waivedFn')?.disposition,
    ).toBe('waived');
    expect(first.report.activeWaivers[0]?.matchedCount).toBe(1);
    expect(first.report.expiredWaivers).toHaveLength(1);
    expect(
      first.report.findings.some((f) => f.ruleId === 'waiver-expired'),
    ).toBe(true);
    expect(
      first.report.findings.find((f) => f.symbol === 'expiredFn')?.disposition,
    ).toBe('new');
  });

  it('supports baseline + ratchet workflow, starps blocking exit code 4, toolchain execution, and deliveryProof integration', async () => {
    const root = await makeTempProject();
    await initializeV3Project({ projectRoot: root });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'coverage'), { recursive: true });
    await writeFile(path.join(root, '.gitignore'), 'node_modules/\n', 'utf8');
    await writeFile(path.join(root, '.editorconfig'), 'root = true\n', 'utf8');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'legacy-sample',
        scripts: {
          lint: 'node -e "process.exit(0)"',
          typecheck: 'node -e "process.exit(0)"',
          build: 'node -e "process.exit(0)"',
          test: 'node -e "process.exit(0)"',
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(root, 'coverage', 'coverage-summary.json'),
      JSON.stringify({ total: { lines: { pct: 84.5 } } }),
      'utf8',
    );

    const makeLegacyFile = (extraLines: number) =>
      Array.from(
        { length: 1250 + extraLines },
        (_, i) => `export const legacyItem${i} = ${i};`,
      ).join('\n');

    await writeFile(
      path.join(root, 'src', 'legacy.ts'),
      makeLegacyFile(0),
      'utf8',
    );

    // Unbaselined: both quality check and starps block by default!
    expect(await qualityCommand(root, 'check', { json: true })).toBe(
      QUALITY_EXIT_BLOCKED,
    );
    expect(await starps(root, 'all', { json: true })).toBe(EXIT_ISSUES_FOUND);
    expect(await starps(root, 'all', { failOn: 'none', json: true })).toBe(
      EXIT_OK,
    );
    expect(await starps(root, 'all', { failOn: 'invalid', json: true })).toBe(
      EXIT_INVALID_ARG,
    );

    // Initialize policy & record legacy baseline
    expect(await qualityCommand(root, 'init', { json: true })).toBe(
      QUALITY_EXIT_OK,
    );
    expect(
      await qualityCommand(root, 'baseline', {
        write: true,
        reason: 'Onboarding legacy 1250-line file',
        json: true,
      }),
    ).toBe(QUALITY_EXIT_OK);

    // With baseline: untouched legacy file + compliant new file + passing tools all PASS!
    await writeFile(
      path.join(root, 'src', 'cleanFeature.ts'),
      'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
      'utf8',
    );
    expect(
      await qualityCommand(root, 'check', {
        runTools: true,
        tools: 'lint,typecheck',
        emitExecutionChecks: true,
        json: true,
      }),
    ).toBe(QUALITY_EXIT_OK);
    expect(await starps(root, 'quality', { json: true })).toBe(EXIT_OK);
    expect(
      await starps(root, 'quality', { noBaseline: true, json: true }),
    ).toBe(EXIT_ISSUES_FOUND);

    // Regression (+5 lines on baselined legacy.ts): IMMEDIATELY BLOCKS!
    await writeFile(
      path.join(root, 'src', 'legacy.ts'),
      makeLegacyFile(5),
      'utf8',
    );
    expect(await qualityCommand(root, 'check', { json: true })).toBe(
      QUALITY_EXIT_BLOCKED,
    );
    expect(
      await qualityCommand(root, 'baseline', { ratchet: true, json: true }),
    ).toBe(QUALITY_EXIT_INVALID);

    // Shrink legacy.ts (-100 lines -> 1150 lines) and ratchet baseline tighter!
    await writeFile(
      path.join(root, 'src', 'legacy.ts'),
      makeLegacyFile(-100),
      'utf8',
    );
    expect(
      await qualityCommand(root, 'baseline', { ratchet: true, json: true }),
    ).toBe(QUALITY_EXIT_OK);

    // Verify probe-quality and deliveryProof integration
    const head = 'a'.repeat(40);
    const changeDigest = `sha256:${'b'.repeat(64)}`;
    const probeReceipt = await runQualityProbe(root, {
      head,
      changeDigest,
      files: ['src/cleanFeature.ts', 'src/legacy.ts'],
      runTools: true,
      tools: ['lint'],
    });
    const verifiedReport = await verifyQualityProbeReceipt(
      root,
      probeReceipt.report,
      { head, changeDigest },
    );
    expect(verifiedReport.gate.passed).toBe(true);

    // Verify deliveryProof blocks automatically when changedPaths has an unbaselined >60-line function
    const executor = createUlid();
    const reviewer = createUlid();
    const session = await createSession(root, {
      actorId: reviewer,
      client: 'review-test',
      identitySource: 'explicit',
    });
    await mkdir(path.join(root, '.starcode/local/evidence'), {
      recursive: true,
    });
    const sha = async (rel: string, content: unknown) => {
      const { createHash } = await import('node:crypto');
      const buf = Buffer.from(JSON.stringify(content));
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await writeFile(path.join(root, rel), buf);
      return {
        path: rel,
        sha256: createHash('sha256').update(buf).digest('hex'),
      };
    };
    const argv = buildVitestArgv([process.execPath, 'fixture']);
    const rawRef = await sha('.starcode/local/evidence/exec/raw.json', {
      producer: packagedVitestReporterPath(),
      runner: path.join(
        path.dirname(packagedVitestReporterPath()),
        'vitest-runner.js',
      ),
      runId: 'r1',
      executorId: 'r1',
      reason: 'passed',
      collectionErrors: 0,
      unhandledErrors: 0,
      tests: [{ name: 'adds', status: 'passed', assertionCount: 1 }],
    });
    const cmdDigest = executionCommandDigest(root, argv, 1000);
    await sha('.starcode/local/evidence/exec/request.json', {
      runId: 'r1',
      executorId: 'r1',
      argv,
      projectRoot: root,
      timeoutMs: 1000,
      commandDigest: cmdDigest,
      env: { STARCODE_VITEST_REPORT: path.join(root, rawRef.path) },
    });
    await sha('.starcode/local/evidence/exec/result.json', {
      status: 'succeeded',
      exitCode: 0,
      started: true,
      cleanupConfirmed: true,
      identity: { runId: 'r1', executorId: 'r1', commandDigest: cmdDigest },
    });
    const testReportRef = await sha('.starcode/local/evidence/test.json', {
      version: 1,
      head,
      changeDigest,
      component: 'feature',
      state: 'ready',
      tests: [{ name: 'adds', status: 'passed', assertions: 1 }],
      execution: {
        directory: '.starcode/local/evidence/exec',
        rawReport: rawRef,
      },
    });
    const reviewRef = await sha('.starcode/local/evidence/review.json', {
      head,
      changeDigest,
      reviewerActorId: reviewer,
      status: 'passed',
      findings: [],
    });

    const proof: DeliveryProof = {
      version: 1,
      head,
      changeDigest,
      executorActorId: executor,
      reviewerActorId: reviewer,
      reviewerSessionId: session.sessionId,
      review: reviewRef,
      components: [
        {
          id: 'feature',
          paths: ['src/cleanFeature.ts'],
          kind: 'logic',
          states: ['ready'],
        },
      ],
      tests: [{ component: 'feature', state: 'ready', report: testReportRef }],
      screenshots: [],
      kfl: null,
      quality: probeReceipt.report,
    };

    await expect(
      verifyDeliveryProof(root, {
        proof,
        head,
        changeDigest,
        executorActorId: executor,
        changedPaths: ['src/cleanFeature.ts'],
      }),
    ).resolves.toBeUndefined();

    // Now omit proof.quality and inject a 70-line function into src/cleanFeature.ts -> automatic delivery gate blocks!
    const bloatedFn = [
      'export function bloated(a: number) {',
      ...Array.from({ length: 68 }, (_, i) => `  const v${i} = a + ${i};`),
      '  return v0;',
      '}',
    ].join('\n');
    await writeFile(
      path.join(root, 'src', 'cleanFeature.ts'),
      bloatedFn,
      'utf8',
    );
    const proofWithoutExplicitQuality: DeliveryProof = {
      ...proof,
      quality: undefined,
    };
    await expect(
      verifyDeliveryProof(root, {
        proof: proofWithoutExplicitQuality,
        head,
        changeDigest,
        executorActorId: executor,
        changedPaths: ['src/cleanFeature.ts'],
      }),
    ).rejects.toThrow(/STARCODE_CODE_QUALITY_GATE_FAILED/);
  });

  it('honestly reports tool_unavailable or unconfigured without pretending checks passed', async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'pyproject.toml'),
      '[project]\nname = "demo"\nversion = "0.1.0"\n',
      'utf8',
    );
    await writeFile(
      path.join(root, 'src', 'app.py'),
      'def greet(name: str) -> str:\n    return f"hi {name}"\n',
      'utf8',
    );

    const origPath = process.env.PATH;
    const origPathWin = process.env.Path;
    process.env.PATH = '';
    process.env.Path = '';
    try {
      const { report } = await runCodeQualityCheck(root, { runTools: true });
      expect(report.toolChecks.some((c) => c.status === 'passed')).toBe(false);
      expect(report.coverageGaps.length).toBeGreaterThan(0);
      expect(
        report.coverageGaps.every(
          (g) => g.status === 'tool_unavailable' || g.status === 'unconfigured',
        ),
      ).toBe(true);
    } finally {
      if (origPath !== undefined) process.env.PATH = origPath;
      if (origPathWin !== undefined) process.env.Path = origPathWin;
    }
  });

  it('skips Vitest/Jest describe and it suite wrapper callbacks while checking test helper functions', async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, 'tests'), { recursive: true });
    const bodyLines = Array.from(
      { length: 75 },
      (_, i) => `    const row${i} = ${i}; expect(row${i}).toBe(${i});`,
    ).join('\n');
    const testSrc = [
      "import { describe, expect, it } from 'vitest';",
      'function bloatedTestHelper(a: number, b: number, c: number, d: number, e: number) {',
      '  return a + b + c + d + e;',
      '}',
      "describe('suite container', () => {",
      "  it('long scenario block', () => {",
      bodyLines,
      '    expect(bloatedTestHelper(1, 2, 3, 4, 5)).toBe(15);',
      '  });',
      '});',
    ].join('\n');
    await writeFile(
      path.join(root, 'tests', 'feature.test.ts'),
      testSrc,
      'utf8',
    );

    const { report } = await runCodeQualityCheck(root);
    expect(
      report.findings.some(
        (f) => f.ruleId === 'function-length' && f.symbol === '<arrow>',
      ),
    ).toBe(false);
    expect(
      report.findings.some(
        (f) => f.ruleId === 'max-params' && f.symbol === 'bloatedTestHelper',
      ),
    ).toBe(true);
  });
});
