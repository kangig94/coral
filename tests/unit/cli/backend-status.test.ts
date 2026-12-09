import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as runtimeModule from '#src/runtime/real.js';
import { updateLaunchStatus } from '#src/infra/launch-status.js';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { registerBackendCommands, type BackendStatusCommandOperations } from '#src/cli/commands/backend.js';
import { getBackendStatusFull, statusFromStartupDiagnostic } from '#src/cli/backend-status.js';
import type { BackendStatusFull } from '#src/cli/backend-status.js';
import { executeRenderedCommand } from '#tests/helpers/rendered-command.js';
import { formatBackendStatus } from '#src/cli/format/backend.js';

function health(
  phase: 'starting' | 'kernel-ready' | 'running',
): Extract<BackendStatusFull, { status: 'ok' }>['health'] {
  return {
    status: phase === 'running' ? 'ok' : 'starting',
    version: '0.10.17',
    bundleHash: 'test',
    instanceId: 'test',
    uptimeMs: 10,
    active: 0,
    activeJobs: 0,
    inflightRequests: 0,
    queueDepth: 0,
    kernel: { phase, readyAt: phase === 'starting' ? null : 1 },
    textProjectionState: 'idle',
    components: [],
    skippedProviderProxySetRows: 0,
    skippedProviderProxySetTokens: [],
  };
}

const statusRoots: string[] = [];

it.each([
  {
    field: 'relaunchOutcome',
    outcome: {
      kind: 'relaunch-failed',
      supervisorPid: 123,
      failedLaunches: 3,
      observedAt: '2026-11-05',
      retry: 'next-ensure',
    },
    text: 'relaunch-failed after 3 unsuccessful launches',
  },
  {
    field: 'ownershipWaitOutcome',
    outcome: {
      kind: 'supervisor-lock-wait-expired',
      supervisorPid: 456,
      observedAt: '2026-11-05',
      retry: 'next-ensure',
    },
    text: 'supervisor-lock-wait-expired',
  },
  {
    field: 'launchRefusal',
    outcome: {
      kind: 'executable-refused',
      supervisorPid: 789,
      executable: '/plugin/bridge/coral-backend.cjs',
      reason: 'bundle target bundle-dir-not-canonical',
      observedAt: '2026-11-05',
      retry: 'next-ensure',
    },
    text: 'refused its executable /plugin/bridge/coral-backend.cjs at 2026-11-05: bundle target bundle-dir-not-canonical',
  },
] as const)('reads persisted $field independently of authenticated current holds', async ({ field, outcome, text }) => {
  const root = mkdtempSync(join(tmpdir(), 'coral-historical-status-'));
  statusRoots.push(root);
  const runtime = runtimeModule.createRealRuntime('prod', { baseDir: root });
  vi.spyOn(runtimeModule, 'createRealRuntime').mockReturnValue(runtime);
  const paths = runtime.paths.coral.coordinator;
  mkdirSync(paths.runDir, { recursive: true });
  writeFileSync(
    paths.infoFile,
    JSON.stringify({
      pid: process.pid,
      port: 4321,
      host: '127.0.0.1',
      socketPath: paths.socketPath,
      token: 'test-token',
      bootToken: 'test-boot-token',
      version: '0.10.17',
      bundleHash: 'test',
      flavor: 'prod',
      namespace: 'test-namespace',
      instanceId: 'test',
      startedAt: Date.now(),
    }),
  );
  const currentHold = { kind: 'target-indeterminate', requestId: 'current-request' } as const;
  const snapshot = {
    ...health('running'),
    namespace: 'test-namespace',
    flavor: 'prod',
    pid: process.pid,
    launchStatus: { version: 1, hold: currentHold, inheritedHolds: [], signalHolds: [] },
  };
  const fetch = vi.fn(async (_url: unknown, options?: RequestInit) => {
    if (options?.headers !== undefined) {
      expect(options.headers).toEqual({ 'X-Coral-Boot-Token': 'test-boot-token' });
      updateLaunchStatus(paths.runDir, () => ({
        version: 1,
        inheritedHolds: [],
        signalHolds: [],
        hold: { kind: 'target-indeterminate', requestId: 'stale-request' },
        [field]: outcome,
      }));
    }
    return new Response(JSON.stringify(snapshot));
  });
  vi.stubGlobal('fetch', fetch);
  const status = await getBackendStatusFull(root);
  expect(status).toMatchObject({ status: 'ok', launchStatusSource: 'authenticated-owner', launchHold: currentHold });
  expect(status[field]).toEqual(outcome);
  expect(fetch).toHaveBeenCalledTimes(2);
  const output = formatBackendStatus(status, { kind: 'absent' }, null);
  expect(output).toContain(text);
  expect(output).toContain('historical evidence, not current service state');
  expect(output).toContain('current-request');
  expect(output).not.toContain('stale-request');
  if (field === 'ownershipWaitOutcome') expect(output).toContain('The incumbent may still be running');
});

