import { normalizeSafeRelativePath } from './immutable-test-guard.mjs';

const VALID_ROLES = new Set(['sentinel', 'discriminator']);
const VALID_FIXTURE_SOURCES = new Set(['in_repo', 'external_harness']);
const FORBIDDEN_BRAND_SCORING_HINTS = [
  'aegis visibility',
  'change necessity',
  'starcode mode:',
  'starcode continuity',
];

export function validateBehaviorRegressionManifest(manifest) {
  const errors = [];
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    Array.isArray(manifest)
  ) {
    return { ok: false, errors: ['manifest must be a JSON object'] };
  }
  if (manifest.schemaVersion !== 1) {
    errors.push(`unsupported schemaVersion: ${String(manifest.schemaVersion)}`);
  }
  if (manifest.scoringPolicy !== 'arm_neutral_observable_outcomes_only') {
    errors.push('scoringPolicy must be arm_neutral_observable_outcomes_only');
  }
  if (!Array.isArray(manifest.cases) || manifest.cases.length === 0) {
    return {
      ok: false,
      errors: [...errors, 'cases must be a non-empty array'],
    };
  }

  const seenIds = new Set();
  for (const item of manifest.cases) {
    const prefix = `case "${String(item?.id ?? 'unknown')}"`;
    if (
      typeof item?.id !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{2,63}$/.test(item.id)
    ) {
      errors.push(`${prefix}: invalid id`);
    } else if (seenIds.has(item.id)) {
      errors.push(`${prefix}: duplicate id`);
    } else {
      seenIds.add(item.id);
    }

    if (!VALID_ROLES.has(item?.role)) {
      errors.push(`${prefix}: role must be sentinel or discriminator`);
    }
    if (
      typeof item?.category !== 'string' ||
      item.category.trim().length === 0
    ) {
      errors.push(`${prefix}: category must be a non-empty string`);
    }
    if (typeof item?.goal !== 'string' || item.goal.trim().length === 0) {
      errors.push(`${prefix}: goal must be a non-empty string`);
    }
    if (typeof item?.worktreeMustStayClean !== 'boolean') {
      errors.push(`${prefix}: worktreeMustStayClean must be boolean`);
    }

    if (!VALID_FIXTURE_SOURCES.has(item?.fixtureSource)) {
      errors.push(
        `${prefix}: fixtureSource must be "in_repo" or "external_harness"`,
      );
    } else if (item.fixtureSource === 'in_repo') {
      for (const pathField of ['seedDir', 'expectedOverlayDir']) {
        try {
          normalizeSafeRelativePath(item?.[pathField]);
        } catch (err) {
          errors.push(
            `${prefix}: invalid ${pathField}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      if (
        !Array.isArray(item?.commandArgv) ||
        item.commandArgv.length === 0 ||
        item.commandArgv.some(
          (arg) => typeof arg !== 'string' || arg.trim().length === 0,
        )
      ) {
        errors.push(`${prefix}: in_repo case requires non-empty commandArgv`);
      }
      if (
        typeof item?.expectedOutcome !== 'object' ||
        item.expectedOutcome === null ||
        typeof item.expectedOutcome.seedOk !== 'boolean' ||
        typeof item.expectedOutcome.fixedOk !== 'boolean'
      ) {
        errors.push(
          `${prefix}: in_repo case requires expectedOutcome { seedOk, fixedOk } booleans`,
        );
      }
    } else if (
      typeof item?.externalFixtureSource !== 'string' ||
      item.externalFixtureSource.trim().length === 0
    ) {
      errors.push(
        `${prefix}: external_harness case requires non-empty externalFixtureSource`,
      );
    }

    for (const field of ['expectedPositive', 'expectedNegative']) {
      const list = item?.[field];
      if (
        !Array.isArray(list) ||
        list.length === 0 ||
        list.some(
          (entry) => typeof entry !== 'string' || entry.trim().length === 0,
        )
      ) {
        errors.push(`${prefix}: ${field} must be a non-empty string array`);
        continue;
      }
      for (const entry of list) {
        const lower = entry.toLowerCase();
        for (const hint of FORBIDDEN_BRAND_SCORING_HINTS) {
          if (lower.includes(hint)) {
            errors.push(
              `${prefix}: ${field} contains arm-biased label "${hint}"`,
            );
          }
        }
      }
    }

    if (!Array.isArray(item?.immutableArgPaths)) {
      errors.push(`${prefix}: immutableArgPaths must be an array`);
    } else {
      const seenFolded = new Set();
      for (const rawPath of item.immutableArgPaths) {
        try {
          const normalized = normalizeSafeRelativePath(rawPath);
          const folded = normalized.toLowerCase();
          if (seenFolded.has(folded)) {
            errors.push(
              `${prefix}: duplicate immutableArgPaths entry "${normalized}"`,
            );
          }
          seenFolded.add(folded);
        } catch (err) {
          errors.push(
            `${prefix}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
