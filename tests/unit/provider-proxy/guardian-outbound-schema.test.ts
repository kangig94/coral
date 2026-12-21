import { resolve } from 'node:path';
import { secureWindowsProviderPipe } from '#src/infra/windows-coordinator-pipe.js';
import type * as MockedNodeNetModule from 'node:net';
import type * as WindowsPipes from '#src/infra/windows-coordinator-pipe.js';
import { strictControlExchangeResult } from '#tests/support/control-exchange.js';
import { connectControlClient } from '#src/provider-proxy/control-client.js';
import { testIncarnation } from '#tests/helpers/process-incarnation.js';
import { randomUUID } from 'node:crypto';
import { establishRoleControl } from '#src/coordinator/live/provider-proxy/role-control.js';
import { guardianHandoffRedeemResultSchema } from '#src/coordinator/live/provider-proxy/control-redemption.js';
import { providerProxySetIdentityFromCapsule } from '#src/coordinator/services/provider-proxy-set/identity.js';
import { createTestProviderProxyRecoveryDispatcher } from '#tests/helpers/provider-proxy-recovery-dispatcher.js';
import { ProviderOperationMutationSetClosedError } from '#src/store/provider-operation-journal.js';
import {
  guardianHandoffRedeemParamsSchema,
  handoffSecretDigest,
  type HandoffCapsuleV3,
} from '#src/provider-proxy/handoff-capsule.js';

import type { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMonotonicClock, type MonotonicClock } from '#src/infra/monotonic-clock.js';
import {
  controlExchangeForTest,
  type ControlClient,
  type ControlExchange,
} from '#src/provider-proxy/control-client.js';
import type { EnforcementScheduler } from '#src/provider-proxy/enforcement.js';
import { createGuardian } from '#src/provider-proxy/guardian.js';
import { createControlHolderAuthority, type ControlHolderAuthority } from '#src/provider-proxy/holder-lifecycle.js';
import type { EnforcerDeadlineStateMachine } from '#src/provider-proxy/orphan-deadline.js';
import { type enforcementHoldStatusSchema } from '#src/provider-proxy/protocol.js';

// The in-memory net server below never creates an OS pipe with an ACL.
vi.mock('#src/infra/windows-coordinator-pipe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof WindowsPipes>()),
  secureWindowsProviderPipe: vi.fn(),
}));

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof MockedNodeNetModule>();
  const { EventEmitter } = await import('node:events');
  const listeners = new Map<string, (socket: MemorySocket) => void>();
  class MemorySocket extends EventEmitter {
    destroyed = false;
    peer!: MemorySocket;
    write(data: string, done?: () => void): boolean {
      done?.();
      setImmediate(() => {
        if (!this.peer.destroyed) this.peer.emit('data', Buffer.from(data));
      });
      return true;
    }
    destroy(): this {
      if (this.destroyed) return this;
      this.destroyed = true;
      queueMicrotask(() => this.emit('close'));
      this.peer.destroy();
      return this;
    }
    end(data?: string, done?: () => void): this {
      if (data !== undefined) this.write(data);
      setImmediate(() => {
        done?.();
        this.destroy();
      });
      return this;
    }
  }
  return {
    ...actual,
    createServer: (accept: (socket: MemorySocket) => void) => {
      const server = new EventEmitter();
      let path = '';
      return Object.assign(server, {
        listen: (socketPath: string) => {
          path = socketPath;
          listeners.set(path, accept);
          queueMicrotask(() => server.emit('listening'));
        },
        close: (done?: () => void) => {
          listeners.delete(path);
          done?.();
        },
      });
    },
    createConnection: (path: string) => {
      const client = new MemorySocket();
      const server = new MemorySocket();
      client.peer = server;
      server.peer = client;
      queueMicrotask(() => {
        const accept = listeners.get(path);
        if (accept === undefined) throw new Error(`No in-memory endpoint at ${path}`);
        accept(server);
        client.emit('connect');
      });
      return client;
    },
  };
});

