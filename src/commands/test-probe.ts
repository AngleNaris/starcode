import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runBoundedCommand } from '../runtime/execution-runner.js';
import { runNodeTests } from '../system/node-tests.js';
import { buildVitestArgv } from '../system/tdd-evidence.js';
import { runXunit } from '../system/xunit.js';

import {
  type NativeAdapter,
  nativeArgv,
  nativeCounts,
} from '../system/native-tests.js';

/** Capture framework-specific evidence and its owned executor receipt. */
export async function runTestProbe(
  root: string,
  input: {
    adapter?: NativeAdapter | 'xunit' | 'node';
    files?: string[];
    stripTypes?: boolean;
    project?: string;
    filter?: string;
    argv?: string[];
    head: string;
    changeDigest: string;
    component: string;
    state: string;
  },
) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('STARCODE_TEST_PROBE_INPUT_INVALID');
  const argv = input.argv ?? [];
  const adapter = input.adapter;
  if (
    !Array.isArray(argv) ||
    (adapter !== undefined
      ? !['cargo', 'pytest', 'xunit', 'node'].includes(adapter) ||
        argv.length > 0
      : !argv.length) ||
    argv.some((a) => typeof a !== 'string' || a.includes('\0')) ||
    [input.component, input.state, input.head, input.changeDigest].some(
      (v) => typeof v !== 'string' || !v.trim() || v.includes('\0'),
    ) ||
    (adapter !== 'xunit' &&
      (input.project !== undefined || input.filter !== undefined)) ||
    (adapter !== 'node' &&
      (input.files !== undefined || input.stripTypes !== undefined)) ||
    !/^[a-f0-9]{40,64}$/.test(input.head) ||
    !/^sha256:[a-f0-9]{64}$/.test(input.changeDigest)
  )
    throw new Error(
      'STARCODE_TEST_PROBE_INPUT_INVALID: use Vitest 3 argv or adapter cargo, pytest, xunit or node (no custom argv)',
    );
  if (adapter === 'node') {
    if (
      Object.keys(input).some(
        (k) =>
          ![
            'adapter',
            'files',
            'stripTypes',
            'component',
            'state',
            'head',
            'changeDigest',
          ].includes(k),
      )
    )
      throw new Error('STARCODE_NODE_TEST_INPUT_INVALID');
    return runNodeTests(root, input);
  }
  if (adapter === 'xunit') {
    if (
      Object.keys(input).some(
        (k) =>
          ![
            'adapter',
            'project',
            'filter',
            'component',
            'state',
            'head',
            'changeDigest',
          ].includes(k),
      )
    )
      throw new Error('STARCODE_XUNIT_INPUT_INVALID');
    return runXunit(root, input);
  }
  const directory = `.starcode/local/test-probes/${randomUUID()}`;
  const rawPath = `${directory}/raw.json`;
  const result = await runBoundedCommand({
    runId: randomUUID(),
    projectRoot: root,
    runDirectory: path.join(root, directory),
    argv: adapter
      ? nativeArgv(adapter)
      : buildVitestArgv([process.execPath, ...argv]),
    timeoutMs: 60000,
    maxOutputBytes: 1024 * 1024,
    env: adapter
      ? {
          STARCODE_TEST_HEAD: input.head,
          STARCODE_TEST_CHANGE: input.changeDigest,
          STARCODE_TEST_COMPONENT: input.component,
          STARCODE_TEST_STATE: input.state,
        }
      : {
          STARCODE_VITEST_REPORT: path.join(root, rawPath),
          STARCODE_VITEST_PROJECT_ROOT: root,
        },
  });
  if (
    result.status !== 'succeeded' ||
    result.exitCode !== 0 ||
    !result.cleanupConfirmed
  )
    throw new Error(
      `STARCODE_TEST_PROBE_FAILED: ${result.reason ?? ''}; ${result.stderr}`,
    );
  if (adapter) {
    const counts = nativeCounts(adapter, result.stdout);
    const rawPath = `${directory}/result.json`;
    const sha = (data: Buffer) =>
      createHash('sha256').update(data).digest('hex');
    const report = {
      version: 2,
      adapter,
      head: input.head,
      changeDigest: input.changeDigest,
      component: input.component,
      state: input.state,
      counts,
      execution: {
        directory,
        rawReport: {
          path: rawPath,
          sha256: sha(await readFile(path.join(root, rawPath))),
        },
      },
    };
    const bytes = Buffer.from(JSON.stringify(report, null, 2));
    const reportPath = `${directory}/report.json`;
    await writeFile(path.join(root, reportPath), bytes, { flag: 'wx' });
    return {
      component: input.component,
      state: input.state,
      report: { path: reportPath, sha256: sha(bytes) },
    };
  }
  const bytes = await readFile(path.join(root, rawPath));
  const raw = JSON.parse(bytes.toString('utf8'));
  const tests = raw.tests.map(
    (t: { name: string; status: string; assertionCount?: number }) => ({
      name: t.name,
      status: t.status,
      assertions: t.assertionCount ?? 0,
    }),
  );
  if (
    raw.reason !== 'passed' ||
    raw.collectionErrors ||
    raw.unhandledErrors ||
    !tests.some(
      (t: { status: string; assertions: number }) =>
        t.status === 'passed' && t.assertions > 0,
    )
  )
    throw new Error('STARCODE_REAL_ASSERTIONS_REQUIRED');
  const hash = (data: Buffer) =>
    createHash('sha256').update(data).digest('hex');
  const report = {
    version: 1,
    head: input.head,
    changeDigest: input.changeDigest,
    component: input.component,
    state: input.state,
    tests,
    execution: { directory, rawReport: { path: rawPath, sha256: hash(bytes) } },
  };
  const reportPath = `${directory}/report.json`;
  const reportBytes = Buffer.from(JSON.stringify(report, null, 2));
  await writeFile(path.join(root, reportPath), reportBytes);
  return {
    component: input.component,
    state: input.state,
    report: { path: reportPath, sha256: hash(reportBytes) },
  };
}
