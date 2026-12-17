import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SuccessionAttempt } from '#src/coordinator/succession/attempt-child.js';
import { createCommitAttemptReaper } from '#src/coordinator/succession/commit/attempt-reaping.js';
import * as processes from '#src/infra/node-process.js';
import type { Runtime } from '#src/runtime/ports.js';
import { testIncarnation } from '#tests/helpers/process-incarnation.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it.runIf(process.platform === 'win32').each([
  ['absent', null, true],
  ['unknown', null, false],
  ['alive', testIncarnation(1), false],
  ['alive', testIncarnation(2), true],
] as const)('checks Windows child retirement with liveness %s and identity %s', async (liveness, identity, absent) => {
  vi.spyOn(processes, 'observeProcessLiveness').mockReturnValue(liveness);
  const probe = vi.spyOn(processes, 'probeProcessIncarnation').mockReturnValue(identity);
  const attempt = {
    abort: async () => {},
    child: { coordinatorPid: 41001, exitCode: 0, signalCode: null },
    childIdentity: { pid: 41001, incarnation: testIncarnation(1) },
  } as unknown as SuccessionAttempt;
  const runtime = { paths: { coral: { coordinator: { runDir: join(tmpdir(), randomUUID()) } } } } as Runtime;
  const hold = await createCommitAttemptReaper(runtime).abortAndReap(attempt, false);
  if (absent) expect(hold).toBeNull();
  else expect(hold).toContain('Succession sentinel exited before its coordinator was proven absent');
  expect(probe).toHaveBeenCalledTimes(liveness === 'absent' ? 0 : 1);
});
