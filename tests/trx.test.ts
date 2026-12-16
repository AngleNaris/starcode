import { link, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { readTrx } from '../src/runtime/trx.js';

it('captures one logger output and refuses missing, linked and ambiguous reports', async () => {
  const base = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(base, 'starcode-trx-'));
  try {
    await expect(readTrx(root)).rejects.toThrow('STARCODE_TRX_REQUIRED');
    const name = 'starcode_net10.0_1.trx';
    const file = path.join(root, name);
    await writeFile(file, 'sample');
    expect(await readTrx(root)).toMatchObject({
      name,
      bytes: Buffer.from('sample'),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const second = path.join(root, 'starcode_net9.0_1.trx');
    await writeFile(second, 'other');
    await expect(readTrx(root)).rejects.toThrow('STARCODE_TRX_REQUIRED');
    await rm(second);
    await link(file, path.join(root, 'alias'));
    await expect(readTrx(root)).rejects.toThrow('STARCODE_TRX_REQUIRED');
  } finally {
    if (
      path.dirname(root) === base &&
      path.basename(root).startsWith('starcode-trx-')
    )
      await rm(root, { recursive: true, force: true });
  }
});
