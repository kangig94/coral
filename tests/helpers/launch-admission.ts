import { vi } from 'vitest';
import * as locks from '#src/infra/fs-lock.js';
import { publishLaunchAdmission, type LaunchAdmission } from '#src/infra/launch-admission-record.js';

// A real coordinator retains its SQLite lease until process exit. These tests
// host the coordinator and supervisor in one process, so model that exit before
// removing the fixture, including on Windows where open files cannot be removed.
export function publishTestLaunchAdmission(runDir: string, admission: LaunchAdmission): locks.FileLockLease {
  const open = locks.createSharedFileLockSync;
  let lifetime: locks.FileLockLease | undefined;
  const spy = vi.spyOn(locks, 'createSharedFileLockSync').mockImplementation((path, timeout) => {
    lifetime = open(path, timeout);
    return lifetime;
  });
  try {
    publishLaunchAdmission(runDir, admission);
    if (lifetime === undefined) throw new Error('Expected a new coordinator lifetime lease');
    return lifetime;
  } catch (error) {
    lifetime?.();
    throw error;
  } finally {
    spy.mockRestore();
  }
}
