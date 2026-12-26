import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as timers from 'node:timers/promises';

import { expect, it, vi } from 'vitest';

import { runNamespaceSupervisor } from '#src/coordinator-launch/supervisor.js';
import type * as nodeProcessModule from '#src/infra/node-process.js';
import type { PendingAttempt } from '#src/coordinator-launch/active-child-router.js';
import { testIncarnation } from '#tests/helpers/process-incarnation.js';

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  select: vi.fn(),
  spawn: vi.fn(),
  watch: vi.fn(),
  reconcile: vi.fn().mockResolvedValue({ inherited: [], repairBridge: null }),
  serving: vi.fn(),
  incarnation: vi.fn(),
  sleep: vi.fn(),
  pending: null as { value: PendingAttempt | null } | null,
}));
const manifest = {
  version: '0.10.27',
  buildSetId: 'build-A',
  flavor: 'prod',
  bundleHash: 'hash-A',
};

vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof timers>()),
  setTimeout: mocks.sleep,
}));
vi.mock('#src/infra/failure-domain.js', () => ({
  acquireFailureDomainRoot: async () => ({ kind: 'unavailable', reason: 'test' }),
}));
vi.mock('#src/coordinator-launch/ownership.js', () => ({ acquireLaunchOwnership: mocks.acquire }));
vi.mock('#src/coordinator-launch/candidate-selection.js', () => ({ selectNextCandidate: mocks.select }));
vi.mock('#src/coordinator-launch/executable.js', () => ({
  validatedExecutable: () => manifest,
  admitSupervisorExecutable: (executable: string) => ({ kind: 'admitted', executable, manifest }),
}));
vi.mock('#src/coordinator-launch/inherited-children.js', () => ({
  reconcileInheritedChildren: mocks.reconcile,
}));
vi.mock('#src/coordinator-launch/health.js', () => ({ replacementServing: mocks.serving }));
vi.mock('#src/infra/node-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof nodeProcessModule>()),
  probeProcessIncarnation: mocks.incarnation,
}));
vi.mock('#src/coordinator-launch/child-process.js', () => ({ spawnAdmittedChild: mocks.spawn }));
vi.mock('#src/coordinator-launch/child-watch.js', () => ({ watchChild: mocks.watch }));
vi.mock('#src/coordinator-launch/active-child-router.js', () => ({
  createActiveChildRouter: (input: { pending: { value: PendingAttempt | null } }) => {
    mocks.pending = input.pending;
    return vi.fn();
  },
}));

