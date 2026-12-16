import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, expect, it, vi } from 'vitest';
import { runKflProbe } from '../src/commands/kfl-probe.js';
import { runTestProbe } from '../src/commands/test-probe.js';
import { initializeV3Project } from '../src/commands/v3-init.js';
import {
  type DeliveryProof,
  assertNonblankPng,
  evaluateDeliveryProof,
  parseDeliveryProof,
  verifyDeliveryProof,
} from '../src/context/delivery-proof.js';
import { createUlid } from '../src/context/ids.js';
import { executionCommandDigest } from '../src/runtime/execution-runner.js';
import { createSession } from '../src/runtime/session.js';
import {
  buildVitestArgv,
  packagedVitestReporterPath,
} from '../src/system/tdd-evidence.js';

function first<T>(items: T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('Fixture must be nonempty');
  return item;
}
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
});
const hash = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
function png(color = 50) {
  const p = new PNG({ width: 4, height: 4 });
  for (let i = 0; i < p.data.length; i += 4) {
    p.data[i] = i === 0 ? color : 240;
    p.data[i + 1] = 80;
    p.data[i + 2] = 10;
    p.data[i + 3] = 255;
  }
  return PNG.sync.write(p);
}
async function fixture(ui = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'starcode-proof-'));
  roots.push(root);
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'));
  vi.stubEnv('STARCODE_SKILL_DIRS', '');
  await initializeV3Project({ projectRoot: root });
  const executor = createUlid();
  const reviewer = createUlid();
  const session = await createSession(root, {
    actorId: reviewer,
    client: 'review-test',
    identitySource: 'explicit',
  });
  const head = 'a'.repeat(40);
  const changeDigest = `sha256:${'b'.repeat(64)}`;
  await mkdir(path.join(root, '.starcode/local/evidence'), { recursive: true });
  const save = async (name: string, value: unknown) => {
    const bytes = Buffer.isBuffer(value)
      ? value
      : Buffer.from(JSON.stringify(value));
    const file = `.starcode/local/evidence/${name}`;
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), bytes);
    return { path: file, sha256: hash(bytes) };
  };
  const saveReport = async (
    name: string,
    state: string,
    tests: Array<{ name: string; status: string; assertions: number }>,
  ) => {
    const directory = `.starcode/local/evidence/${name}-execution`;
    const argv = buildVitestArgv([process.execPath, 'unit-fixture-producer']);
    const rawReport = await save(`${name}-execution/raw.json`, {
      producer: packagedVitestReporterPath(),
      runner: path.join(
        path.dirname(packagedVitestReporterPath()),
        'vitest-runner.js',
      ),
      runId: name,
      executorId: name,
      reason: 'passed',
      collectionErrors: 0,
      unhandledErrors: 0,
      tests: tests.map((t) => ({
        name: t.name,
        status: t.status,
        assertionCount: t.assertions,
      })),
    });
    const commandDigest = executionCommandDigest(root, argv, 1000);
    await save(`${name}-execution/request.json`, {
      runId: name,
      executorId: name,
      argv,
      projectRoot: root,
      timeoutMs: 1000,
      commandDigest,
      env: { STARCODE_VITEST_REPORT: path.join(root, rawReport.path) },
    });
    await save(`${name}-execution/result.json`, {
      status: 'succeeded',
      exitCode: 0,
      started: true,
      cleanupConfirmed: true,
      identity: { runId: name, executorId: name, commandDigest },
    });
    return save(name, {
      version: 1,
      head,
      changeDigest,
      component: 'editor',
      state,
      tests,
      execution: { directory, rawReport },
    });
  };
  const proof: DeliveryProof = {
    version: 1,
    head,
    changeDigest,
    executorActorId: executor,
    reviewerActorId: reviewer,
    reviewerSessionId: session.sessionId,
    review: await save('review.json', {
      head,
      changeDigest,
      reviewerActorId: reviewer,
      status: 'passed',
      findings: [],
    }),
    components: [
      {
        id: 'editor',
        paths: [ui ? 'src/editor.tsx' : 'src/parser.ts'],
        kind: ui ? 'ui' : 'logic',
        states: ['loaded'],
      },
    ],
    tests: [
      {
        component: 'editor',
        state: 'loaded',
        report: await saveReport('test.json', 'loaded', [
          { name: 'observes actual value', status: 'passed', assertions: 2 },
        ]),
      },
    ],
    screenshots: ui
      ? [
          {
            component: 'editor',
            state: 'loaded',
            image: await save('loaded.png', png()),
          },
        ]
      : [],
    kfl: null,
  };
  const check = (
    changedPaths?: string[],
    readBaseSource?: (file: string) => Promise<string | undefined>,
  ) =>
    verifyDeliveryProof(root, {
      proof,
      head,
      changeDigest,
      executorActorId: executor,
      uiRequired: ui,
      ...(changedPaths ? { changedPaths } : {}),
      ...(readBaseSource ? { readBaseSource } : {}),
    });
  return { root, proof, save, saveReport, check, head, changeDigest };
}
it('passes current structured tests and a different reviewer live session', async () => {
  const f = await fixture();
  await expect(f.check()).resolves.toBeUndefined();
});
it('requires every actual changed path to belong to a declared affected component', async () => {
  const f = await fixture();
  await expect(
    verifyDeliveryProof(f.root, {
      proof: f.proof,
      head: f.head,
      changeDigest: f.changeDigest,
      executorActorId: f.proof.executorActorId,
      changedPaths: ['src/forgotten.tsx'],
    }),
  ).rejects.toThrow('STARCODE_AFFECTED_COMPONENT_MISSING');
});
it('requires component/state coverage and refuses zero assertions, all skipped and failed rows', async () => {
  const f = await fixture();
  for (const tests of [
    [{ name: 'fake', status: 'passed', assertions: 0 }],
    [{ name: 'skip', status: 'skipped', assertions: 9 }],
    [{ name: 'bad', status: 'failed', assertions: 1 }],
  ]) {
    first(f.proof.tests).report = await f.saveReport(
      'test.json',
      'loaded',
      tests,
    );
    await expect(f.check()).rejects.toThrow(/ASSERTIONS|FAILED/);
  }
  first(f.proof.components).states.push('empty');
  await expect(f.check()).rejects.toThrow();
  expect(() => parseDeliveryProof({ ...f.proof, components: [] })).toThrow(
    /COVERAGE/,
  );
});
it('binds independent identity, HEAD, content summary and report file bytes', async () => {
  const f = await fixture();
  f.proof.reviewerActorId = f.proof.executorActorId;
  await expect(f.check()).rejects.toThrow(/INDEPENDENT/);
  const g = await fixture();
  g.proof.head = 'c'.repeat(40);
  await expect(g.check()).rejects.toThrow(/STALE/);
  const h = await fixture();
  await writeFile(path.join(h.root, h.proof.review.path), '{}');
  await expect(h.check()).rejects.toThrow(/FILE_CHANGED/);
});
it('requires nonblank decoded images for each UI state and rejects reused pixels', async () => {
  const f = await fixture(true);
  await expect(f.check()).resolves.toBeUndefined();
  f.proof.screenshots = [];
  await expect(f.check()).rejects.toThrow(/SCREENSHOT_REQUIRED/);
  const p = new PNG({ width: 4, height: 4 });
  p.data.fill(255);
  expect(() => assertNonblankPng(PNG.sync.write(p))).toThrow(/BLANK/);
  p.data.fill(0);
  expect(() => assertNonblankPng(PNG.sync.write(p))).toThrow(/BLANK/);
  expect(() => assertNonblankPng(Buffer.from('not an image'))).toThrow(
    /INVALID/,
  );
  const g = await fixture(true);
  first(g.proof.components).states.push('empty');
  const original = JSON.parse(
    (
      await readFile(path.join(g.root, first(g.proof.tests).report.path))
    ).toString(),
  );
  g.proof.tests.push({
    component: 'editor',
    state: 'empty',
    report: await g.saveReport('empty.json', 'empty', original.tests),
  });
  g.proof.screenshots.push({
    component: 'editor',
    state: 'empty',
    image: await g.save(
      'duplicate.png',
      PNG.sync.write(PNG.sync.read(png()), { deflateLevel: 1 }),
    ),
  });
  await expect(g.check()).rejects.toThrow(/REUSED/);
});
it('requires the actual installed KFL probe rather than treating installation as a pass', async () => {
  const f = await fixture(true);
  const skill = path.join(
    f.root,
    'home/.gemini/config/skills/kasidia-frontend-law',
  );
  await mkdir(path.join(skill, 'tools/grid'), { recursive: true });
  await writeFile(path.join(skill, 'SKILL.md'), 'KFL fixture');
  await writeFile(
    path.join(skill, 'tools/grid/audit.mjs'),
    '// fixture contract',
  );
  await expect(f.check()).rejects.toThrow(/KFL_PROBE_REQUIRED/);
});

