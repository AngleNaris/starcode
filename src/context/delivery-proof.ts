import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { verifyQualityProbeReceipt } from '../commands/quality.js';
import { executionCommandDigest } from '../runtime/execution-runner.js';
import { readSession } from '../runtime/session.js';
import type { MandatoryReviewTarget } from '../system/code-quality-types.js';
import { runCodeQualityCheck } from '../system/code-quality.js';
import {
  type DetectOptionalSkillsOptions,
  type OptionalSkillSource,
  detectInstalledOptionalSkills,
} from '../system/installed-skills.js';
import {
  computeKflSkillDigest,
  computeKflToolDigest,
} from '../system/kfl-digest.js';
import { localBytes } from '../system/managed-probe.js';
import { nativeArgv, nativeCounts } from '../system/native-tests.js';
import { nodeTestReport } from '../system/node-tests.js';
import { assertNonblankPng } from '../system/probe-image.js';
import {
  packagedVitestLauncherPath,
  packagedVitestReporterPath,
} from '../system/tdd-evidence.js';
import { verifyWpf } from '../system/wpf.js';
import { xunitReport } from '../system/xunit.js';
import {
  assertInteractionKind,
  cosmeticOnly,
  frontendSource,
  interactionClues,
  viewSource,
} from './interaction-coverage.js';
import { assertKnownKeys, assertRecord } from './validation.js';

export type ReviewIndependenceLevel =
  | 'local_session_only'
  | 'external_attested';

export const LOCAL_REVIEWER_INDEPENDENCE_BOUNDARY =
  'Local --reviewer-name session only separates sessionId and actorId on the same host/write boundary; no external write-isolated reviewer endpoint is attached, and independence is not cryptographically or process-isolation verified.';

export interface ExternalReviewAttestation {
  schemaVersion: 1;
  verifierId: string;
  attestationType: string;
  keyId: string;
  signature: string;
  issuedAt: string;
}

export interface ExternalReviewAttestationVerifier {
  verify(input: {
    root: string;
    proof: DeliveryProof;
    attestation: ExternalReviewAttestation;
  }): Promise<{ verified: boolean; reason?: string }>;
}

export interface DeliveryProofReviewAssessment {
  kflCoverage?: { complete: boolean; gaps: unknown[] };
  qualityGate?: {
    verifiedFromReceipt: boolean;
    blockingCount: number;
    mandatoryReviewTargets: MandatoryReviewTarget[];
  };
  independenceLevel: ReviewIndependenceLevel;
  independenceVerified: boolean;
  isolationBoundary:
    | 'same_host_same_write_permission'
    | 'external_attested_verifier';
  boundaryNotice: string;
  reviewerActorId: string;
  reviewerSessionId: string;
  externalAttestationVerifierId: string | null;
}

export interface ProofFile {
  path: string;
  sha256: string;
}

export interface KflReceipt {
  adapter?: 'wpf';
  manifest?: string;
  skillDigest: string;
  toolDigest: string;
  runDirectory: string;
  report: ProofFile;
  skillSource?: Exclude<OptionalSkillSource, 'none'>;
  outputRoot?: string;
  projectShadowsIgnored?: string[];
}

export interface DeliveryProof {
  version: 1;
  head: string;
  changeDigest: string;
  executorActorId: string;
  reviewerActorId: string;
  reviewerSessionId: string;
  reviewIndependence?: ReviewIndependenceLevel;
  externalAttestation?: ExternalReviewAttestation;
  review: ProofFile;
  components: Array<{
    id: string;
    paths: string[];
    kind: 'logic' | 'ui';
    states: string[];
    uiCoverage?:
      | { staticReason: string }
      | { interactions: { state: string; surfaces: string[] }[] };
  }>;
  tests: Array<{ component: string; state: string; report: ProofFile }>;
  screenshots: Array<{
    component: string;
    state: string;
    viewport?: { width: number; height: number };
    theme?: string | null;
    image: ProofFile;
  }>;
  kfl: null | (KflReceipt & { grid?: KflReceipt });
  quality?: ProofFile | null;
}

export interface VerifyDeliveryProofInput {
  proof: DeliveryProof | undefined;
  head: string | null;
  changeDigest: string;
  executorActorId: string | null;
  uiRequired?: boolean;
  changedPaths?: string[];
  readBaseSource?: (file: string) => Promise<string | undefined>;
  /**
   * Controlled opt-in to trust a project-local KFL skill when explicitly
   * approved. Defaults to false (host-only trust root).
   */
  allowProjectKfl?: boolean;
  optionalSkillsOptions?: DetectOptionalSkillsOptions;
  /**
   * Pluggable verifier for externally attested, write-isolated review receipts.
   * Required whenever proof.externalAttestation is supplied.
   */
  externalReviewVerifier?: ExternalReviewAttestationVerifier;
}

const digest = (data: Buffer) =>
  createHash('sha256').update(data).digest('hex');

const text = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new Error('STARCODE_PROOF_TEXT_REQUIRED');
  return value;
};

function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(
  baseDir: string,
  candidate: string,
  allowEqual = false,
): boolean {
  const rel = path.relative(
    normalizePathForCompare(baseDir),
    normalizePathForCompare(candidate),
  );
  if (rel === '' || rel === '.') return allowEqual;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length)
    throw new Error('STARCODE_PROOF_LIST_REQUIRED');
  const values = value.map(text);
  if (new Set(values).size !== values.length)
    throw new Error('STARCODE_PROOF_DUPLICATE');
  return values;
}

function proofViewport(value: unknown) {
  assertRecord(value, 'viewport');
  if (
    ![value.width, value.height].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
    )
  )
    throw new Error('STARCODE_PROOF_VIEWPORT_INVALID');
  return { width: Number(value.width), height: Number(value.height) };
}

function file(value: unknown): ProofFile {
  assertRecord(value, 'proof file');
  assertKnownKeys(value, ['path', 'sha256'], 'proof file');
  if (!/^[a-f0-9]{64}$/.test(String(value.sha256)))
    throw new Error('STARCODE_PROOF_HASH_INVALID');
  return { path: text(value.path), sha256: String(value.sha256) };
}

function parseExternalAttestation(value: unknown): ExternalReviewAttestation {
  assertRecord(value, 'external review attestation');
  assertKnownKeys(
    value,
    [
      'schemaVersion',
      'verifierId',
      'attestationType',
      'keyId',
      'signature',
      'issuedAt',
    ],
    'external review attestation',
  );
  if (value.schemaVersion !== 1)
    throw new Error('STARCODE_EXTERNAL_REVIEW_ATTESTATION_INVALID');
  const issuedAt = text(value.issuedAt);
  if (Number.isNaN(Date.parse(issuedAt)))
    throw new Error('STARCODE_EXTERNAL_REVIEW_ATTESTATION_INVALID');
  return {
    schemaVersion: 1,
    verifierId: text(value.verifierId),
    attestationType: text(value.attestationType),
    keyId: text(value.keyId),
    signature: text(value.signature),
    issuedAt,
  };
}

