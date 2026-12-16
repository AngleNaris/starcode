import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

// A fixed LogFileName lets concurrent target frameworks silently overwrite each other.
// Keep the VSTest-generated name and require exactly one output in this private run.
export async function readTrx(directory: string) {
  const reports = (await readdir(directory)).filter((file) =>
    /\.trx$/i.test(file),
  );
  const name = reports[0];
  if (
    reports.length !== 1 ||
    !name?.startsWith('starcode') ||
    (await realpath(directory)) !== directory
  )
    throw new Error('STARCODE_TRX_REQUIRED');
  const target = path.join(directory, name);
  const info = await lstat(target);
  if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024)
    throw new Error('STARCODE_TRX_REQUIRED');
  const bytes = await readFile(target);
  return {
    bytes,
    name,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
