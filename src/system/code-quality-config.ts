import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFileAtomically } from '../runtime/atomic-file.js';
import {
  DEFAULT_QUALITY_THRESHOLDS,
  QUALITY_SEVERITY_RANK,
  QUALITY_TOOL_DIMENSIONS,
  type QualityBaselineEntry,
  type QualityBaselineFile,
  type QualityFailOn,
  type QualityFinding,
  type QualityGatePolicy,
  type QualityPolicyConfig,
  type QualityReport,
  type QualityRuleId,
  type QualityThresholds,
  type QualityToolDimension,
  type QualityToolOverride,
  type QualityWaiver,
  type RawQualityFinding,
} from './code-quality-types.js';

export const DEFAULT_POLICY_REL_PATH =
  '.starcode/shared/context/quality-policy.json';
export const ROOT_POLICY_REL_PATH = 'starcode.quality.json';
export const DEFAULT_BASELINE_REL_PATH =
  '.starcode/shared/context/quality-baseline.json';
export const ROOT_BASELINE_REL_PATH = 'starcode.quality-baseline.json';

const VALID_RULE_IDS: ReadonlySet<string> = new Set<QualityRuleId>([
  'file-size',
  'function-length',
  'max-nesting',
  'max-params',
  'cyclomatic-complexity',
  'component-size',
  'hook-sprawl',
  'hook-deps-length',
  'duplicate-code',
  'unused-import',
  'empty-catch',
  'unreachable-code',
  'dependency-security',
  'waiver-expired',
  'toolchain-check',
  'coverage-threshold',
]);

const DEFAULT_EXCLUDES = [
  '**/*.d.ts',
  '**/*.min.*',
  '**/fixtures/**',
  '**/__fixtures__/**',
  '**/vendor/**',
  '**/generated/**',
];

export function defaultQualityPolicy(): QualityPolicyConfig {
  return {
    schemaVersion: 1,
    thresholds: { ...DEFAULT_QUALITY_THRESHOLDS },
    gate: {
      failOn: 'P1',
      requiredTools: [],
      failOnMissingRequiredTools: false,
      minCoveragePercent: null,
    },
    include: [],
    exclude: [...DEFAULT_EXCLUDES],
    waivers: [],
    tools: {},
  };
}

export async function assertSafeLocalFile(
  projectRoot: string,
  relativeOrInsidePath: string,
  mustExist: boolean,
): Promise<{ absPath: string; relPath: string }> {
  const trimmed = relativeOrInsidePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('STARCODE_QUALITY_PATH_INVALID');
  }
  const realRoot = await realpath(projectRoot);
  const candidate = path.resolve(realRoot, trimmed);
  const rel = path.relative(realRoot, candidate);
  if (
    !rel ||
    rel.startsWith('..') ||
    path.isAbsolute(rel) ||
    rel.split(path.sep).includes('..')
  ) {
    throw new Error('STARCODE_QUALITY_PATH_OUTSIDE_PROJECT');
  }
  const relNormalized = rel.split(path.sep).join('/');
  return verifyCandidateFileSafety(
    candidate,
    realRoot,
    relNormalized,
    mustExist,
  );
}

async function verifyCandidateFileSafety(
  candidate: string,
  realRoot: string,
  relNormalized: string,
  mustExist: boolean,
): Promise<{ absPath: string; relPath: string }> {
  let stat: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    stat = await lstat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!stat) {
    await assertNoSymlinkAncestors(realRoot, path.dirname(candidate));
    if (mustExist) {
      throw new Error(`STARCODE_QUALITY_FILE_NOT_FOUND: ${relNormalized}`);
    }
    return { absPath: candidate, relPath: relNormalized };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('STARCODE_QUALITY_FILE_UNSAFE');
  }
  const realTarget = await realpath(candidate);
  if (realTarget !== candidate) {
    throw new Error('STARCODE_QUALITY_FILE_UNSAFE');
  }
  return { absPath: realTarget, relPath: relNormalized };
}

