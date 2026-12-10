import { assertKnownKeys, assertRecord } from './validation.js';

export interface StarEvidenceSubject {
  contentDigest: string;
  environment: string;
}

export type StarVerificationSurface =
  | 'unit'
  | 'component'
  | 'handler'
  | 'real_http'
  | 'browser'
  | 'device'
  | 'external_service'
  | 'manual_observation';

const STAR_VERIFICATION_SURFACES = new Set<StarVerificationSurface>([
  'unit',
  'component',
  'handler',
  'real_http',
  'browser',
  'device',
  'external_service',
  'manual_observation',
]);

export interface StarReviewEvidence {
  subject: StarEvidenceSubject;
  reviewer: 'independent' | 'self';
  direction: string;
  correctness: string;
  proportionality: string;
  nextAction: string;
  coverage: Array<{
    acceptanceId: string;
    status: 'met' | 'missing' | 'unverified';
    evidence: string;
  }>;
}

export function parseStarEvidenceSubject(value: unknown): StarEvidenceSubject {
  assertRecord(value, 'star evidence subject');
  assertKnownKeys(
    value,
    ['contentDigest', 'environment'],
    'star evidence subject',
  );
  if (
    typeof value.contentDigest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(value.contentDigest)
  ) {
    throw new Error('STARCODE_STAR_EVIDENCE_SUBJECT_INVALID');
  }
  return {
    contentDigest: value.contentDigest,
    environment: text(value.environment),
  };
}

export function parseStarVerificationSurface(
  value: unknown,
): StarVerificationSurface {
  if (
    typeof value !== 'string' ||
    !STAR_VERIFICATION_SURFACES.has(value as StarVerificationSurface)
  )
    throw new Error('STARCODE_STAR_VERIFICATION_SURFACE_INVALID');
  return value as StarVerificationSurface;
}

export function parseStarReviewEvidence(value: unknown): StarReviewEvidence {
  assertRecord(value, 'star review evidence');
  assertKnownKeys(
    value,
    [
      'subject',
      'reviewer',
      'direction',
      'correctness',
      'proportionality',
      'nextAction',
      'coverage',
    ],
    'star review evidence',
  );
  if (value.reviewer !== 'independent' && value.reviewer !== 'self')
    throw new Error('STARCODE_STAR_REVIEWER_INVALID');
  if (!Array.isArray(value.coverage))
    throw new Error('STARCODE_STAR_REVIEW_COVERAGE_INVALID');
  const ids = new Set<string>();
  const coverage = value.coverage.map(
    (item): StarReviewEvidence['coverage'][number] => {
      assertRecord(item, 'star review coverage');
      assertKnownKeys(
        item,
        ['acceptanceId', 'status', 'evidence'],
        'star review coverage',
      );
      const acceptanceId = text(item.acceptanceId);
      if (
        ids.has(acceptanceId) ||
        (item.status !== 'met' &&
          item.status !== 'missing' &&
          item.status !== 'unverified')
      ) {
        throw new Error('STARCODE_STAR_REVIEW_COVERAGE_INVALID');
      }
      ids.add(acceptanceId);
      return {
        acceptanceId,
        status: item.status,
        evidence: text(item.evidence),
      };
    },
  );
  return {
    subject: parseStarEvidenceSubject(value.subject),
    reviewer: value.reviewer,
    direction: text(value.direction),
    correctness: text(value.correctness),
    proportionality: text(value.proportionality),
    nextAction: text(value.nextAction),
    coverage,
  };
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('STARCODE_STAR_EVIDENCE_TEXT_REQUIRED');
  return value;
}