function parseReceipt(value: unknown): KflReceipt {
  assertRecord(value, 'KFL receipt');
  assertKnownKeys(
    value,
    [
      'skillDigest',
      'toolDigest',
      'runDirectory',
      'report',
      'skillSource',
      'outputRoot',
      'projectShadowsIgnored',
      'adapter',
      'manifest',
    ],
    'KFL receipt',
  );
  let skillSource: Exclude<OptionalSkillSource, 'none'> | undefined;
  if (
    (value.adapter !== undefined && value.adapter !== 'wpf') ||
    (value.adapter === 'wpf') !== (value.manifest !== undefined)
  )
    throw new Error('STARCODE_KFL_INPUT_INVALID');
  if (value.skillSource !== undefined) {
    if (value.skillSource !== 'host' && value.skillSource !== 'project') {
      throw new Error('STARCODE_PROOF_TEXT_REQUIRED');
    }
    skillSource = value.skillSource;
  }
  const outputRoot =
    value.outputRoot !== undefined ? text(value.outputRoot) : undefined;
  const projectShadowsIgnored =
    value.projectShadowsIgnored !== undefined
      ? strings(value.projectShadowsIgnored)
      : undefined;
  return {
    skillDigest: text(value.skillDigest),
    ...(value.adapter === 'wpf'
      ? { adapter: 'wpf', manifest: text(value.manifest) }
      : {}),
    toolDigest: text(value.toolDigest),
    runDirectory: text(value.runDirectory),
    report: file(value.report),
    ...(skillSource !== undefined ? { skillSource } : {}),
    ...(outputRoot !== undefined ? { outputRoot } : {}),
    ...(projectShadowsIgnored !== undefined ? { projectShadowsIgnored } : {}),
  };
}

export function parseDeliveryProof(value: unknown): DeliveryProof {
  assertRecord(value, 'delivery proof');
  assertKnownKeys(
    value,
    [
      'version',
      'head',
      'changeDigest',
      'executorActorId',
      'reviewerActorId',
      'reviewerSessionId',
      'reviewIndependence',
      'externalAttestation',
      'review',
      'components',
      'tests',
      'screenshots',
      'kfl',
      'quality',
    ],
    'delivery proof',
  );
  if (
    value.version !== 1 ||
    !/^[a-f0-9]{40,64}$/.test(String(value.head)) ||
    !/^sha256:[a-f0-9]{64}$/.test(String(value.changeDigest))
  )
    throw new Error('STARCODE_PROOF_BINDING_INVALID');
  if (
    !Array.isArray(value.components) ||
    !value.components.length ||
    !Array.isArray(value.tests) ||
    !value.tests.length ||
    !Array.isArray(value.screenshots)
  )
    throw new Error('STARCODE_PROOF_COVERAGE_REQUIRED');
  let reviewIndependence: ReviewIndependenceLevel | undefined;
  if (value.reviewIndependence !== undefined) {
    if (
      value.reviewIndependence !== 'local_session_only' &&
      value.reviewIndependence !== 'external_attested'
    ) {
      throw new Error('STARCODE_REVIEW_INDEPENDENCE_MISREPRESENTED');
    }
    reviewIndependence = value.reviewIndependence;
  }
  const externalAttestation =
    value.externalAttestation !== undefined
      ? parseExternalAttestation(value.externalAttestation)
      : undefined;
  const components: DeliveryProof['components'] = value.components.map(
    (item) => {
      assertRecord(item, 'affected component');
      assertKnownKeys(
        item,
        ['id', 'paths', 'kind', 'states', 'uiCoverage'],
        'affected component',
      );
      if (item.kind !== 'logic' && item.kind !== 'ui')
        throw new Error('STARCODE_PROOF_COMPONENT_KIND_INVALID');
      const states = strings(item.states);
      const coverage = item.uiCoverage;
      let uiCoverage: DeliveryProof['components'][number]['uiCoverage'];
      if (coverage !== undefined) {
        assertRecord(coverage, 'UI coverage');
        assertKnownKeys(
          coverage,
          ['staticReason', 'interactions'],
          'UI coverage',
        );
        if (item.kind !== 'ui' || Object.keys(coverage).length !== 1)
          throw new Error('STARCODE_UI_COVERAGE_INVALID');
        if ('staticReason' in coverage) {
          uiCoverage = { staticReason: text(coverage.staticReason) };
        } else {
          if (
            !Array.isArray(coverage.interactions) ||
            !coverage.interactions.length
          )
            throw new Error('STARCODE_UI_COVERAGE_INVALID');
          const interactions = coverage.interactions.map((entry: unknown) => {
            assertRecord(entry, 'UI interaction');
            assertKnownKeys(entry, ['state', 'surfaces'], 'UI interaction');
            const state = text(entry.state);
            const surfaces = strings(entry.surfaces);
            if (
              !states.includes(state) ||
              surfaces.some((id) => !/^[a-z][a-z0-9-]{0,79}$/.test(id))
            )
              throw new Error('STARCODE_UI_COVERAGE_INVALID');
            return { state, surfaces };
          });
          if (
            new Set(interactions.map((entry) => entry.state)).size !==
            interactions.length
          )
            throw new Error('STARCODE_UI_COVERAGE_INVALID');
          uiCoverage = { interactions };
        }
      }
      return {
        id: text(item.id),
        paths: strings(item.paths),
        kind: item.kind,
        states,
        ...(uiCoverage ? { uiCoverage } : {}),
      };
    },
  );
  if (new Set(components.map((c) => c.id)).size !== components.length)
    throw new Error('STARCODE_PROOF_DUPLICATE');
  const tests = value.tests.map((item) => {
    assertRecord(item, 'proof test');
    assertKnownKeys(item, ['component', 'state', 'report'], 'proof test');
    return {
      component: text(item.component),
      state: text(item.state),
      report: file(item.report),
    };
  });
  const screenshots = value.screenshots.map((item) => {
    assertRecord(item, 'proof screenshot');
    assertKnownKeys(
      item,
      ['component', 'state', 'image', 'viewport', 'theme'],
      'proof screenshot',
    );
    return {
      component: text(item.component),
      state: text(item.state),
      ...(item.viewport === undefined
        ? {}
        : { viewport: proofViewport(item.viewport) }),
      ...(item.theme === undefined
        ? {}
        : { theme: item.theme === null ? null : text(item.theme) }),
      image: file(item.image),
    };
  });
  let kfl: DeliveryProof['kfl'] = null;
  if (value.kfl !== null) {
    assertRecord(value.kfl, 'KFL probe');
    const { grid, ...receipt } = value.kfl;
    kfl = parseReceipt(receipt);
    if (grid !== undefined) {
      kfl.grid = parseReceipt(grid);
      if (kfl.adapter || kfl.grid.adapter)
        throw new Error('STARCODE_KFL_INPUT_INVALID');
    }
  }
  let quality: DeliveryProof['quality'];
  if (value.quality !== undefined) {
    quality = value.quality === null ? null : file(value.quality);
  }
  return {
    version: 1,
    head: String(value.head),
    changeDigest: String(value.changeDigest),
    executorActorId: text(value.executorActorId),
    reviewerActorId: text(value.reviewerActorId),
    reviewerSessionId: text(value.reviewerSessionId),
    ...(reviewIndependence !== undefined ? { reviewIndependence } : {}),
    ...(externalAttestation !== undefined ? { externalAttestation } : {}),
    review: file(value.review),
    components,
    tests,
    screenshots,
    kfl,
    ...(quality !== undefined ? { quality } : {}),
  };
}

