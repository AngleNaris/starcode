// Guidance budgets are a ratchet and a review trigger, not a quality metric.
// Lower the budget after shrinking guidance text; raising one must be an
// explicit, reviewed edit to tests/fixtures/guidance-budget.json.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEncoding } from 'js-tiktoken';
import { describe, expect, it } from 'vitest';
import type { PlatformName } from '../src/installers/registry.js';
import {
  type V3ModeName,
  V3_ADAPTER_PLATFORMS,
  V3_MODE_NAMES,
  renderV3Bootstrap,
  renderV3ModeEntry,
} from '../src/installers/v3-adapter.js';

const TESTS_DIR =
  import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const FIXTURE_PATH = path.join(TESTS_DIR, 'fixtures', 'guidance-budget.json');
const PUBLIC_SKILL_PATH = path.join(
  REPO_ROOT,
  'skills',
  'starcode',
  'SKILL.md',
);

// Claude Code re-attaches each SKILL.md after compaction up to 20,000 bytes;
// crossing it silently truncates rules mid-session.
const COMPACTION_WARN_BYTES = 18_000;
const COMPACTION_HARD_BYTES = 20_000;

type BudgetEntryName = 'bootstrap' | V3ModeName;

// Per-platform exact measured UTF-8 byte ratchets (zero silent bloat headroom).
// Lower after shrinking guidance; raising requires explicit review.
const ENTRY_BYTE_RATCHETS: Record<
  PlatformName,
  Record<BudgetEntryName, number>
> = {
  'claude-code': {
    bootstrap: 9_494,
    starba: 15_999,
    star: 38_139,
    starteam: 10_019,
    starps: 3_907,
    starsolo: 9_320,
  },
  codex: {
    bootstrap: 9_707,
    starba: 16_215,
    star: 38_391,
    starteam: 10_231,
    starps: 3_907,
    starsolo: 9_528,
  },
  cursor: {
    bootstrap: 9_460,
    starba: 15_951,
    star: 38_048,
    starteam: 9_974,
    starps: 3_894,
    starsolo: 9_280,
  },
  copilot: {
    bootstrap: 9_479,
    starba: 15_973,
    star: 38_079,
    starteam: 9_995,
    starps: 3_909,
    starsolo: 9_300,
  },
  zcode: {
    bootstrap: 9_707,
    starba: 16_215,
    star: 38_391,
    starteam: 10_231,
    starps: 3_907,
    starsolo: 9_528,
  },
  'kimi-code': {
    bootstrap: 9_707,
    starba: 16_215,
    star: 38_391,
    starteam: 10_231,
    starps: 3_907,
    starsolo: 9_528,
  },
  qoder: {
    bootstrap: 9_818,
    starba: 15_957,
    star: 38_043,
    starteam: 9_983,
    starps: 3_907,
    starsolo: 9_290,
  },
  dsh: {
    bootstrap: 9_456,
    starba: 15_995,
    star: 38_063,
    starteam: 10_023,
    starps: 3_959,
    starsolo: 9_332,
  },
};

// Measured combined bootstrap + mode route token ratchets (pinned to actual
// observed combined counts rather than loose per-entry budget sums).
const ROUTE_BUNDLE_TOKEN_RATCHETS: Record<
  PlatformName,
  Record<V3ModeName, number>
> = {
  'claude-code': {
    starba: 4_976,
    star: 9_733,
    starteam: 3_881,
    starps: 2_701,
    starsolo: 3_706,
  },
  codex: {
    starba: 5_097,
    star: 9_866,
    starteam: 4_007,
    starps: 2_761,
    starsolo: 3_830,
  },
  cursor: {
    starba: 4_948,
    star: 9_679,
    starteam: 3_848,
    starps: 2_679,
    starsolo: 3_679,
  },
  copilot: {
    starba: 4_962,
    star: 9_712,
    starteam: 3_870,
    starps: 2_696,
    starsolo: 3_694,
  },
  zcode: {
    starba: 5_097,
    star: 9_866,
    starteam: 4_007,
    starps: 2_761,
    starsolo: 3_830,
  },
  'kimi-code': {
    starba: 5_097,
    star: 9_866,
    starteam: 4_007,
    starps: 2_761,
    starsolo: 3_830,
  },
  qoder: {
    starba: 5_038,
    star: 9_780,
    starteam: 3_945,
    starps: 2_767,
    starsolo: 3_764,
  },
  dsh: {
    starba: 4_982,
    star: 9_724,
    starteam: 3_888,
    starps: 2_711,
    starsolo: 3_709,
  },
};