async function verifyReleased(runDir: string) {
  const control = JSON.parse(
    await readFile(path.join(runDir, 'control.json'), 'utf8'),
  );
  const owned = JSON.parse(
    await readFile(path.join(runDir, 'owned-process.json'), 'utf8'),
  );
  const pids = [control.identity.pid, owned.pid];
  if (process.platform === 'win32') {
    const job = JSON.parse(
      await readFile(path.join(runDir, 'job-started.json'), 'utf8'),
    );
    pids.push(job.pid);
    const result = JSON.parse(
      (await readFile(path.join(runDir, 'job-result.json'), 'utf8')).replace(
        /^\uFEFF/,
        '',
      ),
    );
    expect(result.cleanupConfirmed).toBe(true);
  }
  for (const pid of pids) {
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow(
      expect.objectContaining({ code: 'ESRCH' }),
    );
  }
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(control.port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error('Supervisor port still open'));
    });
    socket.once('error', (err) => {
      if ((err as NodeJS.ErrnoException).code === 'ECONNREFUSED') resolve();
      else reject(err);
    });
  });
}
const geminiSkills = path.join(os.homedir(), '.gemini/config/skills');
const interactivePage = `<!doctype html>
<meta charset="utf-8">
<style>
  button { min-height: 32px }
  button:focus { outline: none; background: #173986; color: white }
  .row .hover-actions { visibility: hidden }
  .row:hover .hover-actions { visibility: visible }
</style>
<main>
  <button id="open" aria-haspopup="dialog" onclick="document.querySelector('dialog').showModal()">Open editor</button>
  <dialog><p>Edit the title</p><form method="dialog"><button>Close</button></form></dialog>
  <button id="options" aria-haspopup="menu" onclick="document.querySelector('#menu').hidden = false">Options</button>
  <div id="menu" hidden><button>Rename</button></div>
  <p class="row">Draft <button class="hover-actions">Archive</button></p>
</main>`;

