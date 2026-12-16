import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    cli: 'src/cli.ts',
    index: 'src/index.ts',
    'execution/worker': 'src/runtime/execution-worker.ts',
    'execution/vitest-reporter': 'src/system/vitest-evidence-reporter.ts',
    'execution/vitest-runner': 'src/system/vitest-assertion-runner.ts',
    'execution/vitest-launcher': 'src/system/vitest-launcher.ts',
    'execution/ci-observer': 'src/system/ci-observer.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  external: ['@napi-rs/keyring'],
  dts: true,
  clean: true,
  publicDir: 'src/probe-assets',
  sourcemap: true,
  // shebang 由 src/cli.ts 第一行提供，tsup 会保留
});
