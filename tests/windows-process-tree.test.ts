import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBoundedCommand } from '../src/runtime/execution-runner.js';
let root: string;
let worker: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'starcode-windows-tree-'));
  worker = path.join(root, 'worker.mjs');
  await build({
    entryPoints: ['src/runtime/execution-worker.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: worker,
  });
});
afterAll(async () => {
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});
describe.runIf(process.platform === 'win32')(
  'Windows Job Object real process ownership',
  () => {
    it.each(['timeout', 'cancel', 'root_exit'])(
      'cleans descendants and their listening socket on %s',
      async (mode) => {
        const directory = path.join(root, mode);
        await mkdir(directory);
        const marker = path.join(directory, 'tree.json');
        const leaf = `const net=require('node:net'),fs=require('node:fs');const server=net.createServer();server.listen(0,'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,port:server.address().port})));`;
        const code = `const{spawn}=require('node:child_process');spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{detached:true,windowsHide:true,stdio:'ignore'});${mode === 'root_exit' ? 'setTimeout(()=>process.exit(0),800)' : 'setInterval(()=>{},1000)'}`;
        const abort = new AbortController();
        let timer: ReturnType<typeof setInterval> | undefined;
        if (mode === 'cancel')
          timer = setInterval(() => {
            void readFile(marker).then(
              () => abort.abort(),
              () => {},
            );
          }, 30);
        let result: Awaited<ReturnType<typeof runBoundedCommand>>;
        try {
          result = await runBoundedCommand({
            runId: mode,
            projectRoot: root,
            runDirectory: directory,
            workerPath: worker,
            argv: [process.execPath, '-e', code],
            timeoutMs: mode === 'timeout' ? 4500 : 12000,
            maxOutputBytes: 4096,
            signal: abort.signal,
          });
        } finally {
          if (timer) clearInterval(timer);
        }
        expect(result.cleanupConfirmed).toBe(true);
        expect(result.status).toBe(
          mode === 'timeout'
            ? 'timed_out'
            : mode === 'cancel'
              ? 'cancelled'
              : 'succeeded',
        );
        const owned = JSON.parse(await readFile(marker, 'utf8'));
        expect(() => process.kill(owned.pid, 0)).toThrow();
        const refused = await new Promise<boolean>((resolve) => {
          const socket = connect({ host: '127.0.0.1', port: owned.port });
          socket.once('error', () => resolve(true));
          socket.once('connect', () => {
            socket.destroy();
            resolve(false);
          });
        });
        expect(refused).toBe(true);
        const control = JSON.parse(
          await readFile(path.join(directory, 'control.json'), 'utf8'),
        );
        expect(() => process.kill(control.identity.pid, 0)).toThrow();
      },
      20000,
    );
  },
);
