import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installStarcodeCore } from '../src/installers/common.js';
import { DEFAULT_CONFIG } from '../src/templates/defaults.js';

describe('installStarcodeCore', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'starcode-core-'));
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('creates platform-neutral starcode files and directories', async () => {
    await installStarcodeCore(dir);

    await expectExists(path.join(dir, '.starcode', 'hooks'));
    await expectExists(path.join(dir, '.starcode', 'aesthetics'));
    await expectExists(path.join(dir, '.starcode', 'logs'));
    await expectExists(path.join(dir, '.starcode', 'workflows'));
    await expectExists(path.join(dir, '.starcode', 'memory'));
    await expectExists(path.join(dir, '.starcode', 'preseason-reports'));

    const config = JSON.parse(
      await readFile(path.join(dir, '.starcode', 'config.json'), 'utf-8'),
    );
    expect(config).toEqual(DEFAULT_CONFIG);

    const sessionStart = await readFile(
      path.join(dir, '.starcode', 'hooks', 'session-start.mjs'),
      'utf-8',
    );
    expect(sessionStart).toContain('starcode SessionStart hook');

    const userPromptSubmit = await readFile(
      path.join(dir, '.starcode', 'hooks', 'user-prompt-submit.mjs'),
      'utf-8',
    );
    expect(userPromptSubmit).toContain('starcode UserPromptSubmit hook');
  });

  it('keeps legacy hooks until the Claude adapter migrates settings', async () => {
    const hooksDir = path.join(dir, '.starcode', 'hooks');
    await mkdir(hooksDir, { recursive: true });
    await writeFile(path.join(hooksDir, 'session-start.sh'), 'legacy\n');
    await writeFile(path.join(hooksDir, 'user-prompt-submit.sh'), 'legacy\n');

    await installStarcodeCore(dir);

    await expect(
      readFile(path.join(hooksDir, 'session-start.mjs'), 'utf-8'),
    ).resolves.toContain('#!/usr/bin/env node');
    await expect(
      readFile(path.join(hooksDir, 'user-prompt-submit.mjs'), 'utf-8'),
    ).resolves.toContain('#!/usr/bin/env node');
    await expect(
      readFile(path.join(hooksDir, 'session-start.sh'), 'utf-8'),
    ).resolves.toBe('legacy\n');
    await expect(
      readFile(path.join(hooksDir, 'user-prompt-submit.sh'), 'utf-8'),
    ).resolves.toBe('legacy\n');
  });

  it('does not wipe existing style tokens or hooks log', async () => {
    const aestheticsDir = path.join(dir, '.starcode', 'aesthetics');
    const logsDir = path.join(dir, '.starcode', 'logs');
    await mkdir(aestheticsDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      path.join(aestheticsDir, 'style-tokens.json'),
      '{"matchLevel":"high"}\n',
      'utf-8',
    );
    await writeFile(path.join(logsDir, 'hooks.log'), 'existing log\n', 'utf-8');

    await installStarcodeCore(dir);

    await expect(
      readFile(path.join(aestheticsDir, 'style-tokens.json'), 'utf-8'),
    ).resolves.toBe('{"matchLevel":"high"}\n');
    await expect(
      readFile(path.join(logsDir, 'hooks.log'), 'utf-8'),
    ).resolves.toBe('existing log\n');
  });

  it('does not overwrite existing config.json', async () => {
    const starcodeDir = path.join(dir, '.starcode');
    const existingConfig = {
      ...DEFAULT_CONFIG,
      platforms: ['codex'],
      forceTeamMode: true,
      defaultStyle: 'brutalist',
    };
    await mkdir(starcodeDir, { recursive: true });
    await writeFile(
      path.join(starcodeDir, 'config.json'),
      `${JSON.stringify(existingConfig, null, 2)}\n`,
      'utf-8',
    );

    await installStarcodeCore(dir);

    expect(
      JSON.parse(
        await readFile(path.join(starcodeDir, 'config.json'), 'utf-8'),
      ),
    ).toEqual(existingConfig);
  });
});

async function expectExists(filePath: string): Promise<void> {
  await expect(stat(filePath)).resolves.toBeTruthy();
}