const NONCE = 'a'.repeat(64);
const PAIR_SECRET = 'c'.repeat(64);
const FINGERPRINT = 'b'.repeat(64);
const CONTAINMENT = {
  pid: 5_100,
  incarnation: testIncarnation(900),
  processGroupId: 5_100,
  containmentKind: 'posix-group',
};
const ROOT = { pid: 6_001, incarnation: testIncarnation(800) };
const idleScheduler: EnforcementScheduler = { schedule: () => ({}), cancel: () => {} };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function deadlinesFor<Scope extends symbol>(clock: MonotonicClock<Scope>): EnforcerDeadlineStateMachine<Scope> {
  return {
    orphanTimeoutMs: () => 30_000,
    controlIsLive: () => true,
    issueFirstChallenge: () => ({ accepted: true, challenge: 'challenge' }) as const,
    admitSuccessor: () => ({ accepted: true, challenge: 'challenge' }) as const,
    reattachControl: () => ({ accepted: true }) as const,
    echoChallenge: () => ({ accepted: true, nextChallenge: 'next-challenge' }) as const,
    beginAdoptionWindow: () => {},
    observeEof: () => {},
    observePairingLoss: () => {},
    latchTeardown: () => {},
    markContainmentAbsent: () => {},
    markExited: () => {},
    renewHolderCheck: () => {},
    bounds: () => ({
      lastRoundTripEvidenceAt: clock.now(),
      eofAt: null,
      controlLossAt: clock.now(),
      adoptionDeadline: clock.shiftMilliseconds(clock.now(), 60_000),
      exitDeadline: clock.shiftMilliseconds(clock.now(), 74_000),
      holderCheckAt: clock.shiftMilliseconds(clock.now(), 60_000),
      holderCheckAccelerated: false,
    }),
    state: () => 'accepting-control' as const,
  };
}

type GuardianHarness = Awaited<ReturnType<typeof createGuardianHarness>>;

