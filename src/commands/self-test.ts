import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { satisfies } from 'semver';
import { VERSION } from '../version.js';

export async function selfTest() {
  const assertions: Array<{ name: string; passed: boolean }> = [];
  const check = (name: string, passed: boolean) =>
    assertions.push({ name, passed });
  check('node >=22.5.0', satisfies(process.versions.node, '>=22.5.0'));
  const require = createRequire(import.meta.url);
  for (const name of [
    'commander',
    'js-tiktoken',
    'jsonc-parser',
    'semver',
    'pngjs',
  ]) {
    try {
      require.resolve(name);
      check(`dependency:${name}`, true);
    } catch {
      check(`dependency:${name}`, false);
    }
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let manifest: {
    sourceDigest: string;
    files: Array<{ path: string; size: number; sha256: string }>;
  } | null = null;
  try {
    manifest = JSON.parse(
      await readFile(path.join(root, 'package-manifest.json'), 'utf8'),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      check('manifest readable', false);
  }
  const bundled = await lstat(path.join(root, 'skill-bundle.json')).then(
    () => true,
    () => false,
  );
  if (bundled && !manifest) check('bundled manifest required', false);
  if (manifest && !Array.isArray(manifest.files)) {
    check('manifest files valid', false);
    manifest = null;
  }
  if (manifest) {
    check(
      'manifest source digest',
      manifest.sourceDigest ===
        createHash('sha256')
          .update(JSON.stringify(manifest.files))
          .digest('hex'),
    );
    const actual: string[] = [];
    const inventory = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const target = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          check(`link:${path.relative(root, target)}`, false);
          continue;
        }
        if (entry.isDirectory()) await inventory(target);
        else if (entry.isFile())
          actual.push(path.relative(root, target).split(path.sep).join('/'));
      }
    };
    await inventory(root);
    check(
      'complete manifest inventory',
      JSON.stringify(
        actual
          .filter(
            (p) => !['package-manifest.json', '.shadow-skill.json'].includes(p),
          )
          .sort(),
      ) === JSON.stringify(manifest.files.map((f) => f.path).sort()),
    );
    const seen = new Set<string>();
    for (const entry of manifest.files) {
      const file = path.resolve(root, entry.path);
      let valid =
        file.startsWith(`${root}${path.sep}`) &&
        !entry.path.includes('\\') &&
        !seen.has(entry.path.toLowerCase());
      seen.add(entry.path.toLowerCase());
      try {
        const info = await lstat(file);
        const bytes = await readFile(file);
        valid &&=
          info.isFile() &&
          !info.isSymbolicLink() &&
          bytes.length === entry.size &&
          createHash('sha256').update(bytes).digest('hex') === entry.sha256;
      } catch {
        valid = false;
      }
      check(`file:${entry.path}`, valid);
    }
    check(
      'bundled Windows x64 runtime',
      process.platform === 'win32' &&
        process.arch === 'x64' &&
        path.resolve(process.execPath) === path.join(root, 'runtime/node.exe'),
    );
  }
  return {
    name: 'starcode',
    version: VERSION,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    status: assertions.every((a) => a.passed) ? 'passed' : 'failed',
    assertions: assertions.length,
    failures: assertions.filter((a) => !a.passed),
    portable: manifest !== null,
  };
}
