import { lstat, open, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export type OptionalSkillName =
  | 'develop-with-visual-spec'
  | 'kasidia-frontend-law'
  | 'kasidia-concept-law'
  | 'kasidia-animation-law';

export type OptionalSkillSource = 'project' | 'host' | 'none';

export type OptionalSkillStatus =
  | 'installed'
  | 'missing'
  | 'unreadable'
  | 'symlink_rejected'
  | 'incomplete';

export type OptionalSkillTrustPolicy = 'host_first' | 'host_only';

export interface OptionalSkillSpec {
  name: OptionalSkillName;
  stage: string;
  fallbackNotice: string;
}

export interface OptionalSkillCandidate {
  source: Exclude<OptionalSkillSource, 'none'>;
  dir: string;
  skillDir: string;
  skillFile: string | null;
  status: Exclude<OptionalSkillStatus, 'missing'>;
  reason: string | null;
  probes?: { interaction: string | null; grid: string | null };
}

export interface ProjectShadowDiagnostic {
  detected: boolean;
  paths: string[];
  statuses: Array<Exclude<OptionalSkillStatus, 'missing'>>;
}

export interface DetectedOptionalSkill {
  name: OptionalSkillName;
  stage: string;
  installed: boolean;
  status: OptionalSkillStatus;
  reason: string | null;
  source: OptionalSkillSource;
  skillFile: string | null;
  probes?: { interaction: string | null; grid: string | null };
  projectShadow: ProjectShadowDiagnostic;
  candidates: OptionalSkillCandidate[];
  fallbackNotice: string | null;
}

export interface OptionalSkillsSummary {
  contract: 'host-installed-optional-skills-v1';
  fallbackPolicy: 'graceful_builtin_contract';
  trustPolicy: OptionalSkillTrustPolicy;
  skills: DetectedOptionalSkill[];
  installedNames: OptionalSkillName[];
  missingNames: OptionalSkillName[];
}

export interface DetectOptionalSkillsOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  trustPolicy?: OptionalSkillTrustPolicy;
  searchDirs?: Array<{
    dir: string;
    source: Exclude<OptionalSkillSource, 'none'>;
  }>;
}

export const OPTIONAL_SKILL_SPECS: readonly OptionalSkillSpec[] = [
  {
    name: 'develop-with-visual-spec',
    stage: 'ui_spec_and_verification',
    fallbackNotice:
      'Optional skill "develop-with-visual-spec" is not installed in the active host; continue with Starcode built-in requirements, plan, real UI verification, and delivery ledger.',
  },
  {
    name: 'kasidia-frontend-law',
    stage: 'ui_design_and_review',
    fallbackNotice:
      'Optional skill "kasidia-frontend-law" is not installed in the active host; continue with Starcode built-in design context and project design system.',
  },
  {
    name: 'kasidia-concept-law',
    stage: 'graphic_and_poster_composition',
    fallbackNotice:
      'Optional skill "kasidia-concept-law" is not installed in the active host; continue without KCL graphic-plate rules.',
  },
  {
    name: 'kasidia-animation-law',
    stage: 'interactive_2d_animation',
    fallbackNotice:
      'Optional skill "kasidia-animation-law" is not installed in the active host; continue without KAL animation rules.',
  },
] as const;

export async function detectInstalledOptionalSkills(
  projectRoot: string,
  options: DetectOptionalSkillsOptions = {},
): Promise<OptionalSkillsSummary> {
  const trustPolicy: OptionalSkillTrustPolicy =
    options.trustPolicy ?? 'host_first';
  const searchDirs =
    options.searchDirs ??
    defaultSkillSearchDirs(
      projectRoot,
      options.homeDir ?? os.homedir(),
      options.env ?? process.env,
    );

  const skills = await Promise.all(
    OPTIONAL_SKILL_SPECS.map((spec) =>
      resolveOptionalSkill(projectRoot, spec, searchDirs, trustPolicy),
    ),
  );

  return {
    contract: 'host-installed-optional-skills-v1',
    fallbackPolicy: 'graceful_builtin_contract',
    trustPolicy,
    skills,
    installedNames: skills
      .filter((skill) => skill.installed)
      .map((skill) => skill.name),
    missingNames: skills
      .filter((skill) => !skill.installed)
      .map((skill) => skill.name),
  };
}