// Measured combined bootstrap + mode route byte ratchets per platform.
const ROUTE_BUNDLE_BYTE_RATCHETS: Record<
  PlatformName,
  Record<V3ModeName, number>
> = {
  'claude-code': {
    starba: 25_493,
    star: 47_633,
    starteam: 19_513,
    starps: 13_401,
    starsolo: 18_814,
  },
  codex: {
    starba: 25_922,
    star: 48_098,
    starteam: 19_938,
    starps: 13_614,
    starsolo: 19_235,
  },
  cursor: {
    starba: 25_411,
    star: 47_508,
    starteam: 19_434,
    starps: 13_354,
    starsolo: 18_740,
  },
  copilot: {
    starba: 25_452,
    star: 47_558,
    starteam: 19_474,
    starps: 13_388,
    starsolo: 18_779,
  },
  zcode: {
    starba: 25_922,
    star: 48_098,
    starteam: 19_938,
    starps: 13_614,
    starsolo: 19_235,
  },
  'kimi-code': {
    starba: 25_922,
    star: 48_098,
    starteam: 19_938,
    starps: 13_614,
    starsolo: 19_235,
  },
  qoder: {
    starba: 25_775,
    star: 47_861,
    starteam: 19_801,
    starps: 13_725,
    starsolo: 19_108,
  },
  dsh: {
    starba: 25_451,
    star: 47_519,
    starteam: 19_479,
    starps: 13_415,
    starsolo: 18_788,
  },
};

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  return buf.length <= maxBytes
    ? text
    : buf.subarray(0, maxBytes).toString('utf8');
}

interface GuidanceBudgetFixture {
  encoding: string;
  budgets: Record<string, Record<string, number>>;
}

type CompactionBudgetStatus = 'ok' | 'warn' | 'fail';

function classifyCompactionBytes(bytes: number): CompactionBudgetStatus {
  if (bytes >= COMPACTION_HARD_BYTES) return 'fail';
  if (bytes >= COMPACTION_WARN_BYTES) return 'warn';
  return 'ok';
}

async function loadBudgets(): Promise<GuidanceBudgetFixture> {
  return JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
}

function renderEntry(platform: PlatformName, entry: string): string {
  return entry === 'bootstrap'
    ? renderV3Bootstrap(platform)
    : renderV3ModeEntry(entry as V3ModeName, platform);
}

