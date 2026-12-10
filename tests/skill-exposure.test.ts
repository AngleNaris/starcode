import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adapterStatus } from '../src/commands/adapter.js';
import { inspectSkillExposure } from '../src/installers/skill-exposure.js';
import { installV3Adapter } from '../src/installers/v3-adapter.js';
import { init } from './helpers/legacy-init.js';

describe('multi-host skill exposure shadowing detection', () => {
  let root: string;
  let fakeHome: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'starcode-exposure-proj-'));
    fakeHome = await mkdtemp(path.join(tmpdir(), 'starcode-exposure-home-'));
  });

  afterEach(async () => {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
    await rm(fakeHome, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('reports clean when distinct host chains install managed skills without overlap', async () => {
    await installV3Adapter(root, 'codex');
    await installV3Adapter(root, 'claude-code');
    await installV3Adapter(root, 'dsh');

    const report = await inspectSkillExposure(root, {
      homeDir: fakeHome,
      env: {},
    });

    expect(report.status).toBe('clean');
    expect(report.collisions).toEqual([]);
  });

  it('detects project-vs-host shadowing and marks diverged copies', async () => {
    await installV3Adapter(root, 'codex');
    const hostSkillDir = path.join(fakeHome, '.agents', 'skills', 'star');
    await mkdir(hostSkillDir, { recursive: true });
    await writeFile(
      path.join(hostSkillDir, 'SKILL.md'),
      '---\nname: star\ndescription: stale global copy\n---\n# old star\n',
      'utf8',
    );

    const report = await inspectSkillExposure(root, {
      platforms: ['codex'],
      homeDir: fakeHome,
      env: {},
    });

    expect(report.status).toBe('shadowed');
    expect(report.collisions).toHaveLength(1);
    expect(report.collisions[0]).toMatchObject({
      skillName: 'star',
      chain: 'agents',
      kind: 'project_shadows_host',
      contentDiverged: true,
      starcodeManaged: true,
    });
    expect(report.collisions[0]?.exposures.map((e) => e.path)).toEqual([
      '.agents/skills/star/SKILL.md',
      '~/.agents/skills/star/SKILL.md',
    ]);
  });

  it('detects duplicate host exposures across shared discovery roots', async () => {
    for (const hostRoot of [
      path.join(fakeHome, '.agents', 'skills', 'custom-lint'),
      path.join(fakeHome, '.codex', 'skills', 'custom-lint'),
    ]) {
      await mkdir(hostRoot, { recursive: true });
      await writeFile(
        path.join(hostRoot, 'SKILL.md'),
        '---\nname: custom-lint\n---\n# same content\n',
        'utf8',
      );
    }

    const report = await inspectSkillExposure(root, {
      homeDir: fakeHome,
      env: {},
    });

    expect(report.status).toBe('shadowed');
    expect(report.collisions).toEqual([
      expect.objectContaining({
        skillName: 'custom-lint',
        chain: 'codex',
        kind: 'duplicate_host_exposure',
        contentDiverged: false,
      }),
    ]);
  });

  it('does not false-flag another host private root when filtering by platform or across isolated hosts', async () => {
    await installV3Adapter(root, 'codex');
    const kimiPrivateStar = path.join(fakeHome, '.kimi-code', 'skills', 'star');
    await mkdir(kimiPrivateStar, { recursive: true });
    await writeFile(
      path.join(kimiPrivateStar, 'SKILL.md'),
      '---\nname: star\n---\n# kimi private copy\n',
      'utf8',
    );

    const codexOnly = await inspectSkillExposure(root, {
      platforms: ['codex'],
      homeDir: fakeHome,
      env: {},
    });
    expect(codexOnly.status).toBe('clean');
    expect(codexOnly.collisions).toEqual([]);
    expect(
      codexOnly.scannedRoots.some(
        (entry) => entry.surface === '~/.kimi-code/skills',
      ),
    ).toBe(false);

    // Kimi-code platform scan DOES detect .agents/skills/star shadowing ~/.kimi-code/skills/star.
    const kimiOnly = await inspectSkillExposure(root, {
      platforms: ['kimi-code'],
      homeDir: fakeHome,
      env: {},
    });
    expect(kimiOnly.status).toBe('shadowed');
    expect(kimiOnly.collisions).toEqual([
      expect.objectContaining({
        skillName: 'star',
        chain: 'kimi-code',
        kind: 'project_shadows_host',
      }),
    ]);

    // Distinct host private roots (~/.codex/skills vs ~/.kimi-code/skills) never collide with each other.
    const codexPrivateOnly = path.join(
      fakeHome,
      '.codex',
      'skills',
      'host-only',
    );
    const kimiPrivateOnly = path.join(
      fakeHome,
      '.kimi-code',
      'skills',
      'host-only',
    );
    await mkdir(codexPrivateOnly, { recursive: true });
    await mkdir(kimiPrivateOnly, { recursive: true });
    await writeFile(
      path.join(codexPrivateOnly, 'SKILL.md'),
      '---\nname: host-only\n---\n# codex private\n',
      'utf8',
    );
    await writeFile(
      path.join(kimiPrivateOnly, 'SKILL.md'),
      '---\nname: host-only\n---\n# kimi private\n',
      'utf8',
    );

    const allHosts = await inspectSkillExposure(root, {
      homeDir: fakeHome,
      env: {},
    });
    expect(
      allHosts.collisions.some((item) => item.skillName === 'host-only'),
    ).toBe(false);
  });

  it('formats STARCODE_SKILL_DIRS under homeDir as env:STARCODE_SKILL_DIRS[n] without leaking home subpaths', async () => {
    const projectCopy = path.join(root, '.agents', 'skills', 'client-skill');
    const secretEnvRoot = path.join(
      fakeHome,
      'private-client-vault',
      'secret-project',
      'skills',
    );
    const envCopy = path.join(secretEnvRoot, 'client-skill');
    await mkdir(projectCopy, { recursive: true });
    await mkdir(envCopy, { recursive: true });
    await writeFile(
      path.join(projectCopy, 'SKILL.md'),
      '---\nname: client-skill\n---\n# project copy\n',
      'utf8',
    );
    await writeFile(
      path.join(envCopy, 'SKILL.md'),
      '---\nname: client-skill\n---\n# env copy\n',
      'utf8',
    );

    const report = await inspectSkillExposure(root, {
      platforms: ['codex'],
      homeDir: fakeHome,
      env: { STARCODE_SKILL_DIRS: secretEnvRoot },
    });

    expect(report.status).toBe('shadowed');
    expect(report.collisions[0]?.exposures.map((entry) => entry.path)).toEqual([
      '.agents/skills/client-skill/SKILL.md',
      'env:STARCODE_SKILL_DIRS[0]/client-skill/SKILL.md',
    ]);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('private-client-vault');
    expect(serialized).not.toContain('secret-project');
    expect(serialized).not.toContain(fakeHome);
  });

  it('detects cross-surface collisions with host-shared roots without leaking absolute home paths', async () => {
    const projectCopy = path.join(
      root,
      '.agents',
      'skills',
      'kasidia-frontend-law',
    );
    const hostCopy = path.join(
      fakeHome,
      '.gemini',
      'config',
      'skills',
      'kasidia-frontend-law',
    );
    await mkdir(projectCopy, { recursive: true });
    await mkdir(hostCopy, { recursive: true });
    await writeFile(
      path.join(projectCopy, 'SKILL.md'),
      '---\nname: kasidia-frontend-law\n---\n# shadow copy\n',
      'utf8',
    );
    await writeFile(
      path.join(hostCopy, 'SKILL.md'),
      '---\nname: kasidia-frontend-law\n---\n# canonical host copy\n',
      'utf8',
    );

    const report = await inspectSkillExposure(root, {
      homeDir: fakeHome,
      env: {},
    });

    expect(report.status).toBe('shadowed');
    expect(report.collisions[0]).toMatchObject({
      skillName: 'kasidia-frontend-law',
      kind: 'project_shadows_host',
      contentDiverged: true,
    });
    expect(JSON.stringify(report)).not.toContain(fakeHome);
  });

  it.skipIf(process.platform === 'win32')(
    'flags symlinked duplicate entries without dereferencing outside files',
    async () => {
      const realSkill = path.join(fakeHome, '.agents', 'skills', 'dup');
      await mkdir(realSkill, { recursive: true });
      await writeFile(
        path.join(realSkill, 'SKILL.md'),
        '---\nname: dup\n---\n# host\n',
        'utf8',
      );
      await mkdir(path.join(root, '.agents', 'skills'), { recursive: true });
      await symlink(realSkill, path.join(root, '.agents', 'skills', 'dup'));

      const report = await inspectSkillExposure(root, {
        homeDir: fakeHome,
        env: {},
      });

      expect(report.status).toBe('shadowed');
      expect(
        report.collisions[0]?.exposures.some((entry) => entry.isSymlink),
      ).toBe(true);
    },
  );

  it('surfaces read-only skillExposure inside adapter status --json without flipping ready', async () => {
    const output: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((v) => {
      output.push(String(v));
    });
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      expect(await init(root, { v3: true, platform: 'codex' })).toBe(0);
      const hostCopy = path.join(fakeHome, '.agents', 'skills', 'starba');
      await mkdir(hostCopy, { recursive: true });
      await writeFile(
        path.join(hostCopy, 'SKILL.md'),
        '---\nname: starba\n---\n# stale host copy\n',
        'utf8',
      );

      output.length = 0;
      expect(
        await adapterStatus(root, {
          platform: 'codex',
          json: true,
          homeDir: fakeHome,
          env: {},
        }),
      ).toBe(0);

      const parsed = JSON.parse(output.at(-1) ?? '{}') as {
        ready: boolean;
        skillExposure: {
          status: string;
          collisions: Array<{
            skillName: string;
            kind: string;
            contentDiverged: boolean;
          }>;
        };
      };
      expect(parsed.ready).toBe(true);
      expect(parsed.skillExposure.status).toBe('shadowed');
      expect(parsed.skillExposure.collisions).toEqual([
        expect.objectContaining({
          skillName: 'starba',
          kind: 'project_shadows_host',
          contentDiverged: true,
        }),
      ]);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});
