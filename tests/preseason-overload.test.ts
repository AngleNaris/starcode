import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_OVERLOAD_ISSUES,
  OVERLOAD_SOFT_LINE_THRESHOLD,
  OVERLOAD_STRONG_LINE_THRESHOLD,
  countCodeLines,
  countFileCodeLines,
  scanOverloadedFiles,
} from '../src/system/preseason-overload.js';
import { runPreseasonScan } from '../src/system/preseason.js';

function makeLines(count: number, body = 'export const n = 1;'): string {
  return `${Array.from({ length: count }, (_, i) => `${body} // ${i + 1}`).join('\n')}\n`;
}

describe('preseason overloaded-file pressure scanner', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'starcode-overload-'));
    await mkdir(path.join(dir, '.starcode'), { recursive: true });
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await mkdir(path.join(dir, 'tests'), { recursive: true });
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        scripts: { test: 'vitest', lint: 'biome check', build: 'tsc' },
      }),
      'utf-8',
    );
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('counts LF and CRLF lines without inflating trailing newline', () => {
    expect(countCodeLines('')).toBe(0);
    expect(countCodeLines('\n')).toBe(0);
    expect(countCodeLines('a\nb\nc\n')).toBe(3);
    expect(countCodeLines('a\r\nb\r\nc\r\n')).toBe(3);
    expect(countCodeLines('a\nb')).toBe(2);
  });

  it('flags >=800 lines as P2 soft pressure and >=1200 lines as P1 strong pressure', async () => {
    await writeFile(path.join(dir, 'src', 'small.ts'), makeLines(799), 'utf-8');
    await writeFile(
      path.join(dir, 'src', 'soft.ts'),
      makeLines(OVERLOAD_SOFT_LINE_THRESHOLD),
      'utf-8',
    );
    await writeFile(
      path.join(dir, 'src', 'strong.ts'),
      makeLines(OVERLOAD_STRONG_LINE_THRESHOLD),
      'utf-8',
    );
    await writeFile(
      path.join(dir, 'tests', 'big.test.ts'),
      makeLines(950),
      'utf-8',
    );

    const report = await runPreseasonScan(dir, 'all');
    const overload = report.issues.filter((issue) =>
      issue.id.startsWith('architecture-overload-'),
    );

    expect(overload).toHaveLength(3);
    expect(overload[0]).toMatchObject({
      id: 'architecture-overload-strong-1',
      severity: 'P1',
      type: 'architecture',
      file: 'src/strong.ts',
    });
    expect(overload[1]).toMatchObject({
      id: 'architecture-overload-soft-2',
      severity: 'P2',
      type: 'architecture',
      file: 'tests/big.test.ts',
    });
    expect(overload[2]).toMatchObject({
      id: 'architecture-overload-soft-3',
      severity: 'P2',
      type: 'architecture',
      file: 'src/soft.ts',
    });
  });

  it('exempts declaration, markdown, fixture, and minified files and caps results', async () => {
    await mkdir(path.join(dir, 'tests', 'fixtures'), { recursive: true });
    await writeFile(
      path.join(dir, 'src', 'types.d.ts'),
      makeLines(1500),
      'utf-8',
    );
    await writeFile(
      path.join(dir, 'src', 'bundle.min.js'),
      makeLines(1500),
      'utf-8',
    );
    await writeFile(
      path.join(dir, 'tests', 'fixtures', 'sample.ts'),
      makeLines(1500),
      'utf-8',
    );
    await writeFile(path.join(dir, 'README.md'), makeLines(1500), 'utf-8');

    const files = [
      'src/types.d.ts',
      'src/bundle.min.js',
      'tests/fixtures/sample.ts',
      'README.md',
    ];
    for (let i = 1; i <= MAX_OVERLOAD_ISSUES + 2; i += 1) {
      const rel = `src/mod-${i}.ts`;
      await writeFile(path.join(dir, rel), makeLines(800 + i * 10), 'utf-8');
      files.push(rel);
    }

    const issues = await scanOverloadedFiles(dir, files);
    expect(issues).toHaveLength(MAX_OVERLOAD_ISSUES);
    expect(issues.every((issue) => issue.file?.startsWith('src/mod-'))).toBe(
      true,
    );
    expect(issues[0]?.file).toBe(`src/mod-${MAX_OVERLOAD_ISSUES + 2}.ts`);
  });

  it('detects overloaded .mjs and .cjs files end-to-end through runPreseasonScan', async () => {
    await writeFile(
      path.join(dir, 'src', 'worker.mjs'),
      makeLines(OVERLOAD_STRONG_LINE_THRESHOLD),
      'utf-8',
    );
    await writeFile(
      path.join(dir, 'src', 'legacy.cjs'),
      makeLines(OVERLOAD_SOFT_LINE_THRESHOLD),
      'utf-8',
    );

    const report = await runPreseasonScan(dir, 'all');
    const overloadFiles = report.issues
      .filter((issue) => issue.id.startsWith('architecture-overload-'))
      .map((issue) => ({ file: issue.file, severity: issue.severity }));

    expect(overloadFiles).toEqual([
      { file: 'src/worker.mjs', severity: 'P1' },
      { file: 'src/legacy.cjs', severity: 'P2' },
    ]);
  });

  it('retains a 1,200-line P1 overload issue even when 20+ P2 issues exist before truncation', async () => {
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        scripts: { test: 'vitest' },
        dependencies: {
          moment: '^2.30.0',
          dayjs: '^1.11.0',
          lodash: '^4.17.21',
          underscore: '^1.13.6',
          axios: '^1.7.0',
          ky: '^1.7.0',
          jest: '^29.0.0',
          vitest: '^3.0.0',
          'lucide-react': '^0.468.0',
          '@heroicons/react': '^2.2.0',
        },
      }),
      'utf-8',
    );
    await writeFile(path.join(dir, '.gitignore'), 'node_modules/\n', 'utf-8');
    // Seed 7 TODO P2s + 1 hardcoded-color P2 + 4 dependency-overlap P2s +
    // 2 missing-script P2s + 1 editorconfig P2 + 1 mixed-icon P2 + 4 soft-overload P2s = 20 P2s,
    // plus 1 strong-overload P1 (1,200 lines) with a matching test file so only overload is P1.
    for (let i = 1; i <= 7; i += 1) {
      await writeFile(
        path.join(dir, 'src', `todo-${i}.ts`),
        `// TODO: clean item ${i}\nexport const v = ${i};\n`,
        'utf-8',
      );
      await writeFile(
        path.join(dir, 'tests', `todo-${i}.test.ts`),
        `export const ok = ${i};\n`,
        'utf-8',
      );
    }
    await writeFile(
      path.join(dir, 'src', 'style.css'),
      '.btn { color: #ff00aa; }\n',
      'utf-8',
    );
    for (let i = 1; i <= 4; i += 1) {
      await writeFile(
        path.join(dir, 'src', `soft-${i}.ts`),
        makeLines(850),
        'utf-8',
      );
      await writeFile(
        path.join(dir, 'tests', `soft-${i}.test.ts`),
        `export const ok = ${i};\n`,
        'utf-8',
      );
    }
    await writeFile(
      path.join(dir, 'src', 'strong-overload.ts'),
      makeLines(1200),
      'utf-8',
    );
    await writeFile(
      path.join(dir, 'tests', 'strong-overload.test.ts'),
      'export const ok = true;\n',
      'utf-8',
    );

    const report = await runPreseasonScan(dir, 'all');
    expect(report.issues).toHaveLength(20);
    expect(report.issues[0]).toMatchObject({
      severity: 'P1',
      type: 'architecture',
      file: 'src/strong-overload.ts',
    });
    // Every P1 must appear before any P2 after severity-first sorting.
    const firstP2Index = report.issues.findIndex(
      (issue) => issue.severity === 'P2',
    );
    const lastP1Index = report.issues.findLastIndex(
      (issue) => issue.severity === 'P1',
    );
    expect(lastP1Index).toBeLessThan(firstP2Index);
  });

  it('ignores generated build directories like .next and skips binary files with NUL bytes', async () => {
    await mkdir(path.join(dir, '.next', 'server'), { recursive: true });
    await writeFile(
      path.join(dir, '.next', 'server', 'generated.js'),
      makeLines(1600),
      'utf-8',
    );
    const binaryPayload = Buffer.concat([
      Buffer.from('export const header = 1;\n', 'utf-8'),
      Buffer.from([0x00, 0xff, 0x00]),
      Buffer.from('\n'.repeat(1500), 'utf-8'),
    ]);
    const fakeJsPath = path.join(dir, 'src', 'disguised-binary.js');
    await writeFile(fakeJsPath, binaryPayload);

    await expect(countFileCodeLines(fakeJsPath)).resolves.toBeNull();

    const report = await runPreseasonScan(dir, 'all');
    const overloadFiles = report.issues
      .filter((issue) => issue.id.startsWith('architecture-overload-'))
      .map((issue) => issue.file);
    expect(overloadFiles).not.toContain('.next/server/generated.js');
    expect(overloadFiles).not.toContain('src/disguised-binary.js');
  });

  it('does not leak overload architecture issues into scoped dead-code/deps/security scans', async () => {
    await writeFile(
      path.join(dir, 'src', 'giant.ts'),
      makeLines(1300),
      'utf-8',
    );

    const deadCode = await runPreseasonScan(dir, 'dead-code');
    expect(
      deadCode.issues.some((issue) =>
        issue.id.startsWith('architecture-overload-'),
      ),
    ).toBe(false);
  });
});
