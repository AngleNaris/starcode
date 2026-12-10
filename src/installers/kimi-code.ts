import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installStarcodeCore, readTextIfExists } from './common.js';
import { replaceManagedBlock } from './managed-block.js';
import { installKimiSkills } from './mode-skills.js';
import type { InstallAdapterOptions } from './registry.js';
import { generateSharedContent } from './shared-content.js';

export const KIMI_STARCODE_START_MARKER = '<!-- starcode:kimi-code:start -->';
export const KIMI_STARCODE_END_MARKER = '<!-- starcode:kimi-code:end -->';

export async function installKimiCode(
  projectRoot: string,
  options: InstallAdapterOptions,
): Promise<void> {
  await installStarcodeCore(projectRoot);

  const agentsPath = path.join(projectRoot, 'AGENTS.md');
  const existing = await readTextIfExists(agentsPath);
  const sharedContent = await generateSharedContent(projectRoot, {
    platform: 'kimi-code',
    displayName: 'Kimi Code (desktop/CLI)',
    capabilities: {
      slashCommands: 'partial',
      subagents: false,
      hooks: false,
      skills: 'agents-skills',
    },
    minimal: options.minimal,
    techStack: options.techStack,
    uiLibrary: options.uiLibrary,
    projectProfile: options.projectProfile,
  });

  const block = [
    KIMI_STARCODE_START_MARKER,
    '<!-- Managed by starcode. Do not edit this block manually. -->',
    '',
    '# starcode Configuration',
    '',
    sharedContent.trim(),
    KIMI_STARCODE_END_MARKER,
  ].join('\n');

  await writeFile(
    agentsPath,
    replaceManagedBlock(
      existing,
      block,
      KIMI_STARCODE_START_MARKER,
      KIMI_STARCODE_END_MARKER,
    ),
    'utf-8',
  );

  await installKimiSkills(projectRoot, options.minimal ?? false);
}