export async function proofFileBytes(
  root: string,
  ref: ProofFile,
  maxBytes = 16 * 1024 * 1024,
): Promise<Buffer> {
  const bytes = await localBytes(root, ref.path, maxBytes);
  if (digest(bytes) !== ref.sha256)
    throw new Error('STARCODE_PROOF_FILE_CHANGED');
  return bytes;
}

async function assertAffectedInteractionCoverage(
  root: string,
  components: DeliveryProof['components'],
  changedPaths: string[],
  readBaseSource?: VerifyDeliveryProofInput['readBaseSource'],
) {
  const byPath = new Map<string, string[]>();
  for (const file of new Set(changedPaths)) {
    if (!frontendSource.test(file)) continue;
    const declaredUi = components.some(
      (component) => component.kind === 'ui' && component.paths.includes(file),
    );
    if (
      !declaredUi &&
      (/(?:^|\/)(?:__tests__|__fixtures__|fixtures)(?:\/|$)/.test(file) ||
        /\.(?:test|spec)\.[^.]+$/i.test(file))
    )
      continue;
    try {
      const bytes = await localBytes(root, file, 2 * 1024 * 1024);
      const source = bytes.toString('utf8');
      const clues = interactionClues(source);
      const claimedStatic = components.some(
        (component) =>
          component.paths.includes(file) &&
          component.uiCoverage &&
          'staticReason' in component.uiCoverage,
      );
      const before =
        clues.length && claimedStatic
          ? await readBaseSource?.(file)
          : undefined;
      byPath.set(
        file,
        before !== undefined && cosmeticOnly(file, before, source) ? [] : clues,
      );
    } catch (error) {
      // Deleted sources have no reachable state to exercise. Other read failures
      // (including links) must not turn into a "no interaction" decision.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const missing: string[] = [];
  for (const [file, clues] of byPath) {
    if (!clues.length && !viewSource.test(file)) continue;
    if (!components.some((c) => c.kind === 'ui' && c.paths.includes(file)))
      missing.push(
        `${file} (declare as UI${clues.length ? `: ${clues.join(', ')}` : ''})`,
      );
  }
  const changed = new Set(changedPaths);
  for (const component of components) {
    if (
      component.kind !== 'ui' ||
      !component.paths.some((file) => changed.has(file))
    )
      continue;
    const coverage = component.uiCoverage;
    const covered = new Set(
      coverage && 'interactions' in coverage
        ? coverage.interactions.flatMap((entry) => entry.surfaces)
        : [],
    );
    if (
      coverage &&
      'interactions' in coverage &&
      component.states.every((state) =>
        coverage.interactions.some((entry) => entry.state === state),
      )
    )
      missing.push(
        `${component.id}: include an independent initial capture for comparison`,
      );
    for (const file of component.paths)
      for (const clue of byPath.get(file) ?? [])
        if (!covered.has(clue))
          missing.push(`${component.id}: ${file} [${clue}]`);
    if (!coverage)
      missing.push(
        `${component.id}: declare interactions or an audited staticReason`,
      );
  }
  if (missing.length)
    throw new Error(
      `STARCODE_UI_INTERACTION_COVERAGE_MISSING: ${missing.join('; ')}`,
    );
}

export { assertNonblankPng };

/**
 * Re-reads artifacts on every completion and returns an honest assessment of
 * the reviewer independence boundary (distinguishing local_session_only from
 * externally attested write-isolated review verifiers).
 */
export async function evaluateDeliveryProof(
  root: string,
  input: VerifyDeliveryProofInput,
): Promise<DeliveryProofReviewAssessment> {
  if (!input.proof) throw new Error('STARCODE_DELIVERY_PROOF_REQUIRED');
  const proof = parseDeliveryProof(input.proof);
  const coveredPaths = new Set(
    proof.components.flatMap((component) => component.paths),
  );
  if (input.changedPaths?.some((file) => !coveredPaths.has(file)))
    throw new Error('STARCODE_AFFECTED_COMPONENT_MISSING');
  for (const file of coveredPaths) {
    if (
      path.isAbsolute(file) ||
      file.includes('\\') ||
      file
        .split('/')
        .some((part) => !part || part === '..' || part.includes(':'))
    )
      throw new Error('STARCODE_COMPONENT_PATH_INVALID');
  }
  if (
    proof.head !== input.head ||
    proof.changeDigest !== input.changeDigest ||
    proof.executorActorId !== input.executorActorId
  )
    throw new Error('STARCODE_DELIVERY_PROOF_STALE');
  const reviewer = await readSession(root, proof.reviewerSessionId);
  if (
    !reviewer ||
    reviewer.actorId !== proof.reviewerActorId ||
    proof.reviewerActorId === proof.executorActorId
  )
    throw new Error('STARCODE_INDEPENDENT_REVIEW_REQUIRED');
  const review = JSON.parse(
    (await proofFileBytes(root, proof.review)).toString('utf8'),
  );
  if (
    review.head !== proof.head ||
    review.changeDigest !== proof.changeDigest ||
    review.reviewerActorId !== proof.reviewerActorId ||
    review.status !== 'passed' ||
    !Array.isArray(review.findings) ||
    review.findings.length
  )
    throw new Error('STARCODE_INDEPENDENT_REVIEW_STALE');

  const reviewAssessment = await evaluateReviewIndependence(
    root,
    proof,
    review,
    input.externalReviewVerifier,
  );
  reviewAssessment.qualityGate = await evaluateDeliveryQualityGate(
    root,
    proof,
    input.changedPaths,
  );

  const ui = proof.components.filter(
    (c) =>
      c.kind === 'ui' ||
      c.paths.some((p) => /\.(vue|svelte|tsx|jsx|html|css|scss)$/i.test(p)),
  );
  if (input.uiRequired && !ui.length)
    throw new Error('STARCODE_UI_COMPONENT_REQUIRED');
  await assertAffectedInteractionCoverage(
    root,
    proof.components,
    input.changedPaths ?? [],
    input.readBaseSource,
  );
  const seen = new Set<string>();
  const trxIds = new Set<string>();
  const nodeRuns = new Set<string>();
  for (const component of proof.components)
    for (const state of component.states) {
      const reports = proof.tests.filter(
        (t) => t.component === component.id && t.state === state,
      );
      if (!reports.length) throw new Error('STARCODE_STATE_TEST_REQUIRED');
      for (const test of reports) {
        const report = JSON.parse(
          (await proofFileBytes(root, test.report)).toString('utf8'),
        );
        if (
          ![1, 2, 3, 4].includes(report.version) ||
          report.head !== proof.head ||
          report.changeDigest !== proof.changeDigest ||
          report.component !== component.id ||
          report.state !== state ||
          (report.version === 1 &&
            (!Array.isArray(report.tests) || !report.tests.length))
        )
          throw new Error('STARCODE_TEST_REPORT_INVALID');
        if (!report.execution?.directory || !report.execution.rawReport)
          throw new Error('STARCODE_TEST_EXECUTION_REQUIRED');
        if (report.version === 4) {
          const directory = report.execution.directory;
          const expected = await nodeTestReport(
            await realpath(root),
            directory,
            {
              head: proof.head,
              changeDigest: proof.changeDigest,
              component: component.id,
              state,
            },
            report,
          );
          if (
            test.report.path !== `${directory}/report.json` ||
            !isDeepStrictEqual(report, expected)
          )
            throw new Error('STARCODE_TEST_EXECUTION_INVALID');
          const run = expected.execution.identity.runId;
          if (nodeRuns.has(run)) throw new Error('STARCODE_NODE_TEST_REPLAY');
          nodeRuns.add(run);
          continue;
        }
        if (report.version === 3) {
          const directory = report.execution.directory;
          const expected = await xunitReport(
            await realpath(root),
            directory,
            {
              head: proof.head,
              changeDigest: proof.changeDigest,
              component: component.id,
              state,
            },
            report,
          );
          if (
            test.report.path !== `${directory}/report.json` ||
            !isDeepStrictEqual(report, expected)
          )
            throw new Error('STARCODE_TEST_EXECUTION_INVALID');
          if (trxIds.has(expected.trxId))
            throw new Error('STARCODE_TRX_REPLAY');
          trxIds.add(expected.trxId);
          continue;
        }
        const raw = JSON.parse(
          (
            await proofFileBytes(root, file(report.execution.rawReport))
          ).toString('utf8'),
        );
        const request = JSON.parse(
          (
            await localBytes(
              root,
              path.posix.join(report.execution.directory, 'request.json'),
              1024 * 1024,
            )
          ).toString('utf8'),
        );
        const result = JSON.parse(
          (
            await localBytes(
              root,
              path.posix.join(report.execution.directory, 'result.json'),
              1024 * 1024,
            )
          ).toString('utf8'),
        );
        if (report.version === 2) {
          if (
            !['cargo', 'pytest'].includes(report.adapter) ||
            path.resolve(request.projectRoot) !== path.resolve(root) ||
            !/^\.starcode\/local\/test-probes\/[a-f0-9-]+$/.test(
              report.execution.directory,
            ) ||
            test.report.path !== `${report.execution.directory}/report.json` ||
            report.execution.rawReport.path !==
              `${report.execution.directory}/result.json` ||
            JSON.stringify(nativeArgv(report.adapter)) !==
              JSON.stringify(request.argv) ||
            request.env?.STARCODE_TEST_HEAD !== proof.head ||
            request.env?.STARCODE_TEST_CHANGE !== proof.changeDigest ||
            request.env?.STARCODE_TEST_COMPONENT !== component.id ||
            request.env?.STARCODE_TEST_STATE !== state ||
            !result.started ||
            !result.cleanupConfirmed ||
            result.outputTruncated ||
            result.status !== 'succeeded' ||
            result.exitCode !== 0 ||
            result.identity?.runId !== request.runId ||
            result.identity?.executorId !== request.executorId ||
            result.identity?.commandDigest !== request.commandDigest ||
            request.commandDigest !==
              executionCommandDigest(root, request.argv, request.timeoutMs) ||
            JSON.stringify(nativeCounts(report.adapter, result.stdout)) !==
              JSON.stringify(report.counts)
          )
            throw new Error('STARCODE_TEST_EXECUTION_INVALID');
          continue;
        }
        const reporter = packagedVitestReporterPath();
        const runner = path.join(path.dirname(reporter), 'vitest-runner.js');
        if (
          path.resolve(request.argv?.[0] ?? '') !==
            path.resolve(process.execPath) ||
          path.resolve(request.argv?.[1] ?? '') !==
            packagedVitestLauncherPath() ||
          path.resolve(raw.producer ?? '') !== reporter ||
          path.resolve(raw.runner ?? '') !== runner
        )
          throw new Error('STARCODE_TEST_PRODUCER_REQUIRED');
        if (
          result.status !== 'succeeded' ||
          result.exitCode !== 0 ||
          !result.started ||
          !result.cleanupConfirmed ||
          raw.reason !== 'passed' ||
          raw.collectionErrors !== 0 ||
          raw.unhandledErrors !== 0 ||
          raw.runId !== request.runId ||
          raw.executorId !== request.executorId ||
          result.identity?.executorId !== raw.executorId ||
          result.identity?.runId !== raw.runId ||
          result.identity?.commandDigest !== request.commandDigest ||
          request.commandDigest !==
            executionCommandDigest(
              request.projectRoot,
              request.argv,
              request.timeoutMs,
            ) ||
          path.resolve(request.env?.STARCODE_VITEST_REPORT ?? '') !==
            path.resolve(root, report.execution.rawReport.path)
        )
          throw new Error('STARCODE_TEST_EXECUTION_INVALID');
        if (
          !Array.isArray(raw.tests) ||
          JSON.stringify(
            raw.tests.map(
              (t: {
                name: string;
                status: string;
                assertionCount: number;
              }) => ({
                name: t.name,
                status: t.status,
                assertions: t.assertionCount ?? 0,
              }),
            ),
          ) !== JSON.stringify(report.tests)
        )
          throw new Error('STARCODE_TEST_ASSERTION_COUNT_MISMATCH');
        let passed = 0;
        let assertions = 0;
        for (const row of report.tests) {
          if (
            !row.name ||
            !['passed', 'skipped'].includes(row.status) ||
            !Number.isSafeInteger(row.assertions) ||
            row.assertions < 0
          )
            throw new Error('STARCODE_TEST_REPORT_FAILED');
          if (row.status === 'passed') {
            passed++;
            assertions += row.assertions;
          }
        }
        if (!passed || !assertions)
          throw new Error('STARCODE_REAL_ASSERTIONS_REQUIRED');
      }
      if (ui.includes(component)) {
        const shots = proof.screenshots.filter(
          (s) => s.component === component.id && s.state === state,
        );
        if (!shots.length) throw new Error('STARCODE_SCREENSHOT_REQUIRED');
        for (const shot of shots) {
          const bytes = await proofFileBytes(root, shot.image);
          const hash = digest(assertNonblankPng(bytes).data);
          if (seen.has(hash)) throw new Error('STARCODE_SCREENSHOT_REUSED');
          seen.add(hash);
        }
      }
    }
  if (!ui.length && proof.kfl?.adapter === 'wpf')
    throw new Error('STARCODE_UI_COMPONENT_REQUIRED');
  if (!ui.length) return reviewAssessment;

  const allowProjectKfl = input.allowProjectKfl === true;
  const installed = await detectInstalledOptionalSkills(root, {
    ...input.optionalSkillsOptions,
    trustPolicy: allowProjectKfl ? 'host_first' : 'host_only',
  });
  const kfl = installed.skills.find((s) => s.name === 'kasidia-frontend-law');
  if (proof.kfl?.adapter === 'wpf') {
    if (!kfl?.installed || !kfl.skillFile || kfl.source !== 'host')
      throw new Error('STARCODE_WPF_HOST_REQUIRED');
    await verifyWpf(root, kfl.skillFile, proof, ui, proof.kfl);
    reviewAssessment.kflCoverage = { complete: true, gaps: [] };
    return reviewAssessment;
  }
  if (!kfl) return reviewAssessment;
  if (!kfl.installed || !kfl.skillFile || kfl.source === 'none') {
    if (kfl.status === 'symlink_rejected')
      throw new Error('STARCODE_KFL_SYMLINK_REJECTED');
    if (kfl.status === 'unreadable') throw new Error('STARCODE_KFL_UNREADABLE');
    if (kfl.status === 'incomplete') throw new Error('STARCODE_KFL_INCOMPLETE');
    if (kfl.projectShadow.detected && !allowProjectKfl)
      throw new Error('STARCODE_KFL_PROJECT_SHADOW_REJECTED');
    return reviewAssessment;
  }
  if (kfl.source === 'project' && !allowProjectKfl)
    throw new Error('STARCODE_KFL_PROJECT_SHADOW_REJECTED');
  if (!proof.kfl) throw new Error('STARCODE_KFL_PROBE_REQUIRED');
  if (
    proof.kfl.skillSource !== undefined &&
    proof.kfl.skillSource !== kfl.source
  )
    throw new Error('STARCODE_KFL_PROJECT_SHADOW_REJECTED');
  if (proof.kfl.skillSource === 'project' && !allowProjectKfl)
    throw new Error('STARCODE_KFL_PROJECT_SHADOW_REJECTED');

  const rootReal = await realpath(root);
  const manifest = await verifyKflReceipt(
    root,
    rootReal,
    proof.kfl,
    kfl.skillFile,
    kfl.probes?.interaction,
    kfl.source,
    false,
    ui.some(
      (component) =>
        component.uiCoverage && 'interactions' in component.uiCoverage,
    ),
  );
  const report = JSON.parse(
    (await proofFileBytes(root, proof.kfl.report)).toString(),
  );
  const expectedOutputRootAbs = path.join(
    rootReal,
    proof.kfl.runDirectory,
    'output',
  );
  reviewAssessment.kflCoverage = verifyInteraction(
    rootReal,
    expectedOutputRootAbs,
    report,
    ui,
    proof.screenshots,
    manifest,
  );
  if (proof.kfl.grid) {
    if (
      proof.kfl.grid.skillSource !== undefined &&
      proof.kfl.grid.skillSource !== kfl.source
    )
      throw new Error('STARCODE_KFL_PROJECT_SHADOW_REJECTED');
    if (proof.kfl.grid.skillSource === 'project' && !allowProjectKfl)
      throw new Error('STARCODE_KFL_PROJECT_SHADOW_REJECTED');
    await verifyKflReceipt(
      root,
      rootReal,
      proof.kfl.grid,
      kfl.skillFile,
      kfl.probes?.grid,
      kfl.source,
      true,
    );
  }
  return reviewAssessment;
}

async function evaluateDeliveryQualityGate(
  root: string,
  proof: DeliveryProof,
  changedPaths: string[] | undefined,
): Promise<NonNullable<DeliveryProofReviewAssessment['qualityGate']>> {
  let receiptTargets: NonNullable<
    DeliveryProofReviewAssessment['qualityGate']
  >['mandatoryReviewTargets'] = [];
  let verifiedFromReceipt = false;
  if (proof.quality) {
    const receiptReport = await verifyQualityProbeReceipt(root, proof.quality, {
      head: proof.head,
      changeDigest: proof.changeDigest,
    });
    verifiedFromReceipt = true;
    receiptTargets = receiptReport.mandatoryReviewTargets;
  }
  if (!changedPaths || changedPaths.length === 0) {
    return {
      verifiedFromReceipt,
      blockingCount: 0,
      mandatoryReviewTargets: receiptTargets,
    };
  }
  const { report } = await runCodeQualityCheck(root, {
    scope: 'changed',
    files: changedPaths,
    includeToolInspection: false,
    includeDependencySecurity: true,
  });
  if (!report.gate.passed) {
    throw new Error(
      `STARCODE_CODE_QUALITY_GATE_FAILED: ${report.gate.reasons[0] ?? `${report.gate.blockingCount} blocking violation(s)`}`,
    );
  }
  const mergedMap = new Map(
    receiptTargets.map((item) => [item.file, item] as const),
  );
  for (const item of report.mandatoryReviewTargets) {
    mergedMap.set(item.file, item);
  }
  return {
    verifiedFromReceipt,
    blockingCount: 0,
    mandatoryReviewTargets: [...mergedMap.values()].sort(
      (a, b) => b.lines - a.lines,
    ),
  };
}

/** Re-read artifacts on every completion, including images and live host skills. */
export async function verifyDeliveryProof(
  root: string,
  input: VerifyDeliveryProofInput,
): Promise<void> {
  await evaluateDeliveryProof(root, input);
}

async function evaluateReviewIndependence(
  root: string,
  proof: DeliveryProof,
  review: Record<string, unknown>,
  externalVerifier: ExternalReviewAttestationVerifier | undefined,
): Promise<DeliveryProofReviewAssessment> {
  if (proof.externalAttestation !== undefined) {
    if (proof.reviewIndependence === 'local_session_only') {
      throw new Error('STARCODE_REVIEW_INDEPENDENCE_MISREPRESENTED');
    }
    if (!externalVerifier) {
      throw new Error('STARCODE_EXTERNAL_REVIEW_VERIFIER_UNAVAILABLE');
    }
    const verified = await externalVerifier.verify({
      root,
      proof,
      attestation: proof.externalAttestation,
    });
    if (!verified?.verified) {
      throw new Error('STARCODE_EXTERNAL_REVIEW_ATTESTATION_INVALID');
    }
    return {
      independenceLevel: 'external_attested',
      independenceVerified: true,
      isolationBoundary: 'external_attested_verifier',
      boundaryNotice: `Verified by external write-isolated review verifier (${proof.externalAttestation.verifierId}).`,
      reviewerActorId: proof.reviewerActorId,
      reviewerSessionId: proof.reviewerSessionId,
      externalAttestationVerifierId: proof.externalAttestation.verifierId,
    };
  }

  if (proof.reviewIndependence === 'external_attested') {
    throw new Error('STARCODE_EXTERNAL_REVIEW_ATTESTATION_REQUIRED');
  }
  if (
    review.independenceLevel === 'external_attested' ||
    review.independenceVerified === true
  ) {
    throw new Error('STARCODE_REVIEW_INDEPENDENCE_MISREPRESENTED');
  }

  return {
    independenceLevel: 'local_session_only',
    independenceVerified: false,
    isolationBoundary: 'same_host_same_write_permission',
    boundaryNotice: LOCAL_REVIEWER_INDEPENDENCE_BOUNDARY,
    reviewerActorId: proof.reviewerActorId,
    reviewerSessionId: proof.reviewerSessionId,
    externalAttestationVerifierId: null,
  };
}

function validateKflInteractionArgv(
  argv: unknown,
  rootReal: string,
  runDirectory: string,
): boolean {
  if (
    !Array.isArray(argv) ||
    argv.length < 8 ||
    argv.length > 12 ||
    argv.length % 2 !== 0
  )
    return false;
  const seen = new Set<string>();
  for (let i = 8; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (seen.has(flag) || typeof value !== 'string') return false;
    if (
      flag === '--geometry'
        ? !['rounded', 'square'].includes(value)
        : flag !== '--adopt-rules' ||
          !/^[a-z0-9_-]+(?:,[a-z0-9_-]+)*$/i.test(value)
    )
      return false;
    seen.add(flag);
  }
  if (
    argv[2] !== '--manifest' ||
    argv[4] !== '--output-root' ||
    argv[6] !== '--html-root'
  ) {
    return false;
  }
  const manifestArg = argv[3];
  const outputRootArg = argv[5];
  const htmlRootArg = argv[7];
  if (
    typeof manifestArg !== 'string' ||
    typeof outputRootArg !== 'string' ||
    typeof htmlRootArg !== 'string'
  ) {
    return false;
  }
  const expectedOutputRoot = path.join(rootReal, runDirectory, 'output');
  return (
    isPathInside(rootReal, manifestArg, false) &&
    normalizePathForCompare(outputRootArg) ===
      normalizePathForCompare(expectedOutputRoot) &&
    isPathInside(rootReal, htmlRootArg, true)
  );
}

function validateKflGridArgv(
  argv: unknown,
  rootReal: string,
  receipt: KflReceipt,
): boolean {
  if (!Array.isArray(argv)) return false;
  const flagValue = (flag: string): string | null => {
    const idx = argv.indexOf(flag);
    if (idx < 2 || idx + 1 >= argv.length) return null;
    const value = argv[idx + 1];
    return typeof value === 'string' ? value : null;
  };
  const jsonArg = flagValue('--json');
  const manifestArg = flagValue('--manifest');
  const htmlArg = flagValue('--html');
  const screenshotArg = flagValue('--screenshot');
  if (!jsonArg || !manifestArg || !htmlArg || !screenshotArg) return false;
  return (
    normalizePathForCompare(jsonArg) ===
      normalizePathForCompare(path.resolve(rootReal, receipt.report.path)) &&
    normalizePathForCompare(screenshotArg) ===
      normalizePathForCompare(
        path.join(rootReal, receipt.runDirectory, 'screenshots'),
      ) &&
    isPathInside(rootReal, manifestArg, false) &&
    isPathInside(rootReal, htmlArg, false)
  );
}

async function verifyKflReceipt(
  root: string,
  rootReal: string,
  receipt: KflReceipt,
  skillFile: string,
  tool: string | null | undefined,
  expectedSkillSource: Exclude<OptionalSkillSource, 'none'>,
  grid: boolean,
  requireManifestDigest = false,
) {
  if (!tool) throw new Error('STARCODE_KFL_ENTRY_UNAVAILABLE');
  const [liveSkillDigest, liveToolDigest] = await Promise.all([
    computeKflSkillDigest(skillFile),
    computeKflToolDigest(skillFile, grid ? 'grid' : 'interaction'),
  ]);
  if (
    liveSkillDigest !== receipt.skillDigest ||
    liveToolDigest.digest !== receipt.toolDigest
  )
    throw new Error('STARCODE_KFL_PROBE_STALE');
  const expectedOutputRootRel = path.posix.join(
    receipt.runDirectory,
    grid ? 'screenshots' : 'output',
  );
  if (
    receipt.outputRoot !== undefined &&
    receipt.outputRoot !== expectedOutputRootRel
  )
    throw new Error('STARCODE_KFL_RECEIPT_STALE');

  const request = JSON.parse(
    (
      await localBytes(
        root,
        path.posix.join(receipt.runDirectory, 'request.json'),
        1024 * 1024,
      )
    ).toString('utf8'),
  );
  const result = JSON.parse(
    (
      await localBytes(
        root,
        path.posix.join(receipt.runDirectory, 'result.json'),
        8 * 1024 * 1024,
      )
    ).toString('utf8'),
  );
  if (
    normalizePathForCompare(request.argv?.[0] ?? '') !==
      normalizePathForCompare(process.execPath) ||
    normalizePathForCompare(request.argv?.[1] ?? '') !==
      normalizePathForCompare(tool) ||
    normalizePathForCompare(request.projectRoot ?? '') !==
      normalizePathForCompare(rootReal) ||
    receipt.report.path !==
      path.posix.join(receipt.runDirectory, 'audit.json') ||
    (grid
      ? !validateKflGridArgv(request.argv, rootReal, receipt)
      : !validateKflInteractionArgv(
          request.argv,
          rootReal,
          receipt.runDirectory,
        )) ||
    result.status !== 'succeeded' ||
    result.exitCode !== 0 ||
    result.cleanupConfirmed !== true ||
    result.outputTruncated !== false ||
    !result.started ||
    result.identity?.executorId !== request.executorId ||
    result.identity?.runId !== request.runId ||
    result.identity?.commandDigest !== request.commandDigest ||
    request.commandDigest !==
      executionCommandDigest(
        request.projectRoot,
        request.argv,
        request.timeoutMs,
      )
  )
    throw new Error('STARCODE_KFL_PROBE_FAILED');
  let manifestDigest: unknown;
  if (!grid) {
    const summary = JSON.parse(
      (
        await localBytes(
          root,
          path.posix.join(receipt.runDirectory, 'probe.json'),
          65536,
        )
      ).toString(),
    );
    manifestDigest = summary.manifestDigest;
    if (
      summary.skillDigest !== receipt.skillDigest ||
      summary.toolDigest !== receipt.toolDigest ||
      summary.report?.sha256 !== receipt.report.sha256 ||
      summary.report?.path !== receipt.report.path ||
      (summary.skillSource !== undefined &&
        summary.skillSource !== expectedSkillSource) ||
      (summary.outputRoot !== undefined &&
        summary.outputRoot !== expectedOutputRootRel) ||
      summary.exitCode !== 0 ||
      summary.cleanupConfirmed !== true
    )
      throw new Error('STARCODE_KFL_RECEIPT_STALE');
  }
  if (process.platform === 'win32') {
    const jobBytes = await localBytes(
      root,
      path.posix.join(receipt.runDirectory, 'job-result.json'),
      65536,
    );
    const job = JSON.parse(jobBytes.toString('utf8').replace(/^\uFEFF/, ''));
    if (job.cleanupConfirmed !== true || job.exitCode !== 0)
      throw new Error('STARCODE_KFL_CLEANUP_INVALID');
  }
  const bytes = await proofFileBytes(root, receipt.report);
  if (!grid) {
    if (
      typeof result.stdout !== 'string' ||
      !bytes.equals(Buffer.from(result.stdout))
    )
      throw new Error('STARCODE_KFL_OUTPUT_MISMATCH');
    const manifestBytes = await localBytes(
      root,
      path.relative(rootReal, request.argv[3]),
      1024 * 1024,
    );
    if (
      (requireManifestDigest || manifestDigest !== undefined) &&
      manifestDigest !== digest(manifestBytes)
    )
      throw new Error(
        'STARCODE_KFL_MANIFEST_STALE: rerun probe-kfl with the current manifest',
      );
    return JSON.parse(manifestBytes.toString('utf8'));
  }
  const report = JSON.parse(bytes.toString());
  if (
    !Array.isArray(report.results) ||
    !report.results.length ||
    report.results.some(
      (r: { violations?: unknown[]; regions?: number; edges?: number }) =>
        !Array.isArray(r.violations) ||
        r.violations.length ||
        !(Number(r.regions) > 0) ||
        !(Number(r.edges) > 0),
    )
  )
    throw new Error('STARCODE_KFL_PROBE_FAILED');
}

function isCleanKflDiagnostic(
  diagnostic: unknown,
  schemaVersion: number,
): boolean {
  if (diagnostic === null) return true;
  if (schemaVersion !== 2) return false;
  if (
    typeof diagnostic !== 'object' ||
    diagnostic === null ||
    Array.isArray(diagnostic)
  )
    return false;
  const record = diagnostic as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== 'browser') return false;
  const browser = record.browser;
  if (typeof browser !== 'object' || browser === null || Array.isArray(browser))
    return false;
  const meta = browser as Record<string, unknown>;
  return (
    typeof meta.path === 'string' &&
    meta.path.length > 0 &&
    typeof meta.version === 'string' &&
    typeof meta.source === 'string' &&
    meta.source.length > 0
  );
}

// Legacy four-probe floor. KFL 2.2 adds `micro-geometry` and may emit further
// supplemental probes: keep the legacy floor required for backward
// compatibility, and validate every present probe with the same failure and
// coverage rules.
const requiredProbes = [
  'focus',
  'action-hierarchy',
  'overflow-occlusion',
  'surface',
] as const;

interface ManifestDimensions {
  viewport?: { width: number; height: number; label?: string };
  viewports?: NonNullable<ManifestDimensions['viewport']>[];
  theme?: string | null;
  themes?: (string | null)[];
}
interface InteractionManifest extends ManifestDimensions {
  components: (ManifestDimensions & {
    name: string;
    states: (ManifestDimensions & {
      name: string;
      kind?: unknown;
      actions?: unknown;
    })[];
  })[];
}

function expandedCells(manifest: InteractionManifest) {
  const cells = new Map<string, { base: string; cell: string }>();
  for (const component of manifest.components)
    for (const state of component.states) {
      const viewports =
        state.viewports ??
        (state.viewport
          ? [state.viewport]
          : (component.viewports ?? [
              component.viewport ??
                manifest.viewport ?? { width: 1280, height: 900 },
            ]));
      const themes =
        state.themes ??
        (state.theme !== undefined
          ? [state.theme]
          : (component.themes ?? [
              component.theme === undefined
                ? (manifest.theme ?? null)
                : component.theme,
            ]));
      if (viewports.length === 1 && themes.length === 1) continue;
      if (viewports.length * themes.length + cells.size > 10000)
        throw new Error('STARCODE_KFL_MATRIX_LIMIT');
      for (const vp of viewports)
        for (const theme of themes) {
          const suffix = vp.label?.trim() || `${vp.width}x${vp.height}`;
          const name = `${state.name}@${suffix}${theme ? `-${theme}` : ''}`;
          const key = JSON.stringify([component.name, name]);
          if (cells.has(key))
            throw new Error('STARCODE_KFL_INTERACTION_INVALID');
          cells.set(key, {
            base: state.name,
            cell: JSON.stringify([
              component.name,
              state.name,
              vp.width,
              vp.height,
              theme,
            ]),
          });
        }
    }
  return cells;
}

function verifyInteraction(
  rootReal: string,
  expectedOutputRootAbs: string,
  report: unknown,
  ui: DeliveryProof['components'],
  shots: DeliveryProof['screenshots'],
  manifest: InteractionManifest,
) {
  const failed = () => {
    throw new Error('STARCODE_KFL_INTERACTION_INVALID');
  };
  assertRecord(report, 'KFL report');
  if (
    (report.schemaVersion !== 1 && report.schemaVersion !== 2) ||
    report.exitCode !== 0 ||
    !isCleanKflDiagnostic(report.diagnostic, report.schemaVersion) ||
    !Array.isArray(report.states)
  )
    throw new Error('STARCODE_KFL_INTERACTION_INVALID');
  const pending = new Set(
    ui.flatMap((c) => c.states.map((s) => JSON.stringify([c.id, s]))),
  );
  const declared = new Map<
    string,
    InteractionManifest['components'][number]['states'][number]
  >();
  for (const component of manifest.components)
    for (const state of component.states) {
      const key = JSON.stringify([component.name, state.name]);
      if (declared.has(key) || !pending.has(key)) failed();
      assertInteractionKind(state);
      declared.set(key, state);
    }
  if (declared.size !== pending.size)
    throw new Error(
      'STARCODE_KFL_MANIFEST_STATE_MISSING: include every proof UI state in the manifest',
    );
  for (const component of ui) {
    const coverage = component.uiCoverage;
    if (!coverage || !('interactions' in coverage)) continue;
    if (
      !component.states.some(
        (state) =>
          declared.get(JSON.stringify([component.id, state]))?.kind ===
          'initial',
      )
    )
      throw new Error(
        `STARCODE_UI_INTERACTION_COVERAGE_MISSING: ${component.id} requires a kind: initial comparison state`,
      );
    for (const { state, surfaces } of coverage.interactions)
      if (
        declared.get(JSON.stringify([component.id, state]))?.kind !==
        'interaction'
      )
        throw new Error(
          `STARCODE_UI_INTERACTION_COVERAGE_MISSING: ${component.id}/${state} must be kind: interaction [${surfaces.join(', ')}]`,
        );
  }
  const expanded = expandedCells(manifest);
  const requiredCells = new Set(Array.from(expanded.values(), (e) => e.cell));
  const allowed = new Set(pending);
  const gaps: unknown[] = [];
  const verified = new Set<string>();
  const pendingImages = new Set(
    shots
      .filter((shot) =>
        allowed.has(JSON.stringify([shot.component, shot.state])),
      )
      .map((shot) => shot.image.path),
  );
  for (const row of report.states) {
    assertRecord(row, 'KFL state');
    assertRecord(row.viewport, 'KFL viewport');
    assertRecord(row.screenshot, 'KFL screenshot');
    assertRecord(row.probes, 'KFL probes');
    const shot = row.screenshot;
    const viewport = row.viewport;
    const expansion = expanded.get(JSON.stringify([row.component, row.state]));
    const state = expansion?.base ?? row.state;
    const manifestState = declared.get(JSON.stringify([row.component, state]));
    const actions = row.actions;
    const probeEntries = Object.entries(row.probes);
    if (
      report.schemaVersion === 2 &&
      typeof row.theme !== 'string' &&
      row.theme !== null
    )
      failed();
    if (
      !allowed.has(JSON.stringify([row.component, state])) ||
      (manifestState?.kind !== undefined &&
        row.kind !== undefined &&
        row.kind !== manifestState.kind) ||
      (manifestState?.kind === 'interaction' &&
        (!Array.isArray(manifestState.actions) ||
          !Array.isArray(actions) ||
          actions.length !== manifestState.actions.length ||
          !manifestState.actions.every(
            (action, index) =>
              actions[index]?.index === index &&
              actions[index]?.type === action?.type,
          ))) ||
      typeof row.route !== 'string' ||
      ![row.viewport.width, row.viewport.height].every(
        (n) => Number.isSafeInteger(n) && Number(n) > 0,
      ) ||
      row.exitCode !== 0 ||
      !Array.isArray(row.violations) ||
      row.violations.length ||
      !Array.isArray(row.actions) ||
      !row.actions.every(
        (a) =>
          a?.pass === true &&
          Number.isInteger(a.index) &&
          typeof a.type === 'string',
      ) ||
      !Array.isArray(row.assertions) ||
      !row.assertions.length ||
      row.assertionCount !== row.assertions.length ||
      !row.assertions.every(
        (a) =>
          a?.pass === true &&
          typeof a.selector === 'string' &&
          typeof a.type === 'string',
      ) ||
      typeof shot.path !== 'string' ||
      !isPathInside(expectedOutputRootAbs, shot.path, false) ||
      !shots.some(
        (s) =>
          s.component === row.component &&
          s.state === state &&
          (!s.viewport ||
            (s.viewport.width === viewport.width &&
              s.viewport.height === viewport.height)) &&
          (s.theme === undefined || s.theme === row.theme) &&
          normalizePathForCompare(shot.path as string) ===
            normalizePathForCompare(path.resolve(rootReal, s.image.path)) &&
          shot.sha256 === s.image.sha256,
      ) ||
      !requiredProbes.every((key) =>
        Object.hasOwn(row.probes as object, key),
      ) ||
      probeEntries.some(([key]) => !key.trim())
    )
      failed();
    const cell = JSON.stringify([
      row.component,
      state,
      row.viewport.width,
      row.viewport.height,
      row.theme ?? null,
    ]);
    if ((expansion && expansion.cell !== cell) || verified.has(cell)) failed();
    requiredCells.delete(cell);
    verified.add(cell);
    pending.delete(JSON.stringify([row.component, state]));
    if (
      !pendingImages.delete(
        path.relative(rootReal, String(shot.path)).split(path.sep).join('/'),
      )
    )
      failed();
    if (report.schemaVersion === 2)
      checkCoverage(row.coverage, gaps, cell, 'state');
    for (const [key, probe] of probeEntries)
      verifyKflProbe(key, probe, report.schemaVersion, gaps, cell);
  }
  if (requiredCells.size || pending.size || pendingImages.size) failed();
  return { complete: gaps.length === 0, gaps };
}

function verifyKflProbe(
  key: string,
  probe: unknown,
  schemaVersion: number,
  gaps: unknown[],
  cell: string,
) {
  assertRecord(probe, `KFL probe ${key}`);
  if (schemaVersion === 2) {
    checkCoverage(probe.coverage, gaps, cell, key);
    if (
      !Array.isArray(probe.advisories) ||
      !Array.isArray(probe.exempted) ||
      !probe.exempted.every(
        (entry) =>
          typeof entry?.exemption?.reason === 'string' &&
          entry.exemption.reason.trim(),
      )
    )
      throw new Error('STARCODE_KFL_INTERACTION_INVALID');
  }
  if (
    probe.exitCode !== 0 ||
    !Array.isArray(probe.violations) ||
    probe.violations.length
  )
    throw new Error('STARCODE_KFL_INTERACTION_INVALID');
}

function checkCoverage(
  coverage: unknown,
  gaps: unknown[],
  cell: string,
  probe: string,
) {
  assertRecord(coverage, 'KFL coverage');
  if (
    typeof coverage.complete !== 'boolean' ||
    !Array.isArray(coverage.uncoveredSurfaces)
  )
    throw new Error('STARCODE_KFL_INTERACTION_INVALID');
  if (!coverage.complete || coverage.uncoveredSurfaces.length)
    gaps.push({
      cell: JSON.parse(cell),
      probe,
      uncoveredSurfaces: coverage.uncoveredSurfaces,
    });
}
