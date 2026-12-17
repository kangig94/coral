import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type * as childProcessModule from 'node:child_process';
import type * as fsModule from 'node:fs';

import { afterEach, expect, it, vi } from 'vitest';

import type { StrictBundleManifest } from '#src/infra/bundle-manifest.js';
import { readDiscoveryRecordDisposition } from '#src/infra/backend-discovery.js';
import { listLaunchSubjects, observeLaunchSubject, type LaunchSubject } from '#src/infra/launch-admission-record.js';
import { readUpgradeIntent } from '#src/infra/upgrade-intent.js';
import { hasPendingSupervisorLaunch } from '#src/runtime/succession-attempt.js';
import { currentLaunchStatus, readLaunchStatus } from '#src/infra/launch-status.js';
import { attemptExclusiveFileLockSync, createSharedFileLockSync } from '#src/infra/fs-lock.js';
import { supervisorLockPath } from '#src/infra/path/coordinator.js';
import { validatedRunningBuildRoot } from '#src/infra/installed-build-root.js';
import { probeProcessIncarnation, type ProcessIncarnation } from '#src/infra/node-process.js';
import type * as nodeProcessModule from '#src/infra/node-process.js';
import { startReplacementSupervisor } from '#src/runtime/supervisor-loss.js';
import { createRealRuntime } from '#src/runtime/real.js';
import { SENTINEL_TIMING } from '#src/infra/sentinel-timing.js';

vi.mock('#src/infra/backend-discovery.js', () => ({
  readDiscoveryRecordDisposition: vi.fn(() => ({ kind: 'missing' })),
}));

