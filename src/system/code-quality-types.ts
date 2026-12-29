export type QualitySeverity = 'P0' | 'P1' | 'P2';
export type QualityFailOn = QualitySeverity | 'none';
export type QualityScopeMode = 'all' | 'changed';

export type QualityLanguage =
  | 'typescript'
  | 'javascript'
  | 'vue'
  | 'rust'
  | 'python'
  | 'svelte'
  | 'go'
  | 'css'
  | 'other';

export type QualityRuleId =
  | 'file-size'
  | 'function-length'
  | 'max-nesting'
  | 'max-params'
  | 'cyclomatic-complexity'
  | 'component-size'
  | 'hook-sprawl'
  | 'hook-deps-length'
  | 'duplicate-code'
  | 'unused-import'
  | 'empty-catch'
  | 'unreachable-code'
  | 'dependency-security'
  | 'waiver-expired'
  | 'toolchain-check'
  | 'coverage-threshold';

export type QualityCategory =
  | 'size'
  | 'complexity'
  | 'component'
  | 'duplication'
  | 'dead-code'
  | 'security'
  | 'governance'
  | 'toolchain';

export type QualityDisposition = 'new' | 'regressed' | 'baselined' | 'waived';

export interface RawQualityFinding {
  ruleId: QualityRuleId;
  category: QualityCategory;
  severity: QualitySeverity;
  file: string;
  line: number;
  endLine?: number;
  symbol?: string;
  metric: number;
  threshold: number;
  message: string;
  suggestion: string;
}

export interface QualityFinding extends RawQualityFinding {
  id: string;
  disposition: QualityDisposition;
  baselineMetric?: number;
  waiverId?: string;
}

export interface QualityThresholds {
  maxFileLinesWarn: number;
  maxFileLinesError: number;
  maxFileLinesCritical: number;
  maxFunctionLines: number;
  maxFunctionLinesCritical: number;
  maxNestingDepth: number;
  maxNestingDepthCritical: number;
  maxParameters: number;
  maxParametersCritical: number;
  maxCyclomaticComplexity: number;
  maxCyclomaticComplexityCritical: number;
  maxComponentLines: number;
  maxComponentLinesCritical: number;
  maxHooksPerComponent: number;
  maxHooksPerComponentCritical: number;
  maxUseStatePerComponent: number;
  maxUseStatePerComponentCritical: number;
  maxUseEffectPerComponent: number;
  maxUseEffectPerComponentCritical: number;
  maxHookDependencies: number;
  maxHookDependenciesError: number;
  minDuplicateLines: number;
  minDuplicateTokens: number;
  maxDuplicationPercent: number;
}

export const DEFAULT_QUALITY_THRESHOLDS: Readonly<QualityThresholds> = {
  maxFileLinesWarn: 800,
  maxFileLinesError: 1200,
  maxFileLinesCritical: 2500,
  maxFunctionLines: 60,
  maxFunctionLinesCritical: 200,
  maxNestingDepth: 3,
  maxNestingDepthCritical: 6,
  maxParameters: 4,
  maxParametersCritical: 7,
  maxCyclomaticComplexity: 15,
  maxCyclomaticComplexityCritical: 30,
  maxComponentLines: 300,
  maxComponentLinesCritical: 800,
  maxHooksPerComponent: 15,
  maxHooksPerComponentCritical: 30,
  maxUseStatePerComponent: 10,
  maxUseStatePerComponentCritical: 25,
  maxUseEffectPerComponent: 6,
  maxUseEffectPerComponentCritical: 15,
  maxHookDependencies: 8,
  maxHookDependenciesError: 14,
  minDuplicateLines: 18,
  minDuplicateTokens: 90,
  maxDuplicationPercent: 10,
};

export interface QualityWaiver {
  id: string;
  ruleId: Exclude<QualityRuleId, 'waiver-expired'>;
  path: string;
  symbol?: string;
  maxMetric?: number;
  reason: string;
  approvedBy: string;
  createdAt?: string;
  expiresAt: string;
}

export type QualityToolDimension =
  | 'lint'
  | 'format'
  | 'typecheck'
  | 'build'
  | 'test'
  | 'coverage'
  | 'security_audit';

