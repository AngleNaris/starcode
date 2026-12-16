import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  projectDocuments,
  refreshDocuments,
} from '../src/commands/documents.js';
import { EXIT_NOT_A_PROJECT_DIR, init } from '../src/commands/init.js';
import {
  loadContextIndexSnapshot,
  queryContextIndex,
} from '../src/context/context-index.js';
import { V3ContextStore } from '../src/context/store.js';
import {
  planV3AdapterUpgradeFiles,
  renderV3ModeEntry,
} from '../src/installers/v3-adapter.js';
import { discoverProjectDocuments } from '../src/system/document-onboarding.js';
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const r of roots.splice(0))
    await rm(r, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'starcode-doc-access-'));
  roots.push(root);
  await mkdir(path.join(root, 'knowledge'));
  await writeFile(
    path.join(root, 'knowledge/architecture.md'),
    '# Original\n用户原文\n',
  );
  await writeFile(path.join(root, 'README.md'), '# Project\n');
  return root;
}
it('discovers original documentation outside docs and preserves bytes on default API V3 init', async () => {
  const root = await fixture();
  const before = await readFile(path.join(root, 'knowledge/architecture.md'));
  expect(
    (await discoverProjectDocuments(root)).documents.map((d) => d.path),
  ).toEqual(
    ['README.md', 'knowledge/architecture.md'].sort((a, b) =>
      a.localeCompare(b),
    ),
  );
  expect(await init(root)).toBe(0);
  expect(
    JSON.parse(await readFile(path.join(root, '.starcode/schema.json'), 'utf8'))
      .activationState,
  ).toBe('v3_active');
  expect(await readFile(path.join(root, 'knowledge/architecture.md'))).toEqual(
    before,
  );
  expect(
    JSON.parse(
      await readFile(
        path.join(root, '.starcode/local/document-map.json'),
        'utf8',
      ),
    ).documents.some(
      (d: { path: string }) => d.path === 'knowledge/architecture.md',
    ),
  ).toBe(true);
  expect(await readdir(path.join(root, '.starcode'))).not.toContain(
    'state.json',
  );
});
it('previews, excludes, publishes and invalidates cached document snapshots', async () => {
  const root = await fixture();
  expect(await init(root)).toBe(0);
  const file = path.join(root, '.starcode/local/document-map.json');
  const before = await readFile(file, 'utf8');
  const load = () =>
    loadContextIndexSnapshot(
      new V3ContextStore(root),
      null,
      'implement',
      'checkout',
    );
  const request = { action: 'index', purpose: 'implement' } as const;
  await rm(path.join(root, 'README.md'));
  await writeFile(path.join(root, 'knowledge/architecture.md'), 'changed');
  await writeFile(path.join(root, 'new.md'), 'new');
  for (const dir of ['bin', 'obj', 'publish', 'pack-staging', 'custom-tmp']) {
    await mkdir(path.join(root, dir));
    await writeFile(path.join(root, dir, 'copy.md'), 'duplicate');
  }
  const first = queryContextIndex(await load(), request);
  const exclude = ['custom-*'];
  expect(await refreshDocuments(root, { exclude })).toMatchObject({
    applied: false,
    added: ['new.md'],
    removed: ['README.md'],
    changed: ['knowledge/architecture.md'],
  });
  expect(await readFile(file, 'utf8')).toBe(before);
  expect((await refreshDocuments(root, { exclude, apply: true })).applied).toBe(
    true,
  );
  expect(
    queryContextIndex(await load(), { ...request, snapshot: first.snapshot })
      .status,
  ).toBe('stale');
  expect(await refreshDocuments(root, {})).toMatchObject({
    added: [],
    changed: [],
    removed: [],
    exclude,
  });
  expect(await refreshDocuments(root, { clearExcludes: true })).toMatchObject({
    added: ['custom-tmp/copy.md'],
  });
  await expect(projectDocuments(root, 'custom-tmp/copy.md')).rejects.toThrow(
    /NOT_MAPPED/,
  );
  expect(await projectDocuments(root, 'new.md')).toMatchObject({
    changed: false,
    content: 'new',
  });
  expect(
    (await readdir(path.dirname(file))).filter((x) => x.endsWith('.tmp')),
  ).toEqual([]);
});
it('preserves the prior map on unsafe exclusions and invalid inventories', async () => {
  const root = await fixture();
  expect(await init(root)).toBe(0);
  const file = path.join(root, '.starcode/local/document-map.json');
  const before = await readFile(file, 'utf8');
  await expect(
    refreshDocuments(root, { exclude: ['../outside'], apply: true }),
  ).rejects.toThrow(/EXCLUDE_INVALID/);
  await expect(
    refreshDocuments(root, { apply: true, dryRun: true }),
  ).rejects.toThrow(/OPTIONS_INVALID/);
  await mkdir(path.join(root, 'deep/'.repeat(17)), { recursive: true });
  await expect(refreshDocuments(root, { apply: true })).rejects.toThrow(
    /SCAN_INCOMPLETE/,
  );
  expect(await readFile(file, 'utf8')).toBe(before);
  await writeFile(file, '{');
  await expect(refreshDocuments(root, { apply: true })).rejects.toThrow(
    /MAP_INVALID/,
  );
  expect(await readFile(file, 'utf8')).toBe('{');
  await writeFile(file, '{}');
  await expect(refreshDocuments(root, { apply: true })).rejects.toThrow(
    /MAP_INVALID/,
  );
  expect(await readFile(file, 'utf8')).toBe('{}');
});
it('previews all three layers without creating any project file', async () => {
  const root = await fixture();
  const before = await readdir(root);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await init(root, { dryRun: true, json: true })).toBe(0);
  const preview = JSON.parse(log.mock.calls[0]?.[0]);
  expect(preview).toMatchObject({
    dryRun: true,
    authority: 'v3',
    entryInstallation: { status: 'preview' },
    governance: { status: 'not_modified' },
  });
  expect(await readdir(root)).toEqual(before);
});
it('maps hidden documentation folders and large originals without rewriting them', async () => {
  const root = await fixture();
  await mkdir(path.join(root, '.project-docs'));
  const file = path.join(root, '.project-docs/large.md');
  await writeFile(file, `# Original\n${'x'.repeat(2 * 1024 * 1024)}`);
  const map = await discoverProjectDocuments(root);
  expect(map.documents).toContainEqual(
    expect.objectContaining({
      path: '.project-docs/large.md',
      bytes: 2 * 1024 * 1024 + 11,
    }),
  );
});
it('refuses to replace a managed mode whose body was edited, even with its marker retained', async () => {
  const root = await fixture();
  const file = path.join(root, '.agents/skills/star/SKILL.md');
  await mkdir(path.dirname(file), { recursive: true });
  const edited = `${renderV3ModeEntry('star', 'codex')}\nUser additions must survive.\n`;
  await writeFile(file, edited);
  await expect(planV3AdapterUpgradeFiles(root, ['codex'])).rejects.toThrow(
    /USER_MODIFIED/,
  );
  expect(await readFile(file, 'utf8')).toBe(edited);
});

it('returns the unvisited range on a bounded scan', async () => {
  const root = await fixture();
  const map = await discoverProjectDocuments(root, 2);
  expect(map.truncated).toBe(true);
  expect(map.skipped).toContainEqual(
    expect.objectContaining({ reason: 'scan_budget_remaining_siblings' }),
  );
  expect(map.continuationHint).toBeTruthy();
});
it('blocks an active historical ledger before preview and installation', async () => {
  const root = await fixture();
  const old = path.join(root, ['.man', 'code'].join(''));
  await mkdir(old);
  await writeFile(path.join(old, 'schema.json'), '{}');
  for (const dryRun of [true, false])
    expect(await init(root, { dryRun })).not.toBe(0);
  expect(await readdir(root)).not.toContain('.starcode');
});

it('returns the invalid-project exit code when a parent is a file', async () => {
  const root = await fixture();
  const target = path.join(root, 'README.md', 'not-a-project');
  for (const legacy of [false, true])
    expect(await init(target, { legacy })).toBe(EXIT_NOT_A_PROJECT_DIR);
  expect(await readdir(root)).not.toContain('.starcode');
});
