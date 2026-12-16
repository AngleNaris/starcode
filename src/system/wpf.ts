import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DeliveryProof, KflReceipt } from '../context/delivery-proof.js';
import { frontendSource } from '../context/interaction-coverage.js';
import { isRecord } from '../context/validation.js';
import { runBoundedCommand } from '../runtime/execution-runner.js';
import { computeKflSkillDigest, computeKflToolDigest } from './kfl-digest.js';
import {
  localBytes,
  managedResult,
  runIdFor,
  sha256,
} from './managed-probe.js';
import { assertNonblankPng } from './probe-image.js';
import { packagedVitestReporterPath } from './tdd-evidence.js';

interface State {
  component: string;
  state: string;
  kind: 'initial' | 'interaction';
  actions: { type: 'invoke' | 'toggle' | 'select'; id: string }[];
  focus: string;
  primary: string;
  surface: string;
  name: string;
  dpi: number;
}
interface Manifest {
  head: string;
  changeDigest: string;
  executable: string;
  states: State[];
}

function fields(v: unknown, keys: string[]): v is Record<string, unknown> {
  return (
    isRecord(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k))
  );
}
function label(v: unknown): v is string {
  return (
    typeof v === 'string' && v.length <= 512 && !!v.trim() && !v.includes('\0')
  );
}
function positive(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
function invalid(): never {
  throw new Error('STARCODE_WPF_MANIFEST_INVALID');
}

export function parseWpfManifest(value: unknown): Manifest {
  if (
    !fields(value, ['head', 'changeDigest', 'executable', 'states']) ||
    !label(value.head) ||
    !/^[a-f0-9]{40,64}$/.test(value.head) ||
    !label(value.changeDigest) ||
    !/^sha256:[a-f0-9]{64}$/.test(value.changeDigest) ||
    !label(value.executable) ||
    !/^[-\p{L}\p{N}_./ ]+\.exe$/iu.test(value.executable) ||
    value.executable.split('/').some((p) => !p || p === '.' || p === '..') ||
    !Array.isArray(value.states) ||
    !value.states.length ||
    value.states.length > 100
  )
    invalid();
  const keys = new Set<string>();
  const initial = new Set<string>();
  for (const row of value.states) {
    if (
      !fields(row, [
        'component',
        'state',
        'kind',
        'actions',
        'focus',
        'primary',
        'name',
        'surface',
        'dpi',
      ]) ||
      ![
        row.component,
        row.state,
        row.focus,
        row.primary,
        row.name,
        row.surface,
      ].every(label) ||
      !positive(row.dpi) ||
      row.dpi < 48 ||
      row.dpi > 960 ||
      !Array.isArray(row.actions) ||
      row.actions.length > 32 ||
      row.actions.some(
        (a) =>
          !fields(a, ['type', 'id']) ||
          !label(a.id) ||
          !label(a.type) ||
          !['invoke', 'toggle', 'select'].includes(a.type),
      ) ||
      row.kind !== (row.actions.length ? 'interaction' : 'initial')
    )
      invalid();
    const key = JSON.stringify([row.component, row.state]);
    if (keys.has(key)) invalid();
    keys.add(key);
    if (row.kind === 'initial') initial.add(String(row.component));
    else if (!initial.has(String(row.component))) invalid();
  }
  return value as unknown as Manifest;
}

async function prepare(
  root: string,
  skillFile: string,
  directory: string,
  manifest: string,
) {
  const runId = runIdFor(directory, 'probes');
  if (!label(manifest)) invalid();
  const raw = await localBytes(root, manifest, 1048576);
  const spec = parseWpfManifest(JSON.parse(raw.toString('utf8')));
  if (process.platform !== 'win32')
    throw new Error('STARCODE_WPF_WINDOWS_REQUIRED');
  const script = path.join(
    path.dirname(packagedVitestReporterPath()),
    'wpf.ps1',
  );
  const skillDigest = await computeKflSkillDigest(skillFile);
  const tools = await computeKflToolDigest(skillFile, 'interaction');
  const toolDigest = sha256(
    JSON.stringify([tools.digest, sha256(await readFile(script))]),
  );
  const outputRoot = `${directory}/output`;
  // Framework-dependent .NET apps often keep a stable apphost while the DLL changes.
  const assembly = spec.executable.replace(/\.exe$/i, '.dll');
  const assemblyBytes = await localBytes(
    root,
    assembly,
    256 * 1024 * 1024,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const env = {
    STARCODE_DLL_SHA256: assemblyBytes ? sha256(assemblyBytes) : 'absent',
    STARCODE_MANIFEST_SHA256: sha256(raw),
    STARCODE_EXE_SHA256: sha256(
      await localBytes(root, spec.executable, 256 * 1024 * 1024),
    ),
    STARCODE_WPF_TOOL: toolDigest,
    STARCODE_WPF_SKILL: skillDigest,
  };
  const argv = [
    path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32/WindowsPowerShell/v1.0/powershell.exe',
    ),
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-STA',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    path.join(root, manifest),
    path.join(root, spec.executable),
    path.join(root, outputRoot),
  ];
  return {
    spec,
    command: {
      argv,
      env,
      runId,
      timeoutMs: Math.min(600000, 30000 + 15000 * spec.states.length),
    },
    receipt: {
      adapter: 'wpf' as const,
      skillSource: 'host' as const,
      skillDigest,
      toolDigest,
      manifest,
      runDirectory: directory,
      outputRoot,
    },
  };
}

function failed(): never {
  throw new Error('STARCODE_WPF_AUDIT_INVALID');
}

function fitsClient(box: unknown, width: number, height: number) {
  if (!fields(box, ['x', 'y', 'width', 'height'])) return false;
  const { x, y, width: w, height: h } = box;
  return (
    typeof x === 'number' &&
    typeof y === 'number' &&
    typeof w === 'number' &&
    typeof h === 'number' &&
    x >= 0 &&
    y >= 0 &&
    w >= 1 &&
    h >= 1 &&
    x + w <= width &&
    y + h <= height
  );
}

async function audit(
  root: string,
  skillFile: string,
  directory: string,
  manifest: string,
) {
  const { spec, command, receipt } = await prepare(
    root,
    skillFile,
    directory,
    manifest,
  );
  const { result, identity } = await managedResult(root, directory, command);
  const reportPath = `${directory}/audit.json`;
  const bytes = await localBytes(root, reportPath, 1048576);
  if (!bytes.equals(Buffer.from(result.stdout))) failed();
  const report = JSON.parse(result.stdout);
  if (
    report.schemaVersion !== 1 ||
    report.adapter !== 'wpf' ||
    report.runId !== identity.runId ||
    report.executorId !== identity.executorId ||
    !positive(report.pid) ||
    report.manifestSha256 !== command.env.STARCODE_MANIFEST_SHA256 ||
    report.executableSha256 !== command.env.STARCODE_EXE_SHA256 ||
    report.assemblySha256 !== command.env.STARCODE_DLL_SHA256 ||
    !Array.isArray(report.states) ||
    report.states.length !== spec.states.length
  )
    failed();
  const images = new Set<string>();
  const screenshots: DeliveryProof['screenshots'] = [];
  for (const [index, state] of spec.states.entries()) {
    const row = report.states[index];
    if (!isRecord(row)) failed();
    const {
      hwnd,
      viewport,
      surfaceId,
      ownerPid,
      focusBounds,
      primaryBounds,
      sha256: hash,
      ...actual
    } = row;
    if (
      !positive(hwnd) ||
      ownerPid !== report.pid ||
      typeof surfaceId !== 'string' ||
      (!['window', 'dialog'].includes(state.surface) &&
        surfaceId !== state.surface) ||
      !fields(viewport, ['width', 'height']) ||
      !isDeepStrictEqual(actual, state)
    )
      failed();
    const filename = `${receipt.outputRoot}/${index}.png`;
    const png = await localBytes(root, filename, 16 * 1024 * 1024);
    const image = assertNonblankPng(png);
    const pixels = sha256(image.data);
    if (
      hash !== sha256(png) ||
      image.width !== viewport.width ||
      image.height !== viewport.height ||
      !fitsClient(focusBounds, image.width, image.height) ||
      !fitsClient(primaryBounds, image.width, image.height) ||
      images.has(pixels)
    )
      failed();
    images.add(pixels);
    screenshots.push({
      component: state.component,
      state: state.state,
      viewport: { width: image.width, height: image.height },
      image: { path: filename, sha256: hash },
    });
  }
  return {
    spec,
    screenshots,
    receipt: {
      ...receipt,
      report: { path: reportPath, sha256: sha256(bytes) },
    },
  };
}

export async function runWpf(
  projectRoot: string,
  skillFile: string,
  manifest: string,
) {
  const root = await realpath(projectRoot);
  const directory = `.starcode/local/probes/${randomUUID()}`;
  const { command, receipt } = await prepare(
    root,
    skillFile,
    directory,
    manifest,
  );
  const runDirectory = path.join(root, directory);
  await mkdir(runDirectory, { recursive: true, mode: 0o700 });
  if ((await realpath(runDirectory)) !== runDirectory)
    throw new Error('STARCODE_KFL_SYMLINK_REJECTED');
  await mkdir(path.join(root, receipt.outputRoot), { mode: 0o700 });
  const result = await runBoundedCommand({
    ...command,
    projectRoot: root,
    runDirectory,
    maxOutputBytes: 1048576,
  });
  if (result.status !== 'succeeded')
    throw new Error(
      `STARCODE_WPF_PROBE_FAILED: ${directory} (${result.reason ?? result.exitCode})`,
    );
  await writeFile(path.join(runDirectory, 'audit.json'), result.stdout, {
    flag: 'wx',
  });
  const checked = await audit(root, skillFile, directory, manifest);
  await writeFile(
    path.join(runDirectory, 'screenshots.json'),
    JSON.stringify(checked.screenshots, null, 2),
    { flag: 'wx' },
  );
  return checked.receipt;
}

export async function verifyWpf(
  root: string,
  skillFile: string,
  proof: DeliveryProof,
  ui: DeliveryProof['components'],
  receipt: KflReceipt,
) {
  if (!receipt.manifest || receipt.skillSource !== 'host') failed();
  const checked = await audit(
    await realpath(root),
    skillFile,
    receipt.runDirectory,
    receipt.manifest,
  );
  const { spec, screenshots } = checked;
  if (
    !isDeepStrictEqual(receipt, checked.receipt) ||
    spec.head !== proof.head ||
    spec.changeDigest !== proof.changeDigest
  )
    throw new Error('STARCODE_WPF_RECEIPT_STALE');
  if (
    ui.some(
      (c) =>
        !c.paths.some((p) => /\.(?:xaml|cs|vb|fs)$/i.test(p)) ||
        c.paths.some(
          (p) => frontendSource.test(p) || /\.(?:sass|mdx)$/i.test(p),
        ),
    ) ||
    screenshots.length !== proof.screenshots.length ||
    !screenshots.every((s) =>
      proof.screenshots.some((t) => isDeepStrictEqual(t, s)),
    ) ||
    spec.states.length !== ui.reduce((sum, c) => sum + c.states.length, 0)
  )
    failed();
  for (const row of spec.states) {
    const component = ui.find((c) => c.id === row.component);
    if (!component?.states.includes(row.state)) failed();
    const coverage = component.uiCoverage;
    const entry =
      coverage && 'interactions' in coverage
        ? coverage.interactions.find((i) => i.state === row.state)
        : undefined;
    if (
      entry &&
      (row.kind !== 'interaction' ||
        !isDeepStrictEqual(entry.surfaces, [row.surface]))
    )
      throw new Error('STARCODE_UI_INTERACTION_COVERAGE_MISSING');
  }
}
