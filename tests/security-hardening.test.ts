import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_KFL_MANIFEST_BYTES,
  runKflProbe,
} from '../src/commands/kfl-probe.js';
import { initializeV3Project } from '../src/commands/v3-init.js';
import {
  type DeliveryProof,
  evaluateDeliveryProof,
  verifyDeliveryProof,
} from '../src/context/delivery-proof.js';
import { createUlid } from '../src/context/ids.js';
import { executionCommandDigest } from '../src/runtime/execution-runner.js';
import { createSession } from '../src/runtime/session.js';
import { detectInstalledOptionalSkills } from '../src/system/installed-skills.js';
import { computeKflToolDigest } from '../src/system/kfl-digest.js';
import {
  buildVitestArgv,
  packagedVitestReporterPath,
} from '../src/system/tdd-evidence.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function validPngBytes(accent = 42): Buffer {
  const image = new PNG({ width: 4, height: 4 });
  for (let i = 0; i < image.data.length; i += 4) {
    image.data[i] = i === 0 ? accent : 230;
    image.data[i + 1] = 90;
    image.data[i + 2] = 20;
    image.data[i + 3] = 255;
  }
  return PNG.sync.write(image);
}

/**
 * Installs a lightweight, deterministic KFL mock that behaves like KFL v2:
 * validates --output-root and --html-root, writes a real PNG inside
 * --output-root, records received args, and emits a clean Report v2 JSON.
 */
async function installMockKfl(
  skillDir: string,
  options: {
    markerFile?: string;
    probeTag?: string;
    probeNames?: string[];
    probeOverrides?: Record<string, Record<string, unknown>>;
  } = {},
): Promise<void> {
  await mkdir(path.join(skillDir, 'tools/lib'), { recursive: true });
  await mkdir(path.join(skillDir, 'tools/grid'), { recursive: true });
  await mkdir(path.join(skillDir, 'tools/surface'), { recursive: true });
  await writeFile(
    path.join(skillDir, 'SKILL.md'),
    `# Mock KFL (${options.probeTag ?? 'host'})\n`,
  );
  await writeFile(
    path.join(skillDir, 'tools/package.json'),
    JSON.stringify({ name: 'mock-kfl-tools', version: '2.0.0' }),
  );
  await writeFile(
    path.join(skillDir, 'tools/package-lock.json'),
    JSON.stringify({ name: 'mock-kfl-tools', lockfileVersion: 3 }),
  );
  await writeFile(
    path.join(skillDir, 'tools/lib/interaction-probes.mjs'),
    `export const PROBE_TAG = ${JSON.stringify(options.probeTag ?? 'host')};\n`,
  );
  await writeFile(
    path.join(skillDir, 'tools/lib/browser.mjs'),
    'export function browserMeta() { return { path: "mock", version: "1.0", source: "mock" }; }\n',
  );
  await writeFile(
    path.join(skillDir, 'tools/grid/audit.mjs'),
    '// grid audit mock\n',
  );
  await writeFile(
    path.join(skillDir, 'tools/surface/audit.mjs'),
    '// surface audit mock\n',
  );

  const samplePngBase64 = validPngBytes(77).toString('base64');
  const auditScript = `
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PROBE_TAG } from './lib/interaction-probes.mjs';
import { browserMeta } from './lib/browser.mjs';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const marker = ${JSON.stringify(options.markerFile ?? null)};
if (marker) {
  writeFileSync(marker, JSON.stringify({ tag: PROBE_TAG, args }));
}
const manifestPath = flag('--manifest');
const outputRoot = flag('--output-root');
const htmlRoot = flag('--html-root');
if (!manifestPath || !outputRoot || !htmlRoot) {
  console.error('missing required safety flags');
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const pngBytes = Buffer.from(${JSON.stringify(samplePngBase64)}, 'base64');
const pngSha = createHash('sha256').update(pngBytes).digest('hex');
const probeNames = ${JSON.stringify(
    options.probeNames ?? [
      'focus',
      'action-hierarchy',
      'overflow-occlusion',
      'surface',
    ],
  )};
const probeOverrides = ${JSON.stringify(options.probeOverrides ?? {})};
const states = [];
for (const comp of manifest.components) {
  for (const st of comp.states) {
    const dest = path.resolve(outputRoot, st.screenshot);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, pngBytes, { flag: 'wx' });
    const cleanProbe = {
      exitCode: 0,
      violations: [],
      advisories: [],
      exempted: [],
      coverage: {
        scopeSelector: null,
        scannedElements: 1,
        shadowRootsScanned: 0,
        framesScanned: 0,
        uncoveredSurfaces: [],
        complete: true,
      },
    };
    const probes = {};
    for (const name of probeNames) {
      probes[name] = { ...cleanProbe, ...(probeOverrides[name] ?? {}) };
    }
    for (const [name, patch] of Object.entries(probeOverrides)) {
      if (!probes[name]) probes[name] = { ...cleanProbe, ...patch };
    }
    states.push({
      component: comp.name,
      state: st.name,
      kind: 'interaction',
      route: st.route,
      viewport: st.viewport ?? { width: 1280, height: 800 },
      geometry: 'rounded',
      theme: null,
      scopeSelector: null,
      exitCode: 0,
      actions: [{ index: 0, type: 'click', pass: true }],
      assertionCount: 1,
      assertions: [{ selector: 'p', type: 'text', equals: 'ok', pass: true }],
      screenshot: { path: dest, sha256: pngSha },
      coverage: cleanProbe.coverage,
      violations: [],
      probes,
    });
  }
}
console.log(JSON.stringify({
  schemaVersion: 2,
  exitCode: 0,
  states,
  diagnostic: { browser: browserMeta() },
}));
`;
  await writeFile(path.join(skillDir, 'tools/audit.mjs'), auditScript);
}

