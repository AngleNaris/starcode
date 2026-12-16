import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installStarcodeCore, readTextIfExists } from './common.js';
import {
  DEFAULT_STARCODE_END_MARKER,
  DEFAULT_STARCODE_START_MARKER,
  replaceManagedBlock,
} from './managed-block.js';
import { installCopilotPrompts } from './mode-skills.js';
import type { InstallAdapterOptions } from './registry.js';
import { generateSharedContent } from './shared-content.js';

export async function installCopilot(
  projectRoot: string,
  options: InstallAdapterOptions,
): Promise<void> {
  await installStarcodeCore(projectRoot);

  const githubDir = path.join(projectRoot, '.github');
  await mkdir(githubDir, { recursive: true });

  const instructionsPath = path.join(githubDir, 'copilot-instructions.md');
  const existing = await readTextIfExists(instructionsPath);
  const sharedContent = await generateSharedContent(projectRoot, {
    platform: 'copilot',
    displayName: 'GitHub Copilot',
    capabilities: {
      slashCommands: 'none',
      subagents: false,
      hooks: false,
      skills: 'instructions',
    },
    minimal: true,
    techStack: options.techStack,
    uiLibrary: options.uiLibrary,
    projectProfile: options.projectProfile,
  });

  const sections = [
    DEFAULT_STARCODE_START_MARKER,
    '<!-- Managed by starcode. Do not edit this block manually. -->',
    '',
    '# starcode for GitHub Copilot',
    '',
    sharedContent.trim(),
  ];

  if (!options.minimal) {
    sections.push('', renderCopilotPromptConventions());
  }

  sections.push(DEFAULT_STARCODE_END_MARKER);

  await writeFile(
    instructionsPath,
    replaceManagedBlock(existing, sections.join('\n')),
    'utf-8',
  );

  await installCopilotPrompts(projectRoot, options.minimal ?? false);
}

function renderCopilotPromptConventions(): string {
  return [
    '## starcode Prompt Conventions',
    '',
    'GitHub Copilot does not provide native starcode slash commands, hooks, or isolated subagents. Treat these names as user prompt conventions:',
    '',
    '- star: use progressive research, planning, implementation, verification, and bounded risk-based review.',
    '- starba: diagnose bugs and validate real user flows or regressions.',
    '- starteam: read team memory and write handoff-friendly summaries.',
    '- starps: prefer `starcode starps [area]` before cleanup.',
    '- starsolo: continue a governed handoff. Every code change requires a formal workflow.',
    '',
    'These correspond to prompt files in `.github/prompts/`. Select the matching prompt to activate a mode.',
  ].join('\n');
}
