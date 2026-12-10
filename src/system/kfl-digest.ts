import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export type KflDigestMode = 'interaction' | 'grid';

export interface KflDigestedFile {
  path: string;
  sha256: string;
}

export interface KflToolDigestResult {
  digest: string;
  files: KflDigestedFile[];
}

const FIXED_TOOL_FILES = [
  'tools/audit.mjs',
  'tools/grid/audit.mjs',
  'tools/surface/audit.mjs',
  'tools/package.json',
  'tools/package-lock.json',
  'tools/npm-shrinkwrap.json',
] as const;

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideDirectory(
  baseDir: string,
  candidate: string,
  allowEqual = false,
): boolean {
  const rel = path.relative(
    normalizeForCompare(baseDir),
    normalizeForCompare(candidate),
  );
  if (rel === '' || rel === '.') return allowEqual;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function assertNoSymlinkPath(
  baseDir: string,
  baseReal: string,
  relativePosixPath: string,
): Promise<{ fullPath: string; isFile: boolean; isDirectory: boolean } | null> {
  const segments = relativePosixPath.split('/').filter(Boolean);
  let cur = baseDir;
  let lastInfo: Awaited<ReturnType<typeof lstat>> | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] as string;
    if (segment === '.' || segment === '..') {
      throw new Error('STARCODE_KFL_ENTRY_UNAVAILABLE');
    }
    cur = path.join(cur, segment);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(cur);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(`STARCODE_KFL_UNREADABLE: ${cur}`);
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error(`STARCODE_KFL_SYMLINK_REJECTED: ${cur}`);
    }
    const curReal = await realpath(cur);
    if (!isInsideDirectory(baseReal, curReal, false)) {
      throw new Error(`STARCODE_KFL_SYMLINK_REJECTED: ${cur}`);
    }
    if (i < segments.length - 1 && !info.isDirectory()) {
      return null;
    }
    lastInfo = info;
  }
  if (!lastInfo) return null;
  return {
    fullPath: cur,
    isFile: lastInfo.isFile(),
    isDirectory: lastInfo.isDirectory(),
  };
}

async function readRegularFileBytes(filePath: string): Promise<Buffer> {
  const info = await lstat(filePath);
  if (info.isSymbolicLink()) {
    throw new Error(`STARCODE_KFL_SYMLINK_REJECTED: ${filePath}`);
  }
  if (!info.isFile()) {
    throw new Error(`STARCODE_KFL_ENTRY_UNAVAILABLE: ${filePath}`);
  }
  try {
    return await readFile(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(`STARCODE_KFL_UNREADABLE: ${filePath}`);
    }
    throw error;
  }
}

async function collectDirectoryFiles(
  skillDir: string,
  skillDirReal: string,
  relativeDirPosix: string,
  out: Map<string, string>,
): Promise<void> {
  const dirState = await assertNoSymlinkPath(
    skillDir,
    skillDirReal,
    relativeDirPosix,
  );
  if (!dirState) return;
  if (!dirState.isDirectory) {
    throw new Error(`STARCODE_KFL_ENTRY_UNAVAILABLE: ${dirState.fullPath}`);
  }
  let entries: string[];
  try {
    entries = (await readdir(dirState.fullPath)).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(`STARCODE_KFL_UNREADABLE: ${dirState.fullPath}`);
    }
    throw error;
  }
  for (const name of entries) {
    const childRel = `${relativeDirPosix}/${name}`;
    const childState = await assertNoSymlinkPath(
      skillDir,
      skillDirReal,
      childRel,
    );
    if (!childState) continue;
    if (childState.isDirectory) {
      await collectDirectoryFiles(skillDir, skillDirReal, childRel, out);
    } else if (childState.isFile) {
      const bytes = await readRegularFileBytes(childState.fullPath);
      out.set(childRel, sha256(bytes));
    } else {
      throw new Error(`STARCODE_KFL_ENTRY_UNAVAILABLE: ${childState.fullPath}`);
    }
  }
}

/** Hashes SKILL.md after rejecting symlinks and path escape outside its skill root. */
export async function computeKflSkillDigest(
  skillFile: string,
): Promise<string> {
  const skillDir = path.dirname(path.resolve(skillFile));
  const dirInfo = await lstat(skillDir);
  if (dirInfo.isSymbolicLink()) {
    throw new Error(`STARCODE_KFL_SYMLINK_REJECTED: ${skillDir}`);
  }
  if (!dirInfo.isDirectory()) {
    throw new Error(`STARCODE_KFL_ENTRY_UNAVAILABLE: ${skillDir}`);
  }
  const skillDirReal = await realpath(skillDir);
  const fileState = await assertNoSymlinkPath(
    skillDir,
    skillDirReal,
    path.basename(skillFile),
  );
  if (!fileState || !fileState.isFile) {
    throw new Error(`STARCODE_KFL_ENTRY_UNAVAILABLE: ${skillFile}`);
  }
  return sha256(await readRegularFileBytes(fileState.fullPath));
}

/**
 * Computes a tamper-evident digest covering the active KFL entry, sibling probe
 * entries (grid/surface), all tools/lib/* helper modules, and dependency manifests.
 */
export async function computeKflToolDigest(
  skillFile: string,
  mode: KflDigestMode,
): Promise<KflToolDigestResult> {
  const skillDir = path.dirname(path.resolve(skillFile));
  let dirInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    dirInfo = await lstat(skillDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(`STARCODE_KFL_UNREADABLE: ${skillDir}`);
    }
    throw new Error(`STARCODE_KFL_ENTRY_UNAVAILABLE: ${skillDir}`);
  }
  if (dirInfo.isSymbolicLink()) {
    throw new Error(`STARCODE_KFL_SYMLINK_REJECTED: ${skillDir}`);
  }
  if (!dirInfo.isDirectory()) {
    throw new Error(`STARCODE_KFL_ENTRY_UNAVAILABLE: ${skillDir}`);
  }
  const skillDirReal = await realpath(skillDir);

  const toolsState = await assertNoSymlinkPath(skillDir, skillDirReal, 'tools');
  if (!toolsState || !toolsState.isDirectory) {
    throw new Error(
      `STARCODE_KFL_ENTRY_UNAVAILABLE: ${path.join(skillDir, 'tools')}`,
    );
  }

  const requiredEntry =
    mode === 'grid' ? 'tools/grid/audit.mjs' : 'tools/audit.mjs';
  const hashed = new Map<string, string>();

  for (const relPath of FIXED_TOOL_FILES) {
    const state = await assertNoSymlinkPath(skillDir, skillDirReal, relPath);
    if (!state) {
      if (relPath === requiredEntry) {
        throw new Error(
          `STARCODE_KFL_ENTRY_UNAVAILABLE: ${path.join(skillDir, relPath)}`,
        );
      }
      continue;
    }
    if (!state.isFile) {
      throw new Error(`STARCODE_KFL_ENTRY_UNAVAILABLE: ${state.fullPath}`);
    }
    hashed.set(relPath, sha256(await readRegularFileBytes(state.fullPath)));
  }

  await collectDirectoryFiles(skillDir, skillDirReal, 'tools/lib', hashed);

  const files: KflDigestedFile[] = [...hashed.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([filePath, fileDigest]) => ({ path: filePath, sha256: fileDigest }));

  const digest = sha256(
    JSON.stringify({
      version: 2,
      mode,
      files,
    }),
  );

  return { digest, files };
}