async function assertNoSymlinkAncestors(
  realRoot: string,
  startDir: string,
): Promise<void> {
  let cur = startDir;
  while (cur.length >= realRoot.length) {
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('STARCODE_QUALITY_FILE_UNSAFE');
      }
      if ((await realpath(cur)) !== cur) {
        throw new Error('STARCODE_QUALITY_FILE_UNSAFE');
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
}

export async function readSafeProjectTextFile(
  projectRoot: string,
  relativePath: string,
  maxBytes = 8 * 1024 * 1024,
): Promise<string | null> {
  try {
    const safe = await assertSafeLocalFile(projectRoot, relativePath, true);
    const st = await lstat(safe.absPath);
    if (st.size > maxBytes) return null;
    return await readFile(safe.absPath, 'utf8');
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith('STARCODE_QUALITY_FILE_NOT_FOUND:')
    ) {
      return null;
    }
    throw error;
  }
}

export async function loadQualityPolicy(
  projectRoot: string,
  explicitPath?: string,
): Promise<{ policy: QualityPolicyConfig; configPath: string | null }> {
  const candidates = explicitPath
    ? [explicitPath]
    : [DEFAULT_POLICY_REL_PATH, ROOT_POLICY_REL_PATH];
  for (const candidate of candidates) {
    const text = await readSafeProjectTextFile(projectRoot, candidate);
    if (text === null) {
      if (explicitPath) {
        throw new Error(`STARCODE_QUALITY_CONFIG_NOT_FOUND: ${explicitPath}`);
      }
      continue;
    }
    const safe = await assertSafeLocalFile(projectRoot, candidate, true);
    const raw = JSON.parse(text) as unknown;
    return { policy: parseQualityPolicy(raw), configPath: safe.relPath };
  }
  return { policy: defaultQualityPolicy(), configPath: null };
}

export function parseQualityPolicy(raw: unknown): QualityPolicyConfig {
  if (!isPlainObject(raw)) {
    throw new Error('STARCODE_QUALITY_CONFIG_INVALID: expected JSON object');
  }
  assertAllowedKeys(
    raw,
    [
      'schemaVersion',
      'thresholds',
      'gate',
      'include',
      'exclude',
      'waivers',
      'tools',
    ],
    'quality policy',
  );
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new Error('STARCODE_QUALITY_CONFIG_INVALID: schemaVersion must be 1');
  }
  return {
    schemaVersion: 1,
    thresholds: parseThresholds(raw.thresholds),
    gate: parseGatePolicy(raw.gate),
    include: parseGlobList(raw.include, 'include', []),
    exclude: parseGlobList(raw.exclude, 'exclude', DEFAULT_EXCLUDES),
    waivers: parseWaivers(raw.waivers),
    tools: parseToolsMap(raw.tools),
  };
}

function parseThresholds(raw: unknown): QualityThresholds {
  const result: QualityThresholds = { ...DEFAULT_QUALITY_THRESHOLDS };
  if (raw === undefined) return result;
  if (!isPlainObject(raw)) {
    throw new Error('STARCODE_QUALITY_THRESHOLDS_INVALID');
  }
  const allowed = Object.keys(DEFAULT_QUALITY_THRESHOLDS);
  assertAllowedKeys(raw, allowed, 'thresholds');
  for (const key of allowed as Array<keyof QualityThresholds>) {
    const val = raw[key];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 1) {
      throw new Error(`STARCODE_QUALITY_THRESHOLD_INVALID: ${key}`);
    }
    result[key] = val;
  }
  return result;
}

function parseGatePolicy(raw: unknown): QualityGatePolicy {
  const base = defaultQualityPolicy().gate;
  if (raw === undefined) return base;
  if (!isPlainObject(raw)) throw new Error('STARCODE_QUALITY_GATE_INVALID');
  assertAllowedKeys(
    raw,
    [
      'failOn',
      'requiredTools',
      'failOnMissingRequiredTools',
      'minCoveragePercent',
    ],
    'gate',
  );
  const failOn = raw.failOn ?? base.failOn;
  if (!['P0', 'P1', 'P2', 'none'].includes(String(failOn))) {
    throw new Error('STARCODE_QUALITY_GATE_INVALID: invalid failOn');
  }
  const requiredTools = parseRequiredTools(raw.requiredTools);
  const failOnMissing =
    typeof raw.failOnMissingRequiredTools === 'boolean'
      ? raw.failOnMissingRequiredTools
      : requiredTools.length > 0;
  let minCoveragePercent: number | null = null;
  if (raw.minCoveragePercent !== undefined && raw.minCoveragePercent !== null) {
    if (
      typeof raw.minCoveragePercent !== 'number' ||
      raw.minCoveragePercent < 0 ||
      raw.minCoveragePercent > 100
    ) {
      throw new Error('STARCODE_QUALITY_GATE_INVALID: minCoveragePercent');
    }
    minCoveragePercent = raw.minCoveragePercent;
  }
  return {
    failOn: failOn as QualityFailOn,
    requiredTools,
    failOnMissingRequiredTools: failOnMissing,
    minCoveragePercent,
  };
}

