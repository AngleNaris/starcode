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
import { EXIT_NOT_A_PROJECT_DIR, init } from '../src/commands/init.js';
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
