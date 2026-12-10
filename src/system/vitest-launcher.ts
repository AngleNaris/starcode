import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Vitest 3 exposes custom runners through its API/config, not a --runner flag.
const require = createRequire(path.join(process.cwd(), 'package.json'));
const { parseCLI, startVitest } = (await import(
  pathToFileURL(require.resolve('vitest/node')).href
)) as typeof import('vitest/node');
const parsed = parseCLI(['vitest', ...process.argv.slice(3)]);
const directory = path.dirname(fileURLToPath(import.meta.url));
const options = {
  ...parsed.options,
  runner: path.join(directory, 'vitest-runner.js'),
  reporters: ['default', path.join(directory, 'vitest-reporter.js')],
  watch: false,
  run: true,
};
const context = await startVitest('test', parsed.filter, options);
await context?.close();
