import { dirname } from 'node:path';
import { thrownErrnoCode } from '../../infra/error-format.js';
import {
  acquireSharedFileLockNoRepairSync,
  acquireSharedFileLockSync,
  attemptExclusiveFileLockSync,
  createSharedFileLockSync,
  ensureFileLockInExistingDirectory,
  tryAcquireExclusiveFileLockSync,
  type ExclusiveFileLockAttempt,
  type FileLockLease,
} from '../../infra/fs-lock.js';
import { attemptEpochGuard, attemptExclusiveEpochLockSync, epochGuardPath } from './mint-lock.js';

// Observation must also work in an older, read-only store without a guard.
function enterParent(guard: string, timeoutMs: number): FileLockLease | undefined {
  try {
    return acquireSharedFileLockNoRepairSync(guard, timeoutMs);
  } catch (cause) {
    if (thrownErrnoCode(cause) !== 'ENOENT') throw cause;
    return undefined;
  }
}

/** Hold the parent guard only until the epoch's own SQLite lease pins its address. */
export function acquireEpochReader(
  path: string,
  mode: 'observe' | 'read' | 'create',
  timeoutMs = mode === 'observe' ? 0 : 5_000,
): FileLockLease {
  const open = mode === 'observe' ? acquireSharedFileLockNoRepairSync : acquireSharedFileLockSync;
  if (process.platform !== 'win32') {
    return mode === 'create' ? createSharedFileLockSync(path, timeoutMs) : open(path, timeoutMs);
  }
  const guard = epochGuardPath(dirname(path));
  if (mode === 'create') ensureFileLockInExistingDirectory(guard);
  const leave = enterParent(guard, timeoutMs);
  let reader: FileLockLease | undefined;
  try {
    try {
      // A stale historical address must never recreate a directory after it moved.
      if (mode === 'create') ensureFileLockInExistingDirectory(path);
      reader = open(path, timeoutMs);
      // A mover may have created the first guard just before we opened .lock.
      // Do not wait for it while holding the very lease it needs to drain.
      if (!leave) enterParent(guard, 0)?.();
      return reader;
    } finally {
      leave?.();
    }
  } catch (cause) {
    reader?.();
    throw cause;
  }
}

export function tryAcquireWriterRecoveryLock(path: string): FileLockLease | null {
  if (process.platform !== 'win32') return tryAcquireExclusiveFileLockSync(path);
  const attempt = attemptExclusiveEpochLockSync(path);
  if (attempt.kind === 'unobservable') throw attempt.cause;
  return attempt.kind === 'acquired' ? attempt.lease : null;
}

/** Windows must close the inner SQLite handle before rename. Keep both
 * parent addresses exclusively guarded from before drain through publication. */
export function attemptEpochMove(lockPath: string, timeoutMs = 0, destination?: string): ExclusiveFileLockAttempt {
  if (process.platform !== 'win32') return attemptExclusiveEpochLockSync(lockPath, timeoutMs);
  const sourceGuard = epochGuardPath(dirname(lockPath));
  const destinationGuard = destination === undefined ? sourceGuard : epochGuardPath(destination);
  let sourceLease: FileLockLease | undefined;
  let destinationLease: FileLockLease | undefined;
  const release = () => {
    try {
      destinationLease?.();
    } finally {
      sourceLease?.();
    }
  };
  let transferred = false;
  try {
    for (const path of new Set([sourceGuard, destinationGuard])) {
      ensureFileLockInExistingDirectory(path);
      // Never wait for the other parent during a concurrent reverse move.
      const guard = attemptEpochGuard(path);
      if (guard.kind !== 'acquired') return guard;
      if (path === sourceGuard) sourceLease = guard.lease;
      else destinationLease = guard.lease;
    }
    const inner = attemptExclusiveFileLockSync(lockPath, timeoutMs);
    if (inner.kind !== 'acquired') return inner;
    inner.lease();
    transferred = true;
    return { kind: 'acquired', lease: release };
  } catch (cause) {
    return { kind: 'unobservable', cause };
  } finally {
    if (!transferred) release();
  }
}
