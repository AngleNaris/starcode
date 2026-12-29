import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';
import type {
  QualitySeverity,
  RawQualityFinding,
} from './code-quality-types.js';

interface JsRiskyDependencyRule {
  name: string;
  safeRange?: string;
  severity: QualitySeverity;
  detail: string;
  suggestion: string;
}

const JS_RISKY_PACKAGES: readonly JsRiskyDependencyRule[] = [
  {
    name: 'request',
    severity: 'P1',
    detail:
      'Deprecated unmaintained HTTP client with known transitive advisories.',
    suggestion: 'Migrate to native fetch, undici, or maintained ky/axios.',
  },
  {
    name: 'node-sass',
    severity: 'P1',
    detail:
      'Deprecated native Sass binding with frequent build and security issues.',
    suggestion: 'Replace node-sass with dart-sass ("sass").',
  },
  {
    name: 'vm2',
    severity: 'P0',
    detail:
      'Discontinued sandbox library with multiple critical sandbox-escape CVEs.',
    suggestion:
      'Remove vm2 immediately and use isolated-vm or OS/process isolation.',
  },
  {
    name: 'event-stream',
    safeRange: '>=4.0.0',
    severity: 'P0',
    detail:
      'Historically compromised stream package in 3.3.6 supply-chain incident.',
    suggestion: 'Replace with native Node streams/pipeline.',
  },
  {
    name: 'serialize-javascript',
    safeRange: '>=6.0.2',
    severity: 'P1',
    detail:
      'Older serialize-javascript versions had XSS/RCE serialization flaws.',
    suggestion: 'Upgrade serialize-javascript to >=6.0.2.',
  },
  {
    name: 'lodash',
    safeRange: '>=4.17.21',
    severity: 'P1',
    detail:
      'lodash <4.17.21 is vulnerable to prototype pollution and command injection.',
    suggestion: 'Upgrade lodash to >=4.17.21 or use native ES methods.',
  },
  {
    name: 'minimist',
    safeRange: '>=1.2.8',
    severity: 'P1',
    detail: 'minimist <1.2.8 is vulnerable to prototype pollution.',
    suggestion: 'Upgrade minimist to >=1.2.8.',
  },
  {
    name: 'jsonwebtoken',
    safeRange: '>=9.0.0',
    severity: 'P1',
    detail:
      'jsonwebtoken <9.0.0 has key-confusion and insecure-default advisories.',
    suggestion: 'Upgrade jsonwebtoken to >=9.0.0 or jose.',
  },
  {
    name: 'axios',
    safeRange: '>=1.7.4',
    severity: 'P1',
    detail: 'axios <1.7.4 has SSRF / CSRF credential leakage advisories.',
    suggestion: 'Upgrade axios to >=1.7.4 or use native fetch.',
  },
  {
    name: 'crypto-js',
    safeRange: '>=4.2.0',
    severity: 'P1',
    detail: 'crypto-js <4.2.0 uses weak PBKDF2 defaults (CVE-2023-46233).',
    suggestion: 'Upgrade crypto-js to >=4.2.0 or use Web Crypto / node:crypto.',
  },
  {
    name: 'tar',
    safeRange: '>=6.2.1',
    severity: 'P1',
    detail: 'tar <6.2.1 has path-traversal and denial-of-service advisories.',
    suggestion: 'Upgrade tar to >=6.2.1.',
  },
  {
    name: 'semver',
    safeRange: '>=7.5.2',
    severity: 'P2',
    detail:
      'semver <7.5.2 is susceptible to ReDoS on untrusted version strings.',
    suggestion: 'Upgrade semver to >=7.5.2.',
  },
];

const PYTHON_RISKY_PACKAGES: ReadonlyArray<{
  name: string;
  severity: QualitySeverity;
  detail: string;
  suggestion: string;
}> = [
  {
    name: 'pycrypto',
    severity: 'P0',
    detail:
      'Unmaintained cryptography package with known critical vulnerabilities.',
    suggestion: 'Replace pycrypto with pycryptodome or cryptography.',
  },
  {
    name: 'nose',
    severity: 'P2',
    detail: 'Unmaintained Python 2-era test runner.',
    suggestion: 'Migrate test suite to pytest.',
  },
];

export async function scanDependencySecurity(
  projectRoot: string,
): Promise<RawQualityFinding[]> {
  const findings: RawQualityFinding[] = [];
  await scanNodeManifestSecurity(projectRoot, findings);
  await scanPythonManifestSecurity(projectRoot, findings);
  await scanRustManifestSecurity(projectRoot, findings);
  return findings;
}

