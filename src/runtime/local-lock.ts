import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { type Ulid, assertUlid } from '../context/ids.js';
import { assertKnownKeys, assertRecord } from '../context/validation.js';
import { replaceFileAtomically } from './atomic-file.js';
import { type EntityHomeStore, lockDirectory } from './entity-home-store.js';

export interface LocalLockOwnerV1 {
  schemaVersion: 1;
  operationId: Ulid;
  processId: number;
  storeId: string;
  entityLockKey: string;
  acquiredAt: string;
  /**
   * A bounded lease makes an abandoned lock diagnosable and renewable. Older
   * lock files omit it; they remain readable but are never stolen blindly.
   */
  leaseExpiresAt: string | null;
}

export interface AcquireLocalLockInput {
  operationId: Ulid;
  entityLockKey: string;
  processId?: number;
  now?: Date;
  leaseMs?: number;
}

export interface LocalLockHandle {
  readonly storeId: string;
  readonly entityLockKey: string;
  readonly owner: LocalLockOwnerV1;
  renew(now?: Date): Promise<void>;
  release(): Promise<void>;
}

/**
 * A durable multi-store operation holds each store's canonical locks in one
 * deterministic global order. Secondary operation reservations describe the
 * same lock keys for recovery after the original process exits.
 */
export interface OperationEntityLockTarget {
  store: EntityHomeStore;
  entityLockKeys: string[];
}

const ENTITY_LOCK_KEY_PATTERN = /^[a-z][a-z0-9_-]*:[^\0/\\]+$/;
const DEFAULT_LOCK_LEASE_MS = 30_000;
const MINIMUM_LOCK_LEASE_MS = 1_000;
const MAXIMUM_LOCK_LEASE_MS = 5 * 60_000;

export async function acquireLocalLock(
  store: EntityHomeStore,
  input: AcquireLocalLockInput,
): Promise<LocalLockHandle> {
  const leaseMs = parseLeaseMs(input.leaseMs);
  const owner = createLockOwner(store, input, leaseMs);
  const target = lockPath(store, owner.entityLockKey);
  await mkdir(lockDirectory(store), { recursive: true });
  const temporary = temporaryOwnerPath(target);
  let directory: string | undefined;
  try {
    await writeOwnerFile(temporary, owner);
    let acquired = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        // The exclusive link publishes complete ownership in one operation.
        // A crash before it leaves only an unclaimed temporary file.
        if (directory === undefined) {
          try {
            await link(temporary, target);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EXDEV')
              throw error;
            const staged = `${temporary}.dir`;
            await mkdir(staged);
            directory = staged;
            await rename(temporary, path.join(staged, 'owner.json'));
          }
        }
        if (directory !== undefined)
          await publishOwnerDirectory(directory, target);
        acquired = true;
        break;
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        if (
          !(await reclaimExpiredDeadLock(store, owner.entityLockKey, owner))
        ) {
          throw new Error('STARCODE_LOCK_HELD');
        }
      }
    }
    if (!acquired) throw new Error('STARCODE_LOCK_HELD');
  } finally {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    // Cleanup cannot undo or misreport an already published lock.
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  let released = false;
  let currentOwner = owner;
  // A late renewal must never replace a successor after release.
  let pending = Promise.resolve();
  function serialize(action: () => Promise<void>): Promise<void> {
    const result = pending.then(action);
    pending = result.catch(() => undefined);
    return result;
  }
  return {
    storeId: store.storeId,
    entityLockKey: owner.entityLockKey,
    get owner(): LocalLockOwnerV1 {
      return currentOwner;
    },
    renew(now: Date = new Date()): Promise<void> {
      return serialize(async () => {
        if (released) throw new Error('STARCODE_LOCK_OWNERSHIP_LOST');
        const next = renewLockOwner(currentOwner, now, leaseMs);
        const current = await readLocalLock(store, currentOwner.entityLockKey);
        if (!sameLockOwner(current, currentOwner)) {
          throw new Error('STARCODE_LOCK_OWNERSHIP_LOST');
        }
        await atomicWriteLockOwner(
          directory === undefined ? target : path.join(target, 'owner.json'),
          next,
        );
        currentOwner = next;
      });
    },
    release(): Promise<void> {
      return serialize(async () => {
        if (released) return;
        const current = await readLocalLock(store, currentOwner.entityLockKey);
        if (!sameLockOwner(current, currentOwner)) {
          throw new Error('STARCODE_LOCK_OWNERSHIP_LOST');
        }
        if (directory !== undefined) {
          // Keep the canonical directory nonempty until the lock disappears.
          const retired = temporaryOwnerPath(target);
          await rename(target, retired);
          released = true;
          await rm(retired, { recursive: true });
        } else {
          await rm(target, { recursive: true, force: false });
          released = true;
        }
      });
    },
  };
}

