import { backendLog } from '../infra/backend-log.js';
import { claimCoordinatorLaunch } from '../infra/coordinator-admission.js';
import { runWindowsRelay } from '../transport/ipc/windows-relay.js';

const utilityInvocation =
  process.argv.some((arg) =>
    [
      '--print-store-format-fingerprint',
      '--print-store-reset-build-identity',
      '--probe-retained-epoch',
      '--recover-retained-epoch',
      '--smoke-open-store',
      '--provider-guardian',
      '--provider-reaper',
      '--provider-proxy',
    ].includes(arg),
  ) || process.env.CORAL_KB_DAEMON === '1';

if (process.argv[2] === '--windows-pipe-relay') runWindowsRelay();
else
  void (utilityInvocation ? Promise.resolve(true) : claimCoordinatorLaunch())
    .then(async (admitted) => {
      if (admitted) await import('./bootstrap.js');
      else process.exitCode = 1;
    })
    .catch((error: unknown) => {
      backendLog.raw(`${String(error)}\n`);
      process.exitCode = 1;
    });
