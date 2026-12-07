import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export type OptionalSkillName =
  | 'develop-with-visual-spec'
  | 'kasidia-frontend-law'
  | 'kasidia-concept-law'
  | 'kasidia-animation-law';

export type OptionalSkillSource = 'project' | 'host' | 'none';

export interface OptionalSkillSpec {
  name: OptionalSkillName;
  stage: string;
  fallbackNotice: string;
}

export interface DetectedOptionalSkill {
  name: OptionalSkillName;
  stage: string;
  installed: boolean;
  source: OptionalSkillSource;
  skillFile: string | null;
  fallbackNotice: string | null;
}

export interface OptionalSkillsSummary {
  contract: 'host-installed-optional-skills-v1';
  fallbackPolicy: 'graceful_builtin_contract';
  skills: DetectedOptionalSkill[];
  installedNames: OptionalSkillName[];
  missingNames: OptionalSkillName[];
}

export interface DetectOptionalSkillsOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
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
  const searchDirs =
    options.searchDirs ??
    defaultSkillSearchDirs(
      projectRoot,
      options.homeDir ?? os.homedir(),
      options.env ?? process.env,
    );

  const skills = await Promise.all(
    OPTIONAL_SKILL_SPECS.map((spec) => resolveOptionalSkill(spec, searchDirs)),
  );

  return {
    contract: 'host-installed-optional-skills-v1',
    fallbackPolicy: 'graceful_builtin_contract',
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
  }> = [
    { dir: path.join(projectRoot, '.agents', 'skills'), source: 'project' },
    { dir: path.join(projectRoot, '.claude', 'skills'), source: 'project' },
    { dir: path.join(projectRoot, '.codex', 'skills'), source: 'project' },
    { dir: path.join(projectRoot, '.dsh', 'skills'), source: 'project' },
  ];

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

  const seen = new Set<string>();
  return candidates.filter((entry) => {
    const normalized = path.resolve(entry.dir).toLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

async function resolveOptionalSkill(
  spec: OptionalSkillSpec,
  searchDirs: Array<{
    dir: string;
    source: Exclude<OptionalSkillSource, 'none'>;
  }>,
): Promise<DetectedOptionalSkill> {
  for (const entry of searchDirs) {
    const skillFile = path.join(entry.dir, spec.name, 'SKILL.md');
    if (await isReadableFile(skillFile)) {
      return {
        name: spec.name,
        stage: spec.stage,
        installed: true,
        source: entry.source,
        skillFile,
        fallbackNotice: null,
      };
    }
  }
  return {
    name: spec.name,
    stage: spec.stage,
    installed: false,
    source: 'none',
    skillFile: null,
    fallbackNotice: spec.fallbackNotice,
  };
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
