import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createProviderHostContainmentReaper } from '#src/coordinator/live/provider-hosts/drain.js';
import { recordChildRoleCustodyIntent } from '#src/infra/custody-process-ticket.js';
import { observeProcessLiveness, probeProcessIncarnation } from '#src/infra/node-process.js';
import { spawnProviderServerTransport } from '#src/providers/app-server-transport.js';
import { assertProviderHostPlatformSupported } from '#src/providers/host-admission.js';
import { createRealRuntime } from '#src/runtime/real.js';
import { waitForCondition } from '#tests/support/wait-for-condition.js';

const startDescendant = `
  const child = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(() => {}, 30000)'],
    { detached: true, windowsHide: true, stdio: 'ignore' });
  child.unref();
  require('node:fs').writeFileSync('pids', JSON.stringify([process.pid, child.pid]));
`;

it.runIf(process.platform === 'win32')(
  'initializes and reaps a local provider and its detached descendant without a proxy',
  async ({ onTestFinished }) => {
    assertProviderHostPlatformSupported('win32');
    const root = mkdtempSync(join(tmpdir(), 'coral 로컬 '));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const runtime = createRealRuntime('prod', { baseDir: join(root, '.coral') });
    const ticket = recordChildRoleCustodyIntent({
      runDir: root,
      epoch: 'local',
      owner: 'provider-host',
      operationId: 'local',
      capsule: null,
      nowMs: Date.now(),
      bindWithinMs: 30000,
      processGroupId: null,
    });
    const handle = await spawnProviderServerTransport({
      runtime,
      detached: true,
      generation: 1,
      options: {
        provider: 'test',
        command: process.execPath,
        cwd: root,
        custodyTicket: JSON.stringify(ticket),
        args: [
          '-e',
          startDescendant +
            `
        require('node:readline').createInterface({input:process.stdin}).on('line', line => {
          const {id} = JSON.parse(line);
          console.log(JSON.stringify({id,result:{}}));
        });
      `,
        ],
        initializeRequest: { method: 'initialize', params: {} },
      },
      observeProviderResponse: () => {},
      acceptFailedSpawnCleanup: (hold) => ({
        kind: 'accepted',
        owner: 'provider-host-manager',
        settlement: hold.settled,
      }),
    });
    if ('kind' in handle) throw handle.error;
    const identity = handle.containmentIdentity;
    try {
      const pids = JSON.parse(readFileSync(join(root, 'pids'), 'utf8')) as number[];
      expect(pids.map(observeProcessLiveness)).toEqual(['alive', 'alive']);
      expect(
        runtime.process.terminateWindowsProcess?.({ ...identity, incarnation: probeProcessIncarnation(process.pid)! }),
      ).toBe(false);
      expect(observeProcessLiveness(identity.pid)).toBe('alive');
      await createProviderHostContainmentReaper(runtime)(identity);
      await handle.finishCloseAfterReap();
      await waitForCondition(() => pids.every((pid) => observeProcessLiveness(pid) === 'absent'), 5000);
    } finally {
      if (observeProcessLiveness(identity.pid) === 'alive') handle.child.kill('SIGKILL');
    }
  },
  30000,
);
