import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

export function validateInput(input, base) {
  if (typeof input.projectRoot !== 'string' || !input.projectRoot.trim() ||
      !fs.statSync(path.resolve(base, input.projectRoot), { throwIfNoEntry: false })?.isDirectory()) {
    throw Error('projectRoot 必须指向已有项目目录');
  }
  const doc = input.expectedDocument;
  if (doc !== undefined && (typeof doc !== 'string' || !doc.trim() ||
      path.win32.parse(doc).root || doc.split(/[\\/]/).includes('..'))) {
    throw Error('expectedDocument 必须是项目内的相对文档路径');
  }
}

export function artifacts(ctx) {
  return {
    preview: path.join(ctx.dir, 'preview.json'),
    report: path.join(ctx.dir, 'report.json'),
  };
}

/**
 * Distributed portable bundles contain <SKILL_ROOT>/skill-bundle.json and must
 * lock execution to the bundled runtime/node.exe + dist/cli.js, unconditionally
 * ignoring STARCODE_SKILL_DEV_ROOT. Only source-only checkouts without
 * skill-bundle.json may opt into STARCODE_SKILL_DEV_ROOT during local authoring.
 */
export function isBundledSkillRoot(skillRoot) {
  try {
    fs.lstatSync(path.join(skillRoot, 'skill-bundle.json'));
    return true;
  } catch (error) {
    // Fail closed on any non-ENOENT error (e.g. EACCES/EPERM).
    return error?.code !== 'ENOENT';
  }
}

export function resolveCliTarget(skillRoot, env = process.env) {
  const bundled = isBundledSkillRoot(skillRoot);
  if (bundled) {
    return {
      bundled: true,
      devOverrideUsed: false,
      runtime: path.join(skillRoot, 'runtime', 'node.exe'),
      entry: path.join(skillRoot, 'dist', 'cli.js'),
    };
  }
  const rawDev = typeof env.STARCODE_SKILL_DEV_ROOT === 'string'
    ? env.STARCODE_SKILL_DEV_ROOT.trim()
    : '';
  const dev = rawDev.length > 0 ? path.resolve(rawDev) : '';
  return {
    bundled: false,
    devOverrideUsed: Boolean(dev),
    runtime: dev ? process.execPath : path.join(skillRoot, 'runtime', 'node.exe'),
    entry: path.join(dev || skillRoot, 'dist', 'cli.js'),
  };
}

function sanitizedChildEnv(bundled, env = process.env) {
  if (!bundled) return env;
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => key.toLowerCase() !== 'starcode_skill_dev_root',
    ),
  );
}

function cli(ctx, args) {
  const target = resolveCliTarget(ctx.root, process.env);
  if (target.bundled) {
    for (const file of [target.runtime, target.entry]) {
      const info = fs.lstatSync(file);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw Error(`Bundled runtime entry must be a regular non-symlink file: ${file}`);
      }
    }
  }
  const result = spawnSync(target.runtime, [target.entry, ...args], {
    cwd: path.resolve(ctx.base, ctx.input.projectRoot),
    env: sanitizedChildEnv(target.bundled, process.env),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw Error(
      result.error?.message || result.stderr || 'Starcode command failed',
    );
  }
  return JSON.parse(result.stdout);
}

export function act(ctx, step) {
  const files = artifacts(ctx);
  if (step === 'inspect') {
    fs.writeFileSync(
      files.preview,
      JSON.stringify(cli(ctx, ['init', '--dry-run', '--json']), null, 2),
    );
  }
  if (step === 'validate') {
    const preview = read(files.preview);
    const probe = cli(ctx, ['--self-test', '--json']);
    fs.writeFileSync(
      files.report,
      JSON.stringify(
        {
          status: 'preview_only',
          authority: preview.authority,
          documents: preview.documentAccess.documents.map((d) => d.path),
          layers: {
            entry: preview.entryInstallation.status,
            documents: 'mapped_originals',
            governance: preview.governance.status,
          },
          probe,
        },
        null,
        2,
      ),
    );
  }
}

export function checks(ctx, step) {
  const files = artifacts(ctx);
  if (!fs.existsSync(files.preview)) return [{ rule: 'V3', message: '缺少预览' }];
  const preview = read(files.preview);
  if (preview.dryRun !== true || preview.authority !== 'v3' ||
      preview.entryInstallation?.status !== 'preview' ||
      preview.governance?.status !== 'not_modified' ||
      preview.documentAccess?.policy !== 'reference_originals_without_rewriting' ||
      !Array.isArray(preview.documentAccess.documents)) {
    return [{ rule: 'V3', message: '预览必须只读并保留原文档映射' }];
  }
  if (step === 'inspect') return [];
  if (!fs.existsSync(files.report)) return [{ rule: 'V3', message: '缺少报告' }];
  const report = read(files.report);
  const issues = [];
  if (
    report.status !== 'preview_only' || report.authority !== preview.authority ||
    report.layers?.entry !== preview.entryInstallation.status ||
    report.layers?.governance !== preview.governance.status ||
    report.layers?.documents !== 'mapped_originals' ||
    JSON.stringify(report.documents) !== JSON.stringify(preview.documentAccess.documents.map(d => d.path)) ||
    report.probe?.status !== 'passed' ||
    !Number.isSafeInteger(report.probe.assertions) ||
    !(report.probe.assertions > 0)
  ) {
    issues.push({ rule: 'V3', message: 'V3 或运行时自检未通过' });
  }
  if (
    ctx.input.expectedDocument &&
    !preview.documentAccess.documents.some(
      (d) => d.path === ctx.input.expectedDocument ||
        d.path === ctx.input.expectedDocument.replaceAll('\\', '/'),
    )
  ) {
    issues.push({ rule: 'DOCUMENT', message: '指定原文档未在映射中出现' });
  }
  return issues;
}
