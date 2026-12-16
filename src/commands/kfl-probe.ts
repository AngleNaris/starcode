import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInteractionKind } from '../context/interaction-coverage.js';
import { runBoundedCommand } from '../runtime/execution-runner.js';
import {
  type DetectOptionalSkillsOptions,
  type OptionalSkillSource,
  detectInstalledOptionalSkills,
} from '../system/installed-skills.js';
import {
  computeKflSkillDigest,
  computeKflToolDigest,
} from '../system/kfl-digest.js';
import { runWpf } from '../system/wpf.js';

export const MAX_KFL_MANIFEST_BYTES = 1024 * 1024; // 1 MiB

export interface RunKflProbeInput {
  adapter?: 'wpf';
  manifest?: string;
  html?: string;
  htmlRoot?: string;
  url?: string;
  probe?: string;
  geometry?: 'rounded' | 'square';
  adoptRules?: string;
  viewports?: number[];
  /**
   * Controlled opt-in to trust a project-local KFL skill when explicitly
   * approved by the caller. Defaults to false (host-only trust root).
   */
  allowProjectSkill?: boolean;
  optionalSkillsOptions?: DetectOptionalSkillsOptions;
}

export interface KflProbeReceipt {
  adapter?: 'wpf';
  manifest?: string;
  skillDigest: string;
  toolDigest: string;
  skillSource: Exclude<OptionalSkillSource, 'none'>;
  runDirectory: string;
  outputRoot: string;
  report: { path: string; sha256: string };
  projectShadowsIgnored?: string[];
}

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(
  baseDir: string,
  candidate: string,
  allowEqual = false,
): boolean {
  const rel = path.relative(
    normalizeForCompare(baseDir),
    normalizeForCompare(candidate),
  );
  if (rel === '' || rel === '.') return allowEqual;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function resolveProjectContainedPath(
  projectAbs: string,
  projectReal: string,
  rawPath: string,
  expectKind: 'file' | 'dir',
  maxBytes?: number,
): Promise<string> {
  if (
    typeof rawPath !== 'string' ||
    !rawPath.trim() ||
    rawPath.includes('\0')
  ) {
    throw new Error('STARCODE_KFL_INPUT_INVALID');
  }
  const candidateAbs = path.resolve(projectAbs, rawPath);
  if (!isInsideRoot(projectAbs, candidateAbs, expectKind === 'dir')) {
    throw new Error(`STARCODE_KFL_PATH_OUTSIDE_PROJECT: ${rawPath}`);
  }

  const rel = path.relative(projectAbs, candidateAbs);
  if (rel && rel !== '.') {
    let cur = projectAbs;
    for (const seg of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(cur);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw new Error(`STARCODE_KFL_INPUT_NOT_FOUND: ${rawPath}`);
        }
        if (code === 'EACCES' || code === 'EPERM') {
          throw new Error(`STARCODE_KFL_INPUT_UNREADABLE: ${rawPath}`);
        }
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new Error(`STARCODE_KFL_SYMLINK_REJECTED: ${rawPath}`);
      }
      const curReal = await realpath(cur);
      if (!isInsideRoot(projectReal, curReal, false)) {
        throw new Error(`STARCODE_KFL_PATH_OUTSIDE_PROJECT: ${rawPath}`);
      }
    }
  }

  let finalInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    finalInfo = await lstat(candidateAbs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(`STARCODE_KFL_INPUT_NOT_FOUND: ${rawPath}`);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(`STARCODE_KFL_INPUT_UNREADABLE: ${rawPath}`);
    }
    throw error;
  }
  if (finalInfo.isSymbolicLink()) {
    throw new Error(`STARCODE_KFL_SYMLINK_REJECTED: ${rawPath}`);
  }
  const finalReal = await realpath(candidateAbs);
  if (!isInsideRoot(projectReal, finalReal, expectKind === 'dir')) {
    throw new Error(`STARCODE_KFL_PATH_OUTSIDE_PROJECT: ${rawPath}`);
  }
  if (expectKind === 'file') {
    if (!finalInfo.isFile()) {
      throw new Error(`STARCODE_KFL_INPUT_INVALID: ${rawPath}`);
    }
    if (maxBytes !== undefined && finalInfo.size > maxBytes) {
      throw new Error(
        `STARCODE_KFL_MANIFEST_TOO_LARGE: ${rawPath} exceeds ${maxBytes} bytes`,
      );
    }
  } else if (!finalInfo.isDirectory()) {
    throw new Error(`STARCODE_KFL_INPUT_INVALID: ${rawPath}`);
  }
  return finalReal;
}

