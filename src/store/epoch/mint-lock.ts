import { dirname, join } from 'node:path';
import { thrownErrnoCode } from '../../infra/error-format.js';
import {
  acquireSharedFileLockNoRepairSync,
  attemptExclusiveFileLockSync,
  createSharedFileLockSync,
  type ExclusiveFileLockAttempt,
  type FileLockLease,
} from '../../infra/fs-lock.js';
import { EPOCH_GUARD_FILE_NAME, STORE_LOCK_FILE_NAME } from './constants.js';

// Windows cannot rename a directory containing an open SQLite file. Keep the
// mint's shared lease in the store root until the published .lock is held.
// One stable guard covers concurrent mints and survives process crashes.
export function epochGuardPath(directory: string): string {
  return join(dirname(directory), EPOCH_GUARD_FILE_NAME);
}

export function createMintLease(directory: string): FileLockLease {
  const path = join(directory, STORE_LOCK_FILE_NAME);
  if (process.platform !== 'win32') return createSharedFileLockSync(path);
  const release = createSharedFileLockSync(epochGuardPath(directory));
  try {
    createSharedFileLockSync(path)();
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export function transferMintLease(directory: string, release: FileLockLease): FileLockLease {
  if (process.platform !== 'win32') return release;
  const published = acquireSharedFileLockNoRepairSync(join(directory, STORE_LOCK_FILE_NAME), 5_000);
  try {
    release();
    return published;
  } catch (error) {
    published();
    throw error;
  }
}

export function attemptEpochGuard(path: string): Exclude<ExclusiveFileLockAttempt, { kind: 'malformed' }> {
  const guard = attemptExclusiveFileLockSync(path);
  // A malformed guard says nothing about the epoch and cannot authorize removal.
  return guard.kind === 'malformed'
    ? { kind: 'unobservable', cause: new Error('Malformed store epoch publication guard.') }
    : guard;
}

function existingGuard(path: string) {
  const guard = attemptEpochGuard(path);
  return guard.kind === 'unobservable' && thrownErrnoCode(guard.cause) === 'ENOENT' ? null : guard;
}

/** An exclusive .lock alone cannot prove absence while a mint is changing names. */
export function attemptExclusiveEpochLockSync(path: string, busyTimeoutMs = 0): ExclusiveFileLockAttempt {
  if (process.platform !== 'win32') return attemptExclusiveFileLockSync(path, busyTimeoutMs);
  // Keep the parent locked until the inner lease pins the directory. Otherwise
  // an exclusive observer could open .lock between a mover's drain and rename.
  const parent = epochGuardPath(dirname(path));
  let guard = existingGuard(parent);
  if (guard && guard.kind !== 'acquired') return guard;
  const epoch = attemptExclusiveFileLockSync(path, busyTimeoutMs);
  // Older stores may have acquired their first guard while .lock was opening.
  if (!guard && epoch.kind === 'acquired') guard = existingGuard(parent);
  if (!guard) return epoch;
  if (guard.kind !== 'acquired') {
    if (epoch.kind === 'acquired') epoch.lease();
    return guard;
  }
  try {
    guard.lease();
    return epoch;
  } catch (cause) {
    if (epoch.kind === 'acquired') epoch.lease();
    return { kind: 'unobservable', cause };
  }
}
