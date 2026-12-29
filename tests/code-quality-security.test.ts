import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QUALITY_EXIT_INVALID,
  qualityCommand,
  runQualityProbe,
  verifyQualityProbeReceipt,
} from '../src/commands/quality.js';
import { runTestProbe } from '../src/commands/test-probe.js';
import { initializeV3Project } from '../src/commands/v3-init.js';
import {
  type DeliveryProof,
  verifyDeliveryProof,
} from '../src/context/delivery-proof.js';
import { createUlid } from '../src/context/ids.js';
import { createSession } from '../src/runtime/session.js';
import { scanDependencySecurity } from '../src/system/code-quality-security.js';
import { runCodeQualityCheck } from '../src/system/code-quality.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'starcode-qsec-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

describe('code quality security, git error honesty, and non-bypassable proof gates', () => {
  it('blocks path traversal, drive colons, symlinked directories/junctions, and dangling symlink writes (QF-01)', async () => {
    const outside = await makeTempDir('starcode-outside-');
    const outsideSecret = path.join(outside, 'secret.ts');
    await writeFile(
      outsideSecret,
      'export const leakedSecret = "do-not-scan";\n',
      'utf8',
    );

    const root = await makeTempDir();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'src', 'ok.ts'),
      'export const ok = 1;\n',
      'utf8',
    );

    await expect(
      runCodeQualityCheck(root, {
        scope: 'changed',
        files: ['src/../../outside.ts'],
      }),
    ).rejects.toThrow(/STARCODE_QUALITY_PATH_OUTSIDE_PROJECT/);

    await expect(
      runCodeQualityCheck(root, {
        scope: 'changed',
        files: ['C:/Windows/win.ini'],
      }),
    ).rejects.toThrow(/STARCODE_QUALITY_PATH_OUTSIDE_PROJECT/);

    // Junction / directory symlink escape inside src/linked-outside
    const linkedDir = path.join(root, 'src', 'linked-outside');
    await symlink(
      outside,
      linkedDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    // Full walk skips symlinked/junctioned directories without leaking outside files
    const fullScan = await runCodeQualityCheck(root, { scope: 'all' });
    expect(fullScan.report.filesScanned).toBe(1);

    // Explicit --file through a junction/symlinked ancestor is rejected
    await expect(
      runCodeQualityCheck(root, {
        scope: 'changed',
        files: ['src/linked-outside/secret.ts'],
      }),
    ).rejects.toThrow(/STARCODE_QUALITY_FILE_UNSAFE/);

    // Policy init & baseline write through a junction/symlinked ancestor are rejected
    const initCode = await qualityCommand(root, 'init', {
      config: 'src/linked-outside/escaped-policy.json',
      json: true,
    });
    expect(initCode).toBe(QUALITY_EXIT_INVALID);

    const baseCode = await qualityCommand(root, 'baseline', {
      write: true,
      baseline: 'src/linked-outside/escaped-baseline.json',
      json: true,
    });
    expect(baseCode).toBe(QUALITY_EXIT_INVALID);
  });

  it('surfaces git errors and invalid baseRef flags instead of silently passing 0 files (QF-02)', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'src', 'a.ts'),
      'export const a = 1;\n',
      'utf8',
    );

    await expect(
      runCodeQualityCheck(root, { scope: 'changed', baseRef: '--output=evil' }),
    ).rejects.toThrow(/STARCODE_QUALITY_GIT_BASE_INVALID/);

    // Non-git directory must fail explicitly rather than returning filesScanned=0, passed=true
    await expect(
      runCodeQualityCheck(root, { scope: 'changed', baseRef: 'HEAD' }),
    ).rejects.toThrow(/STARCODE_QUALITY_GIT_DIFF_FAILED/);
  });

  it('uses semver.subset to catch vulnerable caret/wildcard ranges while allowing safe subsets (QF-03)', async () => {
    const vulnRoot = await makeTempDir();
    await writeFile(
      path.join(vulnRoot, 'package.json'),
      JSON.stringify({
        dependencies: {
          lodash: '^4.17.15',
          axios: '^1.5.0',
          minimist: '^1.2.0',
          tar: '^6.1.0',
          'crypto-js': '^4.0.0',
          'serialize-javascript': '^6.0.0',
          semver: '^7.3.0',
        },
        devDependencies: {
          jsonwebtoken: '*',
        },
      }),
      'utf8',
    );
    const vulnFindings = await scanDependencySecurity(vulnRoot);
    const symbols = vulnFindings.map((f) => f.symbol);
    expect(symbols).toEqual(
      expect.arrayContaining([
        'lodash@^4.17.15',
        'axios@^1.5.0',
        'minimist@^1.2.0',
        'tar@^6.1.0',
        'crypto-js@^4.0.0',
        'serialize-javascript@^6.0.0',
        'semver@^7.3.0',
        'jsonwebtoken@*',
      ]),
    );

    const safeRoot = await makeTempDir();
    await writeFile(
      path.join(safeRoot, 'package.json'),
      JSON.stringify({
        dependencies: {
          lodash: '^4.17.21',
          axios: '^1.7.0',
          minimist: '^1.2.8',
          tar: '^6.2.1',
          'crypto-js': '^4.2.0',
          'serialize-javascript': '^6.0.2',
          jsonwebtoken: '^9.0.2',
          semver: '^7.8.5',
        },
      }),
      'utf8',
    );
    const safeFindings = await scanDependencySecurity(safeRoot);
    expect(safeFindings).toEqual([]);
  });

  it('does not misparse import.meta.* expressions as static imports (QF-04)', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'src', 'esm.ts'),
      [
        "import path from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        'export const here =',
        '  import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));',
      ].join('\n'),
      'utf8',
    );
    const { report } = await runCodeQualityCheck(root, { failOn: 'P2' });
    expect(report.gate.passed).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('rejects weakened failOn or narrow-file proof.quality bypasses in verifyDeliveryProof (QF-05)', async () => {
    const root = await makeTempDir();
    await initializeV3Project({ projectRoot: root });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'tests'), { recursive: true });
    await writeFile(
      path.join(root, 'src', 'clean.ts'),
      'export const clean = (x: number) => x + 1;\n',
      'utf8',
    );
    await writeFile(
      path.join(root, 'src', 'bloated.ts'),
      'export function tooManyParams(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }\n',
      'utf8',
    );
    await writeFile(
      path.join(root, 'tests', 'clean.test.js'),
      "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('ok', () => { assert.equal(1 + 1, 2); });\n",
      'utf8',
    );

    const head = 'b'.repeat(40);
    const changeDigest = `sha256:${'c'.repeat(64)}`;
    const weakProbe = await runQualityProbe(root, {
      head,
      changeDigest,
      failOn: 'none',
    });
    await expect(
      verifyQualityProbeReceipt(root, weakProbe.report, { head, changeDigest }),
    ).rejects.toThrow(/STARCODE_QUALITY_PROOF_WEAK_GATE/);

    const narrowProbe = await runQualityProbe(root, {
      head,
      changeDigest,
      files: ['src/clean.ts'],
    });
    const testReceipt = await runTestProbe(root, {
      adapter: 'node',
      files: ['tests/clean.test.js'],
      head,
      changeDigest,
      component: 'demo',
      state: 'default',
    });
    const executor = createUlid();
    const reviewer = createUlid();
    const session = await createSession(root, {
      actorId: reviewer,
      client: 'review-test',
      identitySource: 'explicit',
    });
    const revRel = '.starcode/local/evidence/sec-review.json';
    const revBytes = Buffer.from(
      JSON.stringify({
        head,
        changeDigest,
        reviewerActorId: reviewer,
        status: 'passed',
        findings: [],
      }),
      'utf8',
    );
    await mkdir(path.join(root, '.starcode/local/evidence'), {
      recursive: true,
    });
    await writeFile(path.join(root, revRel), revBytes);

    const proof: DeliveryProof = {
      version: 1,
      head,
      changeDigest,
      executorActorId: executor,
      reviewerActorId: reviewer,
      reviewerSessionId: session.sessionId,
      review: {
        path: revRel,
        sha256: createHash('sha256').update(revBytes).digest('hex'),
      },
      components: [
        {
          id: 'demo',
          kind: 'logic',
          paths: ['src/clean.ts', 'src/bloated.ts'],
          states: ['default'],
        },
      ],
      tests: [testReceipt],
      screenshots: [],
      kfl: null,
      quality: narrowProbe.report,
    };

    await expect(
      verifyDeliveryProof(root, {
        proof,
        head,
        changeDigest,
        executorActorId: executor,
        changedPaths: ['src/clean.ts', 'src/bloated.ts'],
      }),
    ).rejects.toThrow(/STARCODE_CODE_QUALITY_GATE_FAILED/);
  });
});
