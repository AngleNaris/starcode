import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCliProgram } from '../src/cli.js';
import { renderV3Bootstrap } from '../src/installers/v3-adapter.js';
import { HEAD_COACH_AGENT } from '../src/templates/agents/head-coach.js';
import { CORE_CODING_PRINCIPLES } from '../src/templates/skills/principles.js';

it('limits the no-confirmation exception across agent entry points', () => {
  for (const text of [
    renderV3Bootstrap('codex'),
    HEAD_COACH_AGENT.body,
    CORE_CODING_PRINCIPLES,
  ]) {
    expect(text).toContain('starcode temp create');
    expect(text).toContain('starcode temp clean');
    expect(text).toContain('host denial');
  }
});

describe('task-owned temporary artifacts', () => {
  let root: string;
  const target = '.codex/release-016';
  const file = (...names: string[]) => path.join(root, ...names);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'starcode-temp-')));
    git('init', '-q');
    vi.spyOn(process, 'cwd').mockReturnValue(root);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  function run(...args: string[]) {
    const cli = createCliProgram();
    const temp = cli.commands.find((c) => c.name() === 'temp');
    expect(temp).toBeDefined();
    for (const child of temp?.commands ?? [])
      child.exitOverride().configureOutput({ writeErr() {} });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      cli.parse(['temp', ...args], { from: 'user' });
      return JSON.parse(log.mock.calls.at(-1)?.[0]);
    } finally {
      log.mockRestore();
    }
  }
  function clean(id: string, name = target) {
    return run('clean', name, '--id', id);
  }
  it.each([
    target,
    '.codex/tmp',
    '.codex/test-foo',
    '.codex/build-test',
    'review-shots',
    '.codex/review-shots',
  ])('removes only the created tree %s', (name) => {
    const { id } = run('create', name);
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    mkdirSync(file(name, 'assets'));
    for (const artifact of [
      'check.log',
      'bundle.js',
      'build.tar',
      'screen.png',
      'scratch.tmp',
    ])
      writeFileSync(file(name, 'assets', artifact), 'fixture');
    writeFileSync(file('keep.log'), 'keep');
    expect(clean(id, name).removed).toBe(name);
    expect(existsSync(file(name))).toBe(false);
    expect(readFileSync(file('keep.log'), 'utf8')).toBe('keep');
  });
  it('rejects raw paths, traversal, aliases, wildcards, and protected roots', () => {
    for (const name of [
      '.',
      '.codex',
      '.git',
      '.starcode',
      'src',
      'dist',
      'tests',
      'build',
      '.codex/config.toml',
      '.codex/tmp/../tmp',
      '.codex/tmp/*',
      '.codex/tmp:ads',
      '.codex/tmp.',
      '.codex/release-x',
      '../review-shots',
      'C:/review-shots',
      file(target),
      '\\\\host\\review-shots',
    ]) {
      expect(() => run('create', name)).toThrow(/TEMP_PATH/);
      expect(() => clean('a'.repeat(32), name)).toThrow(/TEMP_PATH/);
    }
  });
  it('does not adopt an existing directory or accept another creation id', () => {
    mkdirSync(file(target), { recursive: true });
    expect(() => run('create', target)).toThrow(/EEXIST/);
    const { id } = run('create', 'review-shots');
    expect(() => clean(id)).toThrow();
    expect(() => clean('a'.repeat(32), 'review-shots')).toThrow(/TEMP_OWNER/);
    expect(existsSync(file('review-shots'))).toBe(true);
  });
  it.each([
    '.env',
    '.env.local',
    '.git',
    '.starcode',
    '.codex',
    'credentials.json',
    'private.pem',
    'access-token.log',
    'id_rsa',
    'config.toml',
    'package.json',
    'AGENTS.md',
    'source.ts',
    'unknown.dat',
  ])('preflights the complete tree before refusing %s', (bad) => {
    const { id } = run('create', target);
    writeFileSync(file(target, 'a.log'), 'keep');
    mkdirSync(file(target, 'nested'));
    writeFileSync(file(target, 'nested', bad), 'keep');
    expect(() => clean(id)).toThrow(/TEMP_UNSAFE/);
    expect(readFileSync(file(target, 'a.log'), 'utf8')).toBe('keep');
    expect(existsSync(file(target, 'nested', bad))).toBe(true);
  });
  it('refuses indexed artifacts', () => {
    const { id } = run('create', target);
    writeFileSync(file(target, 'test.log'), 'keep');
    git('add', '-f', '--', `${target}/test.log`);
    expect(() => clean(id)).toThrow(/TEMP_TRACKED/);
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'fixture',
    );
    git('rm', '--cached', '--', `${target}/test.log`);
    expect(() => clean(id)).toThrow(/TEMP_TRACKED/);
    vi.stubEnv('GIT_LITERAL_PATHSPECS', '1');
    expect(() => clean(id)).toThrow(/TEMP_ROOT/);
    expect(existsSync(file(target, 'test.log'))).toBe(true);
  });
  it('refuses a copied receipt and a workspace below the Git root', () => {
    const { id } = run('create', target);
    mkdirSync(file('review-shots'));
    const marker = '.starcode-temp-owner';
    writeFileSync(
      file('review-shots', marker),
      readFileSync(file(target, marker)),
    );
    expect(() => clean(id, 'review-shots')).toThrow(/TEMP_OWNER/);
    vi.mocked(process.cwd).mockReturnValue(file('review-shots'));
    expect(() => run('create', target)).toThrow(/TEMP_ROOT/);
  });
  it('refuses linked ancestors and entries including hard links', () => {
    mkdirSync(file('outside'));
    symlinkSync(file('outside'), file('.codex'), 'junction');
    expect(() => run('create', target)).toThrow(/TEMP_UNSAFE/);
    const { id } = run('create', 'review-shots');
    symlinkSync(file('outside'), file('review-shots', 'assets'), 'junction');
    expect(() => clean(id, 'review-shots')).toThrow(/TEMP_UNSAFE/);
    rmSync(file('review-shots', 'assets'));
    writeFileSync(file('outside', 'keep.log'), 'keep');
    linkSync(file('outside', 'keep.log'), file('review-shots', 'keep.log'));
    expect(() => clean(id, 'review-shots')).toThrow(/TEMP_UNSAFE/);
    expect(readFileSync(file('outside', 'keep.log'), 'utf8')).toBe('keep');
  });
});
