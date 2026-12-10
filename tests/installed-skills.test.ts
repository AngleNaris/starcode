import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXIT_OK, designContext } from '../src/commands/design.js';
import { initializeV3Project } from '../src/commands/v3-init.js';
import { detectInstalledOptionalSkills } from '../src/system/installed-skills.js';

describe('optional host-installed skills detection', () => {
  let root: string;
  let fakeHome: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'starcode-optional-skills-'));
    fakeHome = await mkdtemp(path.join(tmpdir(), 'starcode-fake-home-'));
    await mkdir(path.join(root, '.git'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ dependencies: { react: '^19.0.0' } }),
      'utf8',
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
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

  it('degrades gracefully when no external skills are installed in project or host', async () => {
    const result = await detectInstalledOptionalSkills(root, {
      homeDir: fakeHome,
      env: {},
    });

    expect(result.contract).toBe('host-installed-optional-skills-v1');
    expect(result.fallbackPolicy).toBe('graceful_builtin_contract');
    expect(result.installedNames).toEqual([]);
    expect(result.missingNames).toEqual([
      'develop-with-visual-spec',
      'kasidia-frontend-law',
      'kasidia-concept-law',
      'kasidia-animation-law',
    ]);
    for (const skill of result.skills) {
      expect(skill.installed).toBe(false);
      expect(skill.source).toBe('none');
      expect(skill.skillFile).toBeNull();
      expect(skill.fallbackNotice).toContain(skill.name);
    }
  });

  it('detects installed host and project skills without assuming in-repo skill folders', async () => {
    const projectVisualSkill = path.join(
      root,
      '.agents',
      'skills',
      'develop-with-visual-spec',
      'SKILL.md',
    );
    const hostKflSkill = path.join(
      fakeHome,
      '.gemini',
      'config',
      'skills',
      'kasidia-frontend-law',
      'SKILL.md',
    );
    await mkdir(path.dirname(projectVisualSkill), { recursive: true });
    await mkdir(path.dirname(hostKflSkill), { recursive: true });
    await writeFile(projectVisualSkill, '# visual spec', 'utf8');
    await writeFile(hostKflSkill, '# kfl', 'utf8');

    const audit = path.join(path.dirname(hostKflSkill), 'tools/audit.mjs');
    await mkdir(path.dirname(audit), { recursive: true });
    await writeFile(audit, '// probe');
    const result = await detectInstalledOptionalSkills(root, {
      homeDir: fakeHome,
      env: {},
    });
    expect(
      result.skills.find((s) => s.name === 'kasidia-frontend-law')?.probes,
    ).toEqual({ interaction: audit, grid: null });
    expect(result.installedNames).toEqual([
      'develop-with-visual-spec',
      'kasidia-frontend-law',
    ]);
    expect(result.missingNames).toEqual([
      'kasidia-concept-law',
      'kasidia-animation-law',
    ]);

    const visual = result.skills.find(
      (s) => s.name === 'develop-with-visual-spec',
    );
    const kfl = result.skills.find((s) => s.name === 'kasidia-frontend-law');
    expect(visual).toMatchObject({
      installed: true,
      source: 'project',
      skillFile: projectVisualSkill,
      fallbackNotice: null,
    });
    expect(kfl).toMatchObject({
      installed: true,
      source: 'host',
      skillFile: hostKflSkill,
      fallbackNotice: null,
    });
  });

  it('reports optionalSkills cleanly from design context in a checkout with no bundled skills', async () => {
    await initializeV3Project({ projectRoot: root });
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    expect(
      await designContext(root, {
        json: true,
        optionalSkillsOptions: { homeDir: fakeHome, env: {} },
      }),
    ).toBe(EXIT_OK);

    const parsed = JSON.parse(String(logs.mock.calls.at(-1)?.[0]));
    expect(parsed.optionalSkills).toMatchObject({
      fallback: 'builtin_contract',
      installed: [],
    });
    expect(parsed.optionalSkills.missing).toContain('develop-with-visual-spec');
    expect(parsed.optionalSkills.notice).toContain(
      'using built-in Starcode contract',
    );
  });
});
