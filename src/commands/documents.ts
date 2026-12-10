import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { proofFileBytes } from '../context/delivery-proof.js';
import {
  type ProjectDocumentMap,
  discoverProjectDocuments,
} from '../system/document-onboarding.js';

/** Explicit local access to originals; document contents never enter shared authority implicitly. */
export async function projectDocuments(root: string, read?: string) {
  let map: ProjectDocumentMap;
  try {
    map = JSON.parse(
      await readFile(
        path.join(root, '.starcode/local/document-map.json'),
        'utf8',
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    map = await discoverProjectDocuments(root);
  }
  if (!read) return map;
  const original = map.documents.find((d) => d.path === read);
  if (!original) throw new Error('STARCODE_DOCUMENT_NOT_MAPPED');
  // Refresh the inventory before reading, so edits stay usable and are explicit.
  const current = (await discoverProjectDocuments(root)).documents.find(
    (d) => d.path === read,
  );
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