it('does not exhaust after two failures, a serving launch, and an unserved promoted contender', async () => {
  const runDir = mkdtempSync(join(tmpdir(), 'coral-served-chain-'));
  const cwd = process.cwd();
  const env = { ...process.env };
  const owner = { current: { id: 'owner' }, lost: false, release: vi.fn() };
  const incarnation = testIncarnation('supervisor');
  const record = {
    reconcileAdmissions: vi.fn(),
    hasAuthority: () => true,
    normalize: vi.fn(),
    read: vi.fn(() => ({ launch: null as unknown, attempt: null })),
    reserve: vi.fn(() => ({ id: 'selected' })),
    clearHold: vi.fn(),
    childRetirement: vi.fn(),
    release: vi.fn(() => true),
  };
  const child = { exitCode: null, signalCode: null };
  const running = { child, manifest, identity: { pid: 12345, incarnation } };
  const failed = { served: false, exitCode: 1, signal: null, wedged: false };
  mocks.acquire.mockResolvedValue({ record, owner, incarnation, replacement: false });
  mocks.select
    .mockResolvedValueOnce({ kind: 'candidate', candidate: { executable: '/test/backend', buildSetId: 'build-A' } })
    .mockResolvedValueOnce({ kind: 'candidate', candidate: { executable: '/test/backend', buildSetId: 'build-A' } })
    .mockResolvedValueOnce({ kind: 'candidate', candidate: { executable: '/test/backend', buildSetId: 'build-A' } })
    .mockResolvedValue({ kind: 'released' });
  mocks.spawn.mockReturnValue(running);
  mocks.watch
    .mockResolvedValueOnce(failed)
    .mockResolvedValueOnce(failed)
    .mockImplementationOnce(async () => {
      if (mocks.pending === null) throw new Error('Active supervision did not install its router');
      const reservation = { id: 'contender', phase: 'exited', parent: { pid: process.pid, incarnation } };
      record.read.mockReturnValue({ launch: reservation, attempt: null });
      mocks.pending.value = {
        running: { ...running, child: { ...child } },
        reservation,
        watch: Promise.resolve(failed),
      } as PendingAttempt;
      return { ...failed, served: true };
    });
  try {
    expect(await runNamespaceSupervisor('/test/backend', [], runDir)).toBe(0);
    expect(mocks.spawn).toHaveBeenCalledTimes(3);
    expect(mocks.watch).toHaveBeenCalledTimes(3);
    expect(mocks.select).toHaveBeenCalledTimes(4);
    expect(record.release).not.toHaveBeenCalled();
    expect(owner.release).toHaveBeenCalledOnce();
  } finally {
    process.chdir(cwd);
    process.env = env;
    rmSync(runDir, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'win32')('paces unknown identities before trying an eligible build', async () => {
  const runDir = mkdtempSync(join(tmpdir(), 'coral-identity-hold-'));
  const cwd = process.cwd();
  const env = { ...process.env };
  const owner = { current: { id: 'owner' }, lost: false, release: vi.fn() };
  const record = {
    reconcileAdmissions: vi.fn().mockReturnValueOnce('identity-unknown').mockReturnValue('reconciled'),
    hasAuthority: () => true,
    normalize: vi.fn(),
    read: () => ({ launch: null, attempt: null }),
    reserve: vi.fn(() => null),
    clearHold: vi.fn(),
  };
  mocks.acquire.mockResolvedValue({ record, owner, incarnation: testIncarnation('owner'), replacement: false });
  mocks.reconcile.mockResolvedValueOnce({ inherited: [{ id: 'unknown-child' }], repairBridge: null });
  mocks.select
    .mockClear()
    .mockResolvedValueOnce({ kind: 'candidate', candidate: { executable: '/test/backend', buildSetId: 'build-A' } })
    .mockResolvedValueOnce({ kind: 'released' });
  mocks.sleep.mockClear();
  try {
    expect(await runNamespaceSupervisor('/test/backend', [], runDir)).toBe(0);
    expect(mocks.sleep).toHaveBeenNthCalledWith(1, 2_000);
    expect(mocks.sleep).toHaveBeenNthCalledWith(2, 2_000);
    expect(mocks.sleep).toHaveBeenCalledBefore(mocks.select);
    expect(record.reconcileAdmissions).toHaveBeenCalledTimes(3);
    expect(record.reserve).toHaveBeenCalledOnce();
    expect(mocks.select.mock.calls[1][0].tried.size).toBe(0);
  } finally {
    process.chdir(cwd);
    process.env = env;
    rmSync(runDir, { recursive: true, force: true });
  }
});

it
  .runIf(process.platform === 'win32')
  .each(['starting', 'another child', 'unknown occupancy', 'unhealthy', 'reused PID'])(
  'keeps the disconnected supervisor until the inherited source is safe to release (%s)',
  async (blocker) => {
    const runDir = mkdtempSync(join(tmpdir(), 'coral-disconnected-supervisor-'));
    const cwd = process.cwd();
    const source = { pid: process.ppid, incarnation: testIncarnation('source') };
    const launch = { id: 'original', phase: 'serving', child: source, parent: { pid: 999_999 } };
    const owner = { current: { id: 'owner', mode: 'recovering' }, lost: false, release: vi.fn() };
    let blocked = true;
    const record = {
      read: () => ({ owner: owner.current, launch, attempt: null }),
      reconcileAdmissions: vi.fn(),
      hasAuthority: () => true,
      supervisionEligible: () => true,
      children: () => (blocked && blocker === 'another child' ? [launch, { phase: 'admitted' }] : [launch]),
      hasUnknownOccupancy: () => blocked && blocker === 'unknown occupancy',
      normalize: vi.fn(() => {
        if (!blocked) throw new Error('Disconnected supervisor failed to release after the blocker cleared');
        blocked = false;
      }),
    };
    let starting = false;
    const bridge = { busy: () => starting, child: () => null, close: vi.fn() };
    mocks.acquire.mockResolvedValue({ record, owner, incarnation: testIncarnation('supervisor'), replacement: true });
    mocks.reconcile.mockResolvedValue({ inherited: [launch], repairBridge: bridge });
    mocks.serving.mockImplementation(async () => {
      starting = blocked && blocker === 'starting';
      return !(blocked && blocker === 'unhealthy');
    });
    mocks.incarnation.mockImplementation(() =>
      blocked && blocker === 'reused PID' ? testIncarnation('other') : source.incarnation,
    );
    vi.stubGlobal(
      'process',
      Object.create(process, {
        connected: { value: false },
        env: {
          value: {
            ...process.env,
            CORAL_RECOVERY_SOURCE_PID: String(source.pid),
            CORAL_RECOVERY_SOURCE_INCARNATION: source.incarnation,
          },
        },
      }),
    );
    try {
      expect(await runNamespaceSupervisor('/test/backend', [], runDir)).toBe(0);
      expect(record.normalize).toHaveBeenCalledOnce();
      expect(bridge.close).toHaveBeenCalledOnce();
      expect(owner.release).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      mocks.reconcile.mockResolvedValue({ inherited: [], repairBridge: null });
      process.chdir(cwd);
      rmSync(runDir, { recursive: true, force: true });
    }
  },
);
