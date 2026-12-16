import { dirname, join } from 'node:path';
import { thrownErrnoCode } from '../../infra/error-format.js';
import {
  acquireSharedFileLockNoRepairSync,
  attemptExclusiveFileLockSync,
  createSharedFileLockSync,
  type ExclusiveFileLockAttempt,
  type FileLockLease,
} from '../../infra/fs-lock.js';
import { STORE_LOCK_FILE_NAME } from './constants.js';

// Windows cannot rename a directory containing an open SQLite file. Keep the
// mint's shared lease in the store root until the published .lock is held.
// One stable guard covers concurrent mints and survives process crashes.
function mintGuard(directory: string): string {
  return join(dirname(directory), '.coral-epoch-publication.lock');
}

export function createMintLease(directory: string): FileLockLease {
  const path = join(directory, STORE_LOCK_FILE_NAME);
  if (process.platform !== 'win32') return createSharedFileLockSync(path);
  const release = createSharedFileLockSync(mintGuard(directory));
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

function probePublication(path: string): Exclude<ExclusiveFileLockAttempt, { kind: 'acquired' | 'malformed' }> | null {
  const guard = attemptExclusiveFileLockSync(path);
  if (guard.kind === 'unobservable' && thrownErrnoCode(guard.cause) === 'ENOENT') return null;
  if (guard.kind === 'acquired') {
    try {
      guard.lease();
      return null;
    } catch (cause) {
      return { kind: 'unobservable', cause };
    }
  }
  // A malformed guard says nothing about the epoch and cannot authorize removal.
  return guard.kind === 'malformed'
    ? { kind: 'unobservable', cause: new Error('Malformed store epoch publication guard.') }
    : guard;
}

/** An exclusive .lock alone cannot prove absence while a mint is changing names. */
export function attemptExclusiveEpochLockSync(path: string, busyTimeoutMs = 0): ExclusiveFileLockAttempt {
  if (process.platform !== 'win32') return attemptExclusiveFileLockSync(path, busyTimeoutMs);
  // Avoid opening a file in a moving directory. Recheck under .lock in case
  // publication started between probes. Never wait while the publisher needs .lock.
  const guard = mintGuard(dirname(path));
  const blocked = probePublication(guard);
  if (blocked !== null) return blocked;
  const epoch = attemptExclusiveFileLockSync(path, busyTimeoutMs);
  if (epoch.kind !== 'acquired') return epoch;
  const raced = probePublication(guard);
  if (raced === null) return epoch;
  epoch.lease();
  return raced;
}