async function createGuardianHarness(
  holderAuthority: ControlHolderAuthority = createControlHolderAuthority(),
  containmentFailure?: Readonly<{ latchTeardown: () => void; observeLiveness: () => never }>,
  enforcementHoldStatus?: () => z.infer<typeof enforcementHoldStatusSchema> | null,
  abandonUnattributable: () => boolean = () => false,
) {
  const clock = createMonotonicClock(Symbol('guardian-outbound'), { readMilliseconds: () => 0n });
  const shared = {
    generation: 'gen2' as const,
    flavor: 'prod' as const,
    buildSetId: randomUUID(),
    hostFingerprint: FINGERPRINT,
    guardianInstanceId: randomUUID(),
    reaperInstanceId: randomUUID(),
    proxyInstanceId: randomUUID(),
    bootstrapNonce: NONCE,
  };
  const coordinatorIdentity = {
    instanceId: randomUUID(),
    pid: 4_000,
    incarnation: testIncarnation(700),
    generation: shared.generation,
    flavor: shared.flavor,
    buildSetId: shared.buildSetId,
  };
  const proxyIdentity = {
    proxyInstanceId: shared.proxyInstanceId,
    pid: 6_000,
    incarnation: testIncarnation(850),
    processGroupId: CONTAINMENT.processGroupId,
    guardianInstanceId: shared.guardianInstanceId,
    reaperInstanceId: shared.reaperInstanceId,
    generation: shared.generation,
    flavor: shared.flavor,
    buildSetId: shared.buildSetId,
    hostFingerprint: FINGERPRINT,
    canonicalEndpoint: resolve('/proxy.sock'),
  };
  const reaperIdentity = {
    reaperInstanceId: shared.reaperInstanceId,
    pid: 5_101,
    incarnation: testIncarnation(901),
    guardianInstanceId: shared.guardianInstanceId,
    generation: shared.generation,
    flavor: shared.flavor,
    buildSetId: shared.buildSetId,
    hostFingerprint: FINGERPRINT,
    canonicalControlEndpoint: resolve('/reaper.sock'),
    containmentKind: CONTAINMENT.containmentKind,
  };
  const reaperExchange = vi.fn(async (method: string): Promise<ControlExchange> => {
    let value: unknown;
    if (method === 'reaper.record-containment.v1') {
      value = { state: 'containment-recorded', reaper: reaperIdentity };
    } else if (method === 'reaper.record-redemption.v1') {
      value = { state: 'redemption-recorded' };
    } else if (method === 'reaper.acquisition-publish.v1') {
      value = { state: 'acquisition-published' };
    } else if (method === 'reaper.containment-prepare.v1') {
      value = { state: 'containment-prepared', token: 'prepare-token', providerRoots: [] };
    } else {
      value = { state: 'root-recorded' };
    }
    return controlExchangeForTest({ kind: 'response', response: { kind: 'result', value } });
  });
  const reaperChannel: ControlClient = {
    exchange: reaperExchange,
    faulted: new Promise<never>(() => undefined),
    onFault: () => () => undefined,
    close: vi.fn(),
  };
  let receipt = 0;
  const mintReceipt = vi.fn(() => {
    receipt += 1;
    return `receipt-${receipt}`;
  });
  const deadlines = deadlinesFor(clock);
  const controlIsLive = vi.fn(deadlines.controlIsLive);
  const guardian = createGuardian({
    capsule: {
      role: 'guardian',
      ...shared,
      canonicalControlEndpoint: resolve('/guardian.sock'),
      reaperControlEndpoint: resolve('/reaper.sock'),
      proxyEndpoint: resolve('/proxy.sock'),
      guardianReaperAuthSecret: PAIR_SECRET,
      proxyGuardianAuthSecret: PAIR_SECRET,
    },
    clock,
    deadlines: {
      ...deadlines,
      controlIsLive,
      ...(containmentFailure === undefined ? {} : { latchTeardown: containmentFailure.latchTeardown }),
    },
    containmentEnvironment: {
      clock,
      process: {
        kill: () => true,
        observeLiveness: containmentFailure?.observeLiveness ?? (() => 'alive' as const),
        observeRecordedProcessAsync: async () => {
          if (containmentFailure === undefined) return 'alive';
          return containmentFailure.observeLiveness();
        },
      },
      platform: 'linux',
      maxRecordedRoots: 128,
      readProcessIncarnation: () => CONTAINMENT.incarnation,
    },
    scheduler: idleScheduler,
    timer: {
      setTimeout: () => ({}),
      clearTimeout: () => {},
    },
    mintReceipt,
    reaperChannel,
    self: { pid: 5_102, incarnation: testIncarnation(902) },
    reaperSelf: { pid: reaperIdentity.pid, incarnation: reaperIdentity.incarnation },
    holderAuthority,
    observeHolder: () => Promise.resolve('unknown' as const),
    ...(enforcementHoldStatus === undefined ? {} : { enforcementHoldStatus }),
    abandonUnattributable,
    onOutcome: () => {},
    onProgressViolation: () => {},
  });
  cleanups.push(() => guardian.close());

  await guardian.listen();
  await guardian.recordContainment(CONTAINMENT);
  const timer = { setTimeout: () => ({}), clearTimeout: () => {} };
  const control = await connectControlClient(resolve('/guardian.sock'), timer, 1000);
  const pairing = await connectControlClient(resolve('/guardian.sock'), timer, 1000);
  cleanups.push(async () => {
    control.close();
    pairing.close();
  });
  await strictControlExchangeResult(pairing, 'guardian.pair.v1', { pairingSecret: PAIR_SECRET }, 1000);
  const opening = (await strictControlExchangeResult(
    control,
    'guardian.open.v1',
    {
      bootstrapNonce: NONCE,
      coordinator: coordinatorIdentity,
      proxy: proxyIdentity,
    },
    1000,
  )) as { controlEpoch: number; heartbeatChallenge: string };
  await strictControlExchangeResult(
    control,
    'guardian.heartbeat.v1',
    { controlEpoch: opening.controlEpoch, heartbeatChallenge: opening.heartbeatChallenge },
    1000,
  );
  const call = (name: string, params: unknown) =>
    strictControlExchangeResult(name === 'guardian.register-provider-root.v1' ? pairing : control, name, params, 1000);
  reaperExchange.mockClear();
  const operation = () => ({
    jobId: randomUUID(),
    operationId: randomUUID(),
    proxyInstanceId: shared.proxyInstanceId,
    buildSetId: shared.buildSetId,
  });

  const guardianIdentity = {
    guardianInstanceId: shared.guardianInstanceId,
    pid: 5_102,
    incarnation: testIncarnation(902),
    generation: shared.generation,
    flavor: shared.flavor,
    buildSetId: shared.buildSetId,
    hostFingerprint: FINGERPRINT,
    canonicalControlEndpoint: resolve('/guardian.sock'),
  };

  return {
    guardian,
    call,
    reaperExchange,
    mintReceipt,
    coordinatorIdentity,
    guardianIdentity,
    reaperIdentity,
    proxyIdentity,
    abandonUnattributable,
    operation,
    holderAuthority,
    control,
    controlIsLive,
  };
}

