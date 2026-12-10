import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Test } from '@vitest/runner';

const projectRequire = createRequire(
  path.join(
    process.env.STARCODE_VITEST_PROJECT_ROOT || process.cwd(),
    'package.json',
  ),
);
const { VitestTestRunner } = (await import(
  pathToFileURL(projectRequire.resolve('vitest/runners')).href
)) as typeof import('vitest/runners');
const { expect } = (await import(
  pathToFileURL(
    path.join(
      path.dirname(projectRequire.resolve('vitest/package.json')),
      'dist/index.js',
    ),
  ).href
)) as typeof import('vitest');

/** Capture assertions in the actual test worker, before Vitest resets state. */
export default class AssertionRunner extends VitestTestRunner {
  override onAfterTryTask(test: Test): void {
    const local = test.context as typeof test.context & { _local?: boolean };
    (test.meta as Record<string, unknown>).starcodeAssertions = (
      local._local ? local.expect : expect
    ).getState().assertionCalls;
    super.onAfterTryTask(test);
  }
}
