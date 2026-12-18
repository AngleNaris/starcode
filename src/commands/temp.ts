import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { Command } from 'commander';

const targetPattern =
  /^(?:\.codex\/(?:release-[0-9]+|(?:tmp|test|build|review-shots)(?:-[a-z0-9]+)*)|review-shots)$/;
const marker = '.starcode-temp-owner';
const artifact =
  /\.(?:tmp|log|png|jpe?g|webp|js|mjs|css|map|wasm|zip|tgz|tar|tar\.gz)$/i;
const protectedName =
  /secret|token|passw|credential|private|auth|cookie|session|config|keystore|(?:^|[-_.])(?:key|env|id_rsa|id_ed25519|cert|ssh|wallet|backup|src|node_modules)(?:[-_.]|$)/i;

function inspect(file: string, directory: boolean) {
  const stat = lstatSync(file, { bigint: true });
  if (
    stat.isSymbolicLink() ||
    realpathSync.native(file) !== file ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)
  ) {
    throw new Error('TEMP_UNSAFE: expected a physical, unlinked artifact');
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

function locate(relative: string, create: boolean) {
  if (!targetPattern.test(relative) || relative.length > 100)
    throw new Error('TEMP_PATH: use a dedicated relative temporary path');
  const root = realpathSync.native(process.cwd());
  if (
    !existsSync(path.join(root, '.git')) ||
    Object.keys(process.env).some((key) =>
      /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|.*PATHSPECS)$/i.test(key),
    )
  )
    throw new Error(
      'TEMP_ROOT: run at the Git workspace root with its normal index',
    );
  const target = path.join(root, relative);
  const parent = path.dirname(target);
  if (create && parent !== root && !existsSync(parent))
    mkdirSync(parent, { mode: 0o700 });
  inspect(parent, true);
  // Include staged removals as well as the current index, including on unborn branches.
  for (const args of [
    ['ls-files', '--cached'],
    ['diff', '--cached', '--name-only', '--no-ext-diff', '--no-renames'],
  ]) {
    if (
      execFileSync('git', [...args, '--', `:(icase,literal)${relative}`], {
        cwd: root,
      }).length
    )
      throw new Error('TEMP_TRACKED: protected by Git');
  }
  return target;
}

function receipt(target: string, id: string) {
  return createHash('sha256')
    .update(JSON.stringify([target, inspect(target, true), id]))
    .digest('hex');
}

function createTemp(relative: string) {
  const target = locate(relative, true);
  const id = randomBytes(16).toString('hex');
  mkdirSync(target, { mode: 0o700 });
  writeFileSync(path.join(target, marker), receipt(target, id), {
    flag: 'wx',
    mode: 0o600,
  });
  return { path: relative, id };
}

function cleanTemp(relative: string, id: string) {
  const target = locate(relative, false);
  const owner = path.join(target, marker);
  const expected = receipt(target, id);
  const ownerIdentity = inspect(owner, false);
  if (
    !/^[a-f0-9]{32}$/.test(id) ||
    lstatSync(owner).size !== 64 ||
    readFileSync(owner, 'utf8') !== expected
  )
    throw new Error('TEMP_OWNER: creation id or directory changed');
  const entries: { file: string; directory: boolean; identity: string }[] = [];
  const device = lstatSync(path.dirname(target)).dev;
  if (lstatSync(target).dev !== device)
    throw new Error('TEMP_UNSAFE: mount point');
  function scan(dir: string) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const name = item.name;
      if (dir === target && name === marker) continue;
      const directory = item.isDirectory();
      if (
        !/^[a-z0-9_][-a-z0-9_.]*$/i.test(name) ||
        name.endsWith('.') ||
        protectedName.test(name) ||
        (!directory && !artifact.test(name))
      )
        throw new Error('TEMP_UNSAFE: unexpected or protected entry');
      const file = path.join(dir, name);
      if (lstatSync(file).dev !== device)
        throw new Error('TEMP_UNSAFE: mount point');
      const identity = inspect(file, directory);
      if (directory) scan(file);
      entries.push({ file, directory, identity });
    }
  }
  scan(target);
  // Never recursively remove a live directory. New entries must survive the scan.
  for (const { file, directory, identity } of entries) {
    if (inspect(file, directory) !== identity)
      throw new Error('TEMP_UNSAFE: artifact changed');
    if (directory) rmdirSync(file);
    else unlinkSync(file);
  }
  if (
    receipt(target, id) !== expected ||
    inspect(owner, false) !== ownerIdentity ||
    readdirSync(target).length !== 1
  )
    throw new Error('TEMP_UNSAFE: directory changed');
  unlinkSync(owner);
  rmdirSync(target);
  return { removed: relative };
}

function report(command: Command, operation: () => object) {
  try {
    console.log(JSON.stringify(operation()));
  } catch (error) {
    command.error(error instanceof Error ? error.message : String(error));
  }
}

export function registerTempCommands(program: Command) {
  const temp = program
    .command('temp')
    .description(
      'Manage disposable artifacts in a new, dedicated Git workspace directory',
    );
  temp
    .command('create <path>')
    .description(
      'Reserve .codex/tmp, test, build, review-shots (optional -suffix), .codex/release-<digits> or review-shots and return a cleanup id',
    )
    .action((relative: string, _options, command: Command) =>
      report(command, () => createTemp(relative)),
    );
  temp
    .command('clean <path>')
    .description('Remove only verified untracked temporary artifacts')
    .requiredOption('--id <id>', 'Creation id returned by temp create')
    .action((relative: string, options: { id: string }, command: Command) =>
      report(command, () => cleanTemp(relative, options.id)),
    );
}
