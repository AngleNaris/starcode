import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SaxesParser } from 'saxes';
import { runBoundedCommand } from '../runtime/execution-runner.js';
import { readTrx } from '../runtime/trx.js';
import {
  localBytes,
  managedResult,
  runIdFor,
  sha256,
} from './managed-probe.js';

type Binding = {
  head: string;
  changeDigest: string;
  component: string;
  state: string;
};
type Selection = { project?: string; filter?: string };

function invalid(): never {
  throw new Error('STARCODE_TRX_INVALID');
}
const guid = (id: string) =>
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)
    ? id.toLowerCase()
    : invalid();

export function parseXunitTrx(
  bytes: Buffer,
  started: number,
  finished: number,
) {
  const stack: string[] = [];
  const tests: {
    testId: string;
    executionId: string;
    name: string;
    status: string;
  }[] = [];
  const definitions = new Map<
    string,
    {
      name: string;
      executionId?: string;
      method?: string;
      adapter?: string;
      assembly?: string;
    }
  >();
  let current = '';
  let trxId = '';
  let times = false;
  let summary = false;
  let counters: Record<string, string> | undefined;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', invalid);
  parser.on('error', invalid);
  parser.on('closetag', () => {
    stack.pop();
  });
  parser.on('opentag', (tag) => {
    if (
      tag.uri !== 'http://microsoft.com/schemas/VisualStudio/TeamTest/2010' ||
      stack.length > 32
    )
      invalid();
    stack.push(tag.local);
    const attr = (key: string) => tag.attributes[key]?.value || invalid();
    const location = stack.join('/');
    switch (location) {
      case 'TestRun':
        trxId = guid(attr('id'));
        break;
      case 'TestRun/Times': {
        const start = Date.parse(attr('start'));
        const end = Date.parse(attr('finish'));
        if (times || !(started <= start && start <= end && end <= finished))
          invalid();
        times = true;
        break;
      }
      case 'TestRun/Results/UnitTestResult':
        tests.push({
          testId: guid(attr('testId')),
          executionId: guid(attr('executionId')),
          name: attr('testName'),
          status: attr('outcome'),
        });
        break;
      case 'TestRun/TestDefinitions/UnitTest':
        current = guid(attr('id'));
        if (definitions.has(current)) invalid();
        definitions.set(current, { name: attr('name') });
        break;
      case 'TestRun/TestDefinitions/UnitTest/Execution': {
        const def = definitions.get(current);
        if (!def || def.executionId) invalid();
        def.executionId = guid(attr('id'));
        break;
      }
      case 'TestRun/TestDefinitions/UnitTest/TestMethod': {
        const def = definitions.get(current);
        const adapter = attr('adapterTypeName');
        if (
          !def ||
          def.method ||
          !/^executor:\/\/xunit\/VsTestRunner\d*\//i.test(adapter)
        )
          invalid();
        def.method = `${attr('className')}.${attr('name')}`;
        def.adapter = adapter;
        def.assembly = attr('codeBase');
        break;
      }
      case 'TestRun/ResultSummary':
        if (summary || attr('outcome') !== 'Completed') invalid();
        summary = true;
        break;
      case 'TestRun/ResultSummary/Counters':
        if (counters) invalid();
        counters = Object.fromEntries(
          Object.entries(tag.attributes).map(([key, a]) => [key, a.value]),
        );
        break;
      default:
        if (
          (stack[1] === 'Results' && stack.length === 3) ||
          tag.local === 'UnitTestResult' ||
          tag.local === 'ErrorInfo'
        )
          invalid();
    }
  });
  try {
    parser
      .write(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      .close();
  } catch {
    invalid();
  }
  const passed = tests.filter((t) => t.status === 'Passed').length;
  const skipped = tests.filter((t) => t.status === 'NotExecuted').length;
  if (!passed || passed + skipped !== tests.length)
    throw new Error('STARCODE_NATIVE_TEST_PASS_REQUIRED');
  if (
    !trxId ||
    !times ||
    !summary ||
    !counters ||
    definitions.size !== tests.length ||
    counters.total !== String(tests.length) ||
    counters.passed !== String(passed) ||
    counters.executed !== String(passed) ||
    counters.failed !== '0' ||
    counters.notExecuted !== String(skipped) ||
    Object.entries(counters).some(
      ([key, value]) =>
        !['total', 'passed', 'executed', 'notExecuted'].includes(key) &&
        value !== '0',
    ) ||
    new Set(tests.map((t) => t.executionId)).size !== tests.length
  )
    invalid();
  return {
    trxId,
    counts: { passed, skipped, failed: 0 },
    tests: tests.map((t) => {
      const def = definitions.get(t.testId);
      if (
        !def?.method ||
        def.name !== t.name ||
        def.executionId !== t.executionId
      )
        invalid();
      definitions.delete(t.testId);
      return { ...def, ...t };
    }),
  };
}

async function command(
  root: string,
  directory: string,
  binding: Binding,
  { project, filter }: Selection,
) {
  const runId = runIdFor(directory, 'test-probes');
  if (
    typeof project !== 'string' ||
    !/^[-\p{L}\p{N}_. /]+\.csproj$/iu.test(project) ||
    project.split('/').some((s) => !s || s === '.' || s === '..') ||
    (filter !== undefined &&
      (typeof filter !== 'string' ||
        !/^FullyQualifiedName[=~][\w.+]{1,400}$/.test(filter)))
  )
    throw new Error('STARCODE_XUNIT_INPUT_INVALID');
  const projectSha256 = sha256(
    await localBytes(root, project, 4 * 1024 * 1024),
  );
  const dotnet = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((p) => path.isAbsolute(p))
    .map((p) =>
      path.join(p, process.platform === 'win32' ? 'dotnet.exe' : 'dotnet'),
    )
    .find((p) => existsSync(p));
  if (!dotnet) throw new Error('STARCODE_TEST_TOOL_UNAVAILABLE: dotnet');
  // Bind the subject into commandDigest as well as the runner environment.
  const subject = sha256(
    JSON.stringify([
      binding.head,
      binding.changeDigest,
      binding.component,
      binding.state,
      projectSha256,
    ]),
  );
  return {
    runId,
    captureTrx: true as const,
    timeoutMs: 180000,
    argv: [
      dotnet,
      'test',
      path.resolve(root, project),
      '--no-restore',
      '--disable-build-servers',
      '--environment',
      `STARCODE_TEST_BINDING=${subject}`,
      '--results-directory',
      path.resolve(root, directory),
      '--logger',
      'trx;LogFilePrefix=starcode',
      ...(filter ? ['--filter', filter] : []),
    ],
    env: {
      STARCODE_TEST_HEAD: binding.head,
      STARCODE_TEST_CHANGE: binding.changeDigest,
      STARCODE_TEST_COMPONENT: binding.component,
      STARCODE_TEST_STATE: binding.state,
      STARCODE_PROJECT_SHA256: projectSha256,
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    },
  };
}

export async function xunitReport(
  root: string,
  directory: string,
  binding: Binding,
  selection: Selection,
) {
  const expected = await command(root, directory, binding, selection);
  const { result, identity } = await managedResult(root, directory, expected);
  const {
    bytes,
    name,
    sha256: hash,
  } = await readTrx(path.join(root, directory));
  const rawPath = `${directory}/${name}`;
  if (hash !== result.trx?.sha256 || name !== result.trx.name)
    throw new Error('STARCODE_TRX_CHANGED');
  const trx = parseXunitTrx(
    bytes,
    Date.parse(result.startedAt ?? ''),
    Date.parse(result.finishedAt),
  );
  const filter = selection.filter;
  if (filter) {
    const name = filter.slice('FullyQualifiedName='.length).toLowerCase();
    for (const test of trx.tests) {
      const method = test.method?.toLowerCase();
      if (
        !method ||
        !(filter.includes('~') ? method.includes(name) : method === name)
      )
        invalid();
    }
  }
  return {
    version: 3,
    adapter: 'xunit',
    ...binding,
    project: selection.project,
    ...(filter ? { filter } : {}),
    ...trx,
    execution: {
      directory,
      identity,
      rawReport: { path: rawPath, sha256: hash },
    },
  };
}

export async function runXunit(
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
  const report = await xunitReport(root, directory, binding, input);
  const bytes = Buffer.from(JSON.stringify(report, null, 2));
  const target = `${directory}/report.json`;
  await writeFile(path.join(root, target), bytes, { flag: 'wx' });
  return { component, state, report: { path: target, sha256: sha256(bytes) } };
}