function parseRequiredTools(raw: unknown): QualityToolDimension[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('STARCODE_QUALITY_GATE_INVALID');
  const set = new Set<QualityToolDimension>();
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !QUALITY_TOOL_DIMENSIONS.includes(item as QualityToolDimension)
    ) {
      throw new Error(`STARCODE_QUALITY_TOOL_UNKNOWN: ${String(item)}`);
    }
    set.add(item as QualityToolDimension);
  }
  return [...set];
}

function parseGlobList(
  raw: unknown,
  label: string,
  fallback: readonly string[],
): string[] {
  if (raw === undefined) return [...fallback];
  if (
    !Array.isArray(raw) ||
    raw.some((v) => typeof v !== 'string' || !v.trim())
  ) {
    throw new Error(`STARCODE_QUALITY_CONFIG_INVALID: ${label}`);
  }
  return raw.map((v) => v.trim());
}

function parseWaivers(raw: unknown): QualityWaiver[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('STARCODE_QUALITY_WAIVER_INVALID');
  const ids = new Set<string>();
  return raw.map((entry) => parseSingleWaiver(entry, ids));
}

function parseSingleWaiver(raw: unknown, ids: Set<string>): QualityWaiver {
  if (!isPlainObject(raw)) throw new Error('STARCODE_QUALITY_WAIVER_INVALID');
  assertAllowedKeys(
    raw,
    [
      'id',
      'ruleId',
      'path',
      'symbol',
      'maxMetric',
      'reason',
      'approvedBy',
      'createdAt',
      'expiresAt',
    ],
    'waiver',
  );
  const id = requireText(raw.id, 'waiver.id', 2);
  if (ids.has(id)) throw new Error(`STARCODE_QUALITY_WAIVER_DUPLICATE: ${id}`);
  ids.add(id);
  const ruleId = requireText(raw.ruleId, 'waiver.ruleId', 1);
  if (
    ruleId === '*' ||
    ruleId === 'waiver-expired' ||
    !VALID_RULE_IDS.has(ruleId)
  ) {
    throw new Error(
      `STARCODE_QUALITY_WAIVER_INVALID: wildcard or invalid ruleId ${ruleId}`,
    );
  }
  const targetPath = requireText(raw.path, 'waiver.path', 1);
  const reason = requireText(raw.reason, 'waiver.reason', 8);
  const approvedBy = requireText(raw.approvedBy, 'waiver.approvedBy', 2);
  const expiresAt = requireText(raw.expiresAt, 'waiver.expiresAt', 10);
  if (Number.isNaN(Date.parse(expiresAt))) {
    throw new Error(`STARCODE_QUALITY_WAIVER_INVALID: bad expiresAt on ${id}`);
  }
  const maxMetric =
    raw.maxMetric === undefined
      ? undefined
      : parsePositiveMetric(raw.maxMetric);
  return {
    id,
    ruleId: ruleId as QualityWaiver['ruleId'],
    path: targetPath,
    ...(raw.symbol !== undefined
      ? { symbol: requireText(raw.symbol, 'waiver.symbol', 1) }
      : {}),
    ...(maxMetric !== undefined ? { maxMetric } : {}),
    reason,
    approvedBy,
    ...(raw.createdAt !== undefined
      ? { createdAt: requireText(raw.createdAt, 'waiver.createdAt', 10) }
      : {}),
    expiresAt,
  };
}

function parseToolsMap(
  raw: unknown,
): Partial<Record<QualityToolDimension, QualityToolOverride>> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw new Error('STARCODE_QUALITY_TOOLS_INVALID');
  assertAllowedKeys(raw, [...QUALITY_TOOL_DIMENSIONS], 'tools');
  const out: Partial<Record<QualityToolDimension, QualityToolOverride>> = {};
  for (const dim of QUALITY_TOOL_DIMENSIONS) {
    const item = raw[dim];
    if (item !== undefined) out[dim] = parseSingleToolOverride(dim, item);
  }
  return out;
}