function defaultSkillSearchDirs(
  projectRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): Array<{ dir: string; source: Exclude<OptionalSkillSource, 'none'> }> {
  const candidates: Array<{
    dir: string;
    source: Exclude<OptionalSkillSource, 'none'>;
  }> = [];

  // Host roots are always inspected before project-local directories so a repo
  // cannot shadow a host-installed skill.
  const envDirs = env.STARCODE_SKILL_DIRS;
  if (typeof envDirs === 'string' && envDirs.trim().length > 0) {
    for (const raw of envDirs.split(path.delimiter)) {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        candidates.push({ dir: trimmed, source: 'host' });
      }
    }
  }

  if (homeDir.trim().length > 0) {
    candidates.push(
      {
        dir: path.join(homeDir, '.gemini', 'config', 'skills'),
        source: 'host',
      },
      { dir: path.join(homeDir, '.agents', 'skills'), source: 'host' },
      { dir: path.join(homeDir, '.codex', 'skills'), source: 'host' },
      { dir: path.join(homeDir, '.claude', 'skills'), source: 'host' },
      { dir: path.join(homeDir, '.dsh', 'skills'), source: 'host' },
    );
  }

  candidates.push(
    { dir: path.join(projectRoot, '.agents', 'skills'), source: 'project' },
    { dir: path.join(projectRoot, '.claude', 'skills'), source: 'project' },
    { dir: path.join(projectRoot, '.codex', 'skills'), source: 'project' },
    { dir: path.join(projectRoot, '.dsh', 'skills'), source: 'project' },
  );

  const seen = new Set<string>();
  return candidates.filter((entry) => {
    const normalized = path.resolve(entry.dir).toLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

async function resolveOptionalSkill(
  projectRoot: string,
  spec: OptionalSkillSpec,
  searchDirs: Array<{
    dir: string;
    source: Exclude<OptionalSkillSource, 'none'>;
  }>,
  trustPolicy: OptionalSkillTrustPolicy,
): Promise<DetectedOptionalSkill> {
  const inspected = await Promise.all(
    searchDirs.map((entry) => inspectSkillCandidate(projectRoot, spec, entry)),
  );
  const candidates = inspected.filter(
    (item): item is OptionalSkillCandidate => item !== null,
  );

  const projectCandidates = candidates.filter(
    (item) => item.source === 'project',
  );
  const projectShadow: ProjectShadowDiagnostic = {
    detected: projectCandidates.length > 0,
    paths: projectCandidates.map((item) => item.skillDir),
    statuses: projectCandidates.map((item) => item.status),
  };

  const eligibleCandidates =
    trustPolicy === 'host_only'
      ? candidates.filter((item) => item.source === 'host')
      : candidates;

  const selected =
    eligibleCandidates.find(
      (item) => item.source === 'host' && item.status === 'installed',
    ) ??
    (trustPolicy === 'host_first'
      ? eligibleCandidates.find(
          (item) => item.source === 'project' && item.status === 'installed',
        )
      : undefined);

  if (selected?.skillFile) {
    return {
      name: spec.name,
      stage: spec.stage,
      installed: true,
      status: 'installed',
      reason: projectShadow.detected
        ? `Project-local copy detected at ${projectShadow.paths.join(', ')}; resolved from ${selected.source}.`
        : null,
      source: selected.source,
      skillFile: selected.skillFile,
      ...(selected.probes ? { probes: selected.probes } : {}),
      projectShadow,
      candidates,
      fallbackNotice: null,
    };
  }

  const primaryFailure = pickPrimaryFailure(
    eligibleCandidates.length > 0 ? eligibleCandidates : candidates,
    trustPolicy,
  );

  if (primaryFailure) {
    return {
      name: spec.name,
      stage: spec.stage,
      installed: false,
      status: primaryFailure.status,
      reason: primaryFailure.reason,
      source: 'none',
      skillFile: null,
      projectShadow,
      candidates,
      fallbackNotice: spec.fallbackNotice,
    };
  }

  return {
    name: spec.name,
    stage: spec.stage,
    installed: false,
    status: 'missing',
    reason: projectShadow.detected
      ? `Project-local copy at ${projectShadow.paths.join(', ')} is not trusted under host_only policy.`
      : null,
    source: 'none',
    skillFile: null,
    projectShadow,
    candidates,
    fallbackNotice: spec.fallbackNotice,
  };
}

function pickPrimaryFailure(
  candidates: OptionalSkillCandidate[],
  trustPolicy: OptionalSkillTrustPolicy,
): {
  status: Exclude<OptionalSkillStatus, 'installed' | 'missing'>;
  reason: string | null;
} | null {
  const priority: Array<Exclude<OptionalSkillStatus, 'installed' | 'missing'>> =
    ['symlink_rejected', 'unreadable', 'incomplete'];
  const scoped =
    trustPolicy === 'host_only'
      ? candidates.filter((c) => c.source === 'host')
      : candidates;
  for (const status of priority) {
    const match = scoped.find((c) => c.status === status);
    if (match) return { status, reason: match.reason };
  }
  return null;
}

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideDir(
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

type PathCheckResult =
  | { state: 'ok'; isFile: boolean; isDirectory: boolean }
  | { state: 'missing' }
  | { state: 'symlink_rejected'; reason: string }
  | { state: 'unreadable'; reason: string };

async function inspectDirChain(
  projectRoot: string,
  entry: { dir: string; source: Exclude<OptionalSkillSource, 'none'> },
): Promise<PathCheckResult> {
  const resolvedDir = path.resolve(entry.dir);
  if (entry.source === 'project') {
    const resolvedRoot = path.resolve(projectRoot);
    let rootReal: string;
    try {
      rootReal = await realpath(resolvedRoot);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { state: 'missing' };
      return {
        state: 'unreadable',
        reason: `Unable to resolve project root: ${resolvedRoot}`,
      };
    }
    const rel = path.relative(resolvedRoot, resolvedDir);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      let cur = resolvedRoot;
      for (const segment of rel.split(path.sep).filter(Boolean)) {
        cur = path.join(cur, segment);
        const step = await lstatCheck(cur, 'dir');
        if (step.state !== 'ok') return step;
        const curReal = await realpath(cur);
        if (!isInsideDir(rootReal, curReal, false)) {
          return {
            state: 'symlink_rejected',
            reason: `Directory escapes project root: ${cur}`,
          };
        }
      }
      return { state: 'ok', isFile: false, isDirectory: true };
    }
  }
  return lstatCheck(resolvedDir, 'dir');
}

async function lstatCheck(
  target: string,
  expect: 'file' | 'dir' | 'any',
): Promise<PathCheckResult> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) {
      return {
        state: 'symlink_rejected',
        reason: `Symbolic link or junction rejected: ${target}`,
      };
    }
    if (expect === 'dir' && !info.isDirectory()) {
      return {
        state: 'unreadable',
        reason: `Expected directory but found non-directory: ${target}`,
      };
    }
    if (expect === 'file' && !info.isFile()) {
      return {
        state: 'unreadable',
        reason: `Expected regular file: ${target}`,
      };
    }
    return {
      state: 'ok',
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        state: 'unreadable',
        reason: `Permission denied reading: ${target}`,
      };
    }
    return {
      state: 'unreadable',
      reason: `Unable to inspect ${target}: ${code ?? 'unknown error'}`,
    };
  }
}