async function scanNodeManifestSecurity(
  projectRoot: string,
  findings: RawQualityFinding[],
): Promise<void> {
  const pkgPath = path.join(projectRoot, 'package.json');
  if (!existsSync(pkgPath)) return;
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return;
  }
  const allDeps: Record<string, string> = {
    ...(isStringMap(pkg.devDependencies) ? pkg.devDependencies : {}),
    ...(isStringMap(pkg.dependencies) ? pkg.dependencies : {}),
  };
  checkKnownRiskyNodeDeps(allDeps, findings);
  const prodDeps = isStringMap(pkg.dependencies) ? pkg.dependencies : {};
  checkUnpinnedProdNodeDeps(prodDeps, findings);
}

function checkKnownRiskyNodeDeps(
  allDeps: Readonly<Record<string, string>>,
  findings: RawQualityFinding[],
): void {
  for (const rule of JS_RISKY_PACKAGES) {
    const spec = allDeps[rule.name];
    if (!spec || isSafeNodeVersionRange(spec, rule.safeRange)) continue;
    findings.push({
      ruleId: 'dependency-security',
      category: 'security',
      severity: rule.severity,
      file: 'package.json',
      line: 1,
      symbol: `${rule.name}@${spec}`,
      metric: 1,
      threshold: 0,
      message: `Risky dependency "${rule.name}" (${spec}): ${rule.detail}`,
      suggestion: rule.suggestion,
    });
  }
}

function isSafeNodeVersionRange(
  spec: string,
  safeRange: string | undefined,
): boolean {
  if (!safeRange) return false;
  const validRange = semver.validRange(spec, { includePrerelease: true });
  if (!validRange) return false;
  return semver.intersects(validRange, safeRange, { includePrerelease: true });
}

function checkUnpinnedProdNodeDeps(
  prodDeps: Readonly<Record<string, string>>,
  findings: RawQualityFinding[],
): void {
  for (const [name, spec] of Object.entries(prodDeps)) {
    const norm = spec.trim().toLowerCase();
    if (norm !== '*' && norm !== 'latest') continue;
    findings.push({
      ruleId: 'dependency-security',
      category: 'security',
      severity: 'P1',
      file: 'package.json',
      line: 1,
      symbol: `${name}@${spec}`,
      metric: 1,
      threshold: 0,
      message: `Unpinned production dependency "${name}": "${spec}" enables unreviewed supply-chain drift.`,
      suggestion: 'Pin an explicit semver range and commit the lockfile.',
    });
  }
}

async function scanPythonManifestSecurity(
  projectRoot: string,
  findings: RawQualityFinding[],
): Promise<void> {
  for (const file of ['requirements.txt', 'pyproject.toml']) {
    const abs = path.join(projectRoot, file);
    if (!existsSync(abs)) continue;
    const text = await readFile(abs, 'utf8').catch(() => '');
    for (const rule of PYTHON_RISKY_PACKAGES) {
      const pattern = new RegExp(
        `(?:^|["'\\s])${rule.name}(?:$|[\\s"'=<>~!])`,
        'im',
      );
      if (!pattern.test(text)) continue;
      findings.push({
        ruleId: 'dependency-security',
        category: 'security',
        severity: rule.severity,
        file,
        line: 1,
        symbol: rule.name,
        metric: 1,
        threshold: 0,
        message: `Risky Python dependency "${rule.name}": ${rule.detail}`,
        suggestion: rule.suggestion,
      });
    }
  }
}

async function scanRustManifestSecurity(
  projectRoot: string,
  findings: RawQualityFinding[],
): Promise<void> {
  const cargoPath = path.join(projectRoot, 'Cargo.toml');
  if (!existsSync(cargoPath)) return;
  const text = await readFile(cargoPath, 'utf8').catch(() => '');
  for (const [idx, line] of text.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!/^[A-Za-z0-9_-]+\s*=\s*"\*"/.test(trimmed)) continue;
    findings.push({
      ruleId: 'dependency-security',
      category: 'security',
      severity: 'P1',
      file: 'Cargo.toml',
      line: idx + 1,
      metric: 1,
      threshold: 0,
      message: `Wildcard crate version in Cargo.toml (${trimmed}).`,
      suggestion: 'Specify an explicit semver requirement for crates.',
    });
  }
}

function isStringMap(val: unknown): val is Record<string, string> {
  return (
    typeof val === 'object' &&
    val !== null &&
    !Array.isArray(val) &&
    Object.values(val).every((v) => typeof v === 'string')
  );
}