it('requires an auditable static declaration and blocks one that contradicts source clues', async () => {
  const f = await fixture(true);
  const component = first(f.proof.components);
  component.paths = ['index.html'];
  const source = path.join(f.root, 'index.html');
  await writeFile(source, '<main><h1>Read the release notes</h1></main>');
  await expect(f.check(component.paths)).rejects.toThrow(
    /audited staticReason/,
  );
  component.uiCoverage = { staticReason: 'Read-only release notes markup' };
  await expect(f.check(component.paths)).resolves.toBeUndefined();
  await writeFile(source, interactivePage);
  await expect(f.check(component.paths)).rejects.toThrow(
    /index\.html \[dialog\].*index\.html \[dropdown\].*index\.html \[hover-reveal\]/,
  );
  await writeFile(
    source,
    interactivePage.replace('Edit the title', 'Edit the draft title'),
  );
  await expect(
    f.check(component.paths, async () => interactivePage),
  ).resolves.toBeUndefined();
  await writeFile(source, interactivePage.replace('showModal()', 'close()'));
  await expect(
    f.check(component.paths, async () => interactivePage),
  ).rejects.toThrow(/\[dialog\]/);
});

it.skipIf(
  !existsSync(path.join(geminiSkills, 'kasidia-frontend-law/tools/audit.mjs')),
)(
  'blocks an initial-only browser probe and accepts all three independently triggered captures',
  async () => {
    const f = await fixture(true);
    vi.stubEnv('STARCODE_SKILL_DIRS', geminiSkills);
    const component = first(f.proof.components);
    component.paths = ['index.html'];
    await writeFile(path.join(f.root, 'index.html'), interactivePage);
    const capture = (
      name: string,
      selector: string,
      action?: { type: string; selector: string },
    ) => ({
      name,
      route: './index.html',
      viewport: { width: 800, height: 600 },
      kind: action ? 'interaction' : 'initial',
      actions: action ? [action] : [],
      assertions: [{ type: 'visible', selector }],
      screenshot: `${name}.png`,
    });
    const initial = capture('loaded', '#open');
    const interactions = [
      { state: 'opened-dialog', surfaces: ['dialog'] },
      { state: 'opened-menu', surfaces: ['dropdown'] },
      { state: 'revealed-actions', surfaces: ['hover-reveal'] },
    ];
    const states = [
      initial,
      capture('opened-dialog', 'dialog', { type: 'click', selector: '#open' }),
      capture('opened-menu', '#menu', { type: 'click', selector: '#options' }),
      capture('revealed-actions', '.hover-actions', {
        type: 'hover',
        selector: '.row',
      }),
    ];
    const saveManifest = async (rows: typeof states) =>
      writeFile(
        path.join(f.root, 'affected.json'),
        JSON.stringify({
          components: [{ name: 'editor', states: rows }],
        }),
      );
    const probe = async () => {
      const receipt = await runKflProbe(f.root, {
        manifest: 'affected.json',
      }).catch(async (error: Error) => {
        const dir = error.message.match(
          /\.starcode\/local\/probes\/[\da-f-]+/,
        )?.[0];
        if (!dir) throw error;
        const audit = await readFile(
          path.join(f.root, dir, 'audit.json'),
          'utf8',
        );
        throw new Error(`${error.message}\n${audit}`);
      });
      f.proof.kfl = receipt;
      const report = JSON.parse(
        await readFile(path.join(f.root, receipt.report.path), 'utf8'),
      );
      f.proof.screenshots = report.states.map(
        (row: {
          state: string;
          screenshot: { path: string; sha256: string };
        }) => ({
          component: 'editor',
          state: row.state,
          image: {
            path: path
              .relative(f.root, row.screenshot.path)
              .split(path.sep)
              .join('/'),
            sha256: row.screenshot.sha256,
          },
        }),
      );
      await verifyReleased(path.join(f.root, receipt.runDirectory));
    };

    await saveManifest([initial]);
    await probe();
    await expect(f.check(component.paths)).rejects.toThrow(
      /STARCODE_UI_INTERACTION_COVERAGE_MISSING.*dialog.*dropdown.*hover-reveal/,
    );
    component.uiCoverage = { interactions: interactions.slice(0, 1) };
    component.states.push('opened-dialog');
    await expect(f.check(component.paths)).rejects.toThrow(
      /dropdown.*hover-reveal/,
    );
    component.uiCoverage = { interactions };
    component.states = states.map((state) => state.name);
    for (const { state } of interactions)
      f.proof.tests.push({
        component: 'editor',
        state,
        report: await f.saveReport(`${state}.json`, state, [
          { name: state, status: 'passed', assertions: 1 },
        ]),
      });
    await saveManifest(states);
    await probe();
    await expect(f.check(component.paths)).resolves.toBeUndefined();
    await saveManifest(states.slice(0, 1));
    await expect(f.check(component.paths)).rejects.toThrow(
      'STARCODE_KFL_MANIFEST_STALE',
    );
  },
  90000,
);

