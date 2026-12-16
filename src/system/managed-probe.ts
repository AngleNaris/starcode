import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  BoundedRunResult,
  ExecutionRequest,
} from '../runtime/execution-protocol.js';
import { executionCommandDigest } from '../runtime/execution-runner.js';

export const sha256 = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex');

export async function localBytes(
  root: string,
  relative: string,
  maxBytes: number,
): Promise<Buffer> {
  if (
    path.isAbsolute(relative) ||
    relative.split(/[\\/]/).some((p) => p === '..' || p.includes(':'))
  )
    throw new Error('STARCODE_PROOF_PATH_INVALID');
  const base = await realpath(root);
  const target = path.resolve(base, relative);
  if (
    !target.startsWith(`${base}${path.sep}`) ||
    (await realpath(target)) !== target
  )
    throw new Error('STARCODE_PROOF_PATH_INVALID');
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes)
    throw new Error('STARCODE_PROOF_FILE_INVALID');
  return readFile(target);
}

export function runIdFor(directory: string, group: 'test-probes' | 'probes') {
  const id = directory.split('/').pop();
  if (
    !id ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ||
    directory !== `.starcode/local/${group}/${id}`
  )
    throw new Error('STARCODE_PROBE_DIRECTORY_INVALID');
  return id;
}

export async function managedResult(
  root: string,
  directory: string,
  expected: {
    runId: string;
    argv: string[];
    env: Record<string, string>;
    timeoutMs: number;
    captureTrx?: true;
  },
) {
  const read = async (name: string) =>
    JSON.parse(
      (await localBytes(root, `${directory}/${name}.json`, 8 * 1024 * 1024))
        .toString('utf8')
        .replace(/^\uFEFF/, ''),
    );
  const request: ExecutionRequest = await read('request');
  const result: BoundedRunResult = await read('result');
  const intent = await read('spawn-intent');
  const identity = result.identity;
  if (
    !identity ||
    !isDeepStrictEqual(intent.identity, identity) ||
    identity.platform !== process.platform ||
    identity.protocolVersion !== 1 ||
    request.protocolVersion !== 1 ||
    request.projectRoot !== root ||
    !isDeepStrictEqual(request.argv, expected.argv) ||
    !isDeepStrictEqual(request.env, expected.env) ||
    request.captureTrx !== expected.captureTrx ||
    request.timeoutMs !== expected.timeoutMs ||
    request.maxOutputBytes !== 1048576 ||
    request.runId !== expected.runId ||
    request.runId !== identity.runId ||
    !/^[0-9A-Z]{26}$/.test(request.executorId) ||
    request.executorId !== identity.executorId ||
    request.commandDigest !==
      executionCommandDigest(root, expected.argv, expected.timeoutMs) ||
    request.commandDigest !== identity.commandDigest ||
    result.status !== 'succeeded' ||
    result.started !== true ||
    result.exitCode !== 0 ||
    result.cleanupConfirmed !== true ||
    result.outputTruncated !== false
  )
    throw new Error('STARCODE_PROBE_EXECUTION_INVALID');
  if (process.platform === 'win32') {
    const job = await read('job-result');
    if (job.cleanupConfirmed !== true || job.exitCode !== 0)
      throw new Error('STARCODE_PROBE_CLEANUP_INVALID');
  }
  return { result, identity };
}