/** Acquires every store-local lock in UTF-8 key order to avoid lock cycles. */
export async function acquireEntityLocks(
  store: EntityHomeStore,
  operationId: Ulid,
  entityLockKeys: string[],
  options: { processId?: number; now?: Date; leaseMs?: number } = {},
): Promise<LocalLockHandle[]> {
  assertUlid(operationId, 'local lock operationId');
  const orderedKeys = normalizeEntityLockKeys(entityLockKeys);
  const locks: LocalLockHandle[] = [];
  try {
    for (const entityLockKey of orderedKeys) {
      locks.push(
        await acquireLocalLock(store, {
          operationId,
          entityLockKey,
          processId: options.processId,
          now: options.now,
          leaseMs: options.leaseMs,
        }),
      );
    }
    return locks;
  } catch (error) {
    await Promise.allSettled(
      [...locks].reverse().map((lock) => lock.release()),
    );
    throw error;
  }
}

/**
 * Acquires canonical locks across one or more entity-home stores. Stores are
 * ordered before their locally ordered keys, avoiding source/destination
 * lock cycles for operations such as local-to-shared promotion.
 */
export async function acquireOperationEntityLocks(
  operationId: Ulid,
  targets: OperationEntityLockTarget[],
  options: { processId?: number; now?: Date; leaseMs?: number } = {},
): Promise<LocalLockHandle[]> {
  assertUlid(operationId, 'operation lock operationId');
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('operation lock targets must not be empty');
  }
  const byStoreId = new Map<string, OperationEntityLockTarget>();
  for (const target of targets) {
    const normalizedKeys = normalizeEntityLockKeys(target.entityLockKeys);
    const existing = byStoreId.get(target.store.storeId);
    if (existing !== undefined) {
      throw new Error('operation lock targets must not repeat a store');
    }
    byStoreId.set(target.store.storeId, {
      store: target.store,
      entityLockKeys: normalizedKeys,
    });
  }
  const locks: LocalLockHandle[] = [];
  try {
    for (const target of [...byStoreId.values()].sort((left, right) =>
      compareUtf8(left.store.storeId, right.store.storeId),
    )) {
      locks.push(
        ...(await acquireEntityLocks(
          target.store,
          operationId,
          target.entityLockKeys,
          options,
        )),
      );
    }
    return locks;
  } catch (error) {
    await Promise.allSettled(
      [...locks].reverse().map((lock) => lock.release()),
    );
    throw error;
  }
}

export async function readLocalLock(
  store: EntityHomeStore,
  entityLockKey: string,
): Promise<LocalLockOwnerV1 | null> {
  assertEntityLockKey(entityLockKey);
  return readLockAtPath(
    lockPath(store, entityLockKey),
    store.storeId,
    entityLockKey,
  );
}