vi.mock('#src/infra/upgrade-intent.js', () => ({ readUpgradeIntent: vi.fn(() => ({ kind: 'absent' })) }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof childProcessModule>()),
  spawn: vi.fn(),
}));
vi.mock('#src/infra/coordinator-log.js', () => ({
  withCoordinatorLog: vi.fn(<T>(_runDir: string, launch: (stderr: number) => T): T => launch(2)),
}));
vi.mock('#src/infra/installed-build-root.js', () => ({ validatedRunningBuildRoot: vi.fn(() => '/fixture') }));
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof fsModule>();
  return {
    ...original,
    existsSync: (path: string) =>
      path === join('/fixture', 'bridge', 'coral-sentinel.cjs') || original.existsSync(path),
  };
});
vi.mock('#src/infra/node-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof nodeProcessModule>()),
  probeProcessIncarnation: vi.fn(),
}));
vi.mock('#src/runtime/succession-attempt.js', () => ({
  installReplacementSupervisorChannel: vi.fn(),
  hasPendingSupervisorLaunch: vi.fn(),
}));
vi.mock('#src/infra/launch-admission-record.js', () => ({
  listLaunchSubjects: vi.fn(),
  observeLaunchSubject: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.mocked(validatedRunningBuildRoot).mockReturnValue('/fixture');
});

it('reports namespace contention during replacement retries and nominates only after the holder releases', async () => {
  vi.useFakeTimers();
  const runDir = mkdtempSync(join(tmpdir(), 'coral-contended-replacement-retry-'));
  const replacement = Object.assign(new EventEmitter(), {
    pid: 999_991,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(replacement as unknown as ChildProcess);
  vi.mocked(probeProcessIncarnation).mockReturnValue('source' as ProcessIncarnation);
  createSharedFileLockSync(supervisorLockPath(runDir))();
  const lock = attemptExclusiveFileLockSync(supervisorLockPath(runDir));
  if (lock.kind !== 'acquired') throw new Error('Missing namespace holder');
  try {
    const logPorts = createRealRuntime('prod', { baseDir: runDir });
    startReplacementSupervisor(
      '/fixture',
      runDir,
      { buildSetId: 'build' } as StrictBundleManifest,
      vi.fn(),
      vi.fn(),
      logPorts,
    );
    replacement.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledOnce();
    const hold = {
      path: supervisorLockPath(runDir),
      disposition: 'supervisor-lock-unobservable',
      observation: 'contended',
    };
    expect(currentLaunchStatus(runDir)?.lockHold).toEqual(hold);
    expect(readLaunchStatus(runDir)).toMatchObject({ kind: 'readable', status: { lockHold: hold } });
    lock.lease();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(currentLaunchStatus(runDir)?.lockHold).toBeUndefined();
    const recovered = readLaunchStatus(runDir);
    expect(recovered.kind).toBe('readable');
    if (recovered.kind === 'readable') expect(recovered.status.lockHold).toBeUndefined();
  } finally {
    lock.lease();
    rmSync(runDir, { recursive: true, force: true });
  }
});

it('refuses nominee retirement while fresh identity is unknown', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  const runDir = mkdtempSync(join(tmpdir(), 'coral-replacement-authority-'));
  const replacement = Object.assign(new EventEmitter(), {
    pid: 999_993,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
  vi.mocked(spawn)
    .mockClear()
    .mockReturnValue(replacement as unknown as ChildProcess);
  vi.mocked(probeProcessIncarnation).mockImplementation(
    (pid) => (pid === process.pid ? 'source' : 'launch') as ProcessIncarnation | null,
  );
  try {
    startReplacementSupervisor(
      '/fixture',
      runDir,
      { buildSetId: 'build' } as StrictBundleManifest,
      vi.fn(),
      vi.fn(),
      createRealRuntime('prod', { baseDir: runDir }),
    );
    vi.mocked(probeProcessIncarnation).mockImplementation(
      (pid) => (pid === process.pid ? 'source' : null) as ProcessIncarnation | null,
    );
    await vi.advanceTimersByTimeAsync(45_000);
    expect(replacement.kill).not.toHaveBeenCalled();
    expect(readLaunchStatus(runDir)).toMatchObject({
      kind: 'readable',
      status: { signalHolds: [expect.objectContaining({ pid: replacement.pid })] },
    });
    replacement.emit('exit', 0, null);
    expect(readLaunchStatus(runDir)).toMatchObject({ kind: 'readable', status: { signalHolds: [] } });
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

it.runIf(process.platform === 'win32')(
  'clears a silent replacement hold on reply and waits for exit before retrying after disconnect',
  async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const runDir = mkdtempSync(join(tmpdir(), 'coral-silent-replacement-'));
    const replacement = Object.assign(new EventEmitter(), {
      pid: 999_995,
      connected: true,
      exitCode: null,
      signalCode: null,
      send: vi.fn(),
      kill: vi.fn(),
      unref: vi.fn(),
    });
    vi.mocked(spawn).mockReturnValue(replacement as unknown as ChildProcess);
    vi.mocked(probeProcessIncarnation).mockReturnValue('replacement' as ProcessIncarnation);
    const onError = vi.fn();
    try {
      startReplacementSupervisor(
        '/fixture',
        runDir,
        { buildSetId: 'build' } as StrictBundleManifest,
        onError,
        vi.fn(),
        createRealRuntime('prod', { baseDir: runDir }),
      );
      const challenge = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env?.CORAL_RECOVERY_CHALLENGE;
      replacement.emit('message', { kind: 'coral-recovery-owned', challenge });
      vi.mocked(probeProcessIncarnation).mockClear();
      await vi.advanceTimersByTimeAsync(SENTINEL_TIMING.lapseMs + 5 * SENTINEL_TIMING.challengeMs);
      expect(probeProcessIncarnation).toHaveBeenCalledExactlyOnceWith(replacement.pid);
      expect(currentLaunchStatus(runDir)?.signalHolds).toContainEqual(
        expect.objectContaining({ pid: replacement.pid }),
      );
      expect(replacement.kill).not.toHaveBeenCalled();
      const ping = replacement.send.mock.calls.at(-1)?.[0];
      expect(ping).toMatchObject({ kind: 'coral-recovery-challenge', challenge });
      replacement.emit('message', { ...ping, kind: 'coral-recovery-answer' });
      expect(currentLaunchStatus(runDir)?.signalHolds).toEqual([]);
      replacement.connected = false;
      replacement.emit('disconnect');
      await vi.advanceTimersByTimeAsync(SENTINEL_TIMING.graceMs);
      expect(spawn).toHaveBeenCalledOnce();
      expect(replacement.kill).not.toHaveBeenCalled();
      replacement.emit('exit', 0, null);
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        new Error('Replacement supervisor exited after accepting ownership (0)'),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  },
);

const windowsOnly = it.runIf(process.platform === 'win32');

function silentWindowsReplacement() {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  const runDir = mkdtempSync(join(tmpdir(), 'coral-windows-watchdog-'));
  const launchId = 'source-launch';
  vi.stubEnv('CORAL_LAUNCH_ID', launchId);
  const replacement = Object.assign(new EventEmitter(), {
    pid: 999_997,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
    disconnect: vi.fn(() => {
      replacement.connected = false;
      replacement.emit('disconnect');
    }),
  });
  const child = { pid: process.pid, incarnation: 'source' as ProcessIncarnation };
  vi.mocked(spawn).mockReturnValue(replacement as unknown as ChildProcess);
  vi.mocked(probeProcessIncarnation).mockImplementation((pid) =>
    pid === process.pid ? child.incarnation : ('replacement' as ProcessIncarnation),
  );
  vi.mocked(readDiscoveryRecordDisposition).mockReturnValue({
    kind: 'record',
    record: child,
  } as ReturnType<typeof readDiscoveryRecordDisposition>);
  const subject = {
    path: join(runDir, launchId),
    acquisitionComplete: true,
    admission: { child, launchId, build: { buildSetId: 'build' } },
  } as LaunchSubject;
  vi.mocked(listLaunchSubjects).mockReturnValue([subject]);
  vi.mocked(observeLaunchSubject).mockReturnValue('occupied');
  vi.mocked(hasPendingSupervisorLaunch).mockReturnValue(false);
  startReplacementSupervisor(
    '/fixture',
    runDir,
    { buildSetId: 'build' } as StrictBundleManifest,
    vi.fn(),
    vi.fn(),
    createRealRuntime('prod', { baseDir: runDir }),
  );
  const challenge = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env?.CORAL_RECOVERY_CHALLENGE;
  replacement.emit('message', { kind: 'coral-recovery-owned', challenge });
  replacement.emit('message', {
    kind: 'coral-repair-bridge-ready',
    challenge,
    inherited: { ...child, launchId, buildSetId: 'build' },
  });
  return {
    replacement,
    subject,
    runDir,
    close: () => {
      vi.mocked(readDiscoveryRecordDisposition).mockReturnValue({ kind: 'missing' });
      vi.mocked(readUpgradeIntent).mockReturnValue({ kind: 'absent' });
      vi.unstubAllEnvs();
      rmSync(runDir, { recursive: true, force: true });
    },
  };
}

windowsOnly(
  'rechecks a silent inherited supervisor, disconnects, then waits for its actual exit before renomination',
  async () => {
    const { replacement, runDir, close } = silentWindowsReplacement();
    const { lapseMs, graceMs } = SENTINEL_TIMING;
    try {
      await vi.advanceTimersByTimeAsync(lapseMs + graceMs - 1);
      expect(replacement.disconnect).not.toHaveBeenCalled();
      const lastPing = replacement.send.mock.calls.at(-1)?.[0];
      await vi.advanceTimersByTimeAsync(1);
      expect(replacement.disconnect).toHaveBeenCalledOnce();
      replacement.emit('message', { ...lastPing, kind: 'coral-recovery-answer', normalized: true });
      await vi.advanceTimersByTimeAsync(graceMs - 1);
      expect(replacement.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1 + graceMs);
      expect(replacement.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      expect(spawn).toHaveBeenCalledOnce();
      expect(currentLaunchStatus(runDir)?.signalHolds).toHaveLength(1);
      replacement.emit('exit', null, 'SIGKILL');
      expect(currentLaunchStatus(runDir)?.signalHolds).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      close();
    }
  },
);

windowsOnly.each([
  'queued launch',
  'upgrade',
  'other admission',
  'unknown occupancy',
  'reused PID',
  'changed source',
  'external disconnect',
])('retains a silent Windows supervisor when authority is uncertain (%s)', async (reason) => {
  const { replacement, subject, close } = silentWindowsReplacement();
  try {
    await vi.advanceTimersByTimeAsync(SENTINEL_TIMING.lapseMs);
    if (reason === 'queued launch') vi.mocked(hasPendingSupervisorLaunch).mockReturnValue(true);
    if (reason === 'upgrade')
      vi.mocked(readUpgradeIntent).mockReturnValue({
        kind: 'readable',
        intent: { disposition: 'pending' },
      } as ReturnType<typeof readUpgradeIntent>);
    if (reason === 'other admission')
      vi.mocked(listLaunchSubjects).mockReturnValue([subject, { ...subject, path: 'second' }]);
    if (reason === 'unknown occupancy') vi.mocked(observeLaunchSubject).mockReturnValue('unknown');
    if (reason === 'reused PID') vi.mocked(probeProcessIncarnation).mockReturnValue('other' as ProcessIncarnation);
    if (reason === 'changed source') vi.mocked(readDiscoveryRecordDisposition).mockReturnValue({ kind: 'missing' });
    if (reason === 'external disconnect') replacement.connected = false;
    await vi.advanceTimersByTimeAsync(2 * SENTINEL_TIMING.graceMs);
    expect(replacement.disconnect).not.toHaveBeenCalled();
    expect(replacement.kill).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
  } finally {
    close();
  }
});

windowsOnly('checks custody again before forced exit and retries a failed handle signal', async () => {
  const { replacement, close } = silentWindowsReplacement();
  const { lapseMs, graceMs } = SENTINEL_TIMING;
  try {
    await vi.advanceTimersByTimeAsync(lapseMs + graceMs);
    expect(replacement.disconnect).toHaveBeenCalledOnce();
    vi.mocked(observeLaunchSubject).mockReturnValue('acquisition-window');
    await vi.advanceTimersByTimeAsync(graceMs);
    expect(replacement.kill).not.toHaveBeenCalled();
    vi.mocked(observeLaunchSubject).mockReturnValue('occupied');
    replacement.kill.mockReturnValueOnce(false);
    await vi.advanceTimersByTimeAsync(3 * graceMs);
    expect(replacement.kill).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledOnce();
  } finally {
    close();
  }
});

windowsOnly('cancels retirement when the last challenge is answered before disconnect', async () => {
  const { replacement, close, runDir } = silentWindowsReplacement();
  const { lapseMs, graceMs } = SENTINEL_TIMING;
  try {
    await vi.advanceTimersByTimeAsync(lapseMs + graceMs - 1);
    const ping = replacement.send.mock.calls.at(-1)?.[0];
    replacement.emit('message', { ...ping, kind: 'coral-recovery-answer' });
    await vi.advanceTimersByTimeAsync(2 * graceMs);
    expect(currentLaunchStatus(runDir)?.signalHolds).toEqual([]);
    expect(replacement.disconnect).not.toHaveBeenCalled();
    expect(replacement.kill).not.toHaveBeenCalled();
  } finally {
    close();
  }
});

windowsOnly.each(['before disconnect', 'after disconnect'])(
  'does not count a local scheduling stall as supervisor silence (%s)',
  async (phase) => {
    const { replacement, close } = silentWindowsReplacement();
    const { challengeMs, lapseMs, graceMs } = SENTINEL_TIMING;
    const clock = performance.now.bind(performance);
    const now = vi.spyOn(performance, 'now');
    try {
      const disconnected = phase === 'after disconnect';
      await vi.advanceTimersByTimeAsync(lapseMs + (disconnected ? graceMs : 0));
      expect(replacement.disconnect).toHaveBeenCalledTimes(disconnected ? 1 : 0);
      now.mockImplementation(() => clock() + 2 * graceMs);
      await vi.advanceTimersByTimeAsync(graceMs);
      expect(replacement.disconnect).toHaveBeenCalledTimes(disconnected ? 1 : 0);
      expect(replacement.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(challengeMs);
      expect(replacement.kill).toHaveBeenCalledTimes(disconnected ? 1 : 0);
    } finally {
      now.mockRestore();
      close();
    }
  },
);

it('retries repair after source identity recovers while the accepted replacement remains responsive', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  const runDir = mkdtempSync(join(tmpdir(), 'coral-source-identity-retry-'));
  let sourceKnown = true;
  let normalized = false;
  const replacement = Object.assign(new EventEmitter(), {
    pid: 999_994,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn((message: { kind: string }) => {
      if (message.kind === 'coral-recovery-challenge')
        replacement.emit('message', { ...message, kind: 'coral-recovery-answer', normalized });
    }),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(replacement as unknown as ChildProcess);
  vi.mocked(probeProcessIncarnation).mockImplementation(
    (pid) => (pid === process.pid ? (sourceKnown ? 'source' : null) : 'replacement') as ProcessIncarnation | null,
  );
  vi.mocked(readDiscoveryRecordDisposition).mockReturnValue({
    kind: 'record',
    record: { pid: process.pid, incarnation: 'source' },
  } as ReturnType<typeof readDiscoveryRecordDisposition>);
  const repair = vi.fn(async () => {
    sourceKnown = false;
  });
  try {
    startReplacementSupervisor(
      '/fixture',
      runDir,
      { buildSetId: 'build' } as StrictBundleManifest,
      vi.fn(),
      repair,
      createRealRuntime('prod', { baseDir: runDir }),
    );
    const challenge = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env?.CORAL_RECOVERY_CHALLENGE;
    replacement.emit('message', { kind: 'coral-recovery-owned', challenge });
    replacement.emit('message', { kind: 'coral-repair-bridge-ready', challenge });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(repair).toHaveBeenCalledOnce();
    expect(currentLaunchStatus(runDir)?.admissionHolds).toContainEqual({
      path: join(runDir, 'coordinator.json'),
      disposition: 'unknown',
    });
    sourceKnown = true;
    repair.mockImplementation(async () => {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(repair.mock.calls.length).toBeGreaterThan(1);
    expect(currentLaunchStatus(runDir)?.admissionHolds).toEqual([]);
    expect(replacement.kill).not.toHaveBeenCalled();
    sourceKnown = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(currentLaunchStatus(runDir)?.admissionHolds).toHaveLength(1);
    normalized = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(currentLaunchStatus(runDir)?.admissionHolds).toEqual([]);
  } finally {
    vi.mocked(readDiscoveryRecordDisposition).mockReturnValue({ kind: 'missing' });
    rmSync(runDir, { recursive: true, force: true });
  }
});