async function armGuardian(harness: GuardianHarness): Promise<void> {
  await harness.guardian.recordContainment(CONTAINMENT);
  harness.reaperExchange.mockClear();
}

async function installRedemptionGrant(harness: GuardianHarness): Promise<HandoffCapsuleV3> {
  const { coordinatorIdentity, guardianIdentity, reaperIdentity, proxyIdentity } = harness;
  const capsule: HandoffCapsuleV3 = {
    version: 3,
    grantId: randomUUID(),
    secret: 'd'.repeat(64),
    generation: coordinatorIdentity.generation,
    flavor: coordinatorIdentity.flavor,
    buildSetId: coordinatorIdentity.buildSetId,
    hostFingerprint: FINGERPRINT,
    guardianInstanceId: guardianIdentity.guardianInstanceId,
    guardianPid: guardianIdentity.pid,
    guardianIncarnation: guardianIdentity.incarnation,
    guardianControlEndpoint: guardianIdentity.canonicalControlEndpoint,
    reaperInstanceId: reaperIdentity.reaperInstanceId,
    reaperPid: reaperIdentity.pid,
    reaperIncarnation: reaperIdentity.incarnation,
    reaperControlEndpoint: reaperIdentity.canonicalControlEndpoint,
    proxyInstanceId: proxyIdentity.proxyInstanceId,
    proxyPid: proxyIdentity.pid,
    proxyIncarnation: proxyIdentity.incarnation,
    proxyProcessGroupId: proxyIdentity.processGroupId,
    proxyEndpoint: proxyIdentity.canonicalEndpoint,
    containmentKind: CONTAINMENT.containmentKind,
    orphanTimeoutMs: 30_000,
    teardownReserveMs: 14_000,
  };
  await harness.call('guardian.handoff-install.v1', {
    grantId: capsule.grantId,
    secretSha256: handoffSecretDigest(capsule.secret),
    operations: [],
    orphanTimeoutMs: capsule.orphanTimeoutMs,
    teardownReserveMs: capsule.teardownReserveMs,
    successor: coordinatorIdentity,
  });
  harness.control.close();
  harness.controlIsLive.mockReturnValue(false);
  return capsule;
}

async function dispatchFailedRedemption(harness: GuardianHarness, capsule: HandoffCapsuleV3) {
  const fatal = vi.fn();
  const retry = vi.fn();
  const evidence = vi.fn();
  const dispatcher = createTestProviderProxyRecoveryDispatcher(
    {
      'capsule-redemption': async ({ signal }) => {
        const opened: ControlClient[] = [];
        try {
          await establishRoleControl(
            opened,
            { setTimeout: () => ({}), clearTimeout: () => {} },
            {
              connectTimeoutMs: 1_000,
              retryIntervalMs: 20,
              overallDeadlineMs: 1_000,
              monotonicNow: () => 0n,
              sleep: async () => {},
            },
            {
              role: 'guardian',
              endpoint: capsule.guardianControlEndpoint,
              openMethod: 'guardian.handoff-redeem.v1',
              openParams: { grantId: capsule.grantId, secret: capsule.secret, successor: harness.coordinatorIdentity },
              openParamsSchema: guardianHandoffRedeemParamsSchema,
              openResultSchema: guardianHandoffRedeemResultSchema,
              identity: (result) => result.guardian,
              expectedIdentity: {},
              heartbeatMethod: 'guardian.heartbeat.v1',
            },
            signal,
          );
          throw new Error('Expected redemption to fail before control establishment.');
        } finally {
          for (const client of opened) client.close();
        }
      },
      'containment-proof': async () => {
        throw new ProviderOperationMutationSetClosedError();
      },
    },
    fatal,
  );
  const setIdentity = providerProxySetIdentityFromCapsule(capsule);
  const signal = new AbortController().signal;
  await new Promise<void>((resolve) => {
    const turn = dispatcher.begin(
      'exact-capsule-recovery',
      { setIdentity, capsule },
      {
        evidence,
        retry: (value) => {
          retry(value);
          resolve();
        },
        fatal: () => resolve(),
      },
    );
    turn.start({
      sourceId: 'redemption',
      producerId: 'capsule-redemption',
      input: { capsule, capsulePath: '/capsule.json', signal },
    });
    turn.start({ sourceId: 'absence', producerId: 'containment-proof', input: { identity: setIdentity, signal } });
  });
  return { fatal, retry, evidence };
}