async function readLockAtPath(
  target: string,
  expectedStoreId: string,
  expectedEntityLockKey: string,
): Promise<LocalLockOwnerV1 | null> {
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const entry = await lstat(target);
      if (!entry.isFile() && !entry.isDirectory()) {
        throw new Error('STARCODE_LOCK_CORRUPT');
      }
      let raw: string;
      try {
        raw = await readFile(
          entry.isDirectory() ? path.join(target, 'owner.json') : target,
          'utf8',
        );
      } catch (error) {
        // A released legacy directory can be replaced by a file (or vice versa)
        // after lstat. Recheck the shape rather than relying on platform errno.
        const current = await lstat(target);
        if (entry.isDirectory() !== current.isDirectory()) continue;
        throw error;
      }
      const owner = parseLocalLockOwner(JSON.parse(raw));
      if (
        owner.storeId !== expectedStoreId ||
        owner.entityLockKey !== expectedEntityLockKey
      ) {
        throw new Error('STARCODE_LOCK_CORRUPT');
      }
      return owner;
    }
    throw new Error('STARCODE_LOCK_HELD');
  } catch (error) {
    if (isNotFound(error)) return null;
    if (error instanceof SyntaxError) throw new Error('STARCODE_LOCK_CORRUPT');
    throw error;
  }
}

export function entityLockPath(
  store: EntityHomeStore,
  entityLockKey: string,
): string {
  return lockPath(store, entityLockKey);
}

export function parseLocalLockOwner(value: unknown): LocalLockOwnerV1 {
  assertRecord(value, 'local lock owner');
  assertKnownKeys(
    value,
    [
      'schemaVersion',
      'operationId',
      'processId',
      'storeId',
      'entityLockKey',
      'acquiredAt',
      'leaseExpiresAt',
    ],
    'local lock owner',
  );
  if (value.schemaVersion !== 1) {
    throw new Error('local lock owner schemaVersion must be 1');
  }
  assertUlid(value.operationId, 'local lock operationId');
  assertEntityLockKey(value.entityLockKey);
  if (
    typeof value.processId !== 'number' ||
    !Number.isSafeInteger(value.processId) ||
    value.processId < 1
  ) {
    throw new Error('local lock processId must be a positive integer');
  }
  if (typeof value.storeId !== 'string' || !value.storeId.trim()) {
    throw new Error('local lock storeId is required');
  }
  return {
    schemaVersion: 1,
    operationId: value.operationId,
    processId: value.processId,
    storeId: value.storeId,
    entityLockKey: value.entityLockKey,
    acquiredAt: parseTimestamp(value.acquiredAt, 'local lock acquiredAt'),
    leaseExpiresAt:
      value.leaseExpiresAt === undefined
        ? null
        : value.leaseExpiresAt === null
          ? null
          : parseTimestamp(value.leaseExpiresAt, 'local lock leaseExpiresAt'),
  };
}

export function normalizeEntityLockKeys(entityLockKeys: string[]): string[] {
  if (!Array.isArray(entityLockKeys) || entityLockKeys.length === 0) {
    throw new Error('entity lock keys must be a non-empty array');
  }
  const keys = new Set<string>();
  for (const key of entityLockKeys) {
    assertEntityLockKey(key);
    if (keys.has(key)) throw new Error('entity lock keys must not repeat');
    keys.add(key);
  }
  return [...keys].sort(compareUtf8);
}

function createLockOwner(
  store: EntityHomeStore,
  input: AcquireLocalLockInput,
  leaseMs: number,
): LocalLockOwnerV1 {
  assertUlid(input.operationId, 'local lock operationId');
  assertEntityLockKey(input.entityLockKey);
  const processId = input.processId ?? process.pid;
  if (!Number.isSafeInteger(processId) || processId < 1) {
    throw new Error('local lock processId must be a positive integer');
  }
  const now = input.now ?? new Date();
  return {
    schemaVersion: 1,
    operationId: input.operationId,
    processId,
    storeId: store.storeId,
    entityLockKey: input.entityLockKey,
    acquiredAt: now.toISOString(),
    leaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString(),
  };
}