it.skipIf(
  !existsSync(path.join(geminiSkills, 'kasidia-frontend-law/tools/audit.mjs')),
)(
  'runs the installed Gemini interaction probe through delivery verification',
  async () => {
    const f = await fixture(true);
    vi.stubEnv('STARCODE_SKILL_DIRS', geminiSkills);
    await writeFile(
      path.join(f.root, 'index.html'),
      `<!doctype html><meta charset="utf-8"><p onclick="this.textContent='Loaded editor'">Open editor</p>`,
    );
    const manifest = {
      components: [
        {
          name: 'editor',
          states: [
            {
              name: 'loaded',
              route: './index.html',
              viewport: { width: 800, height: 600 },
              actions: [{ type: 'click', selector: 'p' }],
              assertions: [
                { type: 'text', selector: 'p', equals: 'Loaded editor' },
              ],
              screenshot: 'loaded.png',
            },
          ],
        },
      ],
    };
    await writeFile(
      path.join(f.root, 'affected.json'),
      JSON.stringify(manifest),
    );
    const cli = spawnSync(
      process.execPath,
      [
        path.resolve('dist/cli.js'),
        'probe-kfl',
        '--manifest',
        'affected.json',
        '--json',
      ],
      { cwd: f.root, windowsHide: true, encoding: 'utf8' },
    );
    expect(cli.status, cli.stderr).toBe(0);
    const receipt: NonNullable<DeliveryProof['kfl']> = JSON.parse(cli.stdout);
    expect(receipt.skillSource).toBe('host');
    expect(receipt.outputRoot).toBe(`${receipt.runDirectory}/output`);
    expect(existsSync(path.join(f.root, 'loaded.png'))).toBe(false);
    f.proof.kfl = receipt;
    const shotRelPath = `${receipt.outputRoot}/loaded.png`;
    first(f.proof.screenshots).image = {
      path: shotRelPath,
      sha256: hash(await readFile(path.join(f.root, shotRelPath))),
    };
    await f.check();
    const runDir = path.join(f.root, receipt.runDirectory);
    await verifyReleased(runDir);
    const demo = path.join(
      geminiSkills,
      'kasidia-frontend-law/tools/grid/demo',
    );
    const localDemo = path.join(f.root, 'grid-demo');
    await mkdir(localDemo, { recursive: true });
    for (const demoFile of ['demo.manifest.json', 'index.html', 'grid.css']) {
      await writeFile(
        path.join(localDemo, demoFile),
        await readFile(path.join(demo, demoFile)),
      );
    }
    f.proof.kfl.grid = await runKflProbe(f.root, {
      manifest: 'grid-demo/demo.manifest.json',
      html: 'grid-demo/index.html',
      viewports: [1440],
    });
    await verifyReleased(path.join(f.root, f.proof.kfl.grid.runDirectory));
    await f.check();
    const pageRun = spawnSync(
      process.execPath,
      [
        path.resolve('dist/cli.js'),
        'probe-kfl',
        '--html',
        'index.html',
        '--probe',
        'all',
        '--json',
      ],
      { cwd: f.root, windowsHide: true, encoding: 'utf8' },
    );
    expect(pageRun.status, pageRun.stderr).toBe(0);
    const pageReceipt = JSON.parse(pageRun.stdout);
    await verifyReleased(path.join(f.root, pageReceipt.runDirectory));
    f.proof.kfl = pageReceipt;
    await expect(f.check()).rejects.toThrow('STARCODE_KFL_PROBE_FAILED');
    f.proof.kfl = receipt;
    const reportPath = path.join(f.root, receipt.report.path);
    const original = await readFile(reportPath, 'utf8');
    const resultPath = path.join(runDir, 'result.json');
    const result = JSON.parse(await readFile(resultPath, 'utf8'));
    for (const scenario of [
      'missing-key',
      'exit-1',
      'exit-2',
      'missing-state',
      'hash',
      'assertions',
      'probe-failed',
      'empty-exemption',
      'incomplete-with-advisory',
    ]) {
      const report = JSON.parse(original);
      const row = report.states[0];
      switch (scenario) {
        case 'missing-key':
          row.probes.surface = undefined;
          break;
        case 'exit-1':
          report.exitCode = 1;
          break;
        case 'exit-2':
          report.exitCode = 2;
          break;
        case 'missing-state':
          report.states = [];
          break;
        case 'hash':
          row.screenshot.sha256 = '0'.repeat(64);
          break;
        case 'assertions':
          row.assertionCount = 0;
          break;
        case 'empty-exemption':
          row.probes.surface.exempted = [
            { check: 'fixture', detail: 'fixture', exemption: { reason: ' ' } },
          ];
          break;
        case 'incomplete-with-advisory':
          row.probes.surface.coverage.complete = false;
          row.probes.surface.advisories = [
            { check: 'fixture', detail: 'fixture' },
          ];
          break;
        case 'probe-failed':
          row.probes.focus.exitCode = 1;
          break;
      }
      const bytes = Buffer.from(JSON.stringify(report));
      await writeFile(reportPath, bytes);
      receipt.report.sha256 = hash(bytes);
      await writeFile(
        path.join(runDir, 'probe.json'),
        JSON.stringify({ ...receipt, exitCode: 0, cleanupConfirmed: true }),
      );
      await writeFile(
        resultPath,
        JSON.stringify({ ...result, stdout: bytes.toString() }),
      );
      if (scenario === 'incomplete-with-advisory') {
        const review = await evaluateDeliveryProof(f.root, {
          proof: f.proof,
          head: f.head,
          changeDigest: f.changeDigest,
          executorActorId: f.proof.executorActorId,
          uiRequired: true,
        });
        expect(review.kflCoverage).toMatchObject({
          complete: false,
          gaps: [{ probe: 'surface' }],
        });
      } else await expect(f.check()).rejects.toThrow(/KFL/);
    }

    const multi = {
      components: [
        {
          name: 'editor',
          states: [
            {
              ...manifest.components[0]?.states[0],
              // KFL 2.2 rejects manifests that set both viewport and viewports.
              viewport: undefined,
              viewports: [
                { width: 800, height: 600 },
                { width: 900, height: 700 },
              ],
              screenshot: 'loaded-{viewport}.png',
            },
          ],
        },
      ],
    };
    await writeFile(path.join(f.root, 'affected.json'), JSON.stringify(multi));
    const multiReceipt = await runKflProbe(f.root, {
      manifest: 'affected.json',
      geometry: 'rounded',
      adoptRules: 'TYP-1',
    });
    f.proof.kfl = multiReceipt;
    const multiReport = JSON.parse(
      await readFile(path.join(f.root, multiReceipt.report.path), 'utf8'),
    );
    f.proof.screenshots = multiReport.states.map(
      (s: {
        viewport: { width: number; height: number };
        screenshot: { path: string; sha256: string };
      }) => ({
        component: 'editor',
        state: 'loaded',
        viewport: s.viewport,
        theme: null,
        image: {
          path: path
            .relative(f.root, s.screenshot.path)
            .split(path.sep)
            .join('/'),
          sha256: s.screenshot.sha256,
        },
      }),
    );
    await f.check();
    f.proof.screenshots.pop();
    await expect(f.check()).rejects.toThrow(/KFL/);

    for (const [failureManifest, expected] of [
      [
        {
          components: [
            {
              name: 'editor',
              states: [
                {
                  name: 'loaded',
                  route: './index.html',
                  viewport: { width: 800, height: 600 },
                  actions: [],
                  assertions: [
                    { type: 'text', selector: 'p', equals: 'missing' },
                  ],
                  screenshot: 'bad.png',
                },
              ],
            },
          ],
        },
        1,
      ],
      [manifest, 2],
    ] as const) {
      await writeFile(
        path.join(f.root, 'affected.json'),
        JSON.stringify(failureManifest),
      );
      const cli = spawnSync(
        process.execPath,
        [
          path.resolve('dist/cli.js'),
          'probe-kfl',
          '--manifest',
          'affected.json',
        ],
        {
          cwd: f.root,
          windowsHide: true,
          encoding: 'utf8',
          env:
            expected === 2
              ? {
                  ...process.env,
                  KFL_CHROMIUM: path.join(f.root, 'missing-browser'),
                }
              : process.env,
        },
      );
      expect(cli.status, cli.stderr).toBe(expected);
      const location = cli.stderr.match(
        /\.starcode\/local\/probes\/[\da-f-]+/,
      )?.[0];
      if (!location) throw new Error(cli.stderr);
      const dir = path.join(f.root, location);
      await verifyReleased(dir);
      const evidence = JSON.parse(
        await readFile(path.join(dir, 'probe.json'), 'utf8'),
      );
      expect(evidence.exitCode).toBe(expected);
      expect(evidence.cleanupConfirmed).toBe(true);
      f.proof.kfl = {
        ...receipt,
        runDirectory: location,
        report: evidence.report,
      };
      await expect(f.check()).rejects.toThrow(/KFL/);
    }
  },
  90000,
);