it.each(['live-retry', 'recovery-quarantine'] as const)(
  'renders a blocked execution with its %s successor',
  (successor) => {
    const snapshot = health('running');
    snapshot.diagnostics = {
      executionFinishing: [
        {
          jobId: 'held-job',
          execution: 2,
          status: { stage: 'accept', kind: 'blocked', reason: 'Request evidence unreadable', successor },
        },
      ],
    };
    const output = formatBackendStatus({ status: 'ok', health: snapshot }, { kind: 'absent' }, null);
    expect(output).toContain('Execution finishing: held-job#2 blocked (accept); Request evidence unreadable');
    expect(output).toContain(`successor=${successor}`);
    expect(output.includes('command=coral-cli backend recovery-quarantine list')).toBe(
      successor === 'recovery-quarantine',
    );
  },
);

it.each(['starting', 'kernel-ready', 'running'] as const)(
  'reports authenticated %s health with its readiness exit',
  async (phase) => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const program = new Command().exitOverride();
    const snapshot = health(phase);
    const pressureReason = 'host I/O pressure full avg10=34.05 ≥ 10 (default)';
    if (phase === 'running') {
      snapshot.queueDepth = 0;
      snapshot.queuePressureHolds = [{ pool: 'discuss', reason: pressureReason }];
    }
    const getStatus = vi.fn(async () => ({ status: 'ok' as const, health: snapshot }));
    registerBackendCommands(program, {
      backendStatus: {
        inspectReadiness: () => ({ kind: 'no-legacy' }),
        getStatus,
        getLiveHandoffResult: () => null,
        getRoutingStatus: async () => ({ kind: 'absent' }),
        readProviderProxySetHolderStatusDirect: async () => [],
      },
    });
    await program.parseAsync(['node', 'coral-cli', 'backend', 'status']);
    expect(process.exitCode).toBe(phase === 'running' ? 0 : 75);
    const output = stdout.mock.calls.map(([text]) => String(text)).join('');
    if (phase === 'running') {
      expect(output).not.toContain('retry in about 1 s');
      expect(output).toContain(`Queue depth: 0\n  Waiting for (discuss): ${pressureReason}`);
    } else {
      expect(output).toContain('Backend starting');
      expect(output).toContain('Startup recovery is incomplete; retry in about 1 s.');
      expect(await executeRenderedCommand(program, output, { label: 'command', includes: 'backend status' })).toEqual([
        'coral-cli',
        'backend',
        'status',
      ]);
      expect(getStatus).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBe(75);
    }
  },
);

it('keeps a successful backend start at zero even when its status report needs a retry', async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const program = new Command().exitOverride();
  registerBackendCommands(program, {
    backendStatus: {
      inspectReadiness: () => ({ kind: 'no-legacy' }),
      getStatus: async () => ({ status: 'ok', health: health('kernel-ready') }),
      getLiveHandoffResult: () => null,
      getRoutingStatus: async () => ({ kind: 'absent' }),
      readProviderProxySetHolderStatusDirect: async () => [],
    },
    backendLifecycle: { start: async () => {} },
  });
  await program.parseAsync(['node', 'coral-cli', 'backend', 'start']);
  expect(process.exitCode).toBe(0);
});

it('reports an unauthorized coordinator and its exit condition without a rejected remedy', async () => {
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const program = new Command().exitOverride();
  registerBackendCommands(program, {
    backendStatus: {
      inspectReadiness: () => ({ kind: 'no-legacy' }),
      getStatus: async () => ({ status: 'unauthorized' }),
      getLiveHandoffResult: () => null,
      getRoutingStatus: async () => ({ kind: 'absent' }),
      readProviderProxySetHolderStatusDirect: async () => [],
    },
  });

  await program.parseAsync(['node', 'coral-cli', 'backend', 'status']);

  const output = stdout.mock.calls.map(([text]) => String(text)).join('');
  expect(output).toContain(
    "The coordinator answering at the recorded address does not accept this discovery record's token.",
  );
  expect(output).toContain('Coral cannot stop or replace it with that token.');
  expect(output).toContain(
    'Startup remains blocked until that coordinator exits: it shuts itself down after its idle timeout (six hours by default) passes with no authenticated request, since rejected requests do not count as activity, or when the machine restarts.',
  );
  expect(output).not.toContain('command=');
  expect(output).not.toContain('backend shutdown');
  expect(output).not.toContain('mutating');
  expect(process.exitCode).toBe(0);
});