function renewLockOwner(
  owner: LocalLockOwnerV1,
  now: Date,
  leaseMs: number,
): LocalLockOwnerV1 {
  if (owner.leaseExpiresAt === null) {
    throw new Error('STARCODE_LOCK_LEASE_UNAVAILABLE');
  }
  return {
    ...owner,
    leaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString(),
  };
}

function isExpiredDeadLock(
  existing: LocalLockOwnerV1 | null,
  contenderAcquiredAtMs: number,
): existing is LocalLockOwnerV1 {
  return (
    existing !== null &&
    existing.leaseExpiresAt !== null &&
    Date.parse(existing.leaseExpiresAt) < contenderAcquiredAtMs &&
    !processIsAlive(existing.processId)
  );
}

/**
 * Reclaim complete file locks and legacy directory locks after owner death.
 * We reclaim only an expired lease whose process is demonstrably gone, and
 * serialize reclaimers per lock key so a paused reclaimer can never move away
 * a new live lock published by another winner.
 */
async function reclaimExpiredDeadLock(
  store: EntityHomeStore,
  entityLockKey: string,
  contender: LocalLockOwnerV1,
): Promise<boolean> {
  const contenderNowMs = Date.parse(contender.acquiredAt);
  const existing = await readLocalLock(store, entityLockKey);
  if (!isExpiredDeadLock(existing, contenderNowMs)) {
    return false;
  }
  const target = lockPath(store, entityLockKey);
  const guard = await acquireReclaimGuard(store, target, contender);
  if (guard === null) {
    return false;
  }
  try {
    // Re-read after acquiring the per-key reclaim guard so a delayed contender
    // cannot rename a fresh lock published by an earlier winner.
    const current = await readLocalLock(store, entityLockKey);
    if (current === null) {
      return !(await pathExists(target));
    }
    if (
      !sameLockOwner(current, existing) &&
      !isExpiredDeadLock(current, contenderNowMs)
    ) {
      return false;
    }
    const staleDirectory = `${target}.stale.${process.pid}.${randomUUID()}`;
    try {
      await rename(target, staleDirectory);
    } catch (error) {
      if (isNotFound(error) || isAlreadyExists(error)) return true;
      throw error;
    }
    await rm(staleDirectory, { recursive: true, force: true });
    return true;
  } finally {
    await guard.release();
  }
}

async function acquireReclaimGuard(
  store: EntityHomeStore,
  target: string,
  contender: LocalLockOwnerV1,
): Promise<{ release(): Promise<void> } | null> {
  const reclaimTarget = `${target}.reclaim`;
  const reclaimKey = `reclaim:${contender.entityLockKey}`;
  const contenderNowMs = Date.parse(contender.acquiredAt);
  const guardOwner: LocalLockOwnerV1 = {
    schemaVersion: 1,
    operationId: contender.operationId,
    processId: contender.processId,
    storeId: store.storeId,
    entityLockKey: reclaimKey,
    acquiredAt: contender.acquiredAt,
    leaseExpiresAt: new Date(
      contenderNowMs + DEFAULT_LOCK_LEASE_MS,
    ).toISOString(),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const published = await tryPublishExclusiveOwner(reclaimTarget, guardOwner);
    if (published !== null) {
      let released = false;
      return {
        async release(): Promise<void> {
          if (released) return;
          released = true;
          await releasePublishedOwner(
            reclaimTarget,
            guardOwner,
            published.mode,
          );
        },
      };
    }
    const existingGuard = await readLockAtPath(
      reclaimTarget,
      store.storeId,
      reclaimKey,
    );
    if (existingGuard === null) {
      if (!(await pathExists(reclaimTarget))) continue;
      return null;
    }
    if (!isExpiredDeadLock(existingGuard, contenderNowMs)) {
      return null;
    }
    if (
      !(await recoverExpiredReclaimGuard(
        store,
        reclaimTarget,
        reclaimKey,
        existingGuard,
        contender,
      ))
    ) {
      return null;
    }
  }
  return null;
}

