import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { localBytes, sha256 } from './managed-probe.js';

export const mapPath = '.starcode/local/document-map.json';
export async function documentMapBytes(root: string) {
  return localBytes(root, mapPath, 32 * 1024 * 1024).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}
export async function documentMapFingerprint(root: string) {
  const bytes = await documentMapBytes(root);
  return bytes ? sha256(bytes) : null;
}

export function documentExclusions(input: string[]) {
  if (!Array.isArray(input) || input.length > 128)
    throw new Error('STARCODE_DOCUMENT_EXCLUDE_INVALID');
  return [
    ...new Set(
      input.map((item) => {
        if (
          typeof item !== 'string' ||
          !item.trim() ||
          item.length > 512 ||
          /[:\0!]/.test(item)
        )
          throw new Error('STARCODE_DOCUMENT_EXCLUDE_INVALID');
        const rule = item.replaceAll('\\', '/').replace(/\/$/, '');
        if (rule.split('/').some((x) => !x || x === '.' || x === '..'))
          throw new Error('STARCODE_DOCUMENT_EXCLUDE_INVALID');
        return rule;
      }),
    ),
  ].sort();
}

const previousRoot = ['.man', 'code'].join('');

export async function checkPreviousGovernance(root: string): Promise<void> {
  const directory = path.join(root, previousRoot);
  const stat = await lstat(directory).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  });
  if (!stat) return;
  if (
    stat.isSymbolicLink() ||
    (stat.isDirectory() &&
      (await readdir(directory)).some((name) =>
        ['schema.json', 'state.json', 'workflows', 'shared'].includes(name),
      ))
  ) {
    throw new Error(
      `STARCODE_PREVIOUS_AUTHORITY_PRESENT: source=${directory} target=${path.join(root, '.starcode')}. Back up and migrate the existing ledger before initialization.`,
    );
  }
}

export interface ProjectDocumentMap {
  schemaVersion: 1;
  policy: 'reference_originals_without_rewriting';
  truncated: boolean;
  exclude?: string[];
  continuationHint?: string;
  documents: Array<{
    path: string;
    sha256: string;
    bytes: number;
    role: string;
  }>;
  skipped: Array<{ path: string; reason: string }>;
}

/** Inventory ordinary documentation too; never adds metadata to user files. */
export async function discoverProjectDocuments(
  root: string,
  budget = 20000,
  exclude: string[] = [],
): Promise<ProjectDocumentMap> {
  const rules = documentExclusions(exclude);
  const result: ProjectDocumentMap = {
    schemaVersion: 1,
    policy: 'reference_originals_without_rewriting',
    truncated: false,
    ...(rules.length ? { exclude: rules } : {}),
    documents: [],
    skipped: [],
  };
  let visited = 0;
  const excluded = new Set([
    'node_modules',
    'vendor',
    'dist',
    'build',
    'target',
    'coverage',
    'output',
    'bin',
    'obj',
    'artifacts',
    'publish',
    'pack-staging',
    'package-staging',
    '.git',
    '.starcode',
    '.codex',
    '.agents',
    '.claude',
    '.workbuddy',
    '.cache',
    '.venv',
  ]);
  async function visit(relative: string, depth: number): Promise<void> {
    if (depth > 16) {
      result.skipped.push({ path: relative, reason: 'depth_limit' });
      return;
    }
    for (const entry of (
      await readdir(path.join(root, relative), { withFileTypes: true })
    ).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.posix.join(relative, entry.name);
      if (
        excluded.has(entry.name.toLowerCase()) ||
        rules.some((rule) => path.posix.matchesGlob(file, rule))
      )
        continue;
      if (++visited > budget) {
        result.truncated = true;
        result.continuationHint =
          'Scan each listed directory beginning at the indicated entry, or repeat discovery with a larger budget.';
        result.skipped.push({
          path: path.posix.join(relative, entry.name),
          reason: 'scan_budget_remaining_siblings',
        });
        return;
      }
      if (entry.isSymbolicLink()) {
        result.skipped.push({ path: file, reason: 'link_preserved' });
        continue;
      }
      if (entry.isDirectory()) {
        await visit(file, depth + 1);
        continue;
      }
      if (!/\.(md|mdx|rst|adoc|txt)$/i.test(entry.name) || !entry.isFile())
        continue;
      const info = await lstat(path.join(root, file));
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(path.join(root, file)))
        digest.update(chunk);
      result.documents.push({
        path: file,
        sha256: digest.digest('hex'),
        bytes: info.size,
        role: /architect|design|spec|设计|架构/i.test(file)
          ? 'design'
          : /readme|guide|入门/i.test(file)
            ? 'entry'
            : 'reference',
      });
    }
  }
  await visit('', 0);
  return result;
}