it('keeps a stronger publication failure at 70 when authenticated health is starting', async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const program = new Command().exitOverride();
  registerBackendCommands(program, {
    backendStatus: {
      inspectReadiness: () => ({ kind: 'no-legacy' }),
      getStatus: async () => ({ status: 'ok', health: health('starting') }),
      getLiveHandoffResult: () => ({
        continuation: { kind: 'run-current', reason: { kind: 'handoff-not-applicable', reason: 'display-only' } },
        publicationIncidents: [
          {
            kind: 'not-published',
            cause: 'invalid-record',
            validation: { kind: 'schema-violation' },
            phase: 'selection',
            invocationId: 'test',
          },
        ],
      }),
      getRoutingStatus: async () => ({ kind: 'absent' }),
      readProviderProxySetHolderStatusDirect: async () => [],
    },
  });
  await program.parseAsync(['node', 'coral-cli', 'backend', 'status']);
  expect(process.exitCode).toBe(70);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of statusRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  process.exitCode = undefined;
});

it.each([
  { status: 'unreachable', cause: 'no_response', detail: 'timed out' },
  { status: 'unreachable', cause: 'responded', detail: 'health shape rejected' },
  { status: 'undecodable_record', reason: 'shape-rejected', path: '/test/discovery.json' },
] satisfies BackendStatusFull[])('keeps $status separate from authenticated starting guidance', async (status) => {
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const program = new Command().exitOverride();
  registerBackendCommands(program, {
    backendStatus: {
      inspectReadiness: () => ({ kind: 'no-legacy' }),
      getStatus: async () => status,
      getLiveHandoffResult: () => null,
      getRoutingStatus: async () => ({ kind: 'absent' }),
      readProviderProxySetHolderStatusDirect: async () => [],
    },
  });
  await program.parseAsync(['node', 'coral-cli', 'backend', 'status']);
  expect(process.exitCode).toBe(75);
  expect(stdout.mock.calls.map(([text]) => String(text)).join('')).not.toContain('retry in about 1 s');
});

it('reports a failed start as an error without reading status or reporting success', async () => {
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const getStatus = vi.fn<BackendStatusCommandOperations['getStatus']>();
  const backendStatus: BackendStatusCommandOperations = {
    inspectReadiness: () => ({ kind: 'no-legacy' }),
    getStatus,
    getLiveHandoffResult: () => null,
    getRoutingStatus: async () => ({ kind: 'absent' }),
    readProviderProxySetHolderStatusDirect: async () => [],
  };
  const program = new Command().exitOverride();
  registerBackendCommands(program, {
    backendStatus,
    backendLifecycle: {
      start: async () => {
        throw new Error('coordinator did not become ready');
      },
    },
  });

  await program.parseAsync(['node', 'coral-cli', 'backend', 'start']);

  expect(getStatus).not.toHaveBeenCalled();
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('coordinator did not become ready'));
  expect(process.exitCode).toBe(70);
});

it('keeps credentials and store paths out of startup diagnostics', async () => {
  const secret = 'sk-proj-secret-value';
  const storePath = '/private/operator/store.db';
  const classified = statusFromStartupDiagnostic(
    {
      schemaVersion: 1,
      phase: 'startup_failed',
      state: 'stopped_with_diagnostic',
      retryable: false,
      pid: 4242,
      recordedAt: '2026-08-02T11:59:30.000Z',
      attemptId: 'attempt-1',
      exitCode: 1,
      error: { message: `Could not open ${storePath}`, cause: { message: `Provider rejected ${secret}` } },
    },
    Date.parse('2026-08-02T12:00:00.000Z'),
    () => null,
  );
  expect(classified).not.toBeNull();
  if (classified === null) throw new Error('expected recent startup failure');
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const backendStatus: BackendStatusCommandOperations = {
    inspectReadiness: () => ({ kind: 'no-legacy' }),
    getStatus: async () => classified,
    getLiveHandoffResult: () => null,
    getRoutingStatus: async () => ({ kind: 'absent' }),
    readProviderProxySetHolderStatusDirect: async () => [],
  };
  const program = new Command().exitOverride();
  registerBackendCommands(program, { backendStatus });

  await program.parseAsync(['node', 'coral-cli', 'backend', 'status']);

  const output = [...stdout.mock.calls, ...stderr.mock.calls].map(([chunk]) => String(chunk)).join('');
  expect(output).not.toContain(secret);
  expect(output).not.toContain(storePath);
  expect(output).toContain('startup_failed');
});