async function verifyReadableFile(
  baseDir: string,
  baseReal: string,
  relativePosix: string,
): Promise<
  | { state: 'ok'; fullPath: string }
  | { state: 'missing' }
  | { state: 'symlink_rejected'; reason: string }
  | { state: 'unreadable'; reason: string }
  | { state: 'incomplete'; reason: string }
> {
  const segments = relativePosix.split('/').filter(Boolean);
  let cur = baseDir;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] as string;
    cur = path.join(cur, seg);
    const isLast = i === segments.length - 1;
    const step = await lstatCheck(cur, 'any');
    if (step.state === 'missing') return { state: 'missing' };
    if (step.state === 'symlink_rejected') return step;
    if (step.state === 'unreadable') return step;
    const curReal = await realpath(cur);
    if (!isInsideDir(baseReal, curReal, false)) {
      return {
        state: 'symlink_rejected',
        reason: `Resolved path escapes skill directory: ${cur}`,
      };
    }
    if (!isLast && !step.isDirectory) {
      return {
        state: 'incomplete',
        reason: `Expected directory segment at ${cur}`,
      };
    }
    if (isLast && !step.isFile) {
      return {
        state: 'incomplete',
        reason: `Expected regular file at ${cur}`,
      };
    }
  }
  try {
    const handle = await open(cur, 'r');
    await handle.close();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { state: 'missing' };
    return {
      state: 'unreadable',
      reason: `File is not readable (${code ?? 'error'}): ${cur}`,
    };
  }
  return { state: 'ok', fullPath: cur };
}

