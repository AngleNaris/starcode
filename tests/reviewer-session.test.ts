import { execFile as execute } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { initializeV3Project } from '../src/commands/v3-init.js';
import { createLocalActor } from '../src/team/actor.js';
const execFile = promisify(execute);
it('exposes reviewer creation in the public CLI while preserving the executor identity', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'starcode-reviewer-cli-'));
  try {
    await initializeV3Project({ projectRoot: root });
    const owner = await createLocalActor(root, { displayName: 'Executor' });
    const ownerFile = path.join(root, '.starcode/local/actor.json');
    const before = await readFile(ownerFile);
    const result = await execFile(
      process.execPath,
      [
        path.resolve('dist/cli.js'),
        'context',
        'session',
        'new',
        '--client',
        'vitest',
        '--reviewer-name',
        'Independent review',
        '--json',
      ],
      { cwd: root, windowsHide: true, timeout: 10000 },
    );
    const issued = JSON.parse(result.stdout);
    expect(issued.reviewer.actorId).toBe(issued.session.actorId);
    expect(issued.reviewer.independenceLevel).toBe('local_session_only');
    expect(issued.reviewer.independenceVerified).toBe(false);
    expect(issued.reviewer.isolationBoundary).toBe(
      'same_host_same_write_permission',
    );
    expect(issued.reviewer.boundaryNotice).toMatch(/not cryptographically/i);
    expect(issued.session.actorId).not.toBe(owner.actorId);
    expect(await readFile(ownerFile)).toEqual(before);
    expect(
      JSON.parse(
        await readFile(
          path.join(
            root,
            `.starcode/local/reviewers/${issued.reviewer.actorId}.json`,
          ),
          'utf8',
        ),
      ),
    ).toMatchObject({
      displayName: 'Independent review',
      delegatedByActorId: owner.actorId,
      independenceLevel: 'local_session_only',
      independenceVerified: false,
      isolationBoundary: 'same_host_same_write_permission',
    });
    const ordinary = JSON.parse(
      (
        await execFile(
          process.execPath,
          [
            path.resolve('dist/cli.js'),
            'context',
            'session',
            'new',
            '--client',
            'vitest',
            '--json',
          ],
          { cwd: root, windowsHide: true, timeout: 10000 },
        )
      ).stdout,
    );
    expect(ordinary.session.actorId).toBe(owner.actorId);
  } finally {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});
