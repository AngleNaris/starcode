import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXIT_INSTALL_FAILED,
  EXIT_OK,
  install,
} from '../src/commands/install.js';
import { init } from './helpers/legacy-init.js';

describe('Cursor adapter', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'starcode-cursor-'));
    await mkdir(path.join(dir, '.git'), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('installs Cursor rules and records cursor in config platforms', async () => {
    await silentInit(dir);

    const code = await install(dir, 'cursor');

    expect(code).toBe(EXIT_OK);
    const rules = await readdir(path.join(dir, '.cursor', 'rules'));
    expect(rules.sort()).toEqual([
      'starcode-context.mdc',
      'starcode-practice.mdc',
      'starcode-solo.mdc',
      'starcode-star.mdc',
      'starcode-starba.mdc',
      'starcode-starps.mdc',
      'starcode-starteam.mdc',
    ]);

    const config = JSON.parse(
      await readFile(path.join(dir, '.starcode', 'config.json'), 'utf-8'),
    );
    expect(config.platforms).toContain('claude-code');
    expect(config.platforms).toContain('cursor');
  });

  it('writes mdc frontmatter for rules', async () => {
    await silentInit(dir);

    await install(dir, 'cursor');

    const solo = await readRule('starcode-solo.mdc');
    expect(solo).toContain('Managed by starcode:cursor-rule');
    expect(solo).toMatch(/^---\ndescription: "starcode solo mode/m);
    expect(solo).toContain('alwaysApply: true');
    expect(solo).toContain('globs: "**/*"');
    expect(solo).toContain('# starcode solo');
    expect(solo).toContain('read `.starcode/aesthetics/style-tokens.json`');
    expect(solo).toContain('present 2-3 distinct product-appropriate');
    expect(solo).toContain('then wait for the user to choose');
    expect(solo).toContain('do not count as a selected visual direction');
    expect(solo).toContain('Continue directly for scoped UI fixes');
    expect(solo).toContain('Never use emoji as interface icons');
    expect(solo).toContain('Emoji remain allowed inside user-authored content');
    expect(solo).toContain('never fall back to emoji');
    expect(solo).toContain('Every code change requires a formal workflow');
    expect(solo).not.toContain('Do not start another reviewer');
    expect(solo).toContain('semantic owner or source of truth is unclear');
    expect(solo).toContain('NEEDS_REALIGNMENT');
    expect(solo).toContain('STARCODE_REFRAME_REQUIRED');
    expect(solo).toContain('do not call generic workflow update');

    const star = await readRule('starcode-star.mdc');
    expect(star).toContain('alwaysApply: false');
    expect(star).toContain('Mode Persistence');
    expect(star).toContain('/starsolo');
    expect(star).toContain('targeted review');
    expect(star).toContain('one remediation round');
    expect(star).toContain('Never use emoji as interface icons');
    expect(star).toContain('Emoji remain allowed inside user-authored content');
    expect(star).toContain('do not count as a selected visual direction');
  });

  it('preserves user rules on repeat install', async () => {
    await silentInit(dir);
    const rulesDir = path.join(dir, '.cursor', 'rules');
    await mkdir(rulesDir, { recursive: true });
    await writeFile(path.join(rulesDir, 'custom.mdc'), '# custom\n', 'utf-8');

    await install(dir, 'cursor');
    await install(dir, 'cursor', { force: true });

    expect(await readFile(path.join(rulesDir, 'custom.mdc'), 'utf-8')).toBe(
      '# custom\n',
    );
  });

  it('refuses to overwrite a user-authored same-name Cursor rule', async () => {
    await silentInit(dir);
    const rulesDir = path.join(dir, '.cursor', 'rules');
    await mkdir(rulesDir, { recursive: true });
    const customPath = path.join(rulesDir, 'starcode-solo.mdc');
    await writeFile(customPath, '# custom solo rule\n', 'utf-8');

    const code = await install(dir, 'cursor');

    expect(code).toBe(EXIT_INSTALL_FAILED);
    await expect(readFile(customPath, 'utf-8')).resolves.toBe(
      '# custom solo rule\n',
    );
  });

  it('minimal force install removes only known advanced starcode rules', async () => {
    await silentInit(dir);
    const rulesDir = path.join(dir, '.cursor', 'rules');
    await install(dir, 'cursor');
    await writeFile(path.join(rulesDir, 'custom.mdc'), '# custom\n', 'utf-8');

    await install(dir, 'cursor', { force: true, minimal: true });

    const rules = await readdir(rulesDir);
    expect(rules).toContain('starcode-context.mdc');
    expect(rules).toContain('starcode-practice.mdc');
    expect(rules).toContain('starcode-solo.mdc');
    expect(rules).toContain('custom.mdc');
    expect(rules).not.toContain('starcode-starba.mdc');
    expect(rules).not.toContain('starcode-star.mdc');
    expect(rules).not.toContain('starcode-starteam.mdc');
    expect(rules).not.toContain('starcode-starps.mdc');
  });

  it('minimal install preserves a user-authored same-name advanced rule', async () => {
    await silentInit(dir);
    const rulesDir = path.join(dir, '.cursor', 'rules');
    await install(dir, 'cursor');
    const customPath = path.join(rulesDir, 'starcode-star.mdc');
    await writeFile(customPath, '# custom star rule\n', 'utf-8');

    const code = await install(dir, 'cursor', { minimal: true });

    expect(code).toBe(EXIT_OK);
    await expect(readFile(customPath, 'utf-8')).resolves.toBe(
      '# custom star rule\n',
    );
  });

  it('does not create legacy .cursorrules', async () => {
    await silentInit(dir);

    await install(dir, 'cursor');

    await expect(
      readFile(path.join(dir, '.cursorrules'), 'utf-8'),
    ).rejects.toThrow();
  });

  it('creates .cursor/commands/ with 5 mode command files', async () => {
    await silentInit(dir);
    await install(dir, 'cursor');

    for (const mode of ['starba', 'star', 'starteam', 'starps', 'starsolo']) {
      const cmd = await readFile(
        path.join(dir, '.cursor', 'commands', `${mode}.md`),
        'utf-8',
      );
      expect(cmd).toContain('Mode Persistence');
      expect(cmd).toContain('YAGNI ladder');
    }
  });

  it('preserves a user-authored legacy man8 command during upgrade', async () => {
    await silentInit(dir);
    const commandsDir = path.join(dir, '.cursor', 'commands');
    await mkdir(commandsDir, { recursive: true });
    const legacyPath = path.join(commandsDir, 'man8.md');
    await writeFile(legacyPath, '# user-authored man8 command\n', 'utf-8');

    await install(dir, 'cursor');

    await expect(readFile(legacyPath, 'utf-8')).resolves.toBe(
      '# user-authored man8 command\n',
    );
  });

  it('preserves a user-authored legacy man8 rule during upgrade', async () => {
    await silentInit(dir);
    const rulesDir = path.join(dir, '.cursor', 'rules');
    await mkdir(rulesDir, { recursive: true });
    const legacyPath = path.join(rulesDir, 'starcode-man8.mdc');
    await writeFile(legacyPath, '# user-authored man8 rule\n', 'utf-8');

    await install(dir, 'cursor');

    await expect(readFile(legacyPath, 'utf-8')).resolves.toBe(
      '# user-authored man8 rule\n',
    );
  });

  it('replaces managed legacy mamba entries with starba during upgrade', async () => {
    await silentInit(dir);
    const rulesDir = path.join(dir, '.cursor', 'rules');
    const commandsDir = path.join(dir, '.cursor', 'commands');
    const legacyRule = path.join(rulesDir, 'starcode-mamba.mdc');
    const legacyCommand = path.join(commandsDir, 'mamba.md');
    await mkdir(rulesDir, { recursive: true });
    await mkdir(commandsDir, { recursive: true });
    await writeFile(
      legacyRule,
      '<!-- Managed by starcode:cursor-rule. Do not edit this marker. -->\n# starcode mamba — Diagnosis\n',
      'utf-8',
    );
    await writeFile(
      legacyCommand,
      '<!-- Managed by starcode:mode-file. Do not edit this file manually. -->\n# starcode mamba — Diagnosis\n',
      'utf-8',
    );

    await install(dir, 'cursor', { force: true });

    await expect(readFile(legacyRule, 'utf-8')).rejects.toThrow();
    await expect(readFile(legacyCommand, 'utf-8')).rejects.toThrow();
    await expect(
      readFile(path.join(rulesDir, 'starcode-starba.mdc'), 'utf-8'),
    ).resolves.toContain('# starcode starba');
    await expect(
      readFile(path.join(commandsDir, 'starba.md'), 'utf-8'),
    ).resolves.toContain('# starcode starba');
  });

  it('preserves user-authored legacy mamba entries during upgrade', async () => {
    await silentInit(dir);
    const legacyRule = path.join(dir, '.cursor', 'rules', 'starcode-mamba.mdc');
    const legacyCommand = path.join(dir, '.cursor', 'commands', 'mamba.md');
    await mkdir(path.dirname(legacyRule), { recursive: true });
    await mkdir(path.dirname(legacyCommand), { recursive: true });
    await writeFile(legacyRule, '# user-authored mamba rule\n', 'utf-8');
    await writeFile(legacyCommand, '# user-authored mamba command\n', 'utf-8');

    await install(dir, 'cursor', { force: true });

    await expect(readFile(legacyRule, 'utf-8')).resolves.toBe(
      '# user-authored mamba rule\n',
    );
    await expect(readFile(legacyCommand, 'utf-8')).resolves.toBe(
      '# user-authored mamba command\n',
    );
  });

  it('keeps the managed legacy mamba rule when starba cannot be written', async () => {
    await silentInit(dir);
    const rulesDir = path.join(dir, '.cursor', 'rules');
    const legacyPath = path.join(rulesDir, 'starcode-mamba.mdc');
    await mkdir(rulesDir, { recursive: true });
    await writeFile(
      legacyPath,
      '<!-- Managed by starcode:cursor-rule. Do not edit this marker. -->\n# starcode mamba — Diagnosis\n',
      'utf-8',
    );
    await mkdir(path.join(rulesDir, 'starcode-starba.mdc'));

    const code = await install(dir, 'cursor', { force: true });

    expect(code).toBe(EXIT_INSTALL_FAILED);
    await expect(readFile(legacyPath, 'utf-8')).resolves.toContain(
      '# starcode mamba',
    );
  });

  it('minimal force install removes mode command files', async () => {
    await silentInit(dir);
    await install(dir, 'cursor');
    // Verify commands exist before minimal
    await readFile(path.join(dir, '.cursor', 'commands', 'starba.md'), 'utf-8');

    await install(dir, 'cursor', { force: true, minimal: true });

    await expect(
      readFile(path.join(dir, '.cursor', 'commands', 'starba.md'), 'utf-8'),
    ).rejects.toThrow();
    await expect(
      readFile(path.join(dir, '.cursor', 'commands', 'starsolo.md'), 'utf-8'),
    ).rejects.toThrow();
  });

  it('command files use / prefix not $ prefix', async () => {
    await silentInit(dir);
    await install(dir, 'cursor');

    const starba = await readFile(
      path.join(dir, '.cursor', 'commands', 'starba.md'),
      'utf-8',
    );
    expect(starba).toContain('/starba');
    expect(starba).not.toContain('$starba');
  });

  it('starsolo command maps state to solo not starsolo', async () => {
    await silentInit(dir);
    await install(dir, 'cursor');

    const starsolo = await readFile(
      path.join(dir, '.cursor', 'commands', 'starsolo.md'),
      'utf-8',
    );
    expect(starsolo).toContain('"solo"');
    expect(starsolo).not.toContain('"starsolo"');
  });

  async function readRule(name: string): Promise<string> {
    return readFile(path.join(dir, '.cursor', 'rules', name), 'utf-8');
  }
});

async function silentInit(dir: string): Promise<void> {
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    const code = await init(dir);
    if (code !== 0) {
      throw new Error(`silentInit failed: init exited with ${code}`);
    }
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}
