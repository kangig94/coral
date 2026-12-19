import { createDeferred } from '#tools/testing/deferred.js';
import type { LaunchPermit } from '#src/jobs/contracts/admission.js';
import { parseHostPressurePolicy, type HostPressureObservation } from '#src/infra/host-pressure.js';
import { buildControllerEnv } from '#src/transport/invocation-context.js';
import { testIncarnation } from '#tests/helpers/process-incarnation.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDurableTestRuntime } from '#tests/helpers/durable-runtime.js';
import { createRealRuntime } from '#src/runtime/real.js';
import { LaunchCoordinator, LAUNCH_RECLAMATION_AGE_FLOOR_MS } from '#src/coordinator/live/admission.js';
import type { DurableProcessCleanup } from '#src/coordinator/live/durable-transport.js';
import type { DurableContainmentOperatorControl } from '#src/providers/cli-runner.js';
import type { ChildProcessLike } from '#src/infra/port-types.js';
import { liveChildAuthority } from '#src/infra/process-supervision.js';
import type {
  DurableCliProcessSubject,
  DurableContainmentStatus,
  DurableProvisionalProcessSubject,
  ProcessPort,
  Runtime,
} from '#src/runtime/ports.js';

const ORIGINAL_MAX_CHILDREN = process.env.CORAL_MAX_WORKERS;
const ORIGINAL_DISCUSS_MAX_CHILDREN = process.env.CORAL_DISCUSS_MAX_WORKERS;
const TEST_PROVIDER_PID = 20_000;

const runtimeRoots: string[] = [];

