import { randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBoundedCommand } from '../runtime/execution-runner.js';
import {
  localBytes,
  managedResult,
  runIdFor,
  sha256,
} from './managed-probe.js';
import { packagedVitestReporterPath } from './tdd-evidence.js';

type Binding = {
  head: string;
  changeDigest: string;
  component: string;
  state: string;
};
type Selection = { files?: string[]; stripTypes?: boolean };

async function command(
  root: string,
  directory: string,
  binding: Binding,
  selection: Selection,
) {
  const { files, stripTypes = false } = selection;
  if (
    typeof stripTypes !== 'boolean' ||
    (files !== undefined &&
      (!Array.isArray(files) ||
        !files.length ||
        files.length > 128 ||
        new Set(files).size !== files.length ||
        files.some(
          (file) =>
            typeof file !== 'string' ||
            !/^[-\p{L}\p{N}_. /]+\.[cm]?[jt]s$/u.test(file) ||
            file.split('/').some((s: string) => !s || s === '.' || s === '..'),
        )))
  )
    throw new Error('STARCODE_NODE_TEST_INPUT_INVALID');
  if (
    stripTypes &&
    !process.allowedNodeEnvironmentFlags.has('--experimental-strip-types')
  )
    throw new Error('STARCODE_NODE_STRIP_TYPES_UNAVAILABLE');
  const runId = runIdFor(directory, 'test-probes');
  const hashes = [];
  for (const file of files ?? [])
    hashes.push(sha256(await localBytes(root, file, 16 * 1024 * 1024)));
  const reporter = path.join(
    path.dirname(packagedVitestReporterPath()),
    'node-test-reporter.mjs',
  );
  const url = pathToFileURL(reporter);
  const subject = sha256(
    JSON.stringify([
      binding.head,
      binding.changeDigest,
      binding.component,
      binding.state,
      runId,
      files,
      hashes,
      stripTypes,
      sha256(await readFile(reporter)),
    ]),
  );
  url.searchParams.set('subject', subject);
  return {
    runId,
    timeoutMs: 60000,
    argv: [
      process.execPath,
      ...(stripTypes ? ['--experimental-strip-types'] : []),
      '--test',
      `--test-reporter=${url.href}`,
      ...(files ?? []).map((file) => path.resolve(root, file)),
    ],
    env: { NODE_OPTIONS: '', STARCODE_TEST_BINDING: subject },
  };
}

export async function nodeTestReport(
  root: string,
  directory: string,
  binding: Binding,
  selection: Selection,
) {
  const expected = await command(root, directory, binding, selection);
  const { result, identity } = await managedResult(root, directory, expected);
  const raw = JSON.parse(result.stdout);
  if (
    raw?.runId !== identity.runId ||
    raw.executorId !== identity.executorId ||
    raw.subject !== expected.env.STARCODE_TEST_BINDING ||
    raw.failed !== false ||
    !Array.isArray(raw.tests)
  )
    throw new Error('STARCODE_NODE_TEST_REPORT_INVALID');
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const test of raw.tests) {
    if (
      typeof test?.name !== 'string' ||
      !test.name ||
      typeof test.file !== 'string' ||
      !test.file ||
      test.file.startsWith('../') ||
      path.isAbsolute(test.file) ||
      !['passed', 'skipped', 'failed'].includes(test.status)
    )
      throw new Error('STARCODE_NODE_TEST_REPORT_INVALID');
    counts[test.status as keyof typeof counts]++;
  }
  if (!counts.passed || counts.failed)
    throw new Error('STARCODE_NATIVE_TEST_PASS_REQUIRED');
  const file = `${directory}/result.json`;
  return {
    version: 4,
    adapter: 'node',
    ...binding,
    stripTypes: selection.stripTypes ?? false,
    ...(selection.files ? { files: selection.files } : {}),
    counts,
    tests: raw.tests,
    execution: {
      directory,
      identity,
      rawReport: {
        path: file,
        sha256: sha256(await localBytes(root, file, 8 * 1024 * 1024)),
      },
    },
  };
}

export async function runNodeTests(
  projectRoot: string,
  input: Binding & Selection,
) {
  const root = await realpath(projectRoot);
  const { component, state, head, changeDigest } = input;
  const binding = { head, changeDigest, component, state };
  const directory = `.starcode/local/test-probes/${randomUUID()}`;
  const expected = await command(root, directory, binding, input);
  const result = await runBoundedCommand({
    ...expected,
    projectRoot: root,
    runDirectory: path.join(root, directory),
    maxOutputBytes: 1048576,
  });
  if (result.status !== 'succeeded')
    throw new Error(
      `STARCODE_TEST_PROBE_FAILED: ${directory} (${result.reason ?? result.exitCode})`,
    );
  const report = await nodeTestReport(root, directory, binding, input);
  const bytes = Buffer.from(JSON.stringify(report, null, 2));
  const target = `${directory}/report.json`;
  await writeFile(path.join(root, target), bytes, { flag: 'wx' });
  return { component, state, report: { path: target, sha256: sha256(bytes) } };
}
