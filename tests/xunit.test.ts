import { expect, it } from 'vitest';
import { runTestProbe } from '../src/commands/test-probe.js';
import { parseXunitTrx } from '../src/system/xunit.js';

const testId = '11111111-1111-4111-8111-111111111111';
const execution = '22222222-2222-4222-8222-222222222222';
const xml = `<TestRun id="33333333-3333-4333-8333-333333333333" xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
<Times start="2026-12-16T12:00:01Z" finish="2026-12-16T12:00:02Z"/>
<Results><UnitTestResult testId="${testId}" executionId="${execution}" testName="A.B(x: &quot;y&quot;)" outcome="Passed"/></Results>
<TestDefinitions><UnitTest id="${testId}" name="A.B(x: &quot;y&quot;)">
<Execution id="${execution}"/><TestMethod adapterTypeName="executor://xunit/VsTestRunner3/netcore/" className="A" name="B" codeBase="sample.dll"/>
</UnitTest></TestDefinitions>
<ResultSummary outcome="Completed"><Counters passed="1" executed="1" total="1" failed="0" notExecuted="0"/></ResultSummary>
</TestRun>`;
const parse = (source: string) =>
  parseXunitTrx(
    Buffer.from(source),
    Date.parse('2026-12-16T12:00:00Z'),
    Date.parse('2026-12-16T12:00:03Z'),
  );
it('joins real TRX identities without inventing assertion counts', () => {
  const result = parse(xml);
  expect(result.counts).toEqual({ passed: 1, failed: 0, skipped: 0 });
  expect(result.tests[0]).toMatchObject({
    name: 'A.B(x: "y")',
    method: 'A.B',
    testId,
    executionId: execution,
  });
  expect(result.tests[0]).not.toHaveProperty('assertions');
});
it.each([
  xml.replace('Passed', 'Failed'),
  xml.replace('Passed', 'NotExecuted'),
  xml.replace(/<Results>.*<\/Results>/, ''),
  xml.replace('total="1"', 'total="2"'),
  xml.replace('failed="0"', 'failed="1"'),
  xml.replace(execution, testId),
  xml.replace('xunit', 'other'),
  xml.replace('12:00:01', '11:00:01'),
  xml.replace('Completed', 'Aborted'),
  xml.replace('testName="A', 'testName="C'),
  xml.slice(0, -3),
  `<!DOCTYPE TestRun>${xml}`,
  xml.replace('TestRun id', 'TestRun bad="1" bad="2" id'),
])('rejects invalid, stale or unsuccessful TRX %#', (source) => {
  expect(() => parse(source)).toThrow(/STARCODE_/);
});

it.each([
  { project: '../test.csproj' },
  { project: 'C:/test.csproj' },
  { filter: 'FullyQualifiedName=ok --logger abc' },
  { argv: ['test'] },
  { rawReport: 'replay.trx' },
  { project: 'tests.sln' },
])(
  'does not accept arbitrary runner switches, paths or imported evidence %#',
  async (extra) => {
    await expect(
      runTestProbe(process.cwd(), {
        adapter: 'xunit',
        project: 'test.csproj',
        head: 'a'.repeat(40),
        changeDigest: `sha256:${'b'.repeat(64)}`,
        component: 'editor',
        state: 'save',
        ...extra,
      }),
    ).rejects.toThrow(/INPUT_INVALID/);
  },
);