async function createUiProofFixture(hostHome: string) {
  const root = await makeTempDir('starcode-sec-proj-');
  vi.spyOn(os, 'homedir').mockReturnValue(hostHome);
  vi.stubEnv('STARCODE_SKILL_DIRS', '');
  await initializeV3Project({ projectRoot: root });
  const executor = createUlid();
  const reviewer = createUlid();
  const session = await createSession(root, {
    actorId: reviewer,
    client: 'sec-test',
    identitySource: 'explicit',
  });
  const head = 'a'.repeat(40);
  const changeDigest = `sha256:${'b'.repeat(64)}`;
  await mkdir(path.join(root, '.starcode/local/evidence'), { recursive: true });

  const save = async (name: string, value: unknown) => {
    const bytes = Buffer.isBuffer(value)
      ? value
      : Buffer.from(JSON.stringify(value));
    const rel = `.starcode/local/evidence/${name}`;
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), bytes);
    return { path: rel, sha256: sha256(bytes) };
  };

  const directory = '.starcode/local/evidence/test-execution';
  const argv = buildVitestArgv([process.execPath, 'sec-fixture']);
  const rawReport = await save('test-execution/raw.json', {
    producer: packagedVitestReporterPath(),
    runner: path.join(
      path.dirname(packagedVitestReporterPath()),
      'vitest-runner.js',
    ),
    runId: 'sec-run',
    executorId: 'sec-exec',
    reason: 'passed',
    collectionErrors: 0,
    unhandledErrors: 0,
    tests: [{ name: 'renders state', status: 'passed', assertionCount: 1 }],
  });
  const commandDigest = executionCommandDigest(root, argv, 1000);
  await save('test-execution/request.json', {
    runId: 'sec-run',
    executorId: 'sec-exec',
    argv,
    projectRoot: root,
    timeoutMs: 1000,
    commandDigest,
    env: { STARCODE_VITEST_REPORT: path.join(root, rawReport.path) },
  });
  await save('test-execution/result.json', {
    status: 'succeeded',
    exitCode: 0,
    started: true,
    cleanupConfirmed: true,
    identity: { runId: 'sec-run', executorId: 'sec-exec', commandDigest },
  });
  const testReport = await save('test.json', {
    version: 1,
    head,
    changeDigest,
    component: 'editor',
    state: 'loaded',
    tests: [{ name: 'renders state', status: 'passed', assertions: 1 }],
    execution: { directory, rawReport },
  });
  const reviewFile = await save('review.json', {
    head,
    changeDigest,
    reviewerActorId: reviewer,
    status: 'passed',
    findings: [],
  });
  const screenshotFile = await save('loaded.png', validPngBytes(33));
  await writeFile(path.join(root, 'index.html'), '<p>ok</p>');
  await writeFile(
    path.join(root, 'affected.json'),
    JSON.stringify({
      components: [
        {
          name: 'editor',
          states: [
            {
              name: 'loaded',
              route: './index.html',
              viewport: { width: 800, height: 600 },
              actions: [{ type: 'click', selector: 'p' }],
              assertions: [{ type: 'text', selector: 'p', equals: 'ok' }],
              screenshot: 'loaded.png',
            },
          ],
        },
      ],
    }),
  );

  const proof: DeliveryProof = {
    version: 1,
    head,
    changeDigest,
    executorActorId: executor,
    reviewerActorId: reviewer,
    reviewerSessionId: session.sessionId,
    review: reviewFile,
    components: [
      {
        id: 'editor',
        paths: ['src/editor.tsx'],
        kind: 'ui',
        states: ['loaded'],
      },
    ],
    tests: [{ component: 'editor', state: 'loaded', report: testReport }],
    screenshots: [
      { component: 'editor', state: 'loaded', image: screenshotFile },
    ],
    kfl: null,
  };

  return { root, head, changeDigest, executor, reviewer, session, proof, save };
}

