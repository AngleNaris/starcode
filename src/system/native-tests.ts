import { existsSync } from 'node:fs';
import path from 'node:path';

export type NativeAdapter = 'cargo' | 'pytest';

export function nativeArgv(adapter: NativeAdapter) {
  const names = adapter === 'cargo' ? ['cargo'] : ['python', 'python3'];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    for (const name of names) {
      const executable = path.join(
        dir,
        name + (process.platform === 'win32' ? '.exe' : ''),
      );
      if (existsSync(executable))
        return adapter === 'cargo'
          ? [executable, 'test', '--color', 'never']
          : [
              executable,
              '-I',
              '-m',
              'pytest',
              '--color=no',
              '-o',
              'addopts=',
              '-q',
            ];
    }
  }
  throw new Error(`STARCODE_TEST_TOOL_UNAVAILABLE: ${adapter}`);
}

export function nativeCounts(adapter: NativeAdapter, output: string) {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  if (adapter === 'cargo') {
    for (const row of output.matchAll(
      /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;.*$/gm,
    )) {
      counts.passed += Number(row[1]);
      counts.failed += Number(row[2]);
      counts.skipped += Number(row[3]);
    }
  } else {
    const summary = output.trimEnd().split(/\r?\n/).pop() ?? '';
    const match = /^([\d\w ,]+) in \d+(?:\.\d+)?s$/.exec(summary);
    for (const token of match?.[1]?.split(', ') ?? []) {
      const item =
        /^(\d+) (passed|failed|skipped|xfailed|xpassed|errors?|warnings?|deselected)$/.exec(
          token,
        );
      if (!item) throw new Error('STARCODE_TEST_SUMMARY_INVALID');
      const count = Number(item[1]);
      if (item[2] === 'passed') counts.passed += count;
      if (['failed', 'error', 'errors', 'xpassed'].includes(item[2] ?? ''))
        counts.failed += count;
      if (['skipped', 'xfailed'].includes(item[2] ?? ''))
        counts.skipped += count;
    }
  }
  if (!counts.passed || counts.failed)
    throw new Error('STARCODE_NATIVE_TEST_PASS_REQUIRED');
  return counts;
}