afterEach(() => {
  for (const root of runtimeRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function ioPressure(value: number, reading = String(value)): HostPressureObservation {
  return [{ kind: 'psi', signal: 'io', value, reading: `full avg10=${reading}` }];
}

function createAdmissionRuntime(): Runtime {
  const baseDir = mkdtempSync(join(tmpdir(), 'coral-launch-admission-'));
  runtimeRoots.push(baseDir);
  const runtime = createRealRuntime('prod', { baseDir });
  runtime.process.readHostPressure = () => [];
  runtime.process.refreshHostPressure = async () => {};
  runtime.process.stopHostPressure = async () => {};
  return runtime;
}

describe('succession admission pause', () => {
  let now: number;
  let coordinator: LaunchCoordinator;

  beforeEach(() => {
    vi.useFakeTimers();
    now = 0;
    const runtime = createAdmissionRuntime();
    coordinator = new LaunchCoordinator({
      runtime: {
        ...runtime,
        time: { ...runtime.time, now: () => now, monotonicNow: () => BigInt(now) },
      },
    });
  });

  afterEach(() => vi.useRealTimers());

  it('should admit accepted descendants and invalidate a prepared attempt', () => {
    const revision = coordinator.admissionRevision();
    const child = coordinator.requestLaunch('child', 'claude', { kind: 'workflow', id: 'parent' }, 'default', true);
    expect(child).toMatchObject({ type: 'immediate' });
    expect(coordinator.admissionRevision()).toBeGreaterThan(revision);
    expect(coordinator.beginSuccessionCommitWindow('stale', revision)).toEqual({
      kind: 'refused',
      reason: 'stale-preparation',
    });

    const currentRevision = coordinator.admissionRevision();
    expect(coordinator.beginSuccessionCommitWindow('attempt', currentRevision).kind).toBe('paused');
    expect(coordinator.admitTopLevelLaunch()).toBe(false);
    const round = coordinator.requestLaunch('round', 'claude', { kind: 'discussion', id: 'accepted' }, 'discuss', true);
    expect(round).toMatchObject({ type: 'immediate' });
    expect(coordinator.successionAdmissionPaused()).toBe(true);
    expect(coordinator.admissionRevision()).toBeGreaterThan(currentRevision);
    expect(coordinator.endSuccessionCommitWindow('attempt')).toBe(true);
    expect(coordinator.beginSuccessionCommitWindow('stale', currentRevision)).toEqual({
      kind: 'refused',
      reason: 'stale-preparation',
    });
  });
});

function restoreEnv(name: 'CORAL_MAX_WORKERS' | 'CORAL_DISCUSS_MAX_WORKERS', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function testSignalAuthority(pid: number, hasExited: () => boolean, requestTermination?: () => void) {
  const child: ChildProcessLike = {
    pid,
    get exitCode() {
      return hasExited() ? 0 : null;
    },
    signalCode: null,
    stdin: null,
    stdout: null,
    stderr: null,
    on() {
      return this;
    },
    kill: () => true,
  };
  const authority = liveChildAuthority(child);
  if (authority === undefined) throw new Error('Expected test child authority.');
  return requestTermination === undefined ? authority : Object.freeze({ ...authority, requestTermination });
}

function createCoordinator(): LaunchCoordinator {
  return new LaunchCoordinator({ runtime: createAdmissionRuntime() });
}

function providerOwner(id: string) {
  return { kind: 'provider-session' as const, id };
}

describe('launch admission', () => {
  let coordinator: LaunchCoordinator;

  beforeEach(() => {
    process.env.CORAL_MAX_WORKERS = '1';
    process.env.CORAL_DISCUSS_MAX_WORKERS = '1';
    coordinator = createCoordinator();
  });

  afterEach(() => {
    restoreEnv('CORAL_MAX_WORKERS', ORIGINAL_MAX_CHILDREN);
    restoreEnv('CORAL_DISCUSS_MAX_WORKERS', ORIGINAL_DISCUSS_MAX_CHILDREN);
    vi.restoreAllMocks();
  });

  it.each([undefined, '-1', '31'])('admits more than 20 workers with CORAL_MAX_WORKERS=%s', (limit) => {
    const runtime = createAdmissionRuntime();
    runtime.env.get = (key) => (key === 'CORAL_MAX_WORKERS' ? limit : undefined);
    const live = new LaunchCoordinator({ runtime });
    const launch = (id: string) => live.requestLaunch(id, 'codex', providerOwner(id), 'default');
    for (let i = 0; i < 31; i++) expect(launch(String(i))).toMatchObject({ type: 'immediate' });
    expect(launch('next')).toMatchObject({ type: limit === '31' ? 'queued' : 'immediate' });
  });

  it('fills newly available slots from the queue before the new request, then drains to a lower limit', async () => {
    const launch = (id: string, workerLimit?: number) =>
      coordinator.requestLaunch(id, 'codex', providerOwner(id), 'default', false, { workerLimit });
    const first = launch('first');
    const waiting = launch('waiting');
    const next = launch('next', 2);
    if (first === 'queue_full' || first.type !== 'immediate') throw new Error('Expected first permit');
    if (waiting === 'queue_full' || waiting.type !== 'queued') throw new Error('Expected waiting job');
    if (next === 'queue_full' || next.type !== 'queued') throw new Error('Expected FIFO admission');
    expect(coordinator.getActiveJobIds()).toEqual(['first', 'waiting']);
    const second = await waiting.waitForPermit();
    const last = launch('last', 1);
    if (last === 'queue_full' || last.type !== 'queued') throw new Error('Expected lower limit');
    expect(coordinator.getActiveJobIds()).toEqual(['first', 'waiting']);
    coordinator.releaseLaunch(first.permit);
    expect(coordinator.getActiveJobIds()).toEqual(['waiting']);
    coordinator.releaseLaunch(second);
    expect(coordinator.getActiveJobIds()).toEqual(['next']);
    coordinator.releaseLaunch(await next.waitForPermit());
    coordinator.releaseLaunch(await last.waitForPermit());
    expect(coordinator.queueDepth()).toBe(0);
  });

  it('applies a workflow limit once and ignores earlier workflow steps and other pools', () => {
    const launch = (id: string) => coordinator.requestLaunch(id, 'codex', providerOwner(id), 'default');
    expect(launch('first')).toMatchObject({ type: 'immediate' });
    expect(launch('waiting')).toMatchObject({ type: 'queued' });
    expect(coordinator.admitTopLevelLaunch(2)).toBe(true);
    expect(coordinator.getActiveJobIds()).toEqual(['first', 'waiting']);
    const priorStep = coordinator.requestLaunch('step', 'codex', { kind: 'workflow', id: 'old' }, 'default', true, {
      workerLimit: 4,
    });
    expect(priorStep).toMatchObject({ type: 'queued' });
    for (const pool of ['discuss', 'curate'] as const) {
      coordinator.requestLaunch(pool, 'codex', providerOwner(pool), pool, false, { workerLimit: 6 });
      expect(coordinator.requestLaunch(pool + '-next', 'codex', providerOwner(pool), pool)).toMatchObject({
        type: 'queued',
      });
    }
    expect(launch('another')).toMatchObject({ type: 'queued' });
  });

  it('fences a reused job from stale cancellation and permit release', async () => {
    const firstBlocker = coordinator.requestLaunch('blocker-1', 'codex', providerOwner('blocker-session-1'), 'default');
    if (firstBlocker === 'queue_full' || firstBlocker.type !== 'immediate') throw new Error('expected blocker');
    const staleHandle = coordinator.requestLaunch('reused-job', 'codex', providerOwner('old-session'), 'default');
    if (staleHandle === 'queue_full' || staleHandle.type !== 'queued') throw new Error('expected old queued handle');
    coordinator.releaseLaunch(firstBlocker.permit);
    const stalePermit = await staleHandle.waitForPermit();
    coordinator.releaseLaunch(stalePermit);

    const secondBlocker = coordinator.requestLaunch(
      'blocker-2',
      'codex',
      providerOwner('blocker-session-2'),
      'default',
    );
    if (secondBlocker === 'queue_full' || secondBlocker.type !== 'immediate') throw new Error('expected blocker');
    const currentHandle = coordinator.requestLaunch('reused-job', 'codex', providerOwner('new-session'), 'default');
    if (currentHandle === 'queue_full' || currentHandle.type !== 'queued') {
      throw new Error('expected current queued handle');
    }

    expect(staleHandle.cancel()).toEqual({ kind: 'admitted', permit: stalePermit });
    expect(coordinator.queuePosition('reused-job', 'default')).toBe(1);

    const permit = currentHandle.waitForPermit();
    coordinator.releaseLaunch(secondBlocker.permit);
    const currentPermit = await permit;
    expect(currentPermit.reservationId).not.toBe(stalePermit.reservationId);
    expect(coordinator.releaseLaunch(stalePermit)).toEqual({ kind: 'already-released', pool: 'default' });
    expect(coordinator.getActiveJobIds()).toEqual(['reused-job']);
  });

  it('reclaims only exact terminal absence and retains live or unknown ownership', async () => {
    let now = 10_000;
    const base = createAdmissionRuntime();
    const localCoordinator = new LaunchCoordinator({
      runtime: { ...base, time: { ...base.time, now: () => now } },
    });
    const source = localCoordinator.requestLaunch('ended-job', 'codex', providerOwner('session'), 'default');
    if (source === 'queue_full' || source.type !== 'immediate') throw new Error('expected source permit');
    const identity = { jobId: source.permit.jobId, operationId: 'ended-operation' };
    expect(localCoordinator.prepareProviderOperationBinding(source.permit, identity)).toEqual({ kind: 'prepared' });
    expect(localCoordinator.commitProviderOperationBinding(identity).kind).toBe('bound');
    const waiting = localCoordinator.requestLaunch('waiting-job', 'codex', providerOwner('waiting'), 'default');
    if (waiting === 'queue_full' || waiting.type !== 'queued') throw new Error('expected queued permit');
    now += LAUNCH_RECLAMATION_AGE_FLOOR_MS;

    localCoordinator.connectLaunchReclamationOracle('proxy-operation', () => ({ kind: 'job-live' }));
    localCoordinator.sweepStaleLaunchPermits();
    expect(localCoordinator.reservationFor(identity.jobId)).not.toBeNull();
    localCoordinator.connectLaunchReclamationOracle('proxy-operation', () => {
      throw new Error('ownership unavailable');
    });
    localCoordinator.sweepStaleLaunchPermits();
    expect(localCoordinator.reservationFor(identity.jobId)).not.toBeNull();
    localCoordinator.connectLaunchReclamationOracle('proxy-operation', () => ({
      kind: 'provider-operation-absent',
      operationId: 'different-operation',
      jobEvidence: { kind: 'job-terminal', phase: 'completed' },
    }));
    localCoordinator.sweepStaleLaunchPermits();
    expect(localCoordinator.reservationFor(identity.jobId)).not.toBeNull();
    expect(localCoordinator.queuePosition('waiting-job', 'default')).toBe(1);

    localCoordinator.connectLaunchReclamationOracle('proxy-operation', () => ({
      kind: 'provider-operation-absent',
      operationId: identity.operationId,
      jobEvidence: { kind: 'job-terminal', phase: 'completed' },
    }));
    localCoordinator.sweepStaleLaunchPermits();
    expect((await waiting.waitForPermit()).jobId).toBe('waiting-job');
    expect(localCoordinator.reservationFor(identity.jobId)).toBeNull();
  });

  it('binds and settles a proxy operation with a successor permit', () => {
    const admission = coordinator.requestLaunch('job-proxy', 'codex', providerOwner('session-proxy'), 'default');
    if (admission === 'queue_full' || admission.type !== 'immediate') throw new Error('expected source permit');
    const identity = { jobId: 'job-proxy', operationId: 'operation-proxy' };

    expect(coordinator.prepareProviderOperationBinding(admission.permit, identity)).toEqual({ kind: 'prepared' });
    const binding = coordinator.commitProviderOperationBinding(identity);
    expect(binding).toMatchObject({
      kind: 'bound',
      successorPermit: {
        reservationId: admission.permit.reservationId,
        holder: { kind: 'proxy-operation', operationId: 'operation-proxy' },
      },
    });
    if (binding.kind !== 'bound') throw new Error('expected bound operation');
    expect(coordinator.releaseLaunch(admission.permit)).toEqual({
      kind: 'transferred',
      pool: 'default',
      holder: { kind: 'proxy-operation', operationId: 'operation-proxy' },
    });
    expect(coordinator.launchReleaseDiagnostics()).toEqual([
      {
        reservationId: admission.permit.reservationId,
        jobId: admission.permit.jobId,
        pool: 'default',
        provider: 'codex',
        attemptedHolder: { kind: 'local-execution' },
        disposition: {
          kind: 'transferred',
          pool: 'default',
          holder: { kind: 'proxy-operation', operationId: 'operation-proxy' },
        },
        observedAtMs: expect.any(Number),
      },
    ]);
    expect(coordinator.settleProviderOperationBinding(identity)).toMatchObject({
      kind: 'settled',
      reservationId: admission.permit.reservationId,
    });
    expect(coordinator.releaseLaunch(binding.successorPermit)).toEqual({
      kind: 'already-released',
      pool: 'default',
    });
  });

  it('does not let delayed settlement for an old operation release a newer job generation', () => {
    const first = coordinator.requestLaunch('job-reused-operation', 'codex', providerOwner('first'), 'default');
    if (first === 'queue_full' || first.type !== 'immediate') throw new Error('expected first permit');
    const oldOperation = { jobId: first.permit.jobId, operationId: 'old-operation' };
    expect(coordinator.prepareProviderOperationBinding(first.permit, oldOperation)).toEqual({ kind: 'prepared' });
    expect(coordinator.releaseLaunch(first.permit)).toMatchObject({ kind: 'released' });

    const second = coordinator.requestLaunch('job-reused-operation', 'codex', providerOwner('second'), 'default');
    if (second === 'queue_full' || second.type !== 'immediate') throw new Error('expected second permit');

    expect(coordinator.settleProviderOperationBinding(oldOperation)).toEqual({ kind: 'settled-unbound' });
    expect(coordinator.reservationFor(second.permit.jobId)).toMatchObject({
      kind: 'active',
      executionOwner: providerOwner('second'),
    });
    expect(coordinator.releaseLaunch(second.permit)).toMatchObject({ kind: 'released' });
  });

  it('joins a cleanup attempt that outlives the caller deadline', async () => {
    const cleanupHandles = (coordinator as unknown as { readonly cleanupHandles: Map<symbol, DurableProcessCleanup> })
      .cleanupHandles;
    let settleCleanup!: (outcome: { kind: 'observed-absent'; pid: number }) => void;
    const cleanupSettlement = new Promise<{ kind: 'observed-absent'; pid: number }>((resolve) => {
      settleCleanup = resolve;
    });
    const cleanup = vi.fn(() => cleanupSettlement);
    cleanupHandles.set(Symbol('deferred-child'), cleanup);
    const controller = new AbortController();

    const initial = coordinator.terminateRegisteredChildren(controller.signal);
    controller.abort();
    await expect(initial).resolves.toMatchObject({ kind: 'children-unresolved-at-deadline' });

    const retry = coordinator.terminateRegisteredChildren();
    expect(cleanup).toHaveBeenCalledOnce();
    settleCleanup({ kind: 'observed-absent', pid: TEST_PROVIDER_PID });
    await expect(retry).resolves.toEqual({ kind: 'all-children-observed-absent' });
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('reaps an attributable readiness failure and holds an unattributable group', async () => {
    {
      const base = createDurableTestRuntime();
      const incarnation = testIncarnation(7_001);
      let elapsedMs = 0n;
      let exited = false;
      let settleWrapper!: () => void;
      const wrapperSettlement = new Promise<void>((resolve) => {
        settleWrapper = resolve;
      });
      const launch = vi.fn(async (options: Parameters<Runtime['process']['durable']['launch']>[0]) => {
        options.onWrapperSpawned?.({
          pid: TEST_PROVIDER_PID,
          settled: wrapperSettlement,
          requestTermination: () => ({
            kind: 'signal-failed',
            pid: null,
            signal: 'SIGTERM',
            reason: 'kill-port-returned-false',
          }),
        });
        options.onWrapperIdentified?.({
          runtimeRecord: {
            transport: 'durable-cli',
            pid: TEST_PROVIDER_PID,
            stdoutPath: '/tmp/readiness-rejection/stdout',
            stderrPath: '/tmp/readiness-rejection/stderr',
            startTime: new Date(0).toISOString(),
          },
          pid: TEST_PROVIDER_PID,
          leaderIncarnation: incarnation,
          signalAuthority: testSignalAuthority(TEST_PROVIDER_PID, () => exited),
        });
        throw new Error('synthetic readiness rejection');
      });
      const kill = vi.fn<ProcessPort['kill']>((pid, signal) => {
        if (signal === 0) return !exited;
        expect(pid).toBe(-TEST_PROVIDER_PID);
        exited = true;
        settleWrapper();
        return true;
      });
      const runtime: Runtime = {
        ...base,
        env: { ...base.env, platform: () => 'darwin' },
        time: {
          ...base.time,
          monotonicNow: () => elapsedMs,
          sleep: async (milliseconds) => {
            elapsedMs += BigInt(milliseconds);
          },
        },
        process: {
          ...base.process,
          kill,
          observeLiveness: () => (exited ? 'absent' : 'alive'),
          readProcessIncarnation: () => (exited ? null : incarnation),
          observeRecordedProcessAsync: async () => (exited ? 'absent' : 'alive'),
          durable: { ...base.process.durable, launch },
        },
      };
      const localCoordinator = new LaunchCoordinator({ runtime });

      await expect(
        localCoordinator.spawnDurableJob({
          provider: 'codex',
          command: 'codex',
          args: ['exec'],
          jobDir: '/tmp/readiness-rejection',
          failureDomainName: 'job-test-1',
        }),
      ).rejects.toThrow('synthetic readiness rejection');

      await expect(localCoordinator.terminateRegisteredChildren()).resolves.toEqual({
        kind: 'all-children-observed-absent',
      });
      expect(kill).toHaveBeenCalledWith(-TEST_PROVIDER_PID, 'SIGTERM');
    }

    {
      const base = createDurableTestRuntime();
      const incarnation = testIncarnation(7_002);
      let elapsedMs = 0n;
      const requestTermination = vi.fn();
      let settleWrapper!: () => void;
      const wrapperSettlement = new Promise<void>((resolve) => {
        settleWrapper = resolve;
      });
      const launch = vi.fn(async (options: Parameters<Runtime['process']['durable']['launch']>[0]) => {
        options.onWrapperSpawned?.({
          pid: TEST_PROVIDER_PID,
          settled: wrapperSettlement,
          requestTermination,
        });
        options.onWrapperIdentified?.({
          runtimeRecord: {
            transport: 'durable-cli',
            pid: TEST_PROVIDER_PID,
            stdoutPath: '/tmp/provisional-readiness-rejection/stdout',
            stderrPath: '/tmp/provisional-readiness-rejection/stderr',
            startTime: new Date(0).toISOString(),
          },
          pid: TEST_PROVIDER_PID,
          leaderIncarnation: incarnation,
          signalAuthority: testSignalAuthority(TEST_PROVIDER_PID, () => false, requestTermination),
        });
        throw new Error('synthetic provisional readiness rejection');
      });
      const runtime: Runtime = {
        ...base,
        env: { ...base.env, platform: () => 'darwin' },
        time: {
          ...base.time,
          monotonicNow: () => elapsedMs,
          sleep: async (milliseconds) => {
            elapsedMs += BigInt(milliseconds);
          },
        },
        process: {
          ...base.process,
          observeLiveness: () => 'alive',
          readProcessIncarnation: () => null,
          durable: { ...base.process.durable, launch },
        },
      };
      const localCoordinator = new LaunchCoordinator({ runtime });
      const observations = vi.fn(
        (
          identity: DurableCliProcessSubject | DurableProvisionalProcessSubject,
          status?: DurableContainmentStatus,
          control?: DurableContainmentOperatorControl,
        ) => {
          if (status?.kind === 'held') {
            expect(identity).toEqual({
              kind: 'provisional-wrapper',
              pid: TEST_PROVIDER_PID,
              incarnation,
              processGroupId: TEST_PROVIDER_PID,
              provider: 'codex',
              jobDir: '/tmp/provisional-readiness-rejection',
            });
            const abandonment = control?.abandon();
            expect(abandonment).toEqual({
              kind: 'abandoned',
              reason: 'job ownership was released without proof of process absence',
              nextStep: 'Inspect the recorded process because it may still be live.',
            });
            if (abandonment?.kind === 'abandoned') settleWrapper();
          }
          return { kind: 'published' as const };
        },
      );

      await expect(
        localCoordinator.spawnDurableJob({
          provider: 'codex',
          command: 'codex',
          args: ['exec'],
          jobDir: '/tmp/provisional-readiness-rejection',
          failureDomainName: 'job-test-1',
          onDurableProcessIdentity: observations,
        }),
      ).rejects.toThrow('synthetic provisional readiness rejection');

      expect(requestTermination).not.toHaveBeenCalled();
      expect(
        observations.mock.calls.some(
          ([identity, status]) => 'kind' in identity && status?.kind === 'operator-abandoned',
        ),
      ).toBe(true);
      await expect(localCoordinator.terminateRegisteredChildren()).resolves.toEqual({
        kind: 'all-children-observed-absent',
      });
    }
  });

  it('retains cleanup ownership and settlement when absence publication fails', async () => {
    const base = createDurableTestRuntime();
    const incarnation = testIncarnation(7_003);
    const childRoot = { pid: TEST_PROVIDER_PID + 1, incarnation };
    const runtimeRecord = {
      transport: 'durable-cli' as const,
      pid: TEST_PROVIDER_PID,
      stdoutPath: '/tmp/failed-absence-publication/stdout',
      stderrPath: '/tmp/failed-absence-publication/stderr',
      startTime: new Date(0).toISOString(),
    };
    let processAbsent = false;
    let elapsedMs = 0n;
    const intervals = new Map<object, () => void>();
    const clearInterval = vi.fn((handle: object) => intervals.delete(handle));
    const exitRecord = { exitCode: 0, signal: null, endTime: new Date(1).toISOString() } as const;
    let resolveExit!: (record: typeof exitRecord) => void;
    const exit = new Promise<typeof exitRecord>((resolve) => {
      resolveExit = resolve;
    });
    let observeExit!: () => void;
    const waitingForExit = new Promise<void>((resolve) => {
      observeExit = resolve;
    });
    const runtime: Runtime = {
      ...base,
      env: { ...base.env, platform: () => 'darwin' },
      time: {
        ...base.time,
        monotonicNow: () => elapsedMs,
        sleep: async (milliseconds) => {
          elapsedMs += BigInt(milliseconds);
        },
        setInterval: (callback) => {
          const handle = { unref: vi.fn() };
          intervals.set(handle, callback);
          return handle;
        },
        clearInterval,
      },
      process: {
        ...base.process,
        kill: vi.fn(() => true),
        observeLiveness: () => (processAbsent ? 'absent' : 'unknown'),
        observeRecordedProcessAsync: async () => (processAbsent ? 'absent' : 'unknown'),
        readProcessIncarnation: () => null,
        durable: {
          launch: async (options) => {
            options.onSpawned?.({ runtimeRecord, leaderIncarnation: incarnation, childRoot });
            return {
              disposition: 'launched',
              launchHandle: 'failed-absence-publication' as never,
              pid: TEST_PROVIDER_PID,
              stdoutPath: runtimeRecord.stdoutPath,
              stderrPath: runtimeRecord.stderrPath,
              runtimeRecord,
              processSubject: {
                pid: TEST_PROVIDER_PID,
                incarnation,
                processGroupId: TEST_PROVIDER_PID,
                childRoot,
              },
            };
          },
          waitForExit: () => {
            observeExit();
            return exit;
          },
        },
      },
    };
    const localCoordinator = new LaunchCoordinator({ runtime });
    const abort = new AbortController();
    let publishIdentity!: () => void;
    const identityPublished = new Promise<void>((resolve) => {
      publishIdentity = resolve;
    });
    let publishHold!: () => void;
    const holdPublished = new Promise<void>((resolve) => {
      publishHold = resolve;
    });
    let absencePublicationAttempts = 0;
    let holdControl: DurableContainmentOperatorControl | undefined;
    const observations = vi.fn(
      (
        _identity: DurableCliProcessSubject | DurableProvisionalProcessSubject,
        status?: DurableContainmentStatus,
        control?: DurableContainmentOperatorControl,
      ) => {
        if (status === undefined) publishIdentity();
        if (status?.kind === 'held') {
          holdControl = control;
          publishHold();
        }
        if (status?.kind === 'absence-confirmed') {
          absencePublicationAttempts += 1;
          return { kind: 'retained' as const, reason: 'synthetic absence publication failure' };
        }
        return { kind: 'published' as const };
      },
    );
    let settled = false;
    const spawn = localCoordinator
      .spawnDurableJob({
        provider: 'codex',
        command: 'codex',
        args: ['exec'],
        jobDir: '/tmp/failed-absence-publication',
        failureDomainName: 'job-test-1',
        signal: abort.signal,
        onDurableProcessIdentity: observations,
      })
      .finally(() => {
        settled = true;
      });

    await identityPublished;
    await waitingForExit;
    abort.abort();
    await holdPublished;
    const cleanupOwnership = localCoordinator as unknown as {
      readonly cleanupHandles: Map<symbol, DurableProcessCleanup>;
      readonly cleanupRetentions: Map<DurableProcessCleanup, unknown>;
    };
    const retainedCleanup = [...cleanupOwnership.cleanupHandles.values()][0];
    if (retainedCleanup === undefined) throw new Error('Expected retained durable cleanup ownership');
    await retainedCleanup();
    expect(intervals.size).toBe(1);
    const retry = [...intervals.entries()][0];
    if (retry === undefined) throw new Error('Expected active containment retry');
    const [retryHandle, retryCleanup] = retry;
    processAbsent = true;
    retryCleanup();
    expect(holdControl?.abandon()).toEqual({
      kind: 'retained',
      reason: 'the active durable containment cleanup attempt is still settling',
      nextStep: 'Retry the abort after the active cleanup attempt settles.',
    });
    expect(cleanupOwnership.cleanupHandles.size).toBe(1);
    await retainedCleanup();

    expect(absencePublicationAttempts).toBe(1);
    expect(cleanupOwnership.cleanupHandles.size).toBe(1);
    expect(cleanupOwnership.cleanupRetentions.size).toBe(1);
    expect(clearInterval).not.toHaveBeenCalledWith(retryHandle);
    expect(intervals.has(retryHandle)).toBe(true);
    expect(settled).toBe(false);

    expect(holdControl?.abandon()).toEqual({
      kind: 'abandoned',
      reason: 'job ownership was released without proof of process absence',
      nextStep: 'Inspect the recorded process because it may still be live.',
    });
    resolveExit(exitRecord);
    await expect(spawn).resolves.toMatchObject({ code: 0, aborted: true });
    expect(clearInterval).toHaveBeenCalledWith(retryHandle);
  });
});

describe('pressure-paused admission', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function pressureFixture(bootEnv: Record<string, string> = {}) {
    const base = createAdmissionRuntime();
    const readHostPressure = vi.fn<Runtime['process']['readHostPressure']>(() => ioPressure(12, '12.00'));
    const runtime: Runtime = {
      ...base,
      process: { ...base.process, readHostPressure },
      env: { ...base.env, get: (key) => (key.endsWith('MAX_WORKERS') ? '3' : bootEnv[key]) },
    };
    const coordinator = new LaunchCoordinator({ runtime });
    const launch = (
      id: string,
      pool: 'default' | 'discuss' | 'curate' = 'default',
      coralEnv?: Record<string, string>,
    ) =>
      coordinator.requestLaunch(id, 'codex', providerOwner(id), pool, false, {
        pressurePolicy: parseHostPressurePolicy(buildControllerEnv({ coralEnv }, bootEnv)),
      });
    return { coordinator, launch, readHostPressure };
  }

  it.each(['default', 'discuss'] as const)(
    'admits a floor of one and queues further %s work with reason',
    async (pool) => {
      const { coordinator, launch } = pressureFixture();
      const first = launch('first', pool);
      const second = launch('second', pool);
      expect(first).toMatchObject({ type: 'immediate' });
      expect(second).toMatchObject({ type: 'queued' });
      expect(coordinator.reservationFor('second')).toMatchObject({
        reason: 'host I/O pressure full avg10=12.00 ≥ 10 (default)',
      });
      expect(vi.getTimerCount()).toBe(1);
      if (first === 'queue_full' || first.type !== 'immediate' || second === 'queue_full' || second.type !== 'queued')
        throw new Error('Expected pressure queue');
      expect(coordinator.releaseLaunch(first.permit).kind).toBe('released');
      expect(await second.waitForPermit()).toMatchObject({ jobId: 'second' });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('applies each forwarded threshold as new launches arrive', () => {
    const { coordinator, launch, readHostPressure } = pressureFixture();
    readHostPressure.mockReturnValue(ioPressure(34.05));
    expect(launch('first')).toMatchObject({ type: 'immediate' });
    expect(launch('strict', 'default', { CORAL_HOST_PRESSURE_IO_THRESHOLD: '20' })).toMatchObject({ type: 'queued' });
    expect(launch('relaxed', 'default', { CORAL_HOST_PRESSURE_IO_THRESHOLD: '40' })).toMatchObject({
      type: 'immediate',
    });
    expect(coordinator.getActiveJobIds()).toEqual(['first', 'relaxed']);
    expect(coordinator.queuePressureReason()).toBe(
      'host I/O pressure full avg10=34.05 ≥ 20 (CORAL_HOST_PRESSURE_IO_THRESHOLD)',
    );
    expect(vi.getTimerCount()).toBe(1);
  });

  it('retains pressure gating and a serializable busy response with unlimited workers', async () => {
    const runtime = createAdmissionRuntime();
    runtime.env.get = () => undefined;
    runtime.process.readHostPressure = () => ioPressure(12);
    const coordinator = new LaunchCoordinator({ runtime });
    coordinator.requestLaunch('first', 'codex', providerOwner('first'), 'default');
    const queued = coordinator.requestLaunch('second', 'codex', providerOwner('second'), 'default');
    expect(queued).toMatchObject({ type: 'queued' });
    expect(coordinator.queuePressureReason()).toContain('host I/O pressure');
    await expect(
      coordinator.spawnDurableJob({
        provider: 'codex',
        command: 'codex',
        args: ['exec'],
        jobDir: '/tmp/pressure-held',
        failureDomainName: 'job-test-1',
      }),
    ).rejects.toMatchObject({ detail: { globalActive: 1, globalLimit: -1 } });
    await coordinator.settlePendingLaunches();
  });

  it('admits the first eligible queued launch after a release despite a stricter head', async () => {
    const { coordinator, launch, readHostPressure } = pressureFixture();
    readHostPressure.mockReturnValue([]);
    const first = launch('first');
    launch('second');
    launch('third');
    const strict = launch('strict', 'default', { CORAL_HOST_PRESSURE_IO_THRESHOLD: '25' });
    const relaxed = launch('relaxed', 'default', { CORAL_HOST_PRESSURE_IO_THRESHOLD: '40' });
    const later = launch('later', 'default', { CORAL_HOST_PRESSURE: 'ignore' });
    if (first === 'queue_full' || first.type !== 'immediate' || relaxed === 'queue_full' || relaxed.type !== 'queued')
      throw new Error('Expected a full worker pool with a queued launch');
    expect(strict).toMatchObject({ type: 'queued' });
    expect(later).toMatchObject({ type: 'queued' });
    readHostPressure.mockReturnValue(ioPressure(34.05));
    expect(coordinator.releaseLaunch(first.permit)).toMatchObject({ kind: 'released', admittedNext: true });
    expect(await relaxed.waitForPermit()).toMatchObject({ jobId: 'relaxed' });
    expect(coordinator.reservationFor('strict')).toMatchObject({ kind: 'queued', position: 1 });
    expect(coordinator.reservationFor('later')).toMatchObject({ kind: 'queued', position: 2 });
  });

  it('bypasses PSI for a launch that forwards ignore', () => {
    const { launch, readHostPressure } = pressureFixture();
    launch('first');
    expect(launch('ignored', 'default', { CORAL_HOST_PRESSURE: 'ignore' })).toMatchObject({ type: 'immediate' });
    expect(readHostPressure).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses boot ignore for an older caller and observes for an authoritative empty map', () => {
    const { coordinator, launch, readHostPressure } = pressureFixture({ CORAL_HOST_PRESSURE: 'ignore' });
    launch('first');
    expect(launch('legacy')).toMatchObject({ type: 'immediate' });
    expect(readHostPressure).not.toHaveBeenCalled();
    expect(launch('current', 'default', {})).toMatchObject({ type: 'queued' });
    expect(coordinator.queuePressureReason()).toBe('host I/O pressure full avg10=12.00 ≥ 10 (default)');
    expect(readHostPressure).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('reports the default I/O threshold when the forwarded setting is invalid', () => {
    const { coordinator, launch } = pressureFixture();
    launch('first');
    expect(launch('invalid', 'default', { CORAL_HOST_PRESSURE_IO_THRESHOLD: 'Infinity' })).toMatchObject({
      type: 'queued',
    });
    expect(coordinator.reservationFor('invalid')).toMatchObject({
      reason:
        'host I/O pressure full avg10=12.00 ≥ 10 (default) (invalid CORAL_HOST_PRESSURE_IO_THRESHOLD, using 10% for I/O)',
    });
  });

  it('uses each queued threshold on the five-second recheck and stops after the last hold clears', async () => {
    const { coordinator, launch, readHostPressure } = pressureFixture();
    launch('first');
    const second = launch('second', 'default', { CORAL_HOST_PRESSURE_IO_THRESHOLD: '11' });
    const third = launch('third', 'default', { CORAL_HOST_PRESSURE_IO_THRESHOLD: '5' });
    readHostPressure.mockReturnValue(ioPressure(11.5));
    await vi.advanceTimersByTimeAsync(5000);
    expect(coordinator.queueDepth()).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    expect(coordinator.queuePressureReason()).toBe(
      'host I/O pressure full avg10=11.5 ≥ 11 (CORAL_HOST_PRESSURE_IO_THRESHOLD)',
    );
    readHostPressure.mockReturnValue(ioPressure(10.5));
    await vi.advanceTimersByTimeAsync(5000);
    expect(coordinator.getActiveJobIds()).toEqual(['first', 'second']);
    expect(coordinator.queueDepth()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    readHostPressure.mockReturnValue(ioPressure(4));
    await vi.advanceTimersByTimeAsync(5000);
    expect(coordinator.queueDepth()).toBe(0);
    if (second === 'queue_full' || second.type !== 'queued' || third === 'queue_full' || third.type !== 'queued')
      throw new Error('Expected two queued launches');
    expect(await second.waitForPermit()).toMatchObject({ jobId: 'second' });
    expect(await third.waitForPermit()).toMatchObject({ jobId: 'third' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves the default pressure recheck when discuss observes calm', async () => {
    const { coordinator, launch, readHostPressure } = pressureFixture();
    expect(launch('default-active')).toMatchObject({ type: 'immediate' });
    const held = launch('default-held');
    if (held === 'queue_full' || held.type !== 'queued') throw new Error('Expected pressure-held default launch');
    let admitted: string | null = null;
    const completed = held.waitForPermit().then(
      (permit) => {
        admitted = permit.jobId;
      },
      () => {},
    );
    try {
      expect(launch('discuss-active', 'discuss')).toMatchObject({ type: 'immediate' });
      readHostPressure.mockReturnValue([]);
      expect(launch('discuss-second', 'discuss')).toMatchObject({ type: 'immediate' });
      expect(launch('discuss-third', 'discuss')).toMatchObject({ type: 'immediate' });
      expect(launch('discuss-held', 'discuss')).toMatchObject({ type: 'queued' });
      expect(coordinator.queueDepth('default')).toBe(1);
      expect(coordinator.queueDepth('discuss')).toBe(1);
      await vi.advanceTimersByTimeAsync(4999);
      expect(admitted).toBeNull();
      expect(coordinator.queueDepth('default')).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(admitted).toBe('default-held');
      expect(coordinator.queueDepth('default')).toBe(0);
      expect(coordinator.queueDepth('discuss')).toBe(1);
    } finally {
      await coordinator.settlePendingLaunches();
      await completed;
    }
  });

  it.each(['pressured', 'calm'] as const)(
    'waits for pending refresh before using an expired cache, then handles %s',
    async (kind) => {
      const runtime = createAdmissionRuntime();
      runtime.env.get = (key) => (key.endsWith('MAX_WORKERS') ? '3' : undefined);
      let cache: HostPressureObservation = ioPressure(12);
      const read = vi.fn(() => cache);
      runtime.process.readHostPressure = read;
      const coordinator = new LaunchCoordinator({ runtime });
      const admitted: string[] = [];
      const settlement: Promise<void>[] = [];
      for (const pool of ['default', 'discuss'] as const) {
        expect(coordinator.requestLaunch(`${pool}-active`, 'codex', providerOwner(pool), pool)).toMatchObject({
          type: 'immediate',
        });
        const queued = coordinator.requestLaunch(`${pool}-queued`, 'codex', providerOwner(pool), pool);
        if (queued === 'queue_full' || queued.type !== 'queued') throw new Error('Expected pressure-held head');
        settlement.push(
          queued.waitForPermit().then(
            (permit) => {
              admitted.push(permit.jobId);
            },
            () => {},
          ),
        );
      }
      const refresh = createDeferred();
      const refreshPressure = vi.fn(() => refresh.promise);
      runtime.process.refreshHostPressure = refreshPressure;
      try {
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(4999);
        cache = [{ kind: 'unobservable', reason: 'pressure observation stale' }];
        await vi.advanceTimersByTimeAsync(1);
        expect(refreshPressure).toHaveBeenCalledOnce();
        expect(admitted).toEqual([]);
        expect(coordinator.active).toBe(2);
        expect(coordinator.queueDepth('default')).toBe(1);
        expect(coordinator.queueDepth('discuss')).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
        cache = kind === 'pressured' ? ioPressure(12) : [];
        refresh.resolve();
        await vi.advanceTimersByTimeAsync(0);
        if (kind === 'pressured') {
          expect(admitted).toEqual([]);
          expect(coordinator.active).toBe(2);
          expect(coordinator.queueDepth('default')).toBe(1);
          expect(coordinator.queueDepth('discuss')).toBe(1);
          expect(vi.getTimerCount()).toBe(1);
          await vi.advanceTimersByTimeAsync(4999);
          expect(refreshPressure).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(1);
          expect(refreshPressure).toHaveBeenCalledTimes(2);
          expect(admitted).toEqual([]);
          expect(vi.getTimerCount()).toBe(1);
        } else {
          expect(admitted).toEqual(expect.arrayContaining(['default-queued', 'discuss-queued']));
          expect(admitted).toHaveLength(2);
          expect(coordinator.active).toBe(4);
          expect(coordinator.queueDepth('default')).toBe(0);
          expect(coordinator.queueDepth('discuss')).toBe(0);
          expect(vi.getTimerCount()).toBe(0);
          await vi.advanceTimersByTimeAsync(5000);
          expect(refreshPressure).toHaveBeenCalledOnce();
        }
      } finally {
        refresh.resolve();
        await coordinator.settlePendingLaunches();
        await Promise.all(settlement);
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  it('admits unobservable pressure and leaves curate unaffected', () => {
    const { launch, readHostPressure } = pressureFixture();
    expect(launch('c1', 'curate')).toMatchObject({ type: 'immediate' });
    expect(launch('c2', 'curate')).toMatchObject({ type: 'queued' });
    readHostPressure.mockReturnValue([{ kind: 'unobservable', reason: 'missing' }]);
    expect(launch('first')).toMatchObject({ type: 'immediate' });
    expect(launch('second')).toMatchObject({ type: 'immediate' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the timer when the last queued launch is cancelled', () => {
    const { launch } = pressureFixture();
    launch('first');
    const queued = launch('second');
    if (queued === 'queue_full' || queued.type !== 'queued') throw new Error('Expected queued');
    expect(queued.cancel().kind).toBe('cancelled');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the timer and drains queued work on shutdown', async () => {
    const { coordinator, launch } = pressureFixture();
    launch('first');
    const queued = launch('second');
    if (queued === 'queue_full' || queued.type !== 'queued') throw new Error('Expected queued');
    const rejected = expect(queued.waitForPermit()).rejects.toThrow('queue was drained');
    await coordinator.settlePendingLaunches();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    expect(coordinator.queueDepth()).toBe(0);
  });
});

describe('queue reconsideration after pressure changes', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(
    (['release', 'cancel', 'reclaim'] as const).flatMap((path) =>
      (['calm', 'unobservable'] as const).map((kind) => ({ path, kind })),
    ),
  )('fills FIFO capacity on $path after pressure becomes $kind', async ({ path, kind }) => {
    const runtime = createAdmissionRuntime();
    runtime.env.get = (key) => (key.endsWith('MAX_WORKERS') ? '4' : undefined);
    let pressure = ioPressure(12);
    runtime.process.readHostPressure = () => pressure;
    const coordinator = new LaunchCoordinator({ runtime });
    const first = coordinator.requestLaunch('first', 'codex', providerOwner('first'), 'default');
    const queued = ['q1', 'q2', 'q3'].map((id) => coordinator.requestLaunch(id, 'codex', providerOwner(id), 'default'));
    if (first === 'queue_full' || first.type !== 'immediate') throw new Error('Expected first permit');
    const resolvedOrder: string[] = [];
    const waiting = path === 'cancel' ? queued.slice(1) : queued;
    const completion = waiting.map((entry) => {
      if (entry === 'queue_full' || entry.type !== 'queued') throw new Error('Expected queued entry');
      return entry.waitForPermit().then((permit) => {
        resolvedOrder.push(permit.jobId);
      });
    });
    pressure = kind === 'calm' ? [] : [{ kind, reason: 'stale' }];
    if (path === 'release') expect(coordinator.releaseLaunch(first.permit).kind).toBe('released');
    if (path === 'reclaim') {
      coordinator.connectLaunchReclamationOracle('local-execution', () => ({ kind: 'job-absent' }));
      expect(coordinator.reclaimLaunchPermit(first.permit)).toBe(true);
    }
    if (path === 'cancel') {
      const head = queued.shift();
      if (head === undefined || head === 'queue_full' || head.type !== 'queued') throw new Error('Expected queue head');
      expect(head.cancel().kind).toBe('cancelled');
    }
    expect(coordinator.queueDepth()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all(completion);
    expect(resolvedOrder).toEqual(path === 'cancel' ? ['q2', 'q3'] : ['q1', 'q2', 'q3']);
  });

  it.each(['default', 'discuss'] as const)('admits FIFO heads one slot at a time in %s', async (pool) => {
    const runtime = createAdmissionRuntime();
    let limit = '4';
    let pressure: HostPressureObservation = ioPressure(12);
    runtime.env.get = (key) => (key.endsWith('MAX_WORKERS') ? limit : undefined);
    runtime.process.readHostPressure = () => pressure;
    const coordinator = new LaunchCoordinator({ runtime });
    const first = coordinator.requestLaunch('first', 'codex', providerOwner('first'), pool);
    const resolved: LaunchPermit[] = [];
    const completion = ['q1', 'q2', 'q3'].map((id) => {
      const entry = coordinator.requestLaunch(id, 'codex', providerOwner(id), pool);
      if (entry === 'queue_full' || entry.type !== 'queued') throw new Error('Expected pressure-held entry');
      return entry.waitForPermit().then((permit) => {
        resolved.push(permit);
      });
    });
    if (first === 'queue_full' || first.type !== 'immediate') throw new Error('Expected first permit');
    limit = '1';
    pressure = [];
    let active = first.permit;
    for (let index = 0; index < 3; index++) {
      expect(coordinator.releaseLaunch(active).kind).toBe('released');
      await vi.advanceTimersByTimeAsync(0);
      expect(resolved.map((permit) => permit.jobId)).toEqual(['q1', 'q2', 'q3'].slice(0, index + 1));
      expect(coordinator.queueDepth(pool)).toBe(2 - index);
      const next = resolved[index];
      if (next === undefined) throw new Error('Expected the next FIFO permit');
      active = next;
    }
    await Promise.all(completion);
    expect(coordinator.releaseLaunch(active).kind).toBe('released');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reconsiders a restored queue head and preserves the floor of one', async () => {
    const runtime = createAdmissionRuntime();
    runtime.process.readHostPressure = () => ioPressure(12);
    const coordinator = new LaunchCoordinator({ runtime });
    const first = coordinator.restoreQueuedLaunch('first', 'codex', providerOwner('first'), 'default');
    expect(await first.waitForPermit()).toMatchObject({ jobId: 'first' });
    const second = coordinator.restoreQueuedLaunch('second', 'codex', providerOwner('second'), 'default');
    expect(coordinator.queueDepth()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    runtime.process.readHostPressure = () => [];
    const third = coordinator.restoreQueuedLaunch('third', 'codex', providerOwner('third'), 'default');
    expect(await second.waitForPermit()).toMatchObject({ jobId: 'second' });
    expect(await third.waitForPermit()).toMatchObject({ jobId: 'third' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips pressure observation when capacity or the one-launch floor decides', () => {
    const runtime = createAdmissionRuntime();
    runtime.env.get = (key) => (key.endsWith('MAX_WORKERS') ? '1' : undefined);
    const read = vi.spyOn(runtime.process, 'readHostPressure');
    const refresh = vi.spyOn(runtime.process, 'refreshHostPressure');
    const coordinator = new LaunchCoordinator({ runtime });
    coordinator.requestLaunch('first', 'codex', providerOwner('first'), 'default');
    coordinator.requestLaunch('second', 'codex', providerOwner('second'), 'default');
    expect(read).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('stops an in-flight refresh on shutdown and ignores its late completion', async () => {
    const runtime = createAdmissionRuntime();
    runtime.process.readHostPressure = () => ioPressure(12);
    const stop = vi.spyOn(runtime.process, 'stopHostPressure');
    const coordinator = new LaunchCoordinator({ runtime });
    coordinator.requestLaunch('first', 'codex', providerOwner('first'), 'default');
    coordinator.requestLaunch('second', 'codex', providerOwner('second'), 'default');
    let finish = () => {};
    runtime.process.refreshHostPressure = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    await vi.advanceTimersByTimeAsync(5000);
    await coordinator.settlePendingLaunches();
    expect(stop).toHaveBeenCalledOnce();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.queueDepth()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(coordinator.active).toBe(1);
  });
});