export const QUALITY_TOOL_DIMENSIONS: readonly QualityToolDimension[] = [
  'lint',
  'format',
  'typecheck',
  'build',
  'test',
  'coverage',
  'security_audit',
];

export type QualityToolStatus =
  | 'passed'
  | 'failed'
  | 'configured_not_run'
  | 'unconfigured'
  | 'tool_unavailable'
  | 'not_applicable';

export interface QualityToolOverride {
  argv?: string[];
  disabled?: boolean;
  reason?: string;
}

export interface QualityGatePolicy {
  failOn: QualityFailOn;
  requiredTools: QualityToolDimension[];
  failOnMissingRequiredTools: boolean;
  minCoveragePercent: number | null;
}

export interface QualityPolicyConfig {
  schemaVersion: 1;
  thresholds: QualityThresholds;
  gate: QualityGatePolicy;
  include: string[];
  exclude: string[];
  waivers: QualityWaiver[];
  tools: Partial<Record<QualityToolDimension, QualityToolOverride>>;
}

export interface QualityBaselineEntry {
  key: string;
  ruleId: QualityRuleId;
  file: string;
  symbol: string | null;
  metric: number;
  severity: QualitySeverity;
  recordedAt: string;
}

export interface QualityBaselineFile {
  schemaVersion: 1;
  generatedAt: string;
  reason: string;
  entries: QualityBaselineEntry[];
  summary: {
    totalEntries: number;
    filesWithDebt: number;
  };
}

export interface QualityToolCheckResult {
  dimension: QualityToolDimension;
  ecosystem: string;
  status: QualityToolStatus;
  argv: string[] | null;
  exitCode: number | null;
  durationMs: number | null;
  detail: string;
  coveragePercent?: number;
}

export interface MandatoryReviewTarget {
  file: string;
  lines: number;
  maxFunctionLines: number;
  maxHookCount: number;
  baselined: boolean;
  reasons: string[];
}

export interface FileQualitySummary {
  file: string;
  language: QualityLanguage;
  lines: number;
  functionCount: number;
  maxFunctionLines: number;
  maxNestingDepth: number;
  maxParameters: number;
  maxCyclomaticComplexity: number;
  maxHookCount: number;
  maxUseStateCount: number;
  maxUseEffectCount: number;
}

export interface QualityCoverageGap {
  dimension: string;
  status: 'unconfigured' | 'tool_unavailable' | 'configured_not_run';
  detail: string;
}

export interface QualityReport {
  schemaVersion: 1;
  generatedAt: string;
  scope: QualityScopeMode;
  baseRef: string | null;
  configPath: string | null;
  baselinePath: string | null;
  filesScanned: number;
  languagesDetected: QualityLanguage[];
  duplication: {
    duplicatedLines: number;
    totalCodeLines: number;
    percent: number;
    clonePairs: number;
  };
  summary: {
    totalFindings: number;
    blockingFindings: number;
    newFindings: number;
    regressedFindings: number;
    baselinedFindings: number;
    waivedFindings: number;
    bySeverity: Record<QualitySeverity, number>;
    activeBySeverity: Record<QualitySeverity, number>;
  };
  gate: {
    failOn: QualityFailOn;
    passed: boolean;
    blockingCount: number;
    reasons: string[];
  };
  findings: QualityFinding[];
  activeWaivers: Array<{
    id: string;
    ruleId: QualityRuleId;
    path: string;
    symbol?: string;
    reason: string;
    approvedBy: string;
    expiresAt: string;
    matchedCount: number;
  }>;
  expiredWaivers: Array<{
    id: string;
    ruleId: QualityRuleId;
    path: string;
    approvedBy: string;
    expiresAt: string;
  }>;
  mandatoryReviewTargets: MandatoryReviewTarget[];
  toolChecks: QualityToolCheckResult[];
  coverageGaps: QualityCoverageGap[];
}

export const QUALITY_SEVERITY_RANK: Readonly<Record<QualitySeverity, number>> =
  {
    P0: 0,
    P1: 1,
    P2: 2,
  };

export function severityMeetsFailOn(
  severity: QualitySeverity,
  failOn: QualityFailOn,
): boolean {
  if (failOn === 'none') return false;
  return QUALITY_SEVERITY_RANK[severity] <= QUALITY_SEVERITY_RANK[failOn];
}