describe('v3 adapter guidance budget', () => {
  it('covers exactly every adapter platform and mode entry', async () => {
    const fixture = await loadBudgets();
    expect(fixture.encoding).toBe('cl100k_base');
    const expectedEntries = ['bootstrap', ...V3_MODE_NAMES].sort();
    expect(Object.keys(fixture.budgets).sort()).toEqual(
      [...V3_ADAPTER_PLATFORMS].sort(),
    );
    for (const platform of V3_ADAPTER_PLATFORMS) {
      expect(Object.keys(fixture.budgets[platform] ?? {}).sort()).toEqual(
        expectedEntries,
      );
    }
  });

  it('keeps every rendered entry within its budget', async () => {
    const fixture = await loadBudgets();
    const encoding = getEncoding('cl100k_base');
    const overBudget: string[] = [];
    for (const platform of V3_ADAPTER_PLATFORMS) {
      for (const [entry, budget] of Object.entries(
        fixture.budgets[platform] ?? {},
      )) {
        const tokens = encoding.encode(renderEntry(platform, entry)).length;
        if (tokens > budget) {
          overBudget.push(`${platform}/${entry}: ${tokens} > ${budget}`);
        }
      }
    }
    expect(overBudget).toEqual([]);
  });

  it('proves the 18KB warn / 20KB hard compaction guardrail triggers on a 20,001B synthetic counterexample', () => {
    const oversizeBytes = Buffer.byteLength('x'.repeat(20_001), 'utf8');
    expect(oversizeBytes).toBe(20_001);
    expect(classifyCompactionBytes(oversizeBytes)).toBe('fail');
    expect(classifyCompactionBytes(COMPACTION_HARD_BYTES)).toBe('fail');
    expect(classifyCompactionBytes(COMPACTION_HARD_BYTES - 1)).toBe('warn');
    expect(classifyCompactionBytes(COMPACTION_WARN_BYTES)).toBe('warn');
    expect(classifyCompactionBytes(COMPACTION_WARN_BYTES - 1)).toBe('ok');
  });

  it('enforces the 18KB warn band, 20KB hard compaction ceiling, and tight per-platform byte ratchets', async () => {
    const publicSkillBytes = Buffer.byteLength(
      await readFile(PUBLIC_SKILL_PATH, 'utf8'),
      'utf8',
    );
    // Public SKILL.md must remain well below the 18KB warning band (never false-flagged).
    expect(classifyCompactionBytes(publicSkillBytes)).toBe('ok');

    const warnEntries: string[] = [];
    const hardFailures: string[] = [];
    const ratchetViolations: string[] = [];

    for (const platform of V3_ADAPTER_PLATFORMS) {
      const byteRatchets = ENTRY_BYTE_RATCHETS[platform];
      const entries: BudgetEntryName[] = ['bootstrap', ...V3_MODE_NAMES];

      for (const entry of entries) {
        const bytes = Buffer.byteLength(renderEntry(platform, entry), 'utf8');
        const ratchet = byteRatchets[entry];
        if (bytes > ratchet) {
          ratchetViolations.push(
            `${platform}/${entry}: ${bytes}B > ${ratchet}B`,
          );
        }

        if (entry === 'star') continue;

        const status = classifyCompactionBytes(bytes);
        if (status === 'fail') {
          hardFailures.push(
            `${platform}/${entry}: ${bytes}B >= ${COMPACTION_HARD_BYTES}B`,
          );
        } else if (status === 'warn') {
          warnEntries.push(
            `${platform}/${entry}: ${bytes}B >= ${COMPACTION_WARN_BYTES}B`,
          );
        }
      }
    }

    expect(hardFailures).toEqual([]);
    expect(warnEntries).toEqual([]);
    expect(ratchetViolations).toEqual([]);
  });

  it('keeps non-losable core guardrails intact inside the first 20,000 UTF-8 bytes of real rendered star and starba outputs', () => {
    const missingFromPrefix: string[] = [];

    for (const platform of V3_ADAPTER_PLATFORMS) {
      const starPrefix = sliceUtf8Bytes(
        renderV3ModeEntry('star', platform),
        COMPACTION_HARD_BYTES,
      );
      for (const required of [
        'delete-first',
        'old-path negative failure',
        '>=800/1200 lines',
        'trace to the canonical owner',
        'falsifying check',
        'Anti-Disguise check',
        'stale handoff/plan claims',
        'write-authorized',
        'in read-only mode, pinpoint the claim/record without editing',
        're-read this file tail on demand',
      ]) {
        if (!starPrefix.includes(required)) {
          missingFromPrefix.push(`${platform}/star missing "${required}"`);
        }
      }

      const starbaPrefix = sliceUtf8Bytes(
        renderV3ModeEntry('starba', platform),
        COMPACTION_HARD_BYTES,
      );
      for (const required of [
        'trace to the canonical owner',
        'falsifying check',
        'Anti-Disguise check',
        'stale handoff/plan claims',
        'write-authorized',
        'in read-only mode, pinpoint the claim/record without editing',
      ]) {
        if (!starbaPrefix.includes(required)) {
          missingFromPrefix.push(`${platform}/starba missing "${required}"`);
        }
      }
    }

    expect(missingFromPrefix).toEqual([]);
  });

  it('keeps every bootstrap + mode combined route bundle within measured token and byte ratchets', async () => {
    const encoding = getEncoding('cl100k_base');
    const overTokenBundle: string[] = [];
    const overByteBundle: string[] = [];

    for (const platform of V3_ADAPTER_PLATFORMS) {
      const bootstrapText = renderV3Bootstrap(platform);
      const bootstrapTokens = encoding.encode(bootstrapText).length;
      const bootstrapBytes = Buffer.byteLength(bootstrapText, 'utf8');

      for (const mode of V3_MODE_NAMES) {
        const modeText = renderV3ModeEntry(mode, platform);
        const combinedTokens =
          bootstrapTokens + encoding.encode(modeText).length;
        const maxCombinedTokens = ROUTE_BUNDLE_TOKEN_RATCHETS[platform][mode];
        if (combinedTokens > maxCombinedTokens) {
          overTokenBundle.push(
            `${platform}/bootstrap+${mode}: ${combinedTokens} > ${maxCombinedTokens}`,
          );
        }

        const combinedBytes =
          bootstrapBytes + Buffer.byteLength(modeText, 'utf8');
        const maxCombinedBytes = ROUTE_BUNDLE_BYTE_RATCHETS[platform][mode];
        if (combinedBytes > maxCombinedBytes) {
          overByteBundle.push(
            `${platform}/bootstrap+${mode}: ${combinedBytes}B > ${maxCombinedBytes}B`,
          );
        }
      }
    }

    expect(overTokenBundle).toEqual([]);
    expect(overByteBundle).toEqual([]);
  });
});