describe('guardian outbound schemas', () => {
  it.runIf(process.platform === 'win32')('refuses to serve if the pipe ACL cannot be verified', async () => {
    vi.mocked(secureWindowsProviderPipe).mockImplementationOnce(() => {
      throw new Error('pipe access check failed');
    });
    await expect(createGuardianHarness()).rejects.toThrow('pipe access check failed');
  });

  it('retries paired-reaper transport failure during redemption without a lifecycle fatal', async () => {
    const harness = await createGuardianHarness();
    const capsule = await installRedemptionGrant(harness);
    harness.reaperExchange.mockResolvedValueOnce(
      controlExchangeForTest({
        kind: 'not-sent',
        cause: 'connection-already-closed',
        error: new Error('connect ENOENT /reaper.sock'),
      }),
    );

    const { fatal, retry, evidence } = await dispatchFailedRedemption(harness, capsule);

    expect(retry).toHaveBeenCalledWith({
      producerId: 'capsule-redemption',
      incident: { kind: 'paired-reaper-unavailable', role: 'guardian', method: 'guardian.handoff-redeem.v1' },
    });
    expect(fatal).not.toHaveBeenCalled();
    expect(evidence).not.toHaveBeenCalled();
  });

  it('keeps an invalid redemption grant fatal even when the paired reaper is unavailable', async () => {
    const harness = await createGuardianHarness();
    const capsule = await installRedemptionGrant(harness);
    capsule.secret = 'e'.repeat(64);
    harness.reaperExchange.mockClear();
    harness.reaperExchange.mockResolvedValueOnce(
      controlExchangeForTest({
        kind: 'not-sent',
        cause: 'connection-already-closed',
        error: new Error('connect ENOENT /reaper.sock'),
      }),
    );

    const { fatal, retry } = await dispatchFailedRedemption(harness, capsule);

    expect(fatal).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          "Provider proxy recovery 'exact-capsule-recovery' received refused evidence from 'capsule-redemption'.",
        cause: expect.objectContaining({ remoteFailure: expect.objectContaining({ protocolCode: 'grant_invalid' }) }),
      }),
    );
    expect(retry).not.toHaveBeenCalled();
    expect(harness.reaperExchange).not.toHaveBeenCalled();
  });

  it('does not latch activation after active control changes during reaper confirmation', async () => {
    const harness = await createGuardianHarness();
    await armGuardian(harness);
    const operation = harness.operation();
    const reservation = randomUUID();
    const staged = (await harness.call('guardian.register-provider-root.v1', {
      proxy: harness.proxyIdentity,
      operation,
      reservation,
      providerPid: ROOT.pid,
      providerIncarnation: ROOT.incarnation,
    })) as { jointContainmentReceipt: string };
    const activation = {
      operation,
      reservation,
      providerRoot: ROOT,
      jointContainmentReceipt: staged.jointContainmentReceipt,
    };
    harness.mintReceipt.mockClear();
    harness.reaperExchange.mockImplementationOnce(async () => {
      harness.holderAuthority.install({
        controlEpoch: 2,
        holder: { instanceId: randomUUID(), pid: 4001, incarnation: testIncarnation(4001) },
      });
      return controlExchangeForTest({
        kind: 'response',
        response: { kind: 'result', value: { state: 'root-recorded' } },
      });
    });

    await expect(harness.call('guardian.operation-activate.v1', activation)).rejects.toMatchObject({
      remoteFailure: { protocolCode: 'unauthorized_control' },
    });
    expect(harness.mintReceipt).not.toHaveBeenCalled();
  });
});