async function recoverExpiredReclaimGuard(
  store: EntityHomeStore,
  reclaimTarget: string,
  reclaimKey: string,
  deadGuard: LocalLockOwnerV1,
  contender: LocalLockOwnerV1,
): Promise<boolean> {
  const fingerprint = createHash('sha256')
    .update(
      `${deadGuard.operationId}:${deadGuard.processId}:${deadGuard.acquiredAt}:${deadGuard.leaseExpiresAt ?? ''}`,
      'utf8',
    )
    .digest('hex')
    .slice(0, 16);
  const recoverTarget = `${reclaimTarget}.recover.${fingerprint}`;
  const recoverKey = `recover:${contender.entityLockKey}`;
  const contenderNowMs = Date.parse(contender.acquiredAt);
  const recoverOwner: LocalLockOwnerV1 = {
    schemaVersion: 1,
    operationId: contender.operationId,
    processId: contender.processId,
    storeId: store.storeId,
    entityLockKey: recoverKey,
    acquiredAt: contender.acquiredAt,
    leaseExpiresAt: new Date(
      contenderNowMs + DEFAULT_LOCK_LEASE_MS,
    ).toISOString(),
  };
  const published = await tryPublishExclusiveOwner(recoverTarget, recoverOwner);
  if (published === null) {
    const existingRecover = await readLockAtPath(
      recoverTarget,
      store.storeId,
      recoverKey,
    );
    if (existingRecover === null) {
      if (!(await pathExists(recoverTarget))) return false;
      throw new Error(
        `STARCODE_LOCK_RECOVERY_REQUIRED: unreadable secondary recovery guard "${path.basename(recoverTarget)}" for "${contender.entityLockKey}"; confirm no active writer is running and inspect or clear stale lock artifacts manually before retrying.`,
      );
    }
    if (!isExpiredDeadLock(existingRecover, contenderNowMs)) {
      return false;
    }
    // Fail-closed: never run an unsynchronized rename on a reusable secondary
    // recovery path. Preserve on-disk evidence and require explicit manual
    // recovery rather than opening a multi-layer concurrent lock-steal window.
    throw new Error(
      `STARCODE_LOCK_RECOVERY_REQUIRED: expired dead secondary recovery guard "${path.basename(recoverTarget)}" for "${contender.entityLockKey}"; confirm no active writer is running and inspect or clear stale lock artifacts manually before retrying.`,
    );
  }
  try {
    const currentGuard = await readLockAtPath(
      reclaimTarget,
      store.storeId,
      reclaimKey,
    );
    if (currentGuard === null) {
      return !(await pathExists(reclaimTarget));
    }
    if (!sameLockOwner(currentGuard, deadGuard)) {
      return false;
    }
    const staleGuard = `${reclaimTarget}.stale.${process.pid}.${randomUUID()}`;
    try {
      await rename(reclaimTarget, staleGuard);
    } catch (error) {
      if (isNotFound(error) || isAlreadyExists(error)) return true;
      throw error;
    }
    await rm(staleGuard, { recursive: true, force: true });
    return true;
  } finally {
    await releasePublishedOwner(
      recoverTarget,
      recoverOwner,
      published.mode,
    ).catch(() => undefined);
  }
}

