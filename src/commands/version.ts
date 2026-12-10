import process from 'node:process';
import { VERSION } from '../version.js';

/**
 * `starcode version` 命令。
 *
 * 输出格式见 docs/workflows.md：
 * ```
 * starcode/0.1.0
 * node/20.10.0
 * darwin/arm64
 * ```
 */
export function version(): void {
  const nodeVersion = process.version;
  const platform = `${process.platform}/${process.arch}`;
  console.log(`starcode/${VERSION}`);
  console.log(`node/${nodeVersion.replace('v', '')}`);
  console.log(platform);
}
