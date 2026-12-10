import { createHash } from 'node:crypto';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCoordinationEntityHomeStore } from '../src/runtime/entity-home-store.js';
import {
  acquireLocalLock,
  entityLockPath,
  readLocalLock,
} from '../src/runtime/local-lock.js';

interface MemNode {
  kind: 'file' | 'dir';
  content?: string;
}

const mem = vi.hoisted(() => {
  const nodes = new Map<string, MemNode>();
  const hooks: {
    linkError: Error | null;
    afterReadFile:
      | ((filePath: string, content: string) => Promise<void>)
      | null;
    beforeRename: ((src: string, dst: string) => Promise<void>) | null;
  } = {
    linkError: null,
    afterReadFile: null,
    beforeRename: null,
  };

  function norm(target: string): string {
    const resolved = path.resolve(target).replace(/\\/g, '/');
    return resolved.length > 1 && resolved.endsWith('/')
      ? resolved.slice(0, -1)
      : resolved;
  }

  function parentOf(key: string): string {
    const index = key.lastIndexOf('/');
    return index <= 0 ? '/' : key.slice(0, index);
  }

  function hasChildren(dirKey: string): boolean {
    const prefix = `${dirKey}/`;
    for (const candidate of nodes.keys()) {
      if (candidate.startsWith(prefix)) return true;
    }
    return false;
  }

  function errno(code: string, message: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${code}: ${message}`), { code });
  }

  function ensureParents(dirKey: string): void {
    const parts = dirKey.split('/').filter(Boolean);
    let current = dirKey.startsWith('/') ? '' : '';
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? '';
      current =
        index === 0 && !dirKey.startsWith('/') ? part : `${current}/${part}`;
      if (!nodes.has(current)) {
        nodes.set(current, { kind: 'dir' });
      }
    }
  }

  function reset(): void {
    nodes.clear();
    hooks.linkError = null;
    hooks.afterReadFile = null;
    hooks.beforeRename = null;
  }

  return {
    nodes,
    hooks,
    norm,
    parentOf,
    hasChildren,
    errno,
    ensureParents,
    reset,
  };
});

vi.mock('node:fs/promises', () => ({
  mkdir: async (target: string, options?: { recursive?: boolean }) => {
    const key = mem.norm(target);
    const existing = mem.nodes.get(key);
    if (existing) {
      if (options?.recursive && existing.kind === 'dir') return undefined;
      throw mem.errno('EEXIST', key);
    }
    if (options?.recursive) {
      mem.ensureParents(key);
      return undefined;
    }
    const parent = mem.parentOf(key);
    if (mem.nodes.get(parent)?.kind !== 'dir') {
      throw mem.errno('ENOENT', parent);
    }
    mem.nodes.set(key, { kind: 'dir' });
    return undefined;
  },
  lstat: async (target: string) => {
    const key = mem.norm(target);
    const node = mem.nodes.get(key);
    if (!node) throw mem.errno('ENOENT', key);
    return {
      isFile: () => node.kind === 'file',
      isDirectory: () => node.kind === 'dir',
    };
  },
  writeFile: async (
    target: string,
    data: string,
    options?: { flag?: string },
  ) => {
    const key = mem.norm(target);
    const parent = mem.parentOf(key);
    if (mem.nodes.get(parent)?.kind !== 'dir') {
      throw mem.errno('ENOENT', parent);
    }
    const existing = mem.nodes.get(key);
    if (options?.flag === 'wx' && existing) {
      throw mem.errno('EEXIST', key);
    }
    if (existing?.kind === 'dir') {
      throw mem.errno('EISDIR', key);
    }
    mem.nodes.set(key, { kind: 'file', content: String(data) });
  },
  readFile: async (target: string) => {
    const key = mem.norm(target);
    const node = mem.nodes.get(key);
    if (!node) throw mem.errno('ENOENT', key);
    if (node.kind === 'dir') throw mem.errno('EISDIR', key);
    const content = node.content ?? '';
    const hook = mem.hooks.afterReadFile;
    if (hook) {
      await hook(key, content);
    }
    return content;
  },
  link: async (src: string, dst: string) => {
    if (mem.hooks.linkError !== null) {
      throw mem.hooks.linkError;
    }
    const srcKey = mem.norm(src);
    const dstKey = mem.norm(dst);
    const srcNode = mem.nodes.get(srcKey);
    if (!srcNode) throw mem.errno('ENOENT', srcKey);
    if (srcNode.kind !== 'file') throw mem.errno('EPERM', srcKey);
    if (mem.nodes.has(dstKey)) throw mem.errno('EEXIST', dstKey);
    // Share the same file node object to reflect hard-link inode semantics.
    mem.nodes.set(dstKey, srcNode);
  },
  rename: async (src: string, dst: string) => {
    const srcKey = mem.norm(src);
    const dstKey = mem.norm(dst);
    const hook = mem.hooks.beforeRename;
    if (hook) {
      await hook(srcKey, dstKey);
    }
    const srcNode = mem.nodes.get(srcKey);
    if (!srcNode) throw mem.errno('ENOENT', srcKey);
    const dstNode = mem.nodes.get(dstKey);
    if (srcNode.kind === 'dir') {
      if (dstNode) {
        if (dstNode.kind === 'file') throw mem.errno('ENOTDIR', dstKey);
        if (mem.hasChildren(dstKey)) throw mem.errno('ENOTEMPTY', dstKey);
      }
      const movedEntries: Array<[string, MemNode]> = [];
      const prefix = `${srcKey}/`;
      for (const [entryKey, entryNode] of mem.nodes.entries()) {
        if (entryKey === srcKey || entryKey.startsWith(prefix)) {
          movedEntries.push([entryKey, entryNode]);
        }
      }
      for (const [entryKey] of movedEntries) {
        mem.nodes.delete(entryKey);
      }
      for (const [entryKey, entryNode] of movedEntries) {
        const suffix = entryKey.slice(srcKey.length);
        mem.nodes.set(`${dstKey}${suffix}`, entryNode);
      }
      return;
    }
    if (dstNode?.kind === 'dir') {
      throw mem.errno('EISDIR', dstKey);
    }
    mem.nodes.delete(srcKey);
    mem.nodes.set(dstKey, srcNode);
  },
  rm: async (
    target: string,
    options?: { recursive?: boolean; force?: boolean },
  ) => {
    const key = mem.norm(target);
    const node = mem.nodes.get(key);
    if (!node) {
      if (options?.force) return;
      throw mem.errno('ENOENT', key);
    }
    if (node.kind === 'dir') {
      if (!options?.recursive && mem.hasChildren(key)) {
        throw mem.errno('ENOTEMPTY', key);
      }
      const prefix = `${key}/`;
      for (const entryKey of [...mem.nodes.keys()]) {
        if (entryKey === key || entryKey.startsWith(prefix)) {
          mem.nodes.delete(entryKey);
        }
      }
      return;
    }
    mem.nodes.delete(key);
  },
}));

const OP_DEAD = '01JZ4B6W5Z0A1B2C3D4E5F6G7A';
const OP_A = '01JZ4B6W5Z0A1B2C3D4E5F6G7B';
const OP_B = '01JZ4B6W5Z0A1B2C3D4E5F6G7C';
const OP_C = '01JZ4B6W5Z0A1B2C3D4E5F6G7D';
const OP_DEAD_GUARD = '01JZ4B6W5Z0A1B2C3D4E5F6G7E';
const OP_DEAD_RECOVER = '01JZ4B6W5Z0A1B2C3D4E5F6G7F';
const ENTITY_LOCK_KEY = 'project:write';
const VIRTUAL_ROOT = path.resolve('/virtual-starcode-lock-test');

function createStore() {
  return resolveCoordinationEntityHomeStore({
    projectRoot: VIRTUAL_ROOT,
    workspaceId: '01JZ4B6W5Z0A1B2C3D4E5F6G7H',
    checkoutId: '01JZ4B6W5Z0A1B2C3D4E5F6G7J',
    gitCommonDir: null,
    repositoryBindingId: null,
  });
}

function createSignal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mem.reset();
});

describe('local lock concurrent stale-reclaim and lease renewal contracts', () => {
  it.each(['hardlink', 'ENOTSUP'] as const)(
    'prevents a paused reclaimer A from stealing contender B newly published lock (%s)',
    async (mode) => {
      if (mode === 'ENOTSUP') {
        mem.hooks.linkError = mem.errno('ENOTSUP', 'hard links unsupported');
      }
      const home = createStore();
      const baseTime = new Date('2026-05-01T00:00:00.000Z');
      const abandoned = await acquireLocalLock(home, {
        operationId: OP_DEAD,
        entityLockKey: ENTITY_LOCK_KEY,
        processId: 999_999,
        now: baseTime,
        leaseMs: 5_000,
      });
      const reclaimTime = new Date(baseTime.getTime() + 10_000);
      const targetNorm = mem.norm(entityLockPath(home, ENTITY_LOCK_KEY));

      const pausedAfterRead = createSignal();
      const resumeA = createSignal();
      let pausedOnce = false;
      mem.hooks.afterReadFile = async (filePath, content) => {
        const isTargetLock =
          filePath === targetNorm || filePath === `${targetNorm}/owner.json`;
        if (!pausedOnce && isTargetLock && content.includes(OP_DEAD)) {
          pausedOnce = true;
          pausedAfterRead.resolve();
          await resumeA.promise;
        }
      };

      const contenderA = acquireLocalLock(home, {
        operationId: OP_A,
        entityLockKey: ENTITY_LOCK_KEY,
        now: reclaimTime,
      }).then(
        (lock) => ({ status: 'acquired' as const, lock }),
        (error: Error) => ({ status: 'rejected' as const, error }),
      );

      await pausedAfterRead.promise;

      // Contender B runs to completion while A is paused right after reading
      // the expired dead lock and before acquiring reclaim authority / rename.
      const lockB = await acquireLocalLock(home, {
        operationId: OP_B,
        entityLockKey: ENTITY_LOCK_KEY,
        now: reclaimTime,
      });
      expect(lockB.owner.operationId).toBe(OP_B);
      expect(abandoned.owner.operationId).toBe(OP_DEAD);

      resumeA.resolve();
      const outcomeA = await contenderA;
      expect(outcomeA.status).toBe('rejected');
      if (outcomeA.status === 'rejected') {
        expect(outcomeA.error.message).toBe('STARCODE_LOCK_HELD');
      }

      // B's lock must remain intact until B explicitly releases it.
      await expect(readLocalLock(home, ENTITY_LOCK_KEY)).resolves.toEqual(
        lockB.owner,
      );
      await lockB.release();
      await expect(readLocalLock(home, ENTITY_LOCK_KEY)).resolves.toBeNull();

      // Only after B releases may A acquire the lock.
      const lockAAfterRelease = await acquireLocalLock(home, {
        operationId: OP_A,
        entityLockKey: ENTITY_LOCK_KEY,
        now: new Date(reclaimTime.getTime() + 1_000),
      });
      expect(lockAAfterRelease.owner.operationId).toBe(OP_A);
      await lockAAfterRelease.release();
    },
  );

  it.each(['hardlink', 'ENOTSUP'] as const)(
    'serializes concurrent reclaimers when A pauses inside the reclaim guard before rename (%s)',
    async (mode) => {
      if (mode === 'ENOTSUP') {
        mem.hooks.linkError = mem.errno('ENOTSUP', 'hard links unsupported');
      }
      const home = createStore();
      const baseTime = new Date('2026-05-01T00:00:00.000Z');
      await acquireLocalLock(home, {
        operationId: OP_DEAD,
        entityLockKey: ENTITY_LOCK_KEY,
        processId: 999_999,
        now: baseTime,
        leaseMs: 5_000,
      });
      const reclaimTime = new Date(baseTime.getTime() + 10_000);
      const targetNorm = mem.norm(entityLockPath(home, ENTITY_LOCK_KEY));

      const pausedBeforeRename = createSignal();
      const resumeA = createSignal();
      let pausedOnce = false;
      mem.hooks.beforeRename = async (src, dst) => {
        if (
          !pausedOnce &&
          src === targetNorm &&
          dst.startsWith(`${targetNorm}.stale.`)
        ) {
          pausedOnce = true;
          pausedBeforeRename.resolve();
          await resumeA.promise;
        }
      };

      const contenderA = acquireLocalLock(home, {
        operationId: OP_A,
        entityLockKey: ENTITY_LOCK_KEY,
        now: reclaimTime,
      });

      await pausedBeforeRename.promise;

      // While A holds the per-key reclaim guard right before renaming the dead
      // lock, B must be rejected instead of also reclaiming and dual-acquiring.
      await expect(
        acquireLocalLock(home, {
          operationId: OP_B,
          entityLockKey: ENTITY_LOCK_KEY,
          now: reclaimTime,
        }),
      ).rejects.toThrow('STARCODE_LOCK_HELD');

      resumeA.resolve();
      const lockA = await contenderA;
      expect(lockA.owner.operationId).toBe(OP_A);
      await expect(readLocalLock(home, ENTITY_LOCK_KEY)).resolves.toEqual(
        lockA.owner,
      );
      await lockA.release();
    },
  );

  it.each(['hardlink', 'ENOTSUP'] as const)(
    'recovers an expired dead reclaim guard without allowing a live reclaim guard to be stolen (%s)',
    async (mode) => {
      if (mode === 'ENOTSUP') {
        mem.hooks.linkError = mem.errno('ENOTSUP', 'hard links unsupported');
      }
      const home = createStore();
      const baseTime = new Date('2026-05-01T00:00:00.000Z');
      await acquireLocalLock(home, {
        operationId: OP_DEAD,
        entityLockKey: ENTITY_LOCK_KEY,
        processId: 999_999,
        now: baseTime,
        leaseMs: 5_000,
      });
      const targetNorm = mem.norm(entityLockPath(home, ENTITY_LOCK_KEY));
      const reclaimNorm = `${targetNorm}.reclaim`;

      // Seed a live reclaim guard first: must NOT be stolen.
      const liveGuard = {
        schemaVersion: 1,
        operationId: OP_A,
        processId: process.pid,
        storeId: home.storeId,
        entityLockKey: `reclaim:${ENTITY_LOCK_KEY}`,
        acquiredAt: baseTime.toISOString(),
        leaseExpiresAt: new Date(baseTime.getTime() + 5_000).toISOString(),
      };
      mem.nodes.set(reclaimNorm, {
        kind: 'file',
        content: JSON.stringify(liveGuard),
      });
      const afterExpiry = new Date(baseTime.getTime() + 10_000);
      await expect(
        acquireLocalLock(home, {
          operationId: OP_B,
          entityLockKey: ENTITY_LOCK_KEY,
          now: afterExpiry,
        }),
      ).rejects.toThrow('STARCODE_LOCK_HELD');

      // Replace with a dead expired reclaim guard (crashed reclaimer): must recover cleanly.
      mem.nodes.set(reclaimNorm, {
        kind: 'file',
        content: JSON.stringify({ ...liveGuard, processId: 999_999 }),
      });
      const recovered = await acquireLocalLock(home, {
        operationId: OP_B,
        entityLockKey: ENTITY_LOCK_KEY,
        now: afterExpiry,
      });
      expect(recovered.owner.operationId).toBe(OP_B);
      expect(mem.nodes.has(reclaimNorm)).toBe(false);
      await recovered.release();
    },
  );

  it.each(['hardlink', 'ENOTSUP'] as const)(
    'keeps the original leaseMs fixed across consecutive renew() calls (%s)',
    async (mode) => {
      if (mode === 'ENOTSUP') {
        mem.hooks.linkError = mem.errno('ENOTSUP', 'hard links unsupported');
      }
      const home = createStore();
      const t0 = new Date('2026-05-01T00:00:00.000Z');
      const leaseMs = 5_000;
      const lock = await acquireLocalLock(home, {
        operationId: OP_A,
        entityLockKey: ENTITY_LOCK_KEY,
        now: t0,
        leaseMs,
      });
      expect(lock.owner.acquiredAt).toBe(t0.toISOString());
      expect(lock.owner.leaseExpiresAt).toBe(
        new Date(t0.getTime() + leaseMs).toISOString(),
      );

      for (const offsetMs of [3_000, 6_000, 9_000, 12_000]) {
        const renewAt = new Date(t0.getTime() + offsetMs);
        await lock.renew(renewAt);
        const expectedExpiry = new Date(
          renewAt.getTime() + leaseMs,
        ).toISOString();
        expect(lock.owner.acquiredAt).toBe(t0.toISOString());
        expect(lock.owner.leaseExpiresAt).toBe(expectedExpiry);
        const stored = await readLocalLock(home, ENTITY_LOCK_KEY);
        expect(stored?.leaseExpiresAt).toBe(expectedExpiry);
      }

      await lock.release();
    },
  );

  it.each(['hardlink', 'ENOTSUP'] as const)(
    'fails closed with STARCODE_LOCK_RECOVERY_REQUIRED and zero dual holders when all three lock layers are expired and dead (%s)',
    async (mode) => {
      if (mode === 'ENOTSUP') {
        mem.hooks.linkError = mem.errno('ENOTSUP', 'hard links unsupported');
      }
      const home = createStore();
      const baseTime = new Date('2026-05-01T00:00:00.000Z');
      const leaseMs = 5_000;
      const expiredAt = new Date(baseTime.getTime() + leaseMs).toISOString();

      await acquireLocalLock(home, {
        operationId: OP_DEAD,
        entityLockKey: ENTITY_LOCK_KEY,
        processId: 999_999,
        now: baseTime,
        leaseMs,
      });

      const targetNorm = mem.norm(entityLockPath(home, ENTITY_LOCK_KEY));
      const reclaimNorm = `${targetNorm}.reclaim`;
      const deadReclaimGuard = {
        schemaVersion: 1,
        operationId: OP_DEAD_GUARD,
        processId: 999_998,
        storeId: home.storeId,
        entityLockKey: `reclaim:${ENTITY_LOCK_KEY}`,
        acquiredAt: baseTime.toISOString(),
        leaseExpiresAt: expiredAt,
      };
      const fingerprint = createHash('sha256')
        .update(
          `${deadReclaimGuard.operationId}:${deadReclaimGuard.processId}:${deadReclaimGuard.acquiredAt}:${deadReclaimGuard.leaseExpiresAt}`,
          'utf8',
        )
        .digest('hex')
        .slice(0, 16);
      const recoverNorm = `${reclaimNorm}.recover.${fingerprint}`;
      const deadRecoverGuard = {
        schemaVersion: 1,
        operationId: OP_DEAD_RECOVER,
        processId: 999_997,
        storeId: home.storeId,
        entityLockKey: `recover:${ENTITY_LOCK_KEY}`,
        acquiredAt: baseTime.toISOString(),
        leaseExpiresAt: expiredAt,
      };

      if (mode === 'ENOTSUP') {
        mem.nodes.set(reclaimNorm, { kind: 'dir' });
        mem.nodes.set(`${reclaimNorm}/owner.json`, {
          kind: 'file',
          content: JSON.stringify(deadReclaimGuard),
        });
        mem.nodes.set(recoverNorm, { kind: 'dir' });
        mem.nodes.set(`${recoverNorm}/owner.json`, {
          kind: 'file',
          content: JSON.stringify(deadRecoverGuard),
        });
      } else {
        mem.nodes.set(reclaimNorm, {
          kind: 'file',
          content: JSON.stringify(deadReclaimGuard),
        });
        mem.nodes.set(recoverNorm, {
          kind: 'file',
          content: JSON.stringify(deadRecoverGuard),
        });
      }

      // Interleave contenders A, B, and C by pausing A right after reading the
      // expired dead secondary recovery guard while B and C also contend.
      const pausedAfterRecoverRead = createSignal();
      const resumeA = createSignal();
      let pausedOnce = false;
      mem.hooks.afterReadFile = async (filePath, content) => {
        const isRecoverFile =
          filePath === recoverNorm || filePath === `${recoverNorm}/owner.json`;
        if (!pausedOnce && isRecoverFile && content.includes(OP_DEAD_RECOVER)) {
          pausedOnce = true;
          pausedAfterRecoverRead.resolve();
          await resumeA.promise;
        }
      };

      const afterExpiry = new Date(baseTime.getTime() + 10_000);
      const attemptA = acquireLocalLock(home, {
        operationId: OP_A,
        entityLockKey: ENTITY_LOCK_KEY,
        now: afterExpiry,
      });

      await pausedAfterRecoverRead.promise;

      const [outcomeB, outcomeC] = await Promise.allSettled([
        acquireLocalLock(home, {
          operationId: OP_B,
          entityLockKey: ENTITY_LOCK_KEY,
          now: afterExpiry,
        }),
        acquireLocalLock(home, {
          operationId: OP_C,
          entityLockKey: ENTITY_LOCK_KEY,
          now: afterExpiry,
        }),
      ]);

      resumeA.resolve();
      const [outcomeA] = await Promise.allSettled([attemptA]);

      for (const outcome of [outcomeA, outcomeB, outcomeC]) {
        expect(outcome.status).toBe('rejected');
        if (outcome.status === 'rejected') {
          expect(outcome.reason.message).toContain(
            'STARCODE_LOCK_RECOVERY_REQUIRED',
          );
        }
      }

      // On-disk evidence across all three layers must stay preserved for manual recovery.
      expect((await readLocalLock(home, ENTITY_LOCK_KEY))?.operationId).toBe(
        OP_DEAD,
      );
      expect(mem.nodes.has(reclaimNorm)).toBe(true);
      expect(mem.nodes.has(recoverNorm)).toBe(true);
    },
  );
});
