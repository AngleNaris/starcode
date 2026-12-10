import { describe, expect, it } from 'vitest';
import { assertStarteamPlanContent } from '../src/context/starteam-plan.js';
import { CONFIRMED_STARTEAM_PLAN } from './helpers/starteam-plan.js';

describe('starteam plan content gate', () => {
  it('accepts a headed plan with substantive coverage of every coordination obligation', () => {
    expect(() =>
      assertStarteamPlanContent(CONFIRMED_STARTEAM_PLAN),
    ).not.toThrow();
  });

  it('rejects keyword-only prose without headed, actionable sections', () => {
    expect(() =>
      assertStarteamPlanContent(
        'Ownership scope claims dependencies compatibility verification handoff capabilities acquisition transport.',
      ),
    ).toThrow('STARCODE_STARTEAM_PLAN_SECTIONS_REQUIRED');
  });

  it('rejects a single keyword-stuffed heading reused for every obligation', () => {
    expect(() =>
      assertStarteamPlanContent(
        '# Ownership scope claim dependencies integration compatibility verification handoff capabilities acquisition transport\n\nThis generic paragraph is deliberately long enough to pass a superficial body check.',
      ),
    ).toThrow('STARCODE_STARTEAM_PLAN_SECTIONS_REQUIRED');
  });

  it('requires meaningful capability acquisition and transport coverage', () => {
    const missingTransport = CONFIRMED_STARTEAM_PLAN.replace(
      'Current claim acquisition, write guard, and transport capabilities are checked before work.',
      'Current claim acquisition and write guard capabilities are checked before work.',
    );
    expect(() => assertStarteamPlanContent(missingTransport)).toThrow(
      'capability_transport',
    );

    const emptyHandoff = CONFIRMED_STARTEAM_PLAN.replace(
      'Handoff requires a checkpoint, a named recipient, and an explicit acceptance.',
      '',
    );
    expect(() => assertStarteamPlanContent(emptyHandoff)).toThrow('handoff');
  });
});
