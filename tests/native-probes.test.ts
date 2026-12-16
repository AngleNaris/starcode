import { execFile as execute } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { initializeV3Project } from '../src/commands/v3-init.js';
import {
  type DeliveryProof,
  evaluateDeliveryProof,
} from '../src/context/delivery-proof.js';
import { createUlid } from '../src/context/ids.js';
import { createSession } from '../src/runtime/session.js';
import { sha256 } from '../src/system/managed-probe.js';

const execFile = promisify(execute);
const dpi = Number(process.env.STARCODE_WPF_TEST_DPI);

it.runIf(process.platform === 'win32' && dpi > 0)(
  'accepts real packaged xUnit and WPF probes together and rejects replay and changed evidence',
  async () => {
    const base = path.resolve('output');
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(path.join(base, 'native-proof-'));
    const local = (name: string) => path.join(root, name);
    const read = async (name: string) =>
      JSON.parse(await readFile(local(name), 'utf8'));
    const save = async (name: string, value: unknown) => {
      const bytes = Buffer.from(JSON.stringify(value));
      await writeFile(local(name), bytes);
      return { path: name, sha256: sha256(bytes) };
    };
    const cli = async (...args: string[]) => {
      try {
        const output = await execFile(
          process.execPath,
          [path.resolve('dist/cli.js'), ...args, '--json'],
          { cwd: root, windowsHide: true },
        );
        return JSON.parse(output.stdout);
      } catch (error) {
        if (error instanceof Error) {
          const run = error.message.match(
            /\.starcode\/local\/(?:test-)?probes\/[\da-f-]{36}/,
          )?.[0];
          if (run) {
            const result = await read(`${run}/result.json`);
            error.message += `\n${result.stderr}`;
          }
        }
        throw error;
      }
    };
    try {
      await cp('tests/fixtures/native-probes', root, { recursive: true });
      await initializeV3Project({ projectRoot: root });
      for (const [action, project] of [
        ['restore', 'Tests/Tests.csproj'],
        ['build', 'App/App.csproj'],
      ])
        await execFile(
          'dotnet',
          [action, project, '--disable-build-servers', '-p:NuGetAudit=false'],
          { cwd: root, windowsHide: true },
        );
      const binding = {
        head: 'a'.repeat(40),
        changeDigest: `sha256:${sha256(await readFile(local('Tests/Editor.cs')))}`,
      };
      const states = ['Initial', 'Save'];
      const tests = [];
      for (const state of states) {
        await save('test.json', {
          ...binding,
          component: 'editor',
          state,
          adapter: 'xunit',
          project: 'Tests/Tests.csproj',
          filter: `FullyQualifiedName=States.${state}`,
        });
        tests.push(await cli('probe-tests', '--file', 'test.json'));
      }
      const first = {
        component: 'editor',
        state: 'Initial',
        kind: 'initial',
        actions: [],
        focus: 'save',
        primary: 'save',
        surface: 'dialog',
        name: 'Save draft',
        dpi,
      };
      const scenario = {
        ...binding,
        executable: 'App/bin/Debug/net10.0-windows/App.exe',
        states: [
          first,
          {
            ...first,
            state: 'Save',
            kind: 'interaction',
            actions: [{ type: 'invoke', id: 'save' }],
            name: 'Saved',
          },
        ],
      };
      await save('manifest.json', scenario);
      const kfl = await cli(
        'probe-kfl',
        '--adapter',
        'wpf',
        '--manifest',
        'manifest.json',
      );
      // Test-only review fixture. No delivery command or real task is involved.
      const reviewerActorId = createUlid();
      const session = await createSession(root, {
        actorId: reviewerActorId,
        client: 'review-test',
        identitySource: 'explicit',
      });
      const proof: DeliveryProof = {
        version: 1,
        ...binding,
        executorActorId: createUlid(),
        reviewerActorId,
        reviewerSessionId: session.sessionId,
        review: await save('review-fixture.json', {
          ...binding,
          reviewerActorId,
          status: 'passed',
          findings: [],
        }),
        components: [
          {
            id: 'editor',
            kind: 'ui',
            paths: ['App/Program.cs'],
            states,
            uiCoverage: {
              interactions: [{ state: 'Save', surfaces: ['dialog'] }],
            },
          },
        ],
        tests,
        kfl,
        screenshots: await read(`${kfl.runDirectory}/screenshots.json`),
      };
      const check = () =>
        evaluateDeliveryProof(root, {
          proof,
          ...binding,
          executorActorId: proof.executorActorId,
          uiRequired: true,
          changedPaths: ['App/Program.cs'],
        });
      expect(await check()).toMatchObject({
        kflCoverage: { complete: true, gaps: [] },
      });
      const assembly = local(scenario.executable.replace(/\.exe$/, '.dll'));
      const dll = await readFile(assembly);
      await writeFile(assembly, Buffer.concat([dll, Buffer.from([0])]));
      await expect(check()).rejects.toThrow('STARCODE_PROBE_EXECUTION_INVALID');
      await writeFile(assembly, dll);
      tests.push(tests[0]);
      await expect(check()).rejects.toThrow('STARCODE_TRX_REPLAY');
      tests.pop();
      const report = await read(tests[0].report.path);
      const trx = local(report.execution.rawReport.path);
      const original = await readFile(trx);
      await writeFile(
        trx,
        await readFile(
          local((await read(tests[1].report.path)).execution.rawReport.path),
        ),
      );
      await expect(check()).rejects.toThrow('STARCODE_TRX_CHANGED');
      await writeFile(trx, original);
      const request = `${report.execution.directory}/request.json`;
      const before = await read(request);
      await save(request, { ...before, argv: [...before.argv, '--no-build'] });
      await expect(check()).rejects.toThrow('STARCODE_PROBE_EXECUTION_INVALID');
      await save(request, before);
      await save('manifest.json', { ...scenario, states: [first] });
      await expect(check()).rejects.toThrow('STARCODE_PROBE_EXECUTION_INVALID');
      await save('manifest.json', scenario);
      await save('noop.json', {
        ...scenario,
        states: [first, { ...scenario.states[1], name: first.name }],
      });
      await expect(
        cli('probe-kfl', '--adapter', 'wpf', '--manifest', 'noop.json'),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining('STARCODE_WPF_PROBE_FAILED'),
        message: expect.stringContaining(
          'Expected state already present before interaction',
        ),
      });
      const image = local(proof.screenshots[0].image.path);
      await writeFile(
        image,
        await readFile(local(proof.screenshots[1].image.path)),
      );
      await expect(check()).rejects.toThrow('STARCODE_PROOF_FILE_CHANGED');
      await save('test.json', {
        ...binding,
        component: 'editor',
        state: 'missing',
        adapter: 'xunit',
        project: 'Tests/Tests.csproj',
        filter: 'FullyQualifiedName=States.Missing',
      });
      await expect(
        cli('probe-tests', '--file', 'test.json'),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(
          /STARCODE_(NATIVE_TEST_PASS_REQUIRED|TEST_PROBE_FAILED|TRX_INVALID)/,
        ),
      });
    } finally {
      if (
        path.dirname(root) === base &&
        path.basename(root).startsWith('native-proof-')
      )
        await rm(root, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
    }
  },
  180000,
);