function parseSingleToolOverride(
  dim: QualityToolDimension,
  item: unknown,
): QualityToolOverride {
  if (!isPlainObject(item)) throw new Error('STARCODE_QUALITY_TOOLS_INVALID');
  assertAllowedKeys(item, ['argv', 'disabled', 'reason'], `tools.${dim}`);
  if (item.argv !== undefined && !isNonEmptyStringArray(item.argv)) {
    throw new Error(`STARCODE_QUALITY_TOOLS_INVALID: tools.${dim}.argv`);
  }
  if (item.disabled === true && !item.reason) {
    throw new Error(
      `STARCODE_QUALITY_TOOLS_INVALID: disabling ${dim} requires reason`,
    );
  }
  return {
    ...(item.argv ? { argv: item.argv as string[] } : {}),
    ...(typeof item.disabled === 'boolean' ? { disabled: item.disabled } : {}),
    ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
  };
}

function isNonEmptyStringArray(val: unknown): val is string[] {
  return (
    Array.isArray(val) &&
    val.length > 0 &&
    val.every((a) => typeof a === 'string' && a.trim().length > 0)
  );
}

export async function loadQualityBaseline(
  projectRoot: string,
  explicitPath?: string,
): Promise<{
  baseline: QualityBaselineFile | null;
  baselinePath: string | null;
}> {
  const candidates = explicitPath
    ? [explicitPath]
    : [DEFAULT_BASELINE_REL_PATH, ROOT_BASELINE_REL_PATH];
  for (const candidate of candidates) {
    const text = await readSafeProjectTextFile(projectRoot, candidate);
    if (text === null) {
      if (explicitPath) {
        throw new Error(`STARCODE_QUALITY_BASELINE_NOT_FOUND: ${explicitPath}`);
      }
      continue;
    }
    const safe = await assertSafeLocalFile(projectRoot, candidate, true);
    const parsed = JSON.parse(text) as unknown;
    return {
      baseline: parseQualityBaseline(parsed),
      baselinePath: safe.relPath,
    };
  }
  return { baseline: null, baselinePath: null };
}

export function parseQualityBaseline(raw: unknown): QualityBaselineFile {
  if (
    !isPlainObject(raw) ||
    raw.schemaVersion !== 1 ||
    !Array.isArray(raw.entries)
  ) {
    throw new Error('STARCODE_QUALITY_BASELINE_INVALID');
  }
  const entries: QualityBaselineEntry[] = raw.entries.map((item) => {
    if (!isPlainObject(item))
      throw new Error('STARCODE_QUALITY_BASELINE_INVALID');
    const ruleId = requireText(item.ruleId, 'entry.ruleId', 2);
    if (!VALID_RULE_IDS.has(ruleId)) {
      throw new Error(`STARCODE_QUALITY_BASELINE_INVALID: ${ruleId}`);
    }
    const sev = String(item.severity);
    if (!(sev in QUALITY_SEVERITY_RANK)) {
      throw new Error('STARCODE_QUALITY_BASELINE_INVALID: severity');
    }
    return {
      key: requireText(item.key, 'entry.key', 3),
      ruleId: ruleId as QualityRuleId,
      file: requireText(item.file, 'entry.file', 1),
      symbol:
        item.symbol === null || item.symbol === undefined
          ? null
          : requireText(item.symbol, 'entry.symbol', 1),
      metric: parsePositiveMetric(item.metric),
      severity: sev as QualityBaselineEntry['severity'],
      recordedAt: requireText(item.recordedAt, 'entry.recordedAt', 10),
    };
  });
  return {
    schemaVersion: 1,
    generatedAt: requireText(raw.generatedAt, 'generatedAt', 10),
    reason:
      typeof raw.reason === 'string' && raw.reason.trim()
        ? raw.reason
        : 'Recorded legacy quality baseline',
    entries,
    summary: {
      totalEntries: entries.length,
      filesWithDebt: new Set(entries.map((e) => e.file)).size,
    },
  };
}

export function findingBaselineKey(
  item: Pick<RawQualityFinding, 'ruleId' | 'file' | 'symbol' | 'line'>,
): string {
  const anchor = item.symbol?.trim() || `line:${item.line}`;
  return `${item.ruleId}::${item.file}::${anchor}`;
}

