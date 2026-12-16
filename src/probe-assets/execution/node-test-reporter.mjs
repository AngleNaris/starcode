import path from 'node:path';

// Consume the runner event stream. Application stdout (including fake TAP) is not a test.
export default async function* report(source) {
  const tests = [];
  let failed = false;
  for await (const { type, data } of source) {
    if (type === 'test:fail' && !data.todo) failed = true;
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details.type === 'suite') continue;
    // Node synthesizes a passing file-level result when no test was registered.
    if (!data.file || path.resolve(data.name) === path.resolve(data.file))
      continue;
    tests.push({
      file: path.relative(process.cwd(), data.file).replaceAll('\\', '/'),
      name: data.name,
      status:
        data.todo || data.skip
          ? 'skipped'
          : type === 'test:pass'
            ? 'passed'
            : 'failed',
    });
  }
  yield JSON.stringify({
    runId: process.env.STARCODE_EXECUTION_RUN_ID,
    executorId: process.env.STARCODE_EXECUTOR_ID,
    subject: new URL(import.meta.url).searchParams.get('subject'),
    failed,
    tests,
  });
}