it('binds real Node tests to the proof and rejects replay, changed evidence and synthetic passes', async () => {
  const f = await fixture();
  const stripTypes = process.allowedNodeEnvironmentFlags.has(
    '--experimental-strip-types',
  );
  const file = stripTypes ? 'example.test.mts' : 'example.test.mjs';
  const source = path.join(f.root, file);
  const input = {
    adapter: 'node' as const,
    head: f.head,
    changeDigest: f.changeDigest,
    component: 'editor',
    state: 'loaded',
    files: [file],
    stripTypes,
  };
  await writeFile(
    source,
    `import {test} from 'node:test'; import assert from 'node:assert/strict'; const a${stripTypes ? ':number' : ''}=4; test('works',()=>assert.equal(2+2,a));test.skip('later',()=>{});`,
  );
  const receipt = await runTestProbe(f.root, input);
  f.proof.tests = [receipt];
  await f.check();
  f.proof.tests.push(receipt);
  await expect(f.check()).rejects.toThrow(/REPLAY/);
  f.proof.tests.pop();
  const target = path.join(f.root, receipt.report.path);
  const report = JSON.parse(await readFile(target, 'utf8'));
  expect(report.counts).toEqual({ passed: 1, skipped: 1, failed: 0 });
  const rawFile = path.join(f.root, report.execution.rawReport.path);
  const result = await readFile(rawFile, 'utf8');
  const tampered = JSON.parse(result);
  tampered.stdout = JSON.stringify({
    ...JSON.parse(tampered.stdout),
    executorId: 'different',
  });
  await writeFile(rawFile, JSON.stringify(tampered));
  await expect(f.check()).rejects.toThrow(/REPORT_INVALID/);
  await writeFile(rawFile, result);
  report.tests[0].name = 'changed';
  const bytes = Buffer.from(JSON.stringify(report));
  await writeFile(target, bytes);
  receipt.report.sha256 = hash(bytes);
  await expect(f.check()).rejects.toThrow(/EXECUTION_INVALID/);
  await writeFile(source, "console.log('ok 1 - pretend');");
  await expect(runTestProbe(f.root, input)).rejects.toThrow(/PASS_REQUIRED/);
  await writeFile(
    source,
    "import {test,describe} from 'node:test'; describe('suite',()=>test.skip('later',()=>{}))",
  );
  await expect(runTestProbe(f.root, input)).rejects.toThrow(/PASS_REQUIRED/);
  await writeFile(
    source,
    "import {test} from 'node:test'; test('broken',()=>{throw Error('failure')})",
  );
  await expect(runTestProbe(f.root, input)).rejects.toThrow(/PROBE_FAILED/);
  await expect(
    runTestProbe(f.root, { ...input, files: ['../outside.js'] }),
  ).rejects.toThrow(/INPUT_INVALID/);
  await expect(
    runTestProbe(f.root, { ...input, argv: ['--eval'] }),
  ).rejects.toThrow(/INPUT_INVALID/);
}, 90000);
it
  .skipIf(!process.env.STARCODE_NATIVE_TOOL_TESTS)
  .each(['cargo', 'pytest'] as const)(
  'verifies managed %s results and rejects an all-skipped suite',
  async (adapter) => {
    const f = await fixture();
    const input = {
      adapter,
      head: f.head,
      changeDigest: f.changeDigest,
      component: 'editor',
      state: 'loaded',
    };
    const source = path.join(
      f.root,
      adapter === 'cargo' ? 'lib.rs' : 'test_behavior.py',
    );
    if (adapter === 'cargo')
      await writeFile(
        path.join(f.root, 'Cargo.toml'),
        '[package]\nname="sample"\nversion="0.1.0"\nedition="2021"\n[lib]\npath="lib.rs"\n',
      );
    const skipped =
      adapter === 'cargo'
        ? '#[test] #[ignore] fn later() {}'
        : 'import pytest\n@pytest.mark.skip\ndef test_later(): pass';
    await writeFile(
      source,
      `${skipped}\n${adapter === 'cargo' ? '#[test] fn works() { assert_eq!(2+2,4); }' : 'def test_works(): assert 2+2 == 4'}`,
    );
    const receipt = await runTestProbe(f.root, input);
    expect(
      JSON.parse(await readFile(path.join(f.root, receipt.report.path), 'utf8'))
        .counts,
    ).toEqual({ passed: 1, skipped: 1, failed: 0 });
    f.proof.tests = [receipt];
    await f.check();
    await writeFile(source, skipped);
    await expect(runTestProbe(f.root, input)).rejects.toThrow(
      /PASS_REQUIRED|PROBE_FAILED/,
    );
    await writeFile(source, adapter === 'cargo' ? '' : '# empty');
    await expect(runTestProbe(f.root, input)).rejects.toThrow(
      /PASS_REQUIRED|PROBE_FAILED/,
    );
  },
  120000,
);
