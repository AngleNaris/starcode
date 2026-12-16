import { createHash, randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { proofFileBytes } from '../context/delivery-proof.js';
import { createUlid } from '../context/ids.js';
import { replaceFileAtomically } from '../runtime/atomic-file.js';
import { resolveLocalEntityHomeStore } from '../runtime/entity-home-store.js';
import { acquireLocalLock } from '../runtime/local-lock.js';
import { readProjectRuntimeContext } from '../runtime/project-runtime.js';
import {
  type ProjectDocumentMap,
  discoverProjectDocuments,
  documentExclusions,
  documentMapBytes,
  mapPath,
} from '../system/document-onboarding.js';

function parseMap(bytes: Buffer) {
  let map: ProjectDocumentMap;
  try {
    map = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('STARCODE_DOCUMENT_MAP_INVALID');
  }
  if (
    map?.schemaVersion !== 1 ||
    map.policy !== 'reference_originals_without_rewriting' ||
    typeof map.truncated !== 'boolean' ||
    !Array.isArray(map.skipped) ||
    map.skipped.some(
      (d) => typeof d?.path !== 'string' || typeof d.reason !== 'string',
    ) ||
    !Array.isArray(map.documents) ||
    map.documents.some(
      (d) =>
        typeof d?.path !== 'string' ||
        !d.path ||
        d.path
          .split(/[\\/]/)
          .some(
            (part) =>
              !part || part === '..' || part === '.' || part.includes(':'),
          ) ||
        !Number.isSafeInteger(d.bytes) ||
        d.bytes < 0 ||
        typeof d.role !== 'string' ||
        typeof d.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(d.sha256),
    ) ||
    new Set(map.documents.map((d) => d.path)).size !== map.documents.length
  )
    throw new Error('STARCODE_DOCUMENT_MAP_INVALID');
  if (map.exclude !== undefined) documentExclusions(map.exclude);
  return map;
}

export async function refreshDocuments(
  root: string,
  options: {
    apply?: boolean;
    exclude?: string[];
    clearExcludes?: boolean;
    dryRun?: boolean;
    read?: string;
  },
) {
  if (
    options.read !== undefined ||
    (options.apply && options.dryRun) ||
    (options.exclude && options.clearExcludes)
  )
    throw new Error('STARCODE_DOCUMENT_OPTIONS_INVALID');
  const runtime = await readProjectRuntimeContext(root);
  const lock = options.apply
    ? await acquireLocalLock(
        resolveLocalEntityHomeStore(runtime.entityHomeStoreContext),
        { operationId: createUlid(), entityLockKey: 'projection:document-map' },
      )
    : undefined;
  try {
    const bytes = await documentMapBytes(root);
    if (!bytes) throw new Error('STARCODE_DOCUMENT_MAP_REQUIRED');
    const previous = parseMap(bytes);
    const exclude = documentExclusions(
      options.clearExcludes ? [] : (options.exclude ?? previous.exclude ?? []),
    );
    const next = await discoverProjectDocuments(root, undefined, exclude);
    const before = new Map(previous.documents.map((d) => [d.path, d]));
    const after = new Map(next.documents.map((d) => [d.path, d]));
    const added = [...after.keys()].filter((file) => !before.has(file));
    const removed = [...before.keys()].filter((file) => !after.has(file));
    const changed = [...after.keys()].filter(
      (file) =>
        before.has(file) &&
        !isDeepStrictEqual(before.get(file), after.get(file)),
    );
    const applied = !!options.apply && !isDeepStrictEqual(previous, next);
    if (applied) {
      const content = JSON.stringify(next, null, 2);
      if (
        next.truncated ||
        next.skipped.some((d) => d.reason === 'depth_limit') ||
        Buffer.byteLength(content) > 32 * 1024 * 1024
      )
        throw new Error('STARCODE_DOCUMENT_SCAN_INCOMPLETE');
      const target = path.join(root, mapPath);
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, content, { flag: 'wx', mode: 0o600 });
        if (!(await documentMapBytes(root))?.equals(bytes))
          throw new Error('STARCODE_DOCUMENT_MAP_CHANGED');
        await replaceFileAtomically(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
    }
    return {
      applied,
      exclude,
      previousExclude: previous.exclude ?? [],
      added,
      changed,
      removed,
      truncated: next.truncated,
      skipped: next.skipped,
    };
  } finally {
    await lock?.release();
  }
}

/** Explicit local access to originals; document contents never enter shared authority implicitly. */
export async function projectDocuments(root: string, read?: string) {
  const bytesOnDisk = await documentMapBytes(root);
  const map = bytesOnDisk
    ? parseMap(bytesOnDisk)
    : await discoverProjectDocuments(root);
  if (!read) return map;
  const original = map.documents.find((d) => d.path === read);
  if (!original) throw new Error('STARCODE_DOCUMENT_NOT_MAPPED');
  // Refresh the inventory before reading, so edits stay usable and are explicit.
  const current = (
    await discoverProjectDocuments(root, undefined, map.exclude)
  ).documents.find((d) => d.path === read);
  if (!current) throw new Error('STARCODE_DOCUMENT_UNAVAILABLE');
  const bytes = await proofFileBytes(
    root,
    { path: read, sha256: current.sha256 },
    2 * 1024 * 1024,
  );
  return {
    path: read,
    changed:
      original.sha256 !== createHash('sha256').update(bytes).digest('hex'),
    content: bytes.toString('utf8'),
  };
}