async function readBoundedText(
  filePath: string,
  maxBytes: number,
  tooLargeCode: string,
): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        buffer.length - total,
        total,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`${tooLargeCode}: exceeds ${maxBytes} bytes`);
      }
    }
    return buffer.subarray(0, total).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function validateProbeUrl(
  rawUrl: string,
  htmlRootAbs: string,
  htmlRootReal: string,
): Promise<string> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.includes('\0')) {
    throw new Error('STARCODE_KFL_INPUT_INVALID');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('STARCODE_KFL_INPUT_INVALID');
  }
  if (!['http:', 'https:', 'file:'].includes(parsed.protocol)) {
    throw new Error(`STARCODE_KFL_URL_PROTOCOL_REJECTED: ${parsed.protocol}`);
  }
  if (parsed.protocol === 'file:') {
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      throw new Error(`STARCODE_KFL_URL_PROTOCOL_REJECTED: ${rawUrl}`);
    }
    const clean = new URL(parsed.href);
    clean.search = '';
    clean.hash = '';
    const filePath = fileURLToPath(clean);
    await resolveProjectContainedPath(
      htmlRootAbs,
      htmlRootReal,
      filePath,
      'file',
    );
  }
  return parsed.href;
}

export async function readKflProbeOptionsFile(
  filePath: string,
): Promise<RunKflProbeInput> {
  if (
    typeof filePath !== 'string' ||
    !filePath.trim() ||
    filePath.includes('\0')
  ) {
    throw new Error('STARCODE_KFL_INPUT_INVALID');
  }
  const resolved = path.resolve(filePath);
  const info = await lstat(resolved);
  if (info.isSymbolicLink()) {
    throw new Error(`STARCODE_KFL_SYMLINK_REJECTED: ${filePath}`);
  }
  if (!info.isFile()) {
    throw new Error(`STARCODE_KFL_INPUT_INVALID: ${filePath}`);
  }
  if (info.size > MAX_KFL_MANIFEST_BYTES) {
    throw new Error(
      `STARCODE_KFL_MANIFEST_TOO_LARGE: ${filePath} exceeds ${MAX_KFL_MANIFEST_BYTES} bytes`,
    );
  }
  const raw = await readBoundedText(
    resolved,
    MAX_KFL_MANIFEST_BYTES,
    'STARCODE_KFL_MANIFEST_TOO_LARGE',
  );
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('STARCODE_KFL_INPUT_INVALID');
  }
  return parsed as RunKflProbeInput;
}