export function evaluateFindingsWithRatchet(input: {
  rawFindings: readonly RawQualityFinding[];
  policy: QualityPolicyConfig;
  baseline: QualityBaselineFile | null;
  now?: Date;
}): {
  findings: QualityFinding[];
  activeWaivers: QualityReport['activeWaivers'];
  expiredWaivers: QualityReport['expiredWaivers'];
} {
  const nowMs = (input.now ?? new Date()).getTime();
  const baselineMap = indexBaselineEntries(input.baseline);
  const { validWaivers, expiredWaivers } = partitionWaiversByExpiry(
    input.policy.waivers,
    nowMs,
  );
  const waiverHits = new Map<string, number>();
  const findings = buildExpiredWaiverFindings(expiredWaivers);

  const classifyCtx = { validWaivers, baselineMap, waiverHits };
  for (const [idx, raw] of input.rawFindings.entries()) {
    findings.push(classifyRawFinding(raw, idx, classifyCtx));
  }
  const activeWaivers = validWaivers.map((w) => ({
    id: w.id,
    ruleId: w.ruleId,
    path: w.path,
    ...(w.symbol ? { symbol: w.symbol } : {}),
    reason: w.reason,
    approvedBy: w.approvedBy,
    expiresAt: w.expiresAt,
    matchedCount: waiverHits.get(w.id) ?? 0,
  }));
  return { findings, activeWaivers, expiredWaivers };
}

function indexBaselineEntries(
  baseline: QualityBaselineFile | null,
): Map<string, QualityBaselineEntry> {
  const map = new Map<string, QualityBaselineEntry>();
  for (const entry of baseline?.entries ?? []) {
    const prev = map.get(entry.key);
    if (!prev || entry.metric > prev.metric) map.set(entry.key, entry);
  }
  return map;
}

function partitionWaiversByExpiry(
  waivers: readonly QualityWaiver[],
  nowMs: number,
): {
  validWaivers: QualityWaiver[];
  expiredWaivers: QualityReport['expiredWaivers'];
} {
  const expiredWaivers: QualityReport['expiredWaivers'] = [];
  const validWaivers: QualityWaiver[] = [];
  for (const waiver of waivers) {
    if (Date.parse(waiver.expiresAt) <= nowMs) {
      expiredWaivers.push({
        id: waiver.id,
        ruleId: waiver.ruleId,
        path: waiver.path,
        approvedBy: waiver.approvedBy,
        expiresAt: waiver.expiresAt,
      });
    } else {
      validWaivers.push(waiver);
    }
  }
  return { validWaivers, expiredWaivers };
}

function buildExpiredWaiverFindings(
  expiredWaivers: QualityReport['expiredWaivers'],
): QualityFinding[] {
  return expiredWaivers.map((expired) => ({
    id: `waiver-expired:${expired.id}`,
    ruleId: 'waiver-expired',
    category: 'governance',
    severity: 'P1',
    disposition: 'new',
    file: expired.path,
    line: 1,
    metric: 1,
    threshold: 0,
    waiverId: expired.id,
    message: `Quality waiver "${expired.id}" for ${expired.ruleId} expired at ${expired.expiresAt}.`,
    suggestion:
      'Fix the underlying quality issue or renew the waiver with fresh owner approval and a bounded expiry date.',
  }));
}

function classifyRawFinding(
  raw: RawQualityFinding,
  idx: number,
  ctx: {
    validWaivers: readonly QualityWaiver[];
    baselineMap: ReadonlyMap<string, QualityBaselineEntry>;
    waiverHits: Map<string, number>;
  },
): QualityFinding {
  const matched = matchWaiver(raw, ctx.validWaivers);
  const base = ctx.baselineMap.get(findingBaselineKey(raw));
  let disposition: QualityFinding['disposition'] = 'new';
  if (matched) {
    disposition = 'waived';
    ctx.waiverHits.set(matched.id, (ctx.waiverHits.get(matched.id) ?? 0) + 1);
  } else if (base) {
    disposition = raw.metric > base.metric ? 'regressed' : 'baselined';
  }
  return {
    ...raw,
    id: `${raw.ruleId}-${idx + 1}`,
    disposition,
    ...(base ? { baselineMetric: base.metric } : {}),
    ...(matched ? { waiverId: matched.id } : {}),
  };
}