async function inspectDirTreeNoSymlinks(
  baseDir: string,
  baseReal: string,
  relativeDirPosix: string,
): Promise<
  | { state: 'ok' }
  | { state: 'missing' }
  | { state: 'symlink_rejected'; reason: string }
  | { state: 'unreadable'; reason: string }
  | { state: 'incomplete'; reason: string }
> {
  const segments = relativeDirPosix.split('/').filter(Boolean);
  let cur = baseDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const step = await lstatCheck(cur, 'any');
    if (step.state === 'missing') return { state: 'missing' };
    if (step.state === 'symlink_rejected') return step;
    if (step.state === 'unreadable') return step;
    if (!step.isDirectory) {
      return {
        state: 'incomplete',
        reason: `Expected directory at ${cur}`,
      };
    }
    const curReal = await realpath(cur);
    if (!isInsideDir(baseReal, curReal, false)) {
      return {
        state: 'symlink_rejected',
        reason: `Directory escapes skill root: ${cur}`,
      };
    }
  }

  let entries: string[];
  try {
    entries = await readdir(cur);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      state: 'unreadable',
      reason: `Unable to read directory (${code ?? 'error'}): ${cur}`,
    };
  }
  for (const name of entries) {
    const childRel = `${relativeDirPosix}/${name}`;
    const childPath = path.join(cur, name);
    const childCheck = await lstatCheck(childPath, 'any');
    if (childCheck.state === 'missing') continue;
    if (childCheck.state === 'symlink_rejected') return childCheck;
    if (childCheck.state === 'unreadable') return childCheck;
    const childReal = await realpath(childPath);
    if (!isInsideDir(baseReal, childReal, false)) {
      return {
        state: 'symlink_rejected',
        reason: `Path escapes skill root: ${childPath}`,
      };
    }
    if (childCheck.isDirectory) {
      const sub = await inspectDirTreeNoSymlinks(baseDir, baseReal, childRel);
      if (sub.state !== 'ok' && sub.state !== 'missing') return sub;
    } else if (childCheck.isFile) {
      try {
        const handle = await open(childPath, 'r');
        await handle.close();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return {
          state: 'unreadable',
          reason: `Tool helper file is not readable (${code ?? 'error'}): ${childPath}`,
        };
      }
    }
  }
  return { state: 'ok' };
}

