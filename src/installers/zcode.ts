import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installStarcodeCore, readTextIfExists } from './common.js';
import { replaceManagedBlock } from './managed-block.js';
import { installZcodeSkills } from './mode-skills.js';
import type { InstallAdapterOptions } from './registry.js';
import { generateSharedContent } from './shared-content.js';

export const ZCODE_STARCODE_START_MARKER = '<!-- starcode:zcode:start -->';
export const ZCODE_STARCODE_END_MARKER = '<!-- starcode:zcode:end -->';

export async function installZcode(
  projectRoot: string,
  options: InstallAdapterOptions,
): Promise<void> {
  await installStarcodeCore(projectRoot);

  const agentsPath = path.join(projectRoot, 'AGENTS.md');
  const existing = await readTextIfExists(agentsPath);
  const sharedContent = await generateSharedContent(projectRoot, {
    platform: 'zcode',
    displayName: 'ZCode',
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
    ZCODE_STARCODE_START_MARKER,
    '<!-- Managed by starcode. Do not edit this block manually. -->',
    '',
    '# starcode Configuration',
    '',
    sharedContent.trim(),
    ZCODE_STARCODE_END_MARKER,
  ].join('\n');

  await writeFile(
    agentsPath,
    replaceManagedBlock(
      existing,
      block,
      ZCODE_STARCODE_START_MARKER,
      ZCODE_STARCODE_END_MARKER,
    ),
    'utf-8',
  );

  await installZcodeSkills(projectRoot, options.minimal ?? false);
}
