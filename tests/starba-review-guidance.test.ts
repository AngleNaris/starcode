import { describe, expect, it } from 'vitest';
import { STARBA_REVIEW_GUIDANCE } from '../src/installers/starba-review-guidance.js';

describe('starba explicit review guidance', () => {
  const guidance = STARBA_REVIEW_GUIDANCE.join('\n');
  it('keeps independent review outside the diagnostic completion protocol', () => {
    expect(guidance).toContain('Ordinary starba diagnosis retains');
    expect(guidance).toContain(
      'creates no actor, session or diagnostic TaskRef',
    );
    expect(guidance).toContain('overrides diagnostic entry steps');
    expect(guidance).toContain('not Continuity authority');
    expect(guidance).toContain(
      'never use fixed, verified, no_repro or manual_test_required',
    );
  });
  it('preserves the existing Star task authority and checks evidence readback', () => {
    expect(guidance).toContain(
      'Do not switch modes or create a child by default',
    );
    expect(guidance).toContain('plan_only');
    expect(guidance).toContain('read back the task state');
    expect(guidance).toContain('rather than adding fields to strict ledgers');
  });
  it('binds explicit scope, preserves collection failures, and does not turn review into repair permission', () => {
    expect(guidance).toContain(
      'starcode review inspect --base <explicit-ref> --json',
    );
    expect(guidance).toContain('Inventory exit 0 proves collection only');
    expect(guidance).toContain(
      'Independent review defaults to a report, not source repair',
    );
    expect(guidance).toContain(
      'Existing-code review cannot establish historical test-first development',
    );
  });
});
