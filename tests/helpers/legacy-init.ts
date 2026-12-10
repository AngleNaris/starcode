import {
  type InitOptions,
  init as initializeProject,
} from '../../src/commands/init.js';
export * from '../../src/commands/init.js';
/** Explicit legacy-layout fixture; production API defaults to V3. */
export function init(root?: string, options: InitOptions = {}) {
  return initializeProject(
    root,
    options.v3 || options.fromCli ? options : { ...options, legacy: true },
  );
}
