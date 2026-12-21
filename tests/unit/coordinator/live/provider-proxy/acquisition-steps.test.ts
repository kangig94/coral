import { describe, expect, it, vi } from 'vitest';

import type * as ControlClientModule from '#src/provider-proxy/control-client.js';

const connectControlClient = vi.hoisted(() => vi.fn());
vi.mock('#src/provider-proxy/control-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ControlClientModule>()),
  connectControlClient,
}));

import { establishProviderProxyRoleSessions } from '#src/coordinator/live/provider-proxy/acquisition-steps.js';
import { ESTABLISH_CONTROL_READY_DEADLINE_MS } from '#src/coordinator/live/provider-proxy/role-control.js';
import { testIncarnation } from '#tests/helpers/process-incarnation.js';
import { exchangeAcquisitionStage } from '#src/coordinator/live/provider-proxy/set-publication.js';
import { proxyAcquisitionPublishResultSchema } from '#src/provider-proxy/protocol.js';
import { ControlClientError, controlExchangeForTest, type ControlClient } from '#src/provider-proxy/control-client.js';
import { createDeferred } from '#tools/testing/deferred.js';
import { flushMicrotasks, VirtualTime } from '#tools/simulation/core/virtual-time.js';

describe('establishProviderProxyRoleSessions', () => {
  it('opens a proxy that starts listening only after three slow role starts', async () => {
    let elapsedMs = 0;
    const openFailure = new Error('the open exchange was reached');
    const exchange = vi.fn(async () =>
      controlExchangeForTest({ kind: 'not-sent', cause: 'encode-failed', error: openFailure }),
    );
    connectControlClient.mockImplementation(async () => {
      if (elapsedMs < 3 * ESTABLISH_CONTROL_READY_DEADLINE_MS - 2_000) throw new Error('control socket not ready');
      return { exchange, faulted: new Promise<never>(() => {}), onFault: () => () => {}, close: () => {} };
    });
    type Args = Parameters<typeof establishProviderProxyRoleSessions>;
    const options = {
      coordinatorIdentity: {
        instanceId: '00000000-0000-4000-8000-000000000001',
        pid: 4_000,
        incarnation: testIncarnation('coordinator'),
        generation: 'gen2',
        flavor: 'prod',
        buildSetId: '00000000-0000-4000-8000-000000000002',
      },
      hostFingerprint: 'a'.repeat(64),
    } as unknown as Args[0];
    const minted = { proxyEndpoint: '/tmp/proxy.sock', proxyBootstrapNonce: 'nonce' } as unknown as Args[1];
    const guardian = { child: { exitCode: null, signalCode: null } } as unknown as Args[2];

    await expect(
      establishProviderProxyRoleSessions(
        options,
        minted,
        guardian,
        {} as Args[3],
        [],
        {} as Args[5],
        {
          connectTimeoutMs: 1,
          retryIntervalMs: 1_000,
          overallDeadlineMs: ESTABLISH_CONTROL_READY_DEADLINE_MS,
          monotonicNow: () => BigInt(elapsedMs),
          sleep: async (ms) => {
            elapsedMs += ms;
          },
        },
        new AbortController().signal,
        {} as Args[8],
      ),
    ).rejects.toMatchObject({ cause: openFailure });
    expect(exchange).toHaveBeenCalledOnce();
  });
});

describe('exchangeAcquisitionStage', () => {
  it('keeps an endpoint budget refusal unknown when the dispatched handler later mutates', async () => {
    const time = new VirtualTime();
    const handlerGate = createDeferred<void>();
    let handlerStarted = false;
    let mutated = false;
    const client: ControlClient = {
      exchange: async () => {
        handlerStarted = true;
        const response = handlerGate.promise.then(() => {
          mutated = true;
          return controlExchangeForTest({
            kind: 'response',
            response: { kind: 'result', value: { state: 'acquisition-published' } },
          });
        });
        const timeout = time.sleep(100).then(() =>
          controlExchangeForTest({
            kind: 'no-response',
            cause: 'timeout',
            error: new ControlClientError('control_call_failed', 'endpoint budget expired', 'timeout'),
          }),
        );
        return Promise.race([response, timeout]);
      },
      faulted: new Promise<never>(() => undefined),
      onFault: () => () => undefined,
      close: () => undefined,
    };

    const pending = exchangeAcquisitionStage(
      client,
      'proxy.acquisition-publish.v1',
      {},
      proxyAcquisitionPublishResultSchema,
    );
    await flushMicrotasks();
    expect(handlerStarted).toBe(true);
    time.tick(100);

    await expect(pending).resolves.toMatchObject({ kind: 'unknown' });
    handlerGate.resolve();
    await flushMicrotasks();
    expect(mutated).toBe(true);
  });
});
