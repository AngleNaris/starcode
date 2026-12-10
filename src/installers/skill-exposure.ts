import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import type { PlatformName } from './registry.js';
import { V3_MODE_ENTRY_MANAGED_MARKER, V3_MODE_NAMES } from './v3-adapter.js';

export type SkillExposureScope = 'project' | 'host';

export type SkillDiscoveryChain =
  | 'agents'
  | 'codex'
  | 'kimi-code'
  | 'claude'
  | 'dsh'
  | 'qoder'
  | 'host-shared';

export type SkillShadowCollisionKind =
  | 'project_shadows_host'
  | 'duplicate_host_exposure'
  | 'duplicate_project_exposure';

export interface SkillExposureRoot {
  scope: SkillExposureScope;
  surface: string;
  chain: SkillDiscoveryChain;
  absDir: string;
}

export interface SkillExposureEntry {
  scope: SkillExposureScope;
  surface: string;
  chain: SkillDiscoveryChain;
  skillName: string;
  rawName: string;
  path: string;
  sha256: string | null;
  isSymlink: boolean;
  starcodeManaged: boolean;
}

export interface SkillExposureCollision {
  skillName: string;
  chain: SkillDiscoveryChain;
  kind: SkillShadowCollisionKind;
  contentDiverged: boolean;
  starcodeManaged: boolean;
  exposures: SkillExposureEntry[];
  detail: string;
}

export interface SkillExposureReport {
  status: 'clean' | 'shadowed';
  scannedRoots: Array<{
    scope: SkillExposureScope;
    surface: string;
    chain: SkillDiscoveryChain;
    exists: boolean;
  }>;
  collisions: SkillExposureCollision[];
}

