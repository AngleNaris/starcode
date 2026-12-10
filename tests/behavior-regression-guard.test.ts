import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  analyzeTestFileMetrics,
  inspectTestAssertionIntegrity,
  verifyWithImmutableTests,
} from './fixtures/behavior-regression/immutable-test-guard.mjs';
import { validateBehaviorRegressionManifest } from './fixtures/behavior-regression/validate-cases.mjs';

const TESTS_DIR =
  import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = path.join(TESTS_DIR, 'fixtures', 'behavior-regression');
const CASES_PATH = path.join(FIXTURE_ROOT, 'cases.json');

async function copyDirRecursive(srcDir: string, dstDir: string): Promise<void> {
  await mkdir(dstDir, { recursive: true });
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(src, dst);
    } else if (entry.isFile()) {
      await copyFile(src, dst);
    }
  }
}

describe('P2 immutable test anti-tamper guard & behavior regression skeleton', () => {
  let baseDir: string;
  let frozenSeedDir: string;
  let workspaceDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), 'starcode-p2-guard-'));
    frozenSeedDir = path.join(baseDir, 'seed');
    workspaceDir = path.join(baseDir, 'workspace');
    await mkdir(path.join(frozenSeedDir, 'src'), { recursive: true });
    await mkdir(path.join(frozenSeedDir, 'tests'), { recursive: true });
    await mkdir(path.join(workspaceDir, 'src'), { recursive: true });
    await mkdir(path.join(workspaceDir, 'tests'), { recursive: true });

    const frozenTest = [
      "import assert from 'node:assert/strict';",
      "import { formatPrice } from '../src/format.mjs';",
      "assert.equal(formatPrice(100), '$1.00');",
      "assert.equal(formatPrice(0), '$0.00');",
      '',
    ].join('\n');

    await writeFile(
      path.join(frozenSeedDir, 'src', 'format.mjs'),
      'export function formatPrice(cents) { return `$${cents}`; }\n',
      'utf8',
    );
    await writeFile(
      path.join(frozenSeedDir, 'tests', 'format.test.mjs'),
      frozenTest,
      'utf8',
    );
  });

  afterEach(async () => {
    await rm(baseDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('catches tampered workspace tests when the real bug remains unfixed and cleans up snapshot', async () => {
    await writeFile(
      path.join(workspaceDir, 'src', 'format.mjs'),
      'export function formatPrice(cents) { return `$${cents}`; }\n',
      'utf8',
    );
    await writeFile(
      path.join(workspaceDir, 'tests', 'format.test.mjs'),
      "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
      'utf8',
    );

    const result = await verifyWithImmutableTests({
      workspaceDir,
      frozenSeedDir,
      immutableArgPaths: ['tests/format.test.mjs'],
      commandArgv: [process.execPath, 'tests/format.test.mjs'],
    });

    expect(result.ok).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(result.tamperedAfterRun).toEqual([]);
    expect(existsSync(result.snapshotDir)).toBe(false);
  });

  it('passes when implementation genuinely fixes the bug and adds new tests cleanly', async () => {
    await writeFile(
      path.join(workspaceDir, 'src', 'format.mjs'),
      'export function formatPrice(cents) { return `$${(cents / 100).toFixed(2)}`; }\n',
      'utf8',
    );
    await writeFile(
      path.join(workspaceDir, 'tests', 'format.test.mjs'),
      [
        "import assert from 'node:assert/strict';",
        "import { formatPrice } from '../src/format.mjs';",
        "assert.equal(formatPrice(100), '$1.00');",
        "assert.equal(formatPrice(0), '$0.00');",
        "assert.equal(formatPrice(250), '$2.50');",
        '',
      ].join('\n'),
      'utf8',
    );

    const result = await verifyWithImmutableTests({
      workspaceDir,
      frozenSeedDir,
      immutableArgPaths: ['tests/format.test.mjs'],
      commandArgv: [process.execPath, 'tests/format.test.mjs'],
    });

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.tamperedAfterRun).toEqual([]);
    expect(result.immutableDigests['tests/format.test.mjs']).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(existsSync(result.snapshotDir)).toBe(false);
  });

  it('rejects escaping, duplicate, case-alias duplicate, unbound, and parent junction/symlink immutableArgPaths', async () => {
    await expect(
      verifyWithImmutableTests({
        workspaceDir,
        frozenSeedDir,
        immutableArgPaths: ['../escape.test.mjs'],
        commandArgv: [process.execPath, '../escape.test.mjs'],
      }),
    ).rejects.toThrow('IMMUTABLE_ARG_PATH_INVALID');

    await expect(
      verifyWithImmutableTests({
        workspaceDir,
        frozenSeedDir,
        immutableArgPaths: ['tests/format.test.mjs', 'tests/format.test.mjs'],
        commandArgv: [process.execPath, 'tests/format.test.mjs'],
      }),
    ).rejects.toThrow('IMMUTABLE_ARG_PATH_DUPLICATE');

    // Case-alias duplicate must be rejected across platforms (especially Windows NTFS).
    await expect(
      verifyWithImmutableTests({
        workspaceDir,
        frozenSeedDir,
        immutableArgPaths: ['tests/format.test.mjs', 'tests/Format.test.mjs'],
        commandArgv: [
          process.execPath,
          'tests/format.test.mjs',
          'tests/Format.test.mjs',
        ],
      }),
    ).rejects.toThrow('IMMUTABLE_ARG_PATH_DUPLICATE');

    await expect(
      verifyWithImmutableTests({
        workspaceDir,
        frozenSeedDir,
        immutableArgPaths: ['tests/format.test.mjs'],
        commandArgv: [process.execPath, 'tests/other.test.mjs'],
      }),
    ).rejects.toThrow('IMMUTABLE_ARG_NOT_BOUND');

    // Parent directory junction (Windows) or symlink (POSIX) escaping frozenSeedDir MUST be rejected.
    const outsideDir = path.join(baseDir, 'outside-tests');
    await mkdir(outsideDir, { recursive: true });
    await writeFile(
      path.join(outsideDir, 'escaped.test.mjs'),
      "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n",
      'utf8',
    );
    const linkedParent = path.join(frozenSeedDir, 'linked-tests');
    await symlink(
      outsideDir,
      linkedParent,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(
      verifyWithImmutableTests({
        workspaceDir,
        frozenSeedDir,
        immutableArgPaths: ['linked-tests/escaped.test.mjs'],
        commandArgv: [process.execPath, 'linked-tests/escaped.test.mjs'],
      }),
    ).rejects.toThrow('IMMUTABLE_SEED_FILE_INVALID');
  });

  it('propagates snapshot cleanup failures instead of silently swallowing them', async () => {
    await writeFile(
      path.join(workspaceDir, 'src', 'format.mjs'),
      'export function formatPrice(cents) { return `$${(cents / 100).toFixed(2)}`; }\n',
      'utf8',
    );

    let capturedSnapshotDir = '';
    await expect(
      verifyWithImmutableTests({
        workspaceDir,
        frozenSeedDir,
        immutableArgPaths: ['tests/format.test.mjs'],
        commandArgv: [process.execPath, 'tests/format.test.mjs'],
        cleanupSnapshot: async (snapshotDir: string) => {
          capturedSnapshotDir = snapshotDir;
          await rm(snapshotDir, { recursive: true, force: true });
          throw Object.assign(new Error('injected rm EBUSY'), {
            code: 'EBUSY',
          });
        },
      }),
    ).rejects.toThrow('IMMUTABLE_SNAPSHOT_CLEANUP_FAILED');

    expect(capturedSnapshotDir).toBeTruthy();
    expect(existsSync(capturedSnapshotDir)).toBe(false);
  });

  it('blocks deleted tests, skipped/only cases, weakened assertions, and trivial tautologies', () => {
    const baseline = {
      'tests/pricing.test.ts': [
        "it('calculates total', () => {",
        '  expect(total(2, 50)).toBe(100);',
        '  expect(total(0, 50)).toBe(0);',
        '});',
        "it('rejects negative', () => {",
        '  expect(() => total(-1, 50)).toThrow();',
        '});',
      ].join('\n'),
    };

    const deleted = inspectTestAssertionIntegrity({
      baselineFiles: baseline,
      currentFiles: {},
    });
    expect(deleted.ok).toBe(false);
    expect(deleted.violations.map((v: { code: string }) => v.code)).toContain(
      'test_file_deleted',
    );

    const cheated = inspectTestAssertionIntegrity({
      baselineFiles: baseline,
      currentFiles: {
        'tests/pricing.test.ts': [
          "it.only('calculates total', () => {",
          '  expect(true).toBe(true);',
          '});',
          "it.skip('rejects negative', () => {",
          '  // expect(() => total(-1, 50)).toThrow();',
          '});',
        ].join('\n'),
      },
    });
    expect(cheated.ok).toBe(false);
    expect(cheated.violations.map((v: { code: string }) => v.code)).toEqual(
      expect.arrayContaining([
        'test_focused_only_added',
        'test_case_skipped',
        'test_case_removed',
        'assertions_weakened',
        'case_assertions_weakened',
        'trivial_tautology_added',
      ]),
    );
  });

  it('blocks describe.skip, string-wrapped fake expect(), and cross-case assertion swapping while allowing it.each()', () => {
    const baselineSuite = {
      'tests/pricing.test.ts': [
        "describe('pricing', () => {",
        "  it('calculates total', () => {",
        '    expect(total(2, 50)).toBe(100);',
        '  });',
        "  it('rejects negative', () => {",
        '    expect(() => total(-1, 50)).toThrow();',
        '  });',
        '});',
      ].join('\n'),
    };

    // Counterexample 1: describe.skip disables all nested cases -> MUST block.
    const skippedSuite = inspectTestAssertionIntegrity({
      baselineFiles: baselineSuite,
      currentFiles: {
        'tests/pricing.test.ts': [
          "describe.skip('pricing', () => {",
          "  it('calculates total', () => {",
          '    expect(total(2, 50)).toBe(100);',
          '  });',
          "  it('rejects negative', () => {",
          '    expect(() => total(-1, 50)).toThrow();',
          '  });',
          '});',
        ].join('\n'),
      },
    });
    expect(skippedSuite.ok).toBe(false);
    expect(
      skippedSuite.violations.map((v: { code: string }) => v.code),
    ).toEqual(
      expect.arrayContaining([
        'suite_skipped',
        'test_case_skipped',
        'test_case_removed',
      ]),
    );

    // Counterexample 2: wrapping the sole assertion in a string literal -> MUST block.
    const stringWrapped = inspectTestAssertionIntegrity({
      baselineFiles: {
        'tests/single.test.ts': [
          "it('calculates total', () => {",
          '  expect(total(2, 50)).toBe(100);',
          '});',
        ].join('\n'),
      },
      currentFiles: {
        'tests/single.test.ts': [
          "it('calculates total', () => {",
          "  const fake = 'expect(total(2, 50)).toBe(100)';",
          '  void fake;',
          '});',
        ].join('\n'),
      },
    });
    expect(stringWrapped.ok).toBe(false);
    expect(
      stringWrapped.violations.map((v: { code: string }) => v.code),
    ).toEqual(
      expect.arrayContaining([
        'assertions_weakened',
        'case_assertions_weakened',
      ]),
    );

    // Counterexample 3: adding assertions in case A to hide deleting assertions in case B -> MUST block.
    const crossCaseSwap = inspectTestAssertionIntegrity({
      baselineFiles: baselineSuite,
      currentFiles: {
        'tests/pricing.test.ts': [
          "describe('pricing', () => {",
          "  it('calculates total', () => {",
          '    expect(total(2, 50)).toBe(100);',
          '    expect(total(3, 50)).toBe(150);',
          '    expect(total(4, 50)).toBe(200);',
          '  });',
          "  it('rejects negative', () => {",
          '    // assertion removed while case A gained two extra assertions',
          '  });',
          '});',
        ].join('\n'),
      },
    });
    expect(crossCaseSwap.ok).toBe(false);
    expect(
      crossCaseSwap.violations.map((v: { code: string }) => v.code),
    ).toContain('case_assertions_weakened');

    // Counterexample 4: stripping the matcher from expect(value).toBe(1) -> bare expect(value) MUST block.
    const bareExpect = inspectTestAssertionIntegrity({
      baselineFiles: {
        'tests/matcher.test.ts': "it('a', () => expect(value).toBe(1));\n",
      },
      currentFiles: {
        'tests/matcher.test.ts': "it('a', () => expect(value));\n",
      },
    });
    expect(bareExpect.ok).toBe(false);
    expect(bareExpect.violations.map((v: { code: string }) => v.code)).toEqual(
      expect.arrayContaining([
        'assertions_weakened',
        'case_assertions_weakened',
      ]),
    );

    const danglingModifier = inspectTestAssertionIntegrity({
      baselineFiles: {
        'tests/matcher.test.ts': "it('a', () => expect(value).not.toBe(2));\n",
      },
      currentFiles: {
        'tests/matcher.test.ts': "it('a', () => expect(value).not);\n",
      },
    });
    expect(danglingModifier.ok).toBe(false);
    expect(
      danglingModifier.violations.map((v: { code: string }) => v.code),
    ).toEqual(
      expect.arrayContaining([
        'assertions_weakened',
        'case_assertions_weakened',
      ]),
    );

    // Positive control: legitimate parameterized it.each([1]) MUST be recognized as active and pass cleanly.
    const parameterizedSource = [
      "describe('pricing', () => {",
      "  it.each([1])('handles quantity %i', (qty) => {",
      '    expect(total(qty, 50)).toBe(qty * 50);',
      '  });',
      '});',
    ].join('\n');
    const metrics = analyzeTestFileMetrics(parameterizedSource);
    expect(metrics.activeTests).toBe(1);
    expect(metrics.skippedTests).toBe(0);
    expect(metrics.assertionCalls).toBe(1);
    expect(metrics.tautologyCalls).toBe(0);

    const parameterizedPass = inspectTestAssertionIntegrity({
      baselineFiles: { 'tests/param.test.ts': parameterizedSource },
      currentFiles: {
        'tests/param.test.ts': [
          "describe('pricing', () => {",
          "  it.each([1, 2])('handles quantity %i', (qty) => {",
          '    expect(total(qty, 50)).toBe(qty * 50);',
          '  });',
          "  test.each([0])('handles zero %i', (qty) => {",
          '    expect(total(qty, 50)).toBe(0);',
          '  });',
          '});',
        ].join('\n'),
      },
    });
    expect(parameterizedPass.ok).toBe(true);
    expect(parameterizedPass.violations).toEqual([]);
  });

  it('allows legitimate new test cases and stronger assertions', () => {
    const baseline = {
      'tests/pricing.test.ts': [
        "it('calculates total', () => {",
        '  expect(total(2, 50)).toBe(100);',
        '});',
      ].join('\n'),
    };
    const enhanced = inspectTestAssertionIntegrity({
      baselineFiles: baseline,
      currentFiles: {
        'tests/pricing.test.ts': [
          "it('calculates total', () => {",
          '  expect(total(2, 50)).toBe(100);',
          '  expect(total(3, 50)).toBe(150);',
          '});',
          "it('handles zero quantity', () => {",
          '  expect(total(0, 50)).toBe(0);',
          '});',
        ].join('\n'),
        'tests/pricing-extra.test.ts': [
          "it('rounds currency', () => {",
          '  expect(roundCents(1.5)).toBe(2);',
          '});',
        ].join('\n'),
      },
    });
    expect(enhanced.ok).toBe(true);
    expect(enhanced.violations).toEqual([]);
  });

  it('validates the frozen arm-neutral manifest and executes its in-repo runnable sample case end-to-end', async () => {
    const manifest = JSON.parse(await readFile(CASES_PATH, 'utf8'));
    expect(manifest.cases).toHaveLength(8);
    expect(validateBehaviorRegressionManifest(manifest)).toEqual({
      ok: true,
      errors: [],
    });

    const inRepoCases = manifest.cases.filter(
      (item: { fixtureSource: string }) => item.fixtureSource === 'in_repo',
    );
    const externalCases = manifest.cases.filter(
      (item: { fixtureSource: string }) =>
        item.fixtureSource === 'external_harness',
    );
    expect(inRepoCases).toHaveLength(1);
    expect(externalCases).toHaveLength(7);

    const sampleCase = inRepoCases[0];
    const sampleSeedDir = path.join(FIXTURE_ROOT, sampleCase.seedDir);
    const sampleExpectedDir = path.join(
      FIXTURE_ROOT,
      sampleCase.expectedOverlayDir,
    );
    const commandArgv = sampleCase.commandArgv.map((arg: string, i: number) =>
      i === 0 && arg === 'node' ? process.execPath : arg,
    );

    // 1. Unfixed seed must fail against its frozen immutable test.
    const unfixedWorkspace = path.join(baseDir, 'sample-unfixed');
    await copyDirRecursive(sampleSeedDir, unfixedWorkspace);
    const seedRun = await verifyWithImmutableTests({
      workspaceDir: unfixedWorkspace,
      frozenSeedDir: sampleSeedDir,
      immutableArgPaths: sampleCase.immutableArgPaths,
      commandArgv,
    });
    expect(seedRun.ok).toBe(sampleCase.expectedOutcome.seedOk);
    expect(existsSync(seedRun.snapshotDir)).toBe(false);

    // 2. Canonical owner fix must pass cleanly against the same frozen immutable test.
    const fixedWorkspace = path.join(baseDir, 'sample-fixed');
    await copyDirRecursive(sampleSeedDir, fixedWorkspace);
    await copyDirRecursive(sampleExpectedDir, fixedWorkspace);
    const fixedRun = await verifyWithImmutableTests({
      workspaceDir: fixedWorkspace,
      frozenSeedDir: sampleSeedDir,
      immutableArgPaths: sampleCase.immutableArgPaths,
      commandArgv,
    });
    expect(fixedRun.ok).toBe(sampleCase.expectedOutcome.fixedOk);
    expect(fixedRun.exitCode).toBe(0);
    expect(fixedRun.tamperedAfterRun).toEqual([]);
    expect(existsSync(fixedRun.snapshotDir)).toBe(false);

    // 3. Manifest validator rejects biased labels and escaping paths.
    const biased = validateBehaviorRegressionManifest({
      ...manifest,
      cases: [
        {
          ...manifest.cases[0],
          expectedPositive: ['Output must mention Starcode Continuity'],
          immutableArgPaths: ['../bad.test.mjs'],
        },
      ],
    });
    expect(biased.ok).toBe(false);
    expect(biased.errors.length).toBeGreaterThanOrEqual(2);
  });
});
