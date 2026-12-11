import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const runner = path.resolve('skills/starcode/scripts/run.mjs');
let root: string;
const goal = '预览原文档，不安装';
const projectRoot = '项目 with spaces';

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'starcode-preview-'));
  await mkdir(path.join(root, projectRoot));
  await mkdir(path.join(root, 'dist'));
  await writeFile(
    path.join(root, 'dist/cli.js'),
    `console.log(JSON.stringify(process.argv.includes('--self-test')
      ? { status: 'passed', assertions: 6 }
      : { dryRun: true, authority: 'v3', entryInstallation: {status:'preview'},
          governance: { status: process.env.TEST_GOVERNANCE || 'not_modified' },
          documentAccess: { policy:'reference_originals_without_rewriting',
            documents:[{path:'notes/design.md'}] } }));`,
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function run(args: string[], code = 0, governance = 'not_modified') {
  const child = spawnSync(
    process.execPath,
    [runner, args[0], 'run', ...args.slice(1)],
    {
      cwd: root,
      env: {
        ...process.env,
        STARCODE_SKILL_DEV_ROOT: root,
        TEST_GOVERNANCE: governance,
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    },
  );
  expect(child.status, child.stderr || child.stdout).toBe(code);
  return JSON.parse(child.stdout);
}

async function start(input: Record<string, unknown>, code = 0) {
  await writeFile(
    path.join(root, 'input.json'),
    JSON.stringify({ goal, ...input }),
  );
  return run(['start', 'input.json'], code);
}

it.each([
  {},
  { projectRoot: '' },
  { projectRoot: 'missing' },
  { projectRoot, expectedDocument: ' ' },
  { projectRoot, expectedDocument: '../outside.md' },
  { projectRoot, expectedDocument: 'C:\\notes\\design.md' },
])('rejects invalid preview input before creating a run: %j', async (input) => {
  expect((await start(input, 1)).state).toBe('error');
  await expect(
    readFile(path.join(root, 'run/state.json')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

it('blocks a missing expected document', async () => {
  await start({ projectRoot, expectedDocument: 'notes/absent.md' });
  run(['step', 'inspect']);
  expect(run(['step', 'validate'], 1).message).toContain('DOCUMENT');
});

it('rejects a successful-looking preview claiming governance was installed', async () => {
  await start({ projectRoot });
  expect(run(['step', 'inspect'], 1, 'ready').message).toContain('V3');
});

it('accepts Windows relative document paths against a POSIX inventory', async () => {
  await start({ projectRoot, expectedDocument: 'notes\\design.md' });
  run(['step', 'inspect']);
  expect(run(['step', 'validate']).state).toBe('step_complete');
});

it('requires fresh validation after identical upstream repairs and a reviewed receipt', async () => {
  await start({ projectRoot, expectedDocument: 'notes/design.md' });
  run(['step', 'inspect']);
  run(['step', 'validate']);
  const reply = async (decision: string, code = 0) => {
    const req = run(['finish']);
    expect(req.state).toBe('review_required');
    await writeFile(
      path.join(root, 'reply.json'),
      JSON.stringify({
        requestId: req.requestId,
        decision,
        repairStep: 'inspect',
        reason: '复核原文档',
        answers: {
          intent: {
            observation: 'notes/design.md 已映射，仅预览',
            evidence: ['preview', 'report'],
          },
        },
      }),
    );
    return run(['reply', 'reply.json'], code);
  };
  expect((await reply('revise')).state).toBe('needs_revision');
  run(['step', 'inspect']);
  expect(run(['status']).stages.validate.current).toBe(false);
  expect((await reply('pass', 1)).state).toBe('error');
  run(['step', 'validate']);
  expect((await reply('pass')).state).toBe('complete');
  await writeFile(path.join(root, 'run/report.json'), '{}');
  expect(run(['status']).state).toBe('working');
});

it.each([
  ['--unknown'],
  ['--out', '--replace'],
  ['--node', ''],
  ['--replace', '--replace'],
])('rejects invalid package options before staging: %s', (...args) => {
  const child = spawnSync(
    process.execPath,
    [path.resolve('scripts/pack-skill.mjs'), ...args, '--node', 'missing-node'],
    {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    },
  );
  expect(child.status).toBe(1);
  expect(child.stderr).toContain('Invalid pack:skill');
});