/** Run the installed KFL audit itself; its own dependencies/host support stay authoritative. */
export async function runKflProbe(
  root: string,
  input: RunKflProbeInput,
): Promise<KflProbeReceipt> {
  if (input.adapter !== undefined) {
    if (
      input.adapter !== 'wpf' ||
      !input.manifest ||
      Object.keys(input).some(
        (k) => !['adapter', 'manifest', 'json'].includes(k),
      )
    )
      throw new Error('STARCODE_KFL_INPUT_INVALID');
    const installed = await detectInstalledOptionalSkills(root, {
      trustPolicy: 'host_only',
    });
    const host = installed.skills.find(
      (s) => s.name === 'kasidia-frontend-law',
    );
    if (!host?.installed || !host.skillFile || host.source !== 'host')
      throw new Error('STARCODE_WPF_HOST_REQUIRED');
    return runWpf(root, host.skillFile, input.manifest);
  }
  const allowProjectSkill = input.allowProjectSkill === true;
  const installed = await detectInstalledOptionalSkills(root, {
    ...input.optionalSkillsOptions,
    trustPolicy: allowProjectSkill ? 'host_first' : 'host_only',
  });
  const skill = installed.skills.find((s) => s.name === 'kasidia-frontend-law');
  if (!skill) throw new Error('STARCODE_KFL_NOT_INSTALLED');
  if (!skill.installed || !skill.skillFile || skill.source === 'none') {
    if (skill.status === 'symlink_rejected') {
      throw new Error(
        `STARCODE_KFL_SYMLINK_REJECTED: ${skill.reason ?? 'symbolic link rejected'}`,
      );
    }
    if (skill.status === 'unreadable') {
      throw new Error(
        `STARCODE_KFL_UNREADABLE: ${skill.reason ?? 'skill unreadable'}`,
      );
    }
    if (skill.status === 'incomplete') {
      throw new Error(
        `STARCODE_KFL_INCOMPLETE: ${skill.reason ?? 'skill incomplete'}`,
      );
    }
    if (skill.projectShadow.detected && !allowProjectSkill) {
      throw new Error(
        `STARCODE_KFL_PROJECT_SHADOW_REJECTED: untrusted project-local KFL detected at ${skill.projectShadow.paths.join(', ')}; host-installed KFL is required by default`,
      );
    }
    throw new Error('STARCODE_KFL_NOT_INSTALLED');
  }
  if (skill.source === 'project' && !allowProjectSkill) {
    throw new Error(
      `STARCODE_KFL_PROJECT_SHADOW_REJECTED: untrusted project-local KFL at ${skill.skillFile}`,
    );
  }

  if (
    (input.geometry !== undefined &&
      !['rounded', 'square'].includes(input.geometry)) ||
    (input.adoptRules !== undefined &&
      (typeof input.adoptRules !== 'string' ||
        !/^[a-z0-9_-]+(?:,[a-z0-9_-]+)*$/i.test(input.adoptRules))) ||
    (input.html && input.manifest && (input.geometry || input.adoptRules)) ||
    (!input.manifest && !input.html && !input.url) ||
    (input.url && (input.html || input.manifest)) ||
    (input.manifest && input.probe) ||
    (input.viewports && !(input.manifest && input.html)) ||
    (input.viewports &&
      (!input.viewports.length ||
        input.viewports.some((n) => !Number.isInteger(n) || n < 1)))
  )
    throw new Error('STARCODE_KFL_INPUT_INVALID');

  const grid = Boolean(input.manifest && input.html);
  const tool = grid ? skill.probes?.grid : skill.probes?.interaction;
  if (!tool)
    throw new Error(
      `STARCODE_KFL_ENTRY_UNAVAILABLE: ${path.join(path.dirname(skill.skillFile), grid ? 'tools/grid/audit.mjs' : 'tools/audit.mjs')}`,
    );

  const projectAbs = path.resolve(root);
  const projectReal = await realpath(projectAbs);

  const htmlRootPath = input.htmlRoot
    ? await resolveProjectContainedPath(
        projectAbs,
        projectReal,
        input.htmlRoot,
        'dir',
      )
    : projectReal;
  const manifestPath = input.manifest
    ? await resolveProjectContainedPath(
        projectAbs,
        projectReal,
        input.manifest,
        'file',
        MAX_KFL_MANIFEST_BYTES,
      )
    : null;
  const manifestRaw = manifestPath
    ? await readBoundedText(
        manifestPath,
        MAX_KFL_MANIFEST_BYTES,
        'STARCODE_KFL_MANIFEST_TOO_LARGE',
      )
    : null;
  const htmlPath = input.html
    ? await resolveProjectContainedPath(
        projectAbs,
        projectReal,
        input.html,
        'file',
      )
    : null;
  const validatedUrl = input.url
    ? await validateProbeUrl(input.url, htmlRootPath, htmlRootPath)
    : null;

  const hash = (bytes: Buffer) =>
    createHash('sha256').update(bytes).digest('hex');
  if (!grid && manifestRaw !== null) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestRaw);
    } catch {
      // Leave malformed input diagnostics to the installed probe.
    }
    const components = (manifest as { components?: unknown } | null)
      ?.components;
    if (Array.isArray(components))
      for (const component of components)
        if (Array.isArray(component?.states))
          for (const state of component.states)
            if (state && typeof state === 'object')
              assertInteractionKind(state);
  }
  const skillDigest = await computeKflSkillDigest(skill.skillFile);
  const toolDigestResult = await computeKflToolDigest(
    skill.skillFile,
    grid ? 'grid' : 'interaction',
  );
  const toolDigest = toolDigestResult.digest;

  const runDirectory = `.starcode/local/probes/${randomUUID()}`;
  const runDirAbs = path.join(projectReal, runDirectory);
  await mkdir(runDirAbs, { recursive: true, mode: 0o700 });
  if (
    normalizeForCompare(await realpath(runDirAbs)) !==
    normalizeForCompare(runDirAbs)
  ) {
    throw new Error('STARCODE_KFL_SYMLINK_REJECTED');
  }

  const outputRootRel = grid
    ? `${runDirectory}/screenshots`
    : `${runDirectory}/output`;
  const outputRootAbs = path.join(projectReal, outputRootRel);
  if (!grid) {
    await mkdir(outputRootAbs, { recursive: false, mode: 0o700 });
    const outInfo = await lstat(outputRootAbs);
    if (
      outInfo.isSymbolicLink() ||
      !outInfo.isDirectory() ||
      normalizeForCompare(await realpath(outputRootAbs)) !==
        normalizeForCompare(outputRootAbs)
    ) {
      throw new Error('STARCODE_KFL_SYMLINK_REJECTED');
    }
  }

  const reportPath = `${runDirectory}/audit.json`;
  const argv = grid
    ? [
        process.execPath,
        tool,
        '--manifest',
        manifestPath as string,
        '--html',
        htmlPath as string,
        '--json',
        path.join(projectReal, reportPath),
        '--screenshot',
        outputRootAbs,
        ...(input.viewports ? ['--viewports', input.viewports.join(',')] : []),
      ]
    : [
        process.execPath,
        tool,
        ...(manifestPath ? ['--manifest', manifestPath] : []),
        ...(htmlPath ? ['--html', htmlPath] : []),
        ...(validatedUrl ? ['--url', validatedUrl] : []),
        ...(input.probe ? ['--probe', input.probe] : []),
        '--output-root',
        outputRootAbs,
        '--html-root',
        htmlRootPath,
        ...(input.geometry ? ['--geometry', input.geometry] : []),
        ...(input.adoptRules ? ['--adopt-rules', input.adoptRules] : []),
      ];

  const result = await runBoundedCommand({
    runId: randomUUID(),
    projectRoot: projectReal,
    runDirectory: runDirAbs,
    timeoutMs:
      manifestRaw !== null && !grid
        ? manifestTimeoutFromText(manifestRaw)
        : 90000,
    maxOutputBytes: 1024 * 1024,
    argv,
  });

  if (!grid) await writeFile(path.join(projectReal, reportPath), result.stdout);
  const manifestDigest =
    !grid && manifestPath && manifestRaw !== null
      ? hash(Buffer.from(manifestRaw))
      : undefined;
  if (manifestDigest && manifestPath) {
    const currentPath = await resolveProjectContainedPath(
      projectAbs,
      projectReal,
      manifestPath,
      'file',
      MAX_KFL_MANIFEST_BYTES,
    );
    const current = await readBoundedText(
      currentPath,
      MAX_KFL_MANIFEST_BYTES,
      'STARCODE_KFL_MANIFEST_TOO_LARGE',
    );
    if (hash(Buffer.from(current)) !== manifestDigest)
      throw new Error(
        'STARCODE_KFL_MANIFEST_STALE: manifest changed during the probe',
      );
  }
  const reportBytes = await readFile(path.join(projectReal, reportPath)).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    },
  );
  const report = reportBytes
    ? { path: reportPath, sha256: hash(reportBytes) }
    : null;
  const shadowPaths =
    skill.source === 'host' && skill.projectShadow.detected
      ? skill.projectShadow.paths
      : [];

  await writeFile(
    path.join(runDirAbs, 'probe.json'),
    JSON.stringify({
      skillDigest,
      toolDigest,
      manifestDigest,
      toolDigestFiles: toolDigestResult.files,
      skillSource: skill.source,
      ...(skill.source === 'project' ? { projectSkillApproved: true } : {}),
      ...(shadowPaths.length ? { projectShadowsIgnored: shadowPaths } : {}),
      outputRoot: outputRootRel,
      htmlRoot: grid ? null : htmlRootPath,
      report,
      exitCode: result.exitCode,
      cleanupConfirmed: result.cleanupConfirmed,
    }),
  );
  if (
    !report ||
    result.status !== 'succeeded' ||
    !result.cleanupConfirmed ||
    result.exitCode !== 0
  )
    throw Object.assign(
      new Error(
        `STARCODE_KFL_PROBE_FAILED: ${runDirectory} (${result.exitCode ?? result.reason})`,
      ),
      {
        exitCode: result.cleanupConfirmed && result.exitCode === 1 ? 1 : 2,
      },
    );
  return {
    skillDigest,
    toolDigest,
    skillSource: skill.source,
    runDirectory,
    outputRoot: outputRootRel,
    report,
    ...(shadowPaths.length ? { projectShadowsIgnored: shadowPaths } : {}),
  };
}

function manifestTimeoutFromText(rawManifest: string): number {
  // KFL gives each state a minute. Leave time for browser startup and cleanup.
  let stateCount = 0;
  try {
    const manifest = JSON.parse(rawManifest);
    if (Array.isArray(manifest?.components)) {
      for (const component of manifest.components) {
        if (Array.isArray(component?.states))
          stateCount += component.states.length;
      }
    }
  } catch {
    // The installed probe emits the authoritative invalid-input diagnostic.
  }
  return Math.min(2147480000, 30000 + 60000 * Math.max(1, stateCount));
}