async function inspectSkillCandidate(
  projectRoot: string,
  spec: OptionalSkillSpec,
  entry: { dir: string; source: Exclude<OptionalSkillSource, 'none'> },
): Promise<OptionalSkillCandidate | null> {
  const containerDir = path.resolve(entry.dir);
  const skillDir = path.resolve(containerDir, spec.name);
  const containerCheck = await inspectDirChain(projectRoot, entry);
  if (containerCheck.state === 'missing') return null;
  if (containerCheck.state !== 'ok') {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: containerCheck.state,
      reason: containerCheck.reason,
    };
  }

  const dirCheck = await lstatCheck(skillDir, 'dir');
  if (dirCheck.state === 'missing') return null;
  if (dirCheck.state !== 'ok') {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: dirCheck.state,
      reason: dirCheck.reason,
    };
  }

  let containerReal: string;
  let skillDirReal: string;
  try {
    containerReal = await realpath(containerDir);
    skillDirReal = await realpath(skillDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: 'unreadable',
      reason: `Unable to resolve skill directory (${code ?? 'error'}): ${skillDir}`,
    };
  }
  if (!isInsideDir(containerReal, skillDirReal, false)) {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: 'symlink_rejected',
      reason: `Skill directory escapes container root: ${skillDir}`,
    };
  }

  const skillFileCheck = await verifyReadableFile(
    skillDir,
    skillDirReal,
    'SKILL.md',
  );
  if (skillFileCheck.state === 'missing') {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: 'incomplete',
      reason: `Missing SKILL.md inside ${skillDir}`,
    };
  }
  if (skillFileCheck.state !== 'ok') {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: skillFileCheck.state,
      reason: skillFileCheck.reason,
    };
  }

  if (spec.name !== 'kasidia-frontend-law') {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: skillFileCheck.fullPath,
      status: 'installed',
      reason: null,
    };
  }

  // For kasidia-frontend-law, also verify tools/ probes and tools/lib/ do not
  // traverse symlinks/junctions or unreadable files.
  const toolsDirCheck = await lstatCheck(path.join(skillDir, 'tools'), 'any');
  if (toolsDirCheck.state === 'symlink_rejected') {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: 'symlink_rejected',
      reason: toolsDirCheck.reason,
    };
  }
  if (toolsDirCheck.state === 'unreadable') {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: 'unreadable',
      reason: toolsDirCheck.reason,
    };
  }
  if (toolsDirCheck.state === 'ok' && !toolsDirCheck.isDirectory) {
    return {
      source: entry.source,
      dir: containerDir,
      skillDir,
      skillFile: null,
      status: 'incomplete',
      reason: `Expected directory at ${path.join(skillDir, 'tools')}`,
    };
  }

  let interaction: string | null = null;
  let grid: string | null = null;

  if (toolsDirCheck.state === 'ok') {
    const interactionCheck = await verifyReadableFile(
      skillDir,
      skillDirReal,
      'tools/audit.mjs',
    );
    if (interactionCheck.state === 'ok') {
      interaction = interactionCheck.fullPath;
    } else if (interactionCheck.state !== 'missing') {
      return {
        source: entry.source,
        dir: containerDir,
        skillDir,
        skillFile: null,
        status: interactionCheck.state,
        reason: interactionCheck.reason,
      };
    }

    const gridCheck = await verifyReadableFile(
      skillDir,
      skillDirReal,
      'tools/grid/audit.mjs',
    );
    if (gridCheck.state === 'ok') {
      grid = gridCheck.fullPath;
    } else if (gridCheck.state !== 'missing') {
      return {
        source: entry.source,
        dir: containerDir,
        skillDir,
        skillFile: null,
        status: gridCheck.state,
        reason: gridCheck.reason,
      };
    }

    for (const optionalToolFile of [
      'tools/surface/audit.mjs',
      'tools/package.json',
      'tools/package-lock.json',
      'tools/npm-shrinkwrap.json',
    ]) {
      const check = await verifyReadableFile(
        skillDir,
        skillDirReal,
        optionalToolFile,
      );
      if (check.state !== 'ok' && check.state !== 'missing') {
        return {
          source: entry.source,
          dir: containerDir,
          skillDir,
          skillFile: null,
          status: check.state,
          reason: check.reason,
        };
      }
    }

    const libCheck = await inspectDirTreeNoSymlinks(
      skillDir,
      skillDirReal,
      'tools/lib',
    );
    if (libCheck.state !== 'ok' && libCheck.state !== 'missing') {
      return {
        source: entry.source,
        dir: containerDir,
        skillDir,
        skillFile: null,
        status: libCheck.state,
        reason: libCheck.reason,
      };
    }

    if (!interaction && !grid) {
      return {
        source: entry.source,
        dir: containerDir,
        skillDir,
        skillFile: null,
        status: 'incomplete',
        reason: `KFL tools directory has no audit entry in ${skillDir}`,
      };
    }
  }

  return {
    source: entry.source,
    dir: containerDir,
    skillDir,
    skillFile: skillFileCheck.fullPath,
    status: 'installed',
    reason: null,
    probes: { interaction, grid },
  };
}
