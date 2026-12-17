import { EPOCH_GUARD_FILE_NAME, MAX_STORE_EPOCH_METADATA_BYTES } from './constants.js';

export function storeEpochHookSource(): string {
  return String.raw`// Generated from src/store/epoch/hook-source.ts by scripts/build-server.mjs. Do not edit directly.
import { lstatSync, readFileSync, readdirSync, realpathSync } from '${'node:' + 'fs'}';
import { DatabaseSync } from '${'node:' + 'sqlite'}';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path';

const EPOCH_DIRECTORY_PATTERN = /^epoch-([1-9]\d*)$/;
const MAX_STORE_EPOCH_METADATA_BYTES = ${MAX_STORE_EPOCH_METADATA_BYTES};
const SQLITE_WAIT_BUDGET_EXHAUSTED = 'SQLite wait budget exhausted before the compact snapshot could be captured.';

function epochNumber(name) {
  const match = EPOCH_DIRECTORY_PATTERN.exec(name);
  return match?.[1] ?? null;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error) {
  return error !== null && typeof error === 'object' && 'code' in error ? error.code : null;
}

function sqliteWaitBudgetError(cause) {
  return new Error(SQLITE_WAIT_BUDGET_EXHAUSTED, { cause });
}

export function isSqliteWaitBudgetExhausted(error) {
  return error instanceof Error && error.message === SQLITE_WAIT_BUDGET_EXHAUSTED;
}

function remainingSqliteWaitMs(deadlineMs) {
  const remainingMs = Math.floor(deadlineMs - performance.now());
  if (!(remainingMs > 0)) throw sqliteWaitBudgetError();
  return remainingMs;
}

function runWithinSqliteWaitBudget(db, deadlineMs, operation) {
  db.exec('PRAGMA busy_timeout = ' + remainingSqliteWaitMs(deadlineMs));
  try {
    return operation();
  } catch (error) {
    if (performance.now() >= deadlineMs) throw sqliteWaitBudgetError(error);
    throw error;
  } finally {
    db.exec('PRAGMA busy_timeout = 0');
  }
}

function isValidEpochMetadata(value) {
  if (!isRecord(value)) return false;
  const validSupersedes =
    value.supersedes === null ||
    (typeof value.supersedes === 'string' && /^[1-9]\d*$/.test(value.supersedes)) ||
    (Number.isSafeInteger(value.supersedes) && value.supersedes >= 1);
  if (!validSupersedes) return false;
  if (!isRecord(value.classification) || typeof value.classification.kind !== 'string') return false;
  if (!isRecord(value.build) || typeof value.build.version !== 'string') return false;
  if (typeof value.publishedAt !== 'string') return false;
  return (
    typeof value.build.buildSetId === 'string' &&
    typeof value.build.bundleHash === 'string' &&
    (value.build.flavor === 'prod' || value.build.flavor === 'dev') &&
    typeof value.build.storeFormatFingerprint === 'string'
  );
}

function isRegularFile(path, device) {
  try {
    const entry = lstatSync(path, { bigint: true });
    return entry.isFile() && entry.nlink === 1n && entry.dev === device;
  } catch {
    return false;
  }
}

function hasRetirementAttempt(root, entry) {
  const marker = join(root.path, entry, '.retirement-attempt.v1.json');
  try {
    const observed = lstatSync(marker, { bigint: true });
    return observed.isFile() && observed.nlink === 1n && observed.dev === root.device;
  } catch (error) {
    return errorCode(error) !== 'ENOENT';
  }
}

function resolveStoreRoot(dbDir) {
  const path = realpathSync(dbDir);
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isDirectory()) throw new Error('Store root is not a directory.');
  return { path, device: entry.dev };
}

function isPublishedEpoch(root, name) {
  const directory = join(root.path, name);
  try {
    const entry = lstatSync(directory, { bigint: true });
    if (!entry.isDirectory() || entry.dev !== root.device) return false;
    const relativePath = relative(root.path, realpathSync(directory));
    if (
      relativePath === '' ||
      relativePath === '..' ||
      relativePath.startsWith('..' + sep) ||
      isAbsolute(relativePath)
    ) {
      return false;
    }
    const metadataPath = join(directory, 'epoch.json');
    const databasePath = join(directory, 'store.db');
    const lockPath = join(directory, '.lock');
    if (
      !isRegularFile(databasePath, entry.dev) ||
      !isRegularFile(metadataPath, entry.dev) ||
      !isRegularFile(lockPath, entry.dev)
    ) {
      return false;
    }
    const realDirectory = realpathSync(directory);
    if (dirname(realpathSync(databasePath)) !== realDirectory || dirname(realpathSync(lockPath)) !== realDirectory) {
      return false;
    }
    if (lstatSync(metadataPath, { bigint: true }).size > BigInt(MAX_STORE_EPOCH_METADATA_BYTES)) return false;
    return isValidEpochMetadata(JSON.parse(readFileSync(metadataPath, 'utf8')));
  } catch {
    return false;
  }
}

export function resolveCurrentStoreDbPath(dbDir) {
  try {
    lstatSync(dbDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  const root = resolveStoreRoot(dbDir);
  const entries = readdirSync(root.path);
  const published = entries.filter((entry) => epochNumber(entry) !== null && isPublishedEpoch(root, entry));
  const epochs = new Set(published.map((entry) => epochNumber(entry)));
  let current = null;
  for (const entry of published) {
    const epoch = epochNumber(entry);
    if (
      hasRetirementAttempt(root, entry) &&
      epochs.has((BigInt(epoch) - 1n).toString())
    ) continue;
    if (current === null || BigInt(epoch) > BigInt(current)) current = epoch;
  }
  if (current === null) return null;
  return join(root.path, 'epoch-' + current, 'store.db');
}

function storeEpochForDbPath(dbPath) {
  const resolvedPath = resolve(dbPath);
  if (basename(resolvedPath) !== 'store.db') return null;
  const directory = dirname(resolvedPath);
  const epoch = epochNumber(basename(directory));
  return epoch === null ? null : { epoch, storeRoot: dirname(directory), path: resolvedPath };
}

function acquireSharedLock(path, sqliteWaitDeadlineMs, immediate = false) {
  const wait = () => immediate ? 0 : remainingSqliteWaitMs(sqliteWaitDeadlineMs);
  const lock = new DatabaseSync(toNamespacedPath(path), {
    readOnly: true,
    timeout: wait(),
  });
  try {
    lock.exec(
      'PRAGMA busy_timeout = ' +
        wait() +
        '; BEGIN; SELECT count(*) FROM sqlite_schema',
    );
  } catch (error) {
    lock.close();
    if (performance.now() >= sqliteWaitDeadlineMs) throw sqliteWaitBudgetError(error);
    throw error;
  }
  return () => {
    try {
      lock.exec('ROLLBACK');
    } finally {
      lock.close();
    }
  };
}

// Mirror acquireEpochReader('observe') without creating a guard in older stores.
function acquireSharedStoreEpochLock(root, epoch, deadline) {
  const path = join(root.path, 'epoch-' + epoch, '.lock');
  if (process.platform !== 'win32') return acquireSharedLock(path, deadline);
  const guard = join(root.path, '${EPOCH_GUARD_FILE_NAME}');
  function enter(immediate) {
    let entry;
    try {
      entry = lstatSync(guard, { bigint: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    if (!entry.isFile() || entry.nlink !== 1n || entry.dev !== root.device) throw new Error('Invalid epoch guard.');
    return acquireSharedLock(guard, deadline, immediate);
  }
  const leave = enter(false);
  let release;
  try {
    try {
      release = acquireSharedLock(path, deadline);
      if (!leave) enter(true)?.();
      return release;
    } finally {
      leave?.();
    }
  } catch (error) {
    release?.();
    throw error;
  }
}

export function openLockedReadOnlyStoreDatabase(dbPath, sqliteWaitDeadlineMs) {
  const resolved = storeEpochForDbPath(dbPath);
  if (resolved === null) {
    throw new Error('Resolved store database is outside the proven canonical epoch layout.');
  }
  const root = resolveStoreRoot(resolved.storeRoot);
  if (!isPublishedEpoch(root, 'epoch-' + resolved.epoch)) {
    throw new Error('Resolved store database is outside the proven canonical epoch layout.');
  }
  const releaseLock = acquireSharedStoreEpochLock(root, resolved.epoch, sqliteWaitDeadlineMs);
  let db;
  try {
    db = new DatabaseSync(toNamespacedPath(resolved.path), {
      readOnly: true,
      timeout: remainingSqliteWaitMs(sqliteWaitDeadlineMs),
    });
    db.exec('PRAGMA busy_timeout = 0');
  } catch (error) {
    releaseLock();
    if (performance.now() >= sqliteWaitDeadlineMs) throw sqliteWaitBudgetError(error);
    throw error;
  }
  let closed = false;
  return {
    get: (source, ...params) =>
      runWithinSqliteWaitBudget(db, sqliteWaitDeadlineMs, () => db.prepare(source).get(...params)),
    all: (source, ...params) =>
      runWithinSqliteWaitBudget(db, sqliteWaitDeadlineMs, () => db.prepare(source).all(...params)),
    close: () => {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } finally {
        releaseLock();
      }
    },
  };
}
`;
}
