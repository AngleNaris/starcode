import { describe, expect, it } from 'vitest';
import {
  compileStarDeliveryPlan,
  parseStarDeliveryPlan,
  parseStarPlanDocument,
  replaceStarDeliveryRecord,
} from '../src/context/star-delivery-plan.js';

const document = [
  '# Export module',
  '<!-- starcode:plan-baseline:start -->',
  'AC-1: users can download their own records.',
  '<!-- starcode:plan-baseline:end -->',
  'User notes are preserved.',
  '<!-- starcode:delivery-record:start -->',
  'Not started.',
  '<!-- starcode:delivery-record:end -->',
  '',
].join('\n');

describe('star plan baseline and delivery record', () => {
  it('binds the source path and only the approved baseline', () => {
    const source = {
      version: 1 as const,
      path: 'docs/export.md',
      baseHead: null,
    };
    const plan = compileStarDeliveryPlan(source, document);
    expect(parseStarDeliveryPlan(plan)).toEqual({
      source,
      baseline: 'AC-1: users can download their own records.',
    });
    const updated = replaceStarDeliveryRecord(document, 'Awaiting review.');
    expect(compileStarDeliveryPlan(source, updated)).toBe(plan);
    expect(updated).toContain('User notes are preserved.');
    expect(updated).not.toContain('Not started.');
    expect(parseStarPlanDocument(updated).record).toBe('Awaiting review.');
  });

  it('detects a changed approved target instead of laundering it as progress', () => {
    const source = {
      version: 1 as const,
      path: 'doc/export.md',
      baseHead: null,
    };
    expect(
      compileStarDeliveryPlan(source, document.replace('their own', 'all')),
    ).not.toBe(compileStarDeliveryPlan(source, document));
  });

  it('ignores marker examples inside backtick and tilde code fences', () => {
    const examples = `\`\`\`markdown\n${document}\`\`\`\n~~~html\n${document}~~~\n`;
    expect(parseStarPlanDocument(examples + document).baseline).toBe(
      'AC-1: users can download their own records.',
    );
    expect(() => parseStarPlanDocument(examples)).toThrow(
      'STARCODE_STAR_PLAN_MARKERS_INVALID',
    );
  });

  it.each([
    document.replace('<!-- starcode:plan-baseline:end -->', ''),
    document + document,
    document.replace(
      '<!-- starcode:delivery-record:start -->',
      '<!-- starcode:plan-baseline:start -->',
    ),
    document.replace('AC-1: users can download their own records.', ''),
  ])('rejects ambiguous, incomplete or empty baseline documents', (text) => {
    expect(() => parseStarPlanDocument(text)).toThrow();
  });

  it.each([
    '../outside.md',
    '/tmp/plan.md',
    '.starcode/plan.md',
    '架构/design.md',
    '项目接口/api.md',
    'docs/../secret.md',
  ])('rejects unsafe or private source paths: %s', (file) => {
    expect(() =>
      compileStarDeliveryPlan(
        { version: 1, path: file, baseHead: null },
        document,
      ),
    ).toThrow();
  });

  it('does not reinterpret a legacy plan as a bound plan', () => {
    expect(parseStarDeliveryPlan('# Existing legacy plan')).toBeNull();
  });

  it('does not permit record text to introduce another managed block', () => {
    expect(() => replaceStarDeliveryRecord(document, document)).toThrow();
  });
});
