import { expect, it } from 'vitest';
import { runKflProbe } from '../src/commands/kfl-probe.js';
import { parseWpfManifest } from '../src/system/wpf.js';

const start = {
  component: 'editor',
  state: 'loaded',
  kind: 'initial',
  actions: [],
  focus: 'save',
  primary: 'save',
  name: 'Save draft',
  surface: 'dialog',
  dpi: 144,
};
const saved = {
  ...start,
  state: 'saved',
  kind: 'interaction',
  actions: [{ type: 'invoke', id: 'save' }],
  name: 'Saved',
};
const manifest = {
  head: 'a'.repeat(40),
  changeDigest: `sha256:${'b'.repeat(64)}`,
  executable: 'bin/App.exe',
  states: [start, saved],
};
it('requires an ordered UIA scenario with concrete focus, hierarchy, action and DPI assertions', () => {
  expect(parseWpfManifest(manifest)).toEqual(manifest);
});
it.each([
  { executable: '../App.exe' },
  { executable: 'app.ps1' },
  { args: ['unmanaged'] },
  { states: [] },
  { states: [saved] },
  { states: [start, start] },
  { states: [start, { ...saved, actions: [] }] },
  { states: [{ ...start, focus: '' }] },
  { states: [{ ...start, dpi: 0 }] },
  { states: [start, { ...saved, actions: [{ type: 'script', id: 'a' }] }] },
])('rejects uncontrolled or incomplete native inputs %#', (partial) => {
  expect(() => parseWpfManifest({ ...manifest, ...partial })).toThrow(
    'STARCODE_WPF_MANIFEST_INVALID',
  );
});
it.each([
  { allowProjectSkill: true },
  { html: 'x' },
  { url: 'https://example.org' },
  { geometry: 'square' as const },
  { optionalSkillsOptions: {} },
])('prevents mixing web and native trust boundaries %#', async (extra) => {
  await expect(
    runKflProbe(process.cwd(), {
      adapter: 'wpf',
      manifest: 'app.json',
      ...extra,
    }),
  ).rejects.toThrow('STARCODE_KFL_INPUT_INVALID');
});