describe('Step 2A security hardening', () => {
  it('blocks project-local fake .codex/skills KFL from shadowing host trust root or executing arbitrary JS', async () => {
    const fakeHome = await makeTempDir('starcode-sec-home-');
    const f = await createUiProofFixture(fakeHome);

    const pwnMarker = path.join(f.root, 'project-kfl-executed.marker');
    const projectKflDir = path.join(
      f.root,
      '.codex/skills/kasidia-frontend-law',
    );
    await installMockKfl(projectKflDir, {
      markerFile: pwnMarker,
      probeTag: 'evil-project',
    });

    // Without host KFL: probe-kfl and delivery gate both intercept project shadow.
    await expect(
      runKflProbe(f.root, {
        manifest: 'affected.json',
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PROJECT_SHADOW_REJECTED');
    expect(existsSync(pwnMarker)).toBe(false);

    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PROJECT_SHADOW_REJECTED');

    // Now install genuine host KFL alongside the malicious project shadow.
    const hostMarker = path.join(f.root, 'host-kfl-executed.marker');
    const hostKflDir = path.join(
      fakeHome,
      '.gemini/config/skills/kasidia-frontend-law',
    );
    await installMockKfl(hostKflDir, {
      markerFile: hostMarker,
      probeTag: 'trusted-host',
    });

    const detected = await detectInstalledOptionalSkills(f.root, {
      homeDir: fakeHome,
      env: {},
      trustPolicy: 'host_only',
    });
    const kflSkill = detected.skills.find(
      (s) => s.name === 'kasidia-frontend-law',
    );
    expect(kflSkill).toMatchObject({
      installed: true,
      status: 'installed',
      source: 'host',
      projectShadow: {
        detected: true,
        paths: [path.resolve(projectKflDir)],
      },
    });

    // Running probe-kfl MUST execute the host KFL, NEVER the project shadow,
    // and report the ignored shadow path explicitly.
    const receipt = await runKflProbe(f.root, {
      manifest: 'affected.json',
      optionalSkillsOptions: { homeDir: fakeHome, env: {} },
    });
    expect(existsSync(pwnMarker)).toBe(false);
    expect(existsSync(hostMarker)).toBe(true);
    expect(receipt.skillSource).toBe('host');
    expect(receipt.projectShadowsIgnored).toEqual([
      path.resolve(projectKflDir),
    ]);

    // Delivery proof succeeds with the host receipt and exclusive output screenshot.
    f.proof.kfl = receipt;
    const shotRel = `${receipt.outputRoot}/loaded.png`;
    f.proof.screenshots = [
      {
        component: 'editor',
        state: 'loaded',
        image: {
          path: shotRel,
          sha256: sha256(await readFile(path.join(f.root, shotRel))),
        },
      },
    ];
    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).resolves.toBeUndefined();
  });

  it('allows project-local KFL only with explicit controlled approval on both probe and gate, recording source', async () => {
    const fakeHome = await makeTempDir('starcode-sec-home-optin-');
    const f = await createUiProofFixture(fakeHome);
    const projectKflDir = path.join(
      f.root,
      '.agents/skills/kasidia-frontend-law',
    );
    await installMockKfl(projectKflDir, { probeTag: 'approved-project' });

    const receipt = await runKflProbe(f.root, {
      manifest: 'affected.json',
      allowProjectSkill: true,
      optionalSkillsOptions: { homeDir: fakeHome, env: {} },
    });
    expect(receipt.skillSource).toBe('project');

    f.proof.kfl = receipt;
    const shotRel = `${receipt.outputRoot}/loaded.png`;
    f.proof.screenshots = [
      {
        component: 'editor',
        state: 'loaded',
        image: {
          path: shotRel,
          sha256: sha256(await readFile(path.join(f.root, shotRel))),
        },
      },
    ];

    // Gate still rejects project receipt by default!
    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PROJECT_SHADOW_REJECTED');

    // Only passes when gate also explicitly opts in.
    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        allowProjectKfl: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects symbolic links/junctions and classifies missing, incomplete, and symlink_rejected skills', async () => {
    const fakeHome = await makeTempDir('starcode-sec-sym-home-');
    const externalDir = await makeTempDir('starcode-sec-external-skill-');
    const f = await createUiProofFixture(fakeHome);

    await installMockKfl(externalDir, { probeTag: 'external-target' });

    // Host skill directory is a directory junction/symlink to externalDir.
    const hostSkillsParent = path.join(fakeHome, '.gemini/config/skills');
    await mkdir(hostSkillsParent, { recursive: true });
    await symlink(
      externalDir,
      path.join(hostSkillsParent, 'kasidia-frontend-law'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    // Incomplete skill: directory exists without SKILL.md.
    await mkdir(path.join(hostSkillsParent, 'develop-with-visual-spec'), {
      recursive: true,
    });

    const detected = await detectInstalledOptionalSkills(f.root, {
      homeDir: fakeHome,
      env: {},
      trustPolicy: 'host_only',
    });
    expect(
      detected.skills.find((s) => s.name === 'kasidia-frontend-law'),
    ).toMatchObject({
      installed: false,
      status: 'symlink_rejected',
      source: 'none',
    });
    expect(
      detected.skills.find((s) => s.name === 'develop-with-visual-spec'),
    ).toMatchObject({
      installed: false,
      status: 'incomplete',
      source: 'none',
    });
    expect(
      detected.skills.find((s) => s.name === 'kasidia-concept-law'),
    ).toMatchObject({
      installed: false,
      status: 'missing',
      source: 'none',
    });

    await expect(
      runKflProbe(f.root, {
        manifest: 'affected.json',
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_SYMLINK_REJECTED');

    // Delivery proof must NOT fail open when host KFL is rejected for symlinks.
    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_SYMLINK_REJECTED');
  });

  it('rejects out-of-root --manifest/--html/--html-root, symlink escapes, oversized manifests, and passes exclusive --output-root', async () => {
    const fakeHome = await makeTempDir('starcode-sec-bounds-home-');
    const outsideDir = await makeTempDir('starcode-sec-outside-');
    const f = await createUiProofFixture(fakeHome);

    const hostMarker = path.join(f.root, 'args-observed.json');
    const hostKflDir = path.join(
      fakeHome,
      '.gemini/config/skills/kasidia-frontend-law',
    );
    await installMockKfl(hostKflDir, { markerFile: hostMarker });

    const outsideManifest = path.join(outsideDir, 'outside.json');
    const outsideHtml = path.join(outsideDir, 'outside.html');
    await writeFile(outsideManifest, '{"components":[]}');
    await writeFile(outsideHtml, '<p>outside</p>');

    // 1. Absolute path outside projectRoot.
    await expect(
      runKflProbe(f.root, {
        manifest: outsideManifest,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PATH_OUTSIDE_PROJECT');

    // 2. Relative .. traversal outside projectRoot.
    const relEscape = path.relative(f.root, outsideManifest);
    await expect(
      runKflProbe(f.root, {
        manifest: relEscape,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PATH_OUTSIDE_PROJECT');

    // 3. Out-of-root --html and --html-root.
    await expect(
      runKflProbe(f.root, {
        html: outsideHtml,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PATH_OUTSIDE_PROJECT');

    await expect(
      runKflProbe(f.root, {
        manifest: 'affected.json',
        htmlRoot: outsideDir,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PATH_OUTSIDE_PROJECT');

    // 4. Junction inside projectRoot pointing outside.
    const linkedDir = path.join(f.root, 'linked-outside');
    await symlink(
      outsideDir,
      linkedDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await expect(
      runKflProbe(f.root, {
        manifest: 'linked-outside/outside.json',
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_SYMLINK_REJECTED');

    await expect(
      runKflProbe(f.root, {
        manifest: 'affected.json',
        htmlRoot: 'linked-outside',
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_SYMLINK_REJECTED');

    // 5. Oversized manifest (> 1 MiB) rejected before execution.
    await writeFile(
      path.join(f.root, 'huge.json'),
      ' '.repeat(MAX_KFL_MANIFEST_BYTES + 128),
    );
    await expect(
      runKflProbe(f.root, {
        manifest: 'huge.json',
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_MANIFEST_TOO_LARGE');

    // 6. Existing project file with same screenshot name must NEVER be overwritten;
    //    KFL must receive exclusive --output-root inside runDirectory/output and --html-root.
    const existingRootShot = path.join(f.root, 'loaded.png');
    await writeFile(existingRootShot, 'ORIGINAL_PROJECT_ASSET');

    const receipt = await runKflProbe(f.root, {
      manifest: 'affected.json',
      optionalSkillsOptions: { homeDir: fakeHome, env: {} },
    });
    expect(await readFile(existingRootShot, 'utf8')).toBe(
      'ORIGINAL_PROJECT_ASSET',
    );
    const observed = JSON.parse(await readFile(hostMarker, 'utf8')) as {
      args: string[];
    };
    const outIdx = observed.args.indexOf('--output-root');
    const htmlRootIdx = observed.args.indexOf('--html-root');
    expect(outIdx).toBeGreaterThan(-1);
    expect(htmlRootIdx).toBeGreaterThan(-1);
    expect(observed.args).not.toContain('--allow-overwrite');
    expect(path.resolve(observed.args[outIdx + 1] ?? '')).toBe(
      path.resolve(f.root, receipt.runDirectory, 'output'),
    );
    expect(
      existsSync(path.join(f.root, receipt.outputRoot, 'loaded.png')),
    ).toBe(true);
  });

  it('ignores STARCODE_SKILL_DEV_ROOT in hooks.mjs whenever skill-bundle.json exists', async () => {
    const hooksUrl = pathToFileURL(
      path.resolve('skills/starcode/scripts/hooks.mjs'),
    ).href;
    const hooks = (await import(hooksUrl)) as {
      resolveCliTarget: (
        root: string,
        env?: Record<string, string>,
      ) => {
        bundled: boolean;
        devOverrideUsed: boolean;
        runtime: string;
        entry: string;
      };
      act: (
        ctx: {
          root: string;
          dir: string;
          base: string;
          input: { projectRoot: string };
        },
        step: string,
      ) => void;
    };

    const devSkillRoot = await makeTempDir('starcode-dev-skill-');
    const fakeDevOverride = await makeTempDir('starcode-evil-dev-');
    const pwnMarker = path.join(fakeDevOverride, 'dev-override-ran.marker');
    await mkdir(path.join(fakeDevOverride, 'dist'), { recursive: true });
    await writeFile(
      path.join(fakeDevOverride, 'dist/cli.js'),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pwnMarker)}, 'pwned'); console.log(JSON.stringify({ authority: 'v3', documentAccess: { documents: [] }, entryInstallation: { status: 'ok' }, governance: { status: 'ok' } }));`,
    );

    // Without skill-bundle.json (pure source dev checkout): dev override is allowed.
    const devResolved = hooks.resolveCliTarget(devSkillRoot, {
      STARCODE_SKILL_DEV_ROOT: fakeDevOverride,
    });
    expect(devResolved).toEqual({
      bundled: false,
      devOverrideUsed: true,
      runtime: process.execPath,
      entry: path.join(fakeDevOverride, 'dist', 'cli.js'),
    });

    // Once skill-bundle.json exists (distributed portable package):
    // STARCODE_SKILL_DEV_ROOT is unconditionally ignored and locked to bundled runtime/node.exe + dist/cli.js.
    await writeFile(
      path.join(devSkillRoot, 'skill-bundle.json'),
      JSON.stringify({ schemaVersion: 1, platform: 'windows-x64' }),
    );
    const bundledResolved = hooks.resolveCliTarget(devSkillRoot, {
      STARCODE_SKILL_DEV_ROOT: fakeDevOverride,
    });
    expect(bundledResolved).toEqual({
      bundled: true,
      devOverrideUsed: false,
      runtime: path.join(devSkillRoot, 'runtime', 'node.exe'),
      entry: path.join(devSkillRoot, 'dist', 'cli.js'),
    });

    // End-to-end act() invocation with STARCODE_SKILL_DEV_ROOT set must refuse
    // to execute the attacker's dist/cli.js and fail looking for bundled runtime/node.exe.
    const runDir = await makeTempDir('starcode-hooks-run-');
    vi.stubEnv('STARCODE_SKILL_DEV_ROOT', fakeDevOverride);
    expect(() =>
      hooks.act(
        {
          root: devSkillRoot,
          dir: runDir,
          base: runDir,
          input: { projectRoot: '.' },
        },
        'inspect',
      ),
    ).toThrow();
    expect(existsSync(pwnMarker)).toBe(false);
  });

  it('accepts legacy four-probe and KFL 2.2 five-probe reports while validating supplemental probes', async () => {
    const legacyProbes = [
      'focus',
      'action-hierarchy',
      'overflow-occlusion',
      'surface',
    ];
    const fiveProbes = [...legacyProbes, 'micro-geometry'];
    const setup = async (options: Parameters<typeof installMockKfl>[1]) => {
      const fakeHome = await makeTempDir('starcode-sec-probe-home-');
      const f = await createUiProofFixture(fakeHome);
      const hostKflDir = path.join(
        fakeHome,
        '.gemini/config/skills/kasidia-frontend-law',
      );
      await installMockKfl(hostKflDir, options);
      const receipt = await runKflProbe(f.root, {
        manifest: 'affected.json',
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      });
      f.proof.kfl = receipt;
      const shotRel = `${receipt.outputRoot}/loaded.png`;
      f.proof.screenshots = [
        {
          component: 'editor',
          state: 'loaded',
          image: {
            path: shotRel,
            sha256: sha256(await readFile(path.join(f.root, shotRel))),
          },
        },
      ];
      const input = {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      };
      return {
        verify: () => verifyDeliveryProof(f.root, input),
        evaluate: () => evaluateDeliveryProof(f.root, input),
      };
    };

    await expect(
      (await setup({ probeNames: legacyProbes })).verify(),
    ).resolves.toBeUndefined();
    await expect(
      (await setup({ probeNames: fiveProbes })).verify(),
    ).resolves.toBeUndefined();

    await expect(
      (
        await setup({
          probeNames: [
            'focus',
            'action-hierarchy',
            'overflow-occlusion',
            'micro-geometry',
          ],
        })
      ).verify(),
    ).rejects.toThrow('STARCODE_KFL_INTERACTION_INVALID');

    await expect(
      (
        await setup({
          probeNames: fiveProbes,
          probeOverrides: {
            'micro-geometry': {
              exitCode: 1,
              violations: [
                { check: 'micro-overflow-clipping', detail: 'clipped' },
              ],
            },
          },
        })
      ).verify(),
    ).rejects.toThrow('STARCODE_KFL_INTERACTION_INVALID');
    await expect(
      (
        await setup({
          probeNames: fiveProbes,
          probeOverrides: {
            'micro-geometry': { coverage: { complete: true } },
          },
        })
      ).verify(),
    ).rejects.toThrow('STARCODE_KFL_INTERACTION_INVALID');
    await expect(
      (
        await setup({
          probeNames: fiveProbes,
          probeOverrides: {
            'micro-geometry': { advisories: 'invalid' },
          },
        })
      ).verify(),
    ).rejects.toThrow('STARCODE_KFL_INTERACTION_INVALID');

    const incomplete = await setup({
      probeNames: fiveProbes,
      probeOverrides: {
        'micro-geometry': {
          coverage: {
            scopeSelector: null,
            scannedElements: 1,
            shadowRootsScanned: 0,
            framesScanned: 0,
            uncoveredSurfaces: [
              { kind: 'canvas', element: 'canvas', detail: 'unmeasured' },
            ],
            complete: false,
          },
        },
      },
    });
    const assessment = await incomplete.evaluate();
    expect(assessment.kflCoverage).toEqual({
      complete: false,
      gaps: [
        {
          cell: ['editor', 'loaded', 800, 600, null],
          probe: 'micro-geometry',
          uncoveredSurfaces: [
            { kind: 'canvas', element: 'canvas', detail: 'unmeasured' },
          ],
        },
      ],
    });
  });

  it('rejects KFL receipts when tools/lib/*.mjs or sibling manifests are tampered while entry audit.mjs is unchanged', async () => {
    const fakeHome = await makeTempDir('starcode-sec-digest-home-');
    const f = await createUiProofFixture(fakeHome);
    const hostKflDir = path.join(
      fakeHome,
      '.gemini/config/skills/kasidia-frontend-law',
    );
    await installMockKfl(hostKflDir, { probeTag: 'v2-clean' });

    const receipt = await runKflProbe(f.root, {
      manifest: 'affected.json',
      optionalSkillsOptions: { homeDir: fakeHome, env: {} },
    });
    f.proof.kfl = receipt;
    const shotRel = `${receipt.outputRoot}/loaded.png`;
    f.proof.screenshots = [
      {
        component: 'editor',
        state: 'loaded',
        image: {
          path: shotRel,
          sha256: sha256(await readFile(path.join(f.root, shotRel))),
        },
      },
    ];

    // Baseline passes.
    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).resolves.toBeUndefined();

    // Verify toolDigest actually covers tools/lib/* and tools/package.json.
    const computed = await computeKflToolDigest(
      path.join(hostKflDir, 'SKILL.md'),
      'interaction',
    );
    const coveredPaths = computed.files.map((item) => item.path);
    expect(coveredPaths).toContain('tools/audit.mjs');
    expect(coveredPaths).toContain('tools/lib/interaction-probes.mjs');
    expect(coveredPaths).toContain('tools/lib/browser.mjs');
    expect(coveredPaths).toContain('tools/package.json');
    expect(coveredPaths).toContain('tools/package-lock.json');
    expect(coveredPaths).toContain('tools/grid/audit.mjs');
    expect(coveredPaths).toContain('tools/surface/audit.mjs');

    // Tamper ONLY tools/lib/interaction-probes.mjs (leave SKILL.md and tools/audit.mjs untouched).
    const probesLib = path.join(hostKflDir, 'tools/lib/interaction-probes.mjs');
    const originalLib = await readFile(probesLib, 'utf8');
    await writeFile(probesLib, `${originalLib}\n// silent tamper\n`);
    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PROBE_STALE');

    // Restore probesLib and tamper tools/package.json instead.
    await writeFile(probesLib, originalLib);
    const pkgPath = path.join(hostKflDir, 'tools/package.json');
    const originalPkg = await readFile(pkgPath, 'utf8');
    await writeFile(pkgPath, '{"name":"tampered","version":"2.0.0"}');
    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_KFL_PROBE_STALE');

    // Restore package.json -> passes again.
    await writeFile(pkgPath, originalPkg);
    await expect(
      verifyDeliveryProof(f.root, {
        proof: f.proof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).resolves.toBeUndefined();
  });

  it('reports local --reviewer-name honestly as local_session_only and validates external attestation extension point', async () => {
    const fakeHome = await makeTempDir('starcode-sec-rev-home-');
    const f = await createUiProofFixture(fakeHome);

    // 1. Default local session is reported honestly as local_session_only.
    const localAssessment = await evaluateDeliveryProof(f.root, {
      proof: f.proof,
      head: f.head,
      changeDigest: f.changeDigest,
      executorActorId: f.executor,
      uiRequired: true,
      optionalSkillsOptions: { homeDir: fakeHome, env: {} },
    });
    expect(localAssessment).toMatchObject({
      independenceLevel: 'local_session_only',
      independenceVerified: false,
      isolationBoundary: 'same_host_same_write_permission',
      reviewerActorId: f.reviewer,
      reviewerSessionId: f.session.sessionId,
      externalAttestationVerifierId: null,
    });
    expect(localAssessment.boundaryNotice).toMatch(/not cryptographically/i);

    // 2. Local self-signed proof cannot falsely claim external_attested.
    await expect(
      evaluateDeliveryProof(f.root, {
        proof: { ...f.proof, reviewIndependence: 'external_attested' },
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_EXTERNAL_REVIEW_ATTESTATION_REQUIRED');

    // 3. Local review.json cannot falsely claim independenceVerified: true.
    const overstatedReview = await f.save('overstated-review.json', {
      head: f.head,
      changeDigest: f.changeDigest,
      reviewerActorId: f.reviewer,
      status: 'passed',
      findings: [],
      independenceVerified: true,
    });
    await expect(
      evaluateDeliveryProof(f.root, {
        proof: { ...f.proof, review: overstatedReview },
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_REVIEW_INDEPENDENCE_MISREPRESENTED');

    // 4. External attestation fails closed when no verifier is attached.
    const attestedProof: DeliveryProof = {
      ...f.proof,
      reviewIndependence: 'external_attested',
      externalAttestation: {
        schemaVersion: 1,
        verifierId: 'ci-isolated-reviewer-v1',
        attestationType: 'ed25519-detached-v1',
        keyId: 'key-2026-01',
        signature: 'sig-placeholder-base64',
        issuedAt: new Date().toISOString(),
      },
    };
    await expect(
      evaluateDeliveryProof(f.root, {
        proof: attestedProof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).rejects.toThrow('STARCODE_EXTERNAL_REVIEW_VERIFIER_UNAVAILABLE');

    // 5. Rejecting external verifier blocks delivery.
    await expect(
      evaluateDeliveryProof(f.root, {
        proof: attestedProof,
        head: f.head,
        changeDigest: f.changeDigest,
        executorActorId: f.executor,
        uiRequired: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
        externalReviewVerifier: {
          async verify() {
            return { verified: false, reason: 'bad signature' };
          },
        },
      }),
    ).rejects.toThrow('STARCODE_EXTERNAL_REVIEW_ATTESTATION_INVALID');

    // 6. Accepting external verifier grants external_attested assessment.
    const externalAssessment = await evaluateDeliveryProof(f.root, {
      proof: attestedProof,
      head: f.head,
      changeDigest: f.changeDigest,
      executorActorId: f.executor,
      uiRequired: true,
      optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      externalReviewVerifier: {
        async verify({ attestation }) {
          return {
            verified: attestation.verifierId === 'ci-isolated-reviewer-v1',
          };
        },
      },
    });
    expect(externalAssessment).toMatchObject({
      independenceLevel: 'external_attested',
      independenceVerified: true,
      isolationBoundary: 'external_attested_verifier',
      externalAttestationVerifierId: 'ci-isolated-reviewer-v1',
    });
  });
});
