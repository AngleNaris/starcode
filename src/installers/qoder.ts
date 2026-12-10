import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installStarcodeCore, readTextIfExists } from './common.js';
import { replaceManagedBlock } from './managed-block.js';
import { installQoderCommands } from './mode-skills.js';
import type { InstallAdapterOptions } from './registry.js';
import { generateSharedContent } from './shared-content.js';

export const QODER_STARCODE_START_MARKER = '<!-- starcode:qoder:start -->';
export const QODER_STARCODE_END_MARKER = '<!-- starcode:qoder:end -->';

export async function installQoder(
  projectRoot: string,
  options: InstallAdapterOptions,
): Promise<void> {
  await installStarcodeCore(projectRoot);

  const agentsPath = path.join(projectRoot, 'AGENTS.md');
  const existing = await readTextIfExists(agentsPath);
  const sharedContent = await generateSharedContent(projectRoot, {
    platform: 'qoder',
    displayName: 'Qoder (IDE/CLI)',
    capabilities: {
      slashCommands: 'partial',
      subagents: false,
      hooks: false,
      skills: 'rules',
    },
    minimal: options.minimal,
    techStack: options.techStack,
    uiLibrary: options.uiLibrary,
    projectProfile: options.projectProfile,
  });

  const block = [
    QODER_STARCODE_START_MARKER,
    '<!-- Managed by starcode. Do not edit this block manually. -->',
    '',
    '# starcode Configuration',
    '',
    sharedContent.trim(),
    QODER_STARCODE_END_MARKER,
  ].join('\n');

  await writeFile(
    agentsPath,
    replaceManagedBlock(
      existing,
      block,
      QODER_STARCODE_START_MARKER,
      QODER_STARCODE_END_MARKER,
    ),
    'utf-8',
  );

  await installQoderCommands(projectRoot, options.minimal ?? false);
}
