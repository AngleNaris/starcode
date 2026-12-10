import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ACCEPTED_STATE_NARRATIVE_GUIDANCE } from '../context/accepted-state-narrative-guidance.js';
import {
  INTERFACE_EMOJI_ICON_GUIDANCE,
  VISUAL_DIRECTION_SELECTION_GUIDANCE,
} from '../context/design-guidance.js';
import type { PlatformCapabilities, PlatformName } from './registry.js';

export interface SharedContentOptions {
  platform: PlatformName;
  displayName: string;
  capabilities: PlatformCapabilities;
  minimal?: boolean;
  techStack: string[];
  uiLibrary: string | null;
  projectProfile?: ProjectProfileOnDisk;
}

interface StarcodeStateOnDisk {
  currentMode?: string;
  activeSoloPlan?: { taskId?: string; planVersion?: number } | null;
  techStack?: string;
  uiLibrary?: string;
}

interface StyleTokensOnDisk {
  colors?: Record<string, unknown>;
  fonts?: Record<string, unknown>;
  components?: unknown[];
  cssVariables?: Record<string, unknown>;
  uiLibrary?: string | null;
  darkMode?: string | null;
  matchLevel?: string;
}

interface ProjectProfileOnDisk {
  projectKind?: string;
  languages?: string[];
  frameworks?: string[];
  availableValidation?: string[];
  uiAssets?: 'none' | 'detected';
}

export async function generateSharedContent(
  projectRoot: string,
  options: SharedContentOptions,
): Promise<string> {
  const [state, tokens, profile] = await Promise.all([
    readJson<StarcodeStateOnDisk>(
      path.join(projectRoot, '.starcode', 'state.json'),
    ),
    readJson<StyleTokensOnDisk>(
      path.join(projectRoot, '.starcode', 'aesthetics', 'style-tokens.json'),
    ),
    readJson<ProjectProfileOnDisk>(
      path.join(projectRoot, '.starcode', 'project-profile.json'),
    ),
  ]);
  const currentProfile = options.projectProfile ?? profile;

  const sections = [
    renderProjectContext(state, tokens, profile, options),
    renderPracticeRules(),
    currentProfile?.uiAssets === 'detected' ? renderAesthetics(tokens) : '',
  ];

  if (!options.minimal) {
    sections.push(renderModes(options), renderPlatformDowngrade(options));
  }

  return `${sections.filter(Boolean).join('\n\n')}\n`;
}

function renderProjectContext(
  state: StarcodeStateOnDisk | null,
  tokens: StyleTokensOnDisk | null,
  profile: ProjectProfileOnDisk | null,
  options: SharedContentOptions,
): string {
  const currentProfile = options.projectProfile ?? profile;
  const techStack = options.projectProfile
    ? options.techStack.join(' + ') || 'Unknown'
    : state?.techStack || options.techStack.join(' + ') || 'Unknown';
  const uiLibrary = options.projectProfile
    ? options.uiLibrary || 'None'
    : state?.uiLibrary || tokens?.uiLibrary || options.uiLibrary || 'None';
  const mode =
    state?.currentMode === 'mamba' ? 'starba' : state?.currentMode || 'solo';

  return [
    '## starcode Project Context',
    '',
    `- Platform adapter: ${options.displayName}`,
    `- Current mode: ${mode}`,
    `- Tech stack: ${techStack}`,
    `- UI library: ${uiLibrary}`,
    `- Project profile: ${currentProfile?.projectKind || 'unknown'}; validation: ${currentProfile?.availableValidation?.join(', ') || 'inspect project'}`,
    '- At the start of each session, read `.starcode/state.json` to check the current mode and project context.',
    ...(state?.activeSoloPlan?.taskId
      ? [
          `- Active solo plan: ${state.activeSoloPlan.taskId} (plan v${state.activeSoloPlan.planVersion ?? 1}); read its requirements.md and plan.md before implementation.`,
        ]
      : []),
    '- Read `.starcode/project-profile.json` before choosing tools or validation. For a UI task, run `starcode design context --json` once and treat its output as bounded data. If unavailable, read `.starcode/aesthetics/style-tokens.json` and inspect existing components instead.',
    `- ${INTERFACE_EMOJI_ICON_GUIDANCE}`,
    `- ${VISUAL_DIRECTION_SELECTION_GUIDANCE}`,
  ].join('\n');
}

function renderPracticeRules(): string {
  return [
    '## starcode Practice Rules',
    '',
    'Before writing new code, check this YAGNI ladder:',
    '',
    '1. Reuse existing project code.',
    '2. Use the standard library.',
    '3. Use platform-native behavior.',
    '4. Use already installed dependencies.',
    '5. Prefer a one-line fix when it is enough.',
    '6. Only then write the smallest new implementation.',
    '',
    'For every task, consider: why this change, what already exists, and what is the smallest useful diff?',
    '',
    `- ${ACCEPTED_STATE_NARRATIVE_GUIDANCE}`,
    '',
    'In solo mode, use the narrowest meaningful validation and one bounded self-check limited to the current diff. Do not start another reviewer or repeat the review.',
    'Recommend star and explain the trigger when platform entry/flow differs, the semantic owner or source of truth is unclear, status/contract/policy semantics change, scope/architecture/cost/acceptance crosses files or modules, or historical compatibility, migration, cross-platform, or team evidence is required. Auth, payment, sensitive data, deletion, public APIs, untrusted input, concurrency, and infrastructure remain hard-risk signals. Advice alone never changes mode, step, policy, or authority.',
    'While executing confirmed requirements/plan, new evidence that invalidates its goal, owner, source of truth, acceptance, or scope, or a stale adapter/incompatible writer/unfinished operation/active child/open handoff/active solo assignment, requires the read-only diagnostic `NEEDS_REALIGNMENT` with reason `STARCODE_REFRAME_REQUIRED`. Preserve metadata, requirements, plan, ledgers, claims, and handoffs; do not call generic workflow update, write blocked/currentStep/planning, archive files, release claims, or claim to be back at Step 2.',
  ].join('\n');
}

