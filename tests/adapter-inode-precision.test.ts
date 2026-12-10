import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { sealModeContent } from '../src/installers/mode-integrity.js';
import {
  V3_MODE_ENTRY_MANAGED_MARKER,
  planV3AdapterUpgradeFiles,
} from '../src/installers/v3-adapter.js';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (file: string, options?: { bigint?: boolean }) => {
      const stats = await actual.lstat(file, options as { bigint: true });
      const normalized = String(file).replaceAll('\\', '/');
      const index = normalized.endsWith('/.agents/skills/star/SKILL.md')
        ? 0
        : normalized.endsWith('/.agents/skills/starteam/SKILL.md')
          ? 1
          : null;
      if (index === null) return stats;
      // These adjacent Windows file IDs collapse to the same Number.
      const id = 9007199254740992n + BigInt(index);
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
        ino: options?.bigint ? id : Number(id),
      });
    },
  };
});

it('keeps distinct physical files when their 64-bit IDs round to the same Number', async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), 'starcode-inode-precision-'),
  );
  try {
    for (const mode of ['star', 'starteam']) {
      const directory = path.join(root, '.agents/skills', mode);
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, 'SKILL.md'),
        sealModeContent(`${V3_MODE_ENTRY_MANAGED_MARKER}\n# old ${mode}`),
      );
    }
    const plans = await planV3AdapterUpgradeFiles(root, ['codex']);
    expect(plans.map((plan) => plan.target)).toEqual(
      expect.arrayContaining(['agents-mode-star', 'agents-mode-starteam']),
    );
  } finally {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});