function matchWaiver(
  finding: RawQualityFinding,
  waivers: readonly QualityWaiver[],
): QualityWaiver | undefined {
  return waivers.find((w) => {
    if (w.ruleId !== finding.ruleId) return false;
    const pathMatch =
      w.path === finding.file || path.matchesGlob(finding.file, w.path);
    if (!pathMatch) return false;
    if (w.symbol !== undefined && w.symbol !== finding.symbol) return false;
    if (w.maxMetric !== undefined && finding.metric > w.maxMetric) return false;
    return true;
  });
}

export async function saveQualityBaseline(input: {
  projectRoot: string;
  findings: readonly RawQualityFinding[];
  targetPath?: string;
  ratchetOnly?: boolean;
  existing?: QualityBaselineFile | null;
  reason?: string;
  now?: Date;
}): Promise<{ path: string; baseline: QualityBaselineFile }> {
  const relTarget = input.targetPath ?? DEFAULT_BASELINE_REL_PATH;
  const safe = await assertSafeLocalFile(input.projectRoot, relTarget, false);
  const nowIso = (input.now ?? new Date()).toISOString();
  const entries = collectNextBaselineEntries(input, nowIso);
  const baseline: QualityBaselineFile = {
    schemaVersion: 1,
    generatedAt: nowIso,
    reason:
      input.reason?.trim() ||
      input.existing?.reason ||
      'Recorded legacy quality debt baseline for ratchet enforcement',
    entries,
    summary: {
      totalEntries: entries.length,
      filesWithDebt: new Set(entries.map((e) => e.file)).size,
    },
  };
  await mkdir(path.dirname(safe.absPath), { recursive: true });
  const tmpPath = `${safe.absPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
  await replaceFileAtomically(tmpPath, safe.absPath);
  return { path: safe.relPath, baseline };
}

function collectNextBaselineEntries(
  input: {
    findings: readonly RawQualityFinding[];
    ratchetOnly?: boolean;
    existing?: QualityBaselineFile | null;
  },
  nowIso: string,
): QualityBaselineEntry[] {
  const prevMap = new Map(
    (input.existing?.entries ?? []).map((e) => [e.key, e]),
  );
  const nextMap = new Map<string, QualityBaselineEntry>();
  for (const finding of input.findings) {
    if (
      finding.ruleId === 'waiver-expired' ||
      finding.ruleId === 'toolchain-check'
    ) {
      continue;
    }
    const key = findingBaselineKey(finding);
    const prev = prevMap.get(key);
    if (input.ratchetOnly) assertNoRatchetRegression(finding, key, prev);
    const existingEntry = nextMap.get(key);
    if (!existingEntry || finding.metric > existingEntry.metric) {
      nextMap.set(key, {
        key,
        ruleId: finding.ruleId,
        file: finding.file,
        symbol: finding.symbol ?? null,
        metric: finding.metric,
        severity: finding.severity,
        recordedAt: prev?.recordedAt ?? nowIso,
      });
    }
  }
  return [...nextMap.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function assertNoRatchetRegression(
  finding: RawQualityFinding,
  key: string,
  prev: QualityBaselineEntry | undefined,
): void {
  if (!prev) {
    throw new Error(
      `STARCODE_QUALITY_RATCHET_NEW_DEBT: ${finding.ruleId} in ${finding.file}:${finding.line}`,
    );
  }
  if (finding.metric > prev.metric) {
    throw new Error(
      `STARCODE_QUALITY_RATCHET_REGRESSION: ${key} (${prev.metric} -> ${finding.metric})`,
    );
  }
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) {
      throw new Error(`STARCODE_QUALITY_CONFIG_UNKNOWN_KEY: ${label}.${key}`);
    }
  }
}

function requireText(val: unknown, label: string, minLen: number): string {
  if (
    typeof val !== 'string' ||
    val.trim().length < minLen ||
    val.includes('\0')
  ) {
    throw new Error(`STARCODE_QUALITY_CONFIG_INVALID: ${label}`);
  }
  return val.trim();
}

function parsePositiveMetric(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    throw new Error('STARCODE_QUALITY_METRIC_INVALID');
  }
  return val;
}
