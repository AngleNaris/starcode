import { execFile as execute } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
const execFile = promisify(execute);
it('discovers node --test files through the built CLI and lists supported adapters on rejection', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'starcode-node-probe-'));
  try {
    const base = {
      head: 'a'.repeat(40),
      changeDigest: `sha256:${'b'.repeat(64)}`,
      component: 'calc',
      state: 'addition',
    };
    const run = async (adapter: string) => {
      await writeFile(
        path.join(root, 'input.json'),
        JSON.stringify({ ...base, adapter }),
      );
      return execFile(
        process.execPath,
        [
          path.resolve('dist/cli.js'),
          'probe-tests',
          '--file',
          'input.json',
          '--json',
        ],
        { cwd: root, windowsHide: true, timeout: 30000 },
      );
    };
    await writeFile(
      path.join(root, 'calc.test.js'),
      "const test=require('node:test');test('sum',()=>require('node:assert/strict').equal(1+2,3));",
    );
    const { report } = JSON.parse((await run('node')).stdout);
    expect(
      JSON.parse(await readFile(path.join(root, report.path), 'utf8')),
    ).toMatchObject({
      version: 4,
      adapter: 'node',
      stripTypes: false,
      counts: { passed: 1 },
    });
    await expect(run('unsupported')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/Vitest 3.*cargo.*pytest.*xunit.*node/),
    });
  } finally {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, 60000);
it('captures actual test-worker assertions and rejects a green process with no assertions', async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), 'starcode-real-test-probe-'),
  );
  try {
    await symlink(
      path.resolve('node_modules'),
      path.join(root, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    await writeFile(
      path.join(root, 'vitest.config.mjs'),
      "export default {test:{include:['behavior.test.ts'],maxWorkers:1,watch:false}};",
    );
    const input = {
      argv: [
        path.resolve('node_modules/vitest/vitest.mjs'),
        'run',
        '--config',
        path.join(root, 'vitest.config.mjs'),
      ],
      head: 'a'.repeat(40),
      changeDigest: `sha256:${'b'.repeat(64)}`,
      component: 'parser',
      state: 'valid',
    };
    await writeFile(path.join(root, 'probe.json'), JSON.stringify(input));
    const args = [
      path.resolve('dist/cli.js'),
      'probe-tests',
      '--file',
      'probe.json',
      '--json',
    ];
    await writeFile(
      path.join(root, 'behavior.test.ts'),
      "import {test,expect} from 'vitest';test('actual behavior',()=>{expect(2+2).toBe(4);expect('value').toHaveLength(5);});",
    );
    const output = await execFile(process.execPath, args, {
      cwd: root,
      windowsHide: true,
      timeout: 30000,
    });
    const ref = JSON.parse(output.stdout);
    const report = JSON.parse(
      await readFile(path.join(root, ref.report.path), 'utf8'),
    );
    expect(report.tests).toEqual([
      { name: 'actual behavior', status: 'passed', assertions: 2 },
    ]);
    const receipt = JSON.parse(
      await readFile(
        path.join(root, report.execution.directory, 'result.json'),
        'utf8',
      ),
    );
    expect(receipt).toMatchObject({
      started: true,
      status: 'succeeded',
      cleanupConfirmed: true,
      exitCode: 0,
    });
    await writeFile(
      path.join(root, 'behavior.test.ts'),
      "import {test} from 'vitest';test('empty green',()=>{});",
    );
    await expect(
      execFile(process.execPath, args, {
        cwd: root,
        windowsHide: true,
        timeout: 30000,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('REAL_ASSERTIONS_REQUIRED'),
    });
  } finally {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, 60000);