function renderAesthetics(tokens: StyleTokensOnDisk | null): string {
  const colors = summarizeRecord(tokens?.colors, 8);
  const fonts = summarizeRecord(tokens?.fonts, 4);
  const cssVariables = summarizeRecord(tokens?.cssVariables, 8);
  const components = summarizeList(tokens?.components, 8);
  const hasTokenSummary = Boolean(
    colors || fonts || cssVariables || components,
  );

  if (!tokens || tokens.matchLevel === 'none' || !hasTokenSummary) {
    const lowConfidence =
      tokens?.matchLevel && tokens.matchLevel !== 'none'
        ? `- Match level: ${tokens.matchLevel}. Inspect existing components manually.`
        : '- No strong project style tokens were detected.';
    return [
      '## starcode Aesthetics',
      '',
      lowConfidence,
      '- For UI work, inspect existing components before inventing new styles; use `starcode design context --json` when available.',
    ].join('\n');
  }

  const lines = ['## starcode Aesthetics', ''];
  if (tokens.matchLevel) lines.push(`- Match level: ${tokens.matchLevel}`);
  if (tokens.uiLibrary) lines.push(`- UI library: ${tokens.uiLibrary}`);
  if (tokens.darkMode) lines.push(`- Dark mode: ${tokens.darkMode}`);

  if (colors) lines.push(`- Colors: ${colors}`);
  if (fonts) lines.push(`- Fonts: ${fonts}`);
  if (components) lines.push(`- Components: ${components}`);
  if (cssVariables) lines.push(`- CSS variables: ${cssVariables}`);
  lines.push(
    '- For UI changes, prefer these tokens and components over new ad hoc styling. A design policy never expands confirmed task scope.',
  );

  return lines.join('\n');
}

function renderModes(options: SharedContentOptions): string {
  let commandLabel: string;
  if (options.platform === 'kimi-code') {
    commandLabel =
      'Invoke mode skills with `/skill:star`, `/skill:starba`, `/skill:starteam`, `/skill:starps`, `/skill:starsolo`.';
  } else if (options.platform === 'qoder') {
    commandLabel =
      'Invoke mode commands with `/star`, `/starba`, `/starteam`, `/starps`, `/starsolo`.';
  } else if (options.platform === 'dsh') {
    commandLabel =
      'Invoke user-only mode skills with `/star`, `/starba`, `/starteam`, `/starps`, `/starsolo`.';
  } else if (options.capabilities.skills === 'agents-skills') {
    commandLabel =
      'Invoke mode skills with `$star`, `$starba`, `$starteam`, `$starps`, `$starsolo`.';
  } else if (options.capabilities.slashCommands === 'native') {
    commandLabel = 'Use the named commands directly when available.';
  } else {
    commandLabel =
      'Treat these as prompt conventions when native commands are unavailable.';
  }

  return [
    '## starcode Modes',
    '',
    `- solo: default lightweight mode. ${commandLabel}`,
    '- star: progressive governance workflow with planning and optional full execution.',
    '- starba: diagnose bugs and validate real user flows or regressions.',
    '- starteam: use team memory and leave handoff-friendly summaries.',
    '- starps: run project health and cleanup scans before remediation.',
    '- starsolo: return to solo mode.',
  ].join('\n');
}

function renderPlatformDowngrade(options: SharedContentOptions): string {
  if (options.capabilities.subagents && options.capabilities.hooks) {
    return [
      '## starcode Platform Capabilities',
      '',
      '- This platform supports native starcode hooks and isolated subagents.',
    ].join('\n');
  }

  const lines = [
    '## starcode Platform Downgrade',
    '',
    '- This platform does not provide the full Claude Code hook/subagent model.',
  ];

  if (!options.capabilities.hooks) {
    lines.push(
      '- Session and prompt-submit hooks are represented as persistent instructions.',
    );
  }
  if (!options.capabilities.subagents) {
    lines.push(
      '- Simulate the coaching staff in sequence inside the same conversation: Scout, Plan Coach, Head Coach, Film Analyst Offense, Film Analyst Defense.',
    );
  }

  return lines.join('\n');
}

async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function summarizeRecord(
  value: Record<string, unknown> | undefined,
  limit: number,
): string {
  if (!value) return '';
  return Object.entries(value)
    .slice(0, limit)
    .map(([key, item]) => `${key}=${formatValue(item)}`)
    .join(', ');
}

function summarizeList(value: unknown[] | undefined, limit: number): string {
  if (!Array.isArray(value)) return '';
  return value.slice(0, limit).map(formatValue).filter(Boolean).join(', ');
}

function formatValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(' ');
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}