async function tryPublishExclusiveOwner(
  target: string,
  owner: LocalLockOwnerV1,
): Promise<{ mode: 'file' | 'directory' } | null> {
  const temporary = temporaryOwnerPath(target);
  let directory: string | undefined;
  try {
    await writeOwnerFile(temporary, owner);
    try {
      await link(temporary, target);
      return { mode: 'file' };
    } catch (error) {
      if (isAlreadyExists(error)) return null;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EXDEV') {
        throw error;
      }
      const staged = `${temporary}.dir`;
      await mkdir(staged);
      directory = staged;
      await rename(temporary, path.join(staged, 'owner.json'));
      try {
        await publishOwnerDirectory(staged, target);
        return { mode: 'directory' };
      } catch (publishError) {
        if (isAlreadyExists(publishError)) return null;
        throw publishError;
      }
    }
  } finally {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function releasePublishedOwner(
  target: string,
  expectedOwner: LocalLockOwnerV1,
  mode: 'file' | 'directory',
): Promise<void> {
  const current = await readLockAtPath(
    target,
    expectedOwner.storeId,
    expectedOwner.entityLockKey,
  );
  if (!sameLockOwner(current, expectedOwner)) {
    throw new Error('STARCODE_LOCK_OWNERSHIP_LOST');
  }
  if (mode === 'directory') {
    const retired = temporaryOwnerPath(target);
    await rename(target, retired);
    await rm(retired, { recursive: true });
  } else {
    await rm(target, { recursive: true, force: false });
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function processIsAlive(processId: number): boolean {
  if (processId === process.pid) return true;
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return !(
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ESRCH'
    );
  }
}

async function atomicWriteLockOwner(
  target: string,
  owner: LocalLockOwnerV1,
): Promise<void> {
  const temporary = temporaryOwnerPath(target);
  try {
    await writeOwnerFile(temporary, owner);
    await replaceFileAtomically(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function publishOwnerDirectory(
  staged: string,
  target: string,
): Promise<void> {
  // POSIX rename can replace an empty directory. Respect existing legacy locks.
  const occupied = () =>
    lstat(target).then(
      () => true,
      (error) => {
        if (isNotFound(error)) return false;
        throw error;
      },
    );
  const conflict = () =>
    Object.assign(new Error('lock exists'), { code: 'EEXIST' });
  if (await occupied()) throw conflict();
  try {
    await rename(staged, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOTEMPTY' || code === 'ENOTDIR' || code === 'EISDIR')
      throw conflict();
    if ((code === 'EPERM' || code === 'EACCES') && (await occupied()))
      throw conflict();
    throw error;
  }
}

function temporaryOwnerPath(target: string): string {
  return `${target}.pending.${process.pid}.${randomUUID()}`;
}

async function writeOwnerFile(
  target: string,
  owner: LocalLockOwnerV1,
): Promise<void> {
  await writeFile(target, `${JSON.stringify(owner, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  });
}

function parseLeaseMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_LOCK_LEASE_MS;
  if (
    !Number.isSafeInteger(value) ||
    value < MINIMUM_LOCK_LEASE_MS ||
    value > MAXIMUM_LOCK_LEASE_MS
  ) {
    throw new Error('local lock leaseMs is invalid');
  }
  return value;
}

function lockPath(store: EntityHomeStore, entityLockKey: string): string {
  assertEntityLockKey(entityLockKey);
  const fileName = createHash('sha256')
    .update(entityLockKey, 'utf8')
    .digest('hex');
  return path.join(lockDirectory(store), `${fileName}.lock`);
}

function assertEntityLockKey(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    !ENTITY_LOCK_KEY_PATTERN.test(value) ||
    value.includes('..')
  ) {
    throw new Error('entity lock key is invalid');
  }
}

function sameLockOwner(
  current: LocalLockOwnerV1 | null,
  expected: LocalLockOwnerV1,
): boolean {
  return (
    current !== null &&
    current.operationId === expected.operationId &&
    current.processId === expected.processId &&
    current.storeId === expected.storeId &&
    current.entityLockKey === expected.entityLockKey &&
    current.acquiredAt === expected.acquiredAt &&
    current.leaseExpiresAt === expected.leaseExpiresAt
  );
}

function compareUtf8(left: string, right: string): number {
  return Buffer.from(left, 'utf8').compare(Buffer.from(right, 'utf8'));
}

function parseTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new Error(`${label} must be an ISO timestamp`);
  }
  return value;
}

function isAlreadyExists(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'EEXIST'
  );
}

function isNotFound(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}