export interface InspectSkillExposureOptions {
  platforms?: readonly PlatformName[];
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

const STARCODE_MODE_SET = new Set<string>(V3_MODE_NAMES);
const MAX_SKILL_READ_BYTES = 512 * 1024;

export async function inspectSkillExposure(
  projectRoot: string,
  options: InspectSkillExposureOptions = {},
): Promise<SkillExposureReport> {
  const root = path.resolve(projectRoot);
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const activeChains = chainsForPlatforms(options.platforms);
  const candidateRoots = buildExposureRoots(root, homeDir, env, activeChains);

  const scannedRoots: SkillExposureReport['scannedRoots'] = [];
  const allEntries: SkillExposureEntry[] = [];

  for (const candidate of candidateRoots) {
    const dirStat = await safeLstat(candidate.absDir);
    if (
      dirStat === null ||
      !dirStat.isDirectory() ||
      dirStat.isSymbolicLink()
    ) {
      scannedRoots.push({
        scope: candidate.scope,
        surface: candidate.surface,
        chain: candidate.chain,
        exists: false,
      });
      continue;
    }
    scannedRoots.push({
      scope: candidate.scope,
      surface: candidate.surface,
      chain: candidate.chain,
      exists: true,
    });
    const entries = await scanSkillRoot(root, homeDir, candidate);
    allEntries.push(...entries);
  }

  const collisions = detectSkillCollisions(allEntries);
  return {
    status: collisions.length > 0 ? 'shadowed' : 'clean',
    scannedRoots,
    collisions,
  };
}

function chainsForPlatforms(
  platforms: readonly PlatformName[] | undefined,
): Set<SkillDiscoveryChain> {
  if (platforms === undefined || platforms.length === 0) {
    return new Set([
      'agents',
      'codex',
      'kimi-code',
      'claude',
      'dsh',
      'qoder',
      'host-shared',
    ]);
  }
  const chains = new Set<SkillDiscoveryChain>(['host-shared']);
  for (const platform of platforms) {
    switch (platform) {
      case 'claude-code':
        chains.add('claude');
        break;
      case 'codex':
        chains.add('codex');
        chains.add('agents');
        break;
      case 'kimi-code':
        chains.add('kimi-code');
        chains.add('agents');
        break;
      case 'zcode':
        chains.add('agents');
        break;
      case 'dsh':
        chains.add('dsh');
        break;
      case 'qoder':
        chains.add('qoder');
        break;
      case 'cursor':
      case 'copilot':
        // Cursor commands and Copilot prompts do not have private SKILL.md roots,
        // but host-shared skills can still collide with shared .agents copies.
        chains.add('agents');
        break;
    }
  }
  return chains;
}

function buildExposureRoots(
  projectRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  activeChains: ReadonlySet<SkillDiscoveryChain>,
): SkillExposureRoot[] {
  const candidates: SkillExposureRoot[] = [
    {
      scope: 'project',
      surface: '.agents/skills',
      chain: 'agents',
      absDir: path.join(projectRoot, '.agents', 'skills'),
    },
    {
      scope: 'project',
      surface: '.codex/skills',
      chain: 'codex',
      absDir: path.join(projectRoot, '.codex', 'skills'),
    },
    {
      scope: 'project',
      surface: '.claude/skills',
      chain: 'claude',
      absDir: path.join(projectRoot, '.claude', 'skills'),
    },
    {
      scope: 'project',
      surface: '.dsh/skills',
      chain: 'dsh',
      absDir: path.join(projectRoot, '.dsh', 'skills'),
    },
    {
      scope: 'project',
      surface: '.qoder/skills',
      chain: 'qoder',
      absDir: path.join(projectRoot, '.qoder', 'skills'),
    },
  ];

  if (homeDir.trim().length > 0) {
    candidates.push(
      {
        scope: 'host',
        surface: '~/.agents/skills',
        chain: 'agents',
        absDir: path.join(homeDir, '.agents', 'skills'),
      },
      {
        scope: 'host',
        surface: '~/.codex/skills',
        chain: 'codex',
        absDir: path.join(homeDir, '.codex', 'skills'),
      },
      {
        scope: 'host',
        surface: '~/.kimi-code/skills',
        chain: 'kimi-code',
        absDir: path.join(homeDir, '.kimi-code', 'skills'),
      },
      {
        scope: 'host',
        surface: '~/.claude/skills',
        chain: 'claude',
        absDir: path.join(homeDir, '.claude', 'skills'),
      },
      {
        scope: 'host',
        surface: '~/.dsh/skills',
        chain: 'dsh',
        absDir: path.join(homeDir, '.dsh', 'skills'),
      },
      {
        scope: 'host',
        surface: '~/.qoder/skills',
        chain: 'qoder',
        absDir: path.join(homeDir, '.qoder', 'skills'),
      },
      {
        scope: 'host',
        surface: '~/.gemini/config/skills',
        chain: 'host-shared',
        absDir: path.join(homeDir, '.gemini', 'config', 'skills'),
      },
    );
  }

  const envDirs = env.STARCODE_SKILL_DIRS;
  if (typeof envDirs === 'string' && envDirs.trim().length > 0) {
    let index = 0;
    for (const raw of envDirs.split(path.delimiter)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      candidates.push({
        scope: 'host',
        surface: `env:STARCODE_SKILL_DIRS[${index}]`,
        chain: 'host-shared',
        absDir: path.resolve(trimmed),
      });
      index += 1;
    }
  }

  const seen = new Set<string>();
  return candidates.filter((item) => {
    if (!activeChains.has(item.chain)) return false;
    const key = normalizePathKey(item.absDir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function scanSkillRoot(
  projectRoot: string,
  homeDir: string,
  root: SkillExposureRoot,
): Promise<SkillExposureEntry[]> {
  let children: string[];
  try {
    children = (await readdir(root.absDir)).sort();
  } catch {
    return [];
  }

  const entries: SkillExposureEntry[] = [];
  for (const child of children) {
    const childDir = path.join(root.absDir, child);
    const childStat = await safeLstat(childDir);
    if (childStat === null) continue;
    if (childStat.isSymbolicLink()) {
      entries.push({
        scope: root.scope,
        surface: root.surface,
        chain: root.chain,
        skillName: child.trim().toLowerCase(),
        rawName: child,
        path: formatExposurePath(projectRoot, homeDir, root, child),
        sha256: null,
        isSymlink: true,
        starcodeManaged: STARCODE_MODE_SET.has(child.trim().toLowerCase()),
      });
      continue;
    }
    if (!childStat.isDirectory()) continue;

    const skillFile = path.join(childDir, 'SKILL.md');
    const fileStat = await safeLstat(skillFile);
    if (fileStat === null) continue;
    if (fileStat.isSymbolicLink()) {
      entries.push({
        scope: root.scope,
        surface: root.surface,
        chain: root.chain,
        skillName: child.trim().toLowerCase(),
        rawName: child,
        path: formatExposurePath(
          projectRoot,
          homeDir,
          root,
          `${child}/SKILL.md`,
        ),
        sha256: null,
        isSymlink: true,
        starcodeManaged: STARCODE_MODE_SET.has(child.trim().toLowerCase()),
      });
      continue;
    }
    if (!fileStat.isFile() || fileStat.size > MAX_SKILL_READ_BYTES) continue;

    let bytes: Buffer;
    try {
      bytes = await readFile(skillFile);
    } catch {
      continue;
    }
    const text = bytes.toString('utf8');
    const rawName = extractFrontmatterName(text) ?? child;
    const skillName = rawName.trim().toLowerCase();
    if (!skillName) continue;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const starcodeManaged =
      text.includes(V3_MODE_ENTRY_MANAGED_MARKER) ||
      skillName === 'starcode' ||
      STARCODE_MODE_SET.has(skillName);

    entries.push({
      scope: root.scope,
      surface: root.surface,
      chain: root.chain,
      skillName,
      rawName,
      path: formatExposurePath(projectRoot, homeDir, root, `${child}/SKILL.md`),
      sha256,
      isSymlink: false,
      starcodeManaged,
    });
  }
  return entries;
}

const HOST_DISCOVERY_VIEWS: ReadonlyArray<{
  chain: SkillDiscoveryChain;
  privateChain: SkillDiscoveryChain | null;
  includesAgentsShared: boolean;
}> = [
  { chain: 'codex', privateChain: 'codex', includesAgentsShared: true },
  { chain: 'kimi-code', privateChain: 'kimi-code', includesAgentsShared: true },
  { chain: 'agents', privateChain: null, includesAgentsShared: true },
  { chain: 'claude', privateChain: 'claude', includesAgentsShared: false },
  { chain: 'dsh', privateChain: 'dsh', includesAgentsShared: false },
  { chain: 'qoder', privateChain: 'qoder', includesAgentsShared: false },
];

function detectSkillCollisions(
  entries: readonly SkillExposureEntry[],
): SkillExposureCollision[] {
  const bySkill = new Map<string, SkillExposureEntry[]>();
  for (const entry of entries) {
    const list = bySkill.get(entry.skillName) ?? [];
    list.push(entry);
    bySkill.set(entry.skillName, list);
  }

  const collisions: SkillExposureCollision[] = [];

  for (const [skillName, skillEntries] of bySkill.entries()) {
    const byChain = new Map<SkillDiscoveryChain, SkillExposureEntry[]>();
    for (const entry of skillEntries) {
      const list = byChain.get(entry.chain) ?? [];
      list.push(entry);
      byChain.set(entry.chain, list);
    }

    const agentsShared = byChain.get('agents') ?? [];
    const hostShared = byChain.get('host-shared') ?? [];
    const emittedExposureSignatures = new Set<string>();
    let emittedSharedHost = false;

    for (const view of HOST_DISCOVERY_VIEWS) {
      const privateEntries =
        view.privateChain === null
          ? []
          : (byChain.get(view.privateChain) ?? []);
      // Skip views that have no exposures of their own so shared-only collisions
      // stay reported on their own chain instead of being misattributed.
      if (view.privateChain !== null && privateEntries.length === 0) continue;
      if (view.privateChain === null && agentsShared.length === 0) continue;

      const combined = [
        ...(view.includesAgentsShared ? agentsShared : []),
        ...privateEntries,
        ...hostShared,
      ];
      if (combined.length < 2) continue;

      const signature = combined
        .map((item) => item.path)
        .sort()
        .join('\0');
      if (emittedExposureSignatures.has(signature)) continue;
      emittedExposureSignatures.add(signature);
      if (hostShared.length > 0) emittedSharedHost = true;
      collisions.push(buildCollision(skillName, view.chain, combined));
    }

    if (!emittedSharedHost && hostShared.length >= 2) {
      collisions.push(buildCollision(skillName, 'host-shared', hostShared));
    }
  }

  return collisions.sort(
    (a, b) =>
      a.skillName.localeCompare(b.skillName) || a.chain.localeCompare(b.chain),
  );
}

function buildCollision(
  skillName: string,
  chain: SkillDiscoveryChain,
  exposures: SkillExposureEntry[],
): SkillExposureCollision {
  const hasProject = exposures.some((e) => e.scope === 'project');
  const hasHost = exposures.some((e) => e.scope === 'host');
  const kind: SkillShadowCollisionKind =
    hasProject && hasHost
      ? 'project_shadows_host'
      : hasHost
        ? 'duplicate_host_exposure'
        : 'duplicate_project_exposure';

  const hashes = new Set(exposures.map((e) => e.sha256 ?? `symlink:${e.path}`));
  const contentDiverged = hashes.size > 1;
  const starcodeManaged = exposures.some((e) => e.starcodeManaged);
  const locations = exposures.map((e) => e.path).join(', ');

  const detail =
    kind === 'project_shadows_host'
      ? `Skill "${skillName}" is exposed in both project and host roots on the ${chain} discovery chain (${locations}); ${contentDiverged ? 'contents diverge and one copy can silently shadow the other' : 'duplicate exposure may drift across updates'}.`
      : kind === 'duplicate_host_exposure'
        ? `Skill "${skillName}" is exposed in multiple host discovery roots on the ${chain} chain (${locations}); ${contentDiverged ? 'versions diverge across host roots' : 'keep one canonical host root'}.`
        : `Skill "${skillName}" is exposed in multiple project discovery roots on the ${chain} chain (${locations}); ${contentDiverged ? 'contents diverge' : 'keep one canonical project root'}.`;

  return {
    skillName,
    chain,
    kind,
    contentDiverged,
    starcodeManaged,
    exposures,
    detail,
  };
}

function extractFrontmatterName(text: string): string | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  for (let i = 1; i < lines.length && i < 40; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '---') break;
    const match = /^name\s*:\s*(.+)$/.exec(line);
    if (match?.[1]) {
      return match[1].trim().replace(/^["']|["']$/g, '');
    }
  }
  return null;
}

function formatExposurePath(
  projectRoot: string,
  homeDir: string,
  root: SkillExposureRoot,
  relativeChild: string,
): string {
  const relPosix = relativeChild.split(path.sep).join('/');
  if (root.scope === 'project') {
    const full = path.join(root.absDir, relativeChild);
    return path.relative(projectRoot, full).split(path.sep).join('/');
  }
  if (root.surface.startsWith('~/') || root.surface.startsWith('env:')) {
    return `${root.surface}/${relPosix}`;
  }
  if (homeDir.trim().length > 0) {
    const fromHome = path.relative(
      path.resolve(homeDir),
      path.join(root.absDir, relativeChild),
    );
    if (fromHome && !fromHome.startsWith('..') && !path.isAbsolute(fromHome)) {
      return `~/${fromHome.split(path.sep).join('/')}`;
    }
  }
  return `${root.surface}/${relPosix}`;
}

function normalizePathKey(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function safeLstat(target: string) {
  try {
    return await lstat(target);
  } catch {
    return null;
  }
}
