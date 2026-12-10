import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensureTeamMemory } from '../system/team-memory.js';
import { DEFAULT_CONFIG, EMPTY_STYLE_TOKENS } from '../templates/defaults.js';
import {
  SESSION_START_HOOK,
  USER_PROMPT_SUBMIT_HOOK,
} from '../templates/inline.js';
import { assertScriptUnmodified, sealScriptContent } from './mode-integrity.js';

/**
 * Install platform-neutral starcode project files.
 *
 * This setup is shared by all platform adapters. Platform-specific installers
 * should create only their native target files after this core is present.
 */
export async function installStarcodeCore(projectRoot: string): Promise<void> {
  const starcodeDir = path.join(projectRoot, '.starcode');

  await mkdir(path.join(starcodeDir, 'hooks'), { recursive: true });
  await mkdir(path.join(starcodeDir, 'aesthetics'), { recursive: true });
  await mkdir(path.join(starcodeDir, 'logs'), { recursive: true });
  await mkdir(path.join(starcodeDir, 'workflows'), { recursive: true });
  await ensureTeamMemory(projectRoot);
  await mkdir(path.join(starcodeDir, 'preseason-reports'), { recursive: true });

  const configPath = path.join(starcodeDir, 'config.json');
  if (!(await pathExists(configPath))) {
    await writeFile(
      configPath,
      `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`,
      'utf-8',
    );
  }

  await installHooks(path.join(starcodeDir, 'hooks'));

  const tokensPath = path.join(starcodeDir, 'aesthetics', 'style-tokens.json');
  if (!(await pathExists(tokensPath))) {
    await writeFile(
      tokensPath,
      `${JSON.stringify(EMPTY_STYLE_TOKENS, null, 2)}\n`,
      'utf-8',
    );
  }

  const logPath = path.join(starcodeDir, 'logs', 'hooks.log');
  if (!(await pathExists(logPath))) {
    await writeFile(logPath, '', 'utf-8');
  }
}

export async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, 'utf-8');
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return '';
    throw err;
  }
}

async function installHooks(hooksDir: string): Promise<void> {
  const sessionStartDst = path.join(hooksDir, 'session-start.mjs');
  const userPromptDst = path.join(hooksDir, 'user-prompt-submit.mjs');
  const plans = await Promise.all(
    [
      [sessionStartDst, SESSION_START_HOOK],
      [userPromptDst, USER_PROMPT_SUBMIT_HOOK],
    ].map(async ([target, content]) => {
      if (!target || content === undefined)
        throw new Error('STARCODE_HOOK_PLAN_INVALID');
      const existing = await readTextIfExists(target);
      const sealed = sealScriptContent(content);
      assertScriptUnmodified(existing || null, sealed);
      return { target, content: sealed };
    }),
  );
  for (const plan of plans) await writeFile(plan.target, plan.content, 'utf8');
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}
