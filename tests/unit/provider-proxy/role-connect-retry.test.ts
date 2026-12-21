import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ControlClientModule from '#src/provider-proxy/control-client.js';

const connectControlClient = vi.hoisted(() => vi.fn());

vi.mock('#src/provider-proxy/control-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof ControlClientModule>()),
  connectControlClient,
}));

import { freshSetConnectRetry } from '#src/coordinator/live/provider-proxy/role-control.js';
import { connectRoleControlWithRetry, type RoleConnectRetryOptions } from '#src/provider-proxy/role-spawn.js';

const notListening = new Error('control socket not ready');

/** A role that starts listening once the elapsed time reaches `readyAtMs`. */
function startingRole(readyAtMs: number) {
  let elapsedMs = 0;
  const client = {} as ControlClientModule.ControlClient;
  connectControlClient.mockImplementation(async () => {
    if (elapsedMs < readyAtMs) throw notListening;
    return client;
  });
  const retry: RoleConnectRetryOptions = {
    connectTimeoutMs: 50,
    retryIntervalMs: 1_000,
    overallDeadlineMs: 10_000,
    monotonicNow: () => BigInt(elapsedMs),
    sleep: async (ms) => {
      elapsedMs += ms;
    },
  };
  return { client, retry, elapsedMs: () => elapsedMs };
}

describe('role control connection retry timing', () => {
  beforeEach(() => {
    connectControlClient.mockReset();
  });

  it('exhausts its deadline on real elapsed time rather than on attempt count', async () => {
    const failure = new Error('control socket not ready');
    connectControlClient.mockRejectedValue(failure);
    const readings = [0n, 60_000n];
    const sleep = vi.fn(async () => {});

    await expect(
      connectRoleControlWithRetry('/tmp/role.sock', {} as ControlClientModule.ControlClientTimer, {
        connectTimeoutMs: 50,
        retryIntervalMs: 100,
        overallDeadlineMs: 200,
        monotonicNow: () => readings.shift() ?? 60_000n,
        sleep,
      }),
    ).rejects.toBe(failure);

    expect(connectControlClient).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('waits for a fresh set whose three roles each start just inside one role budget', async () => {
    const role = startingRole(28_000);
    const guardian = { exitCode: null, signalCode: null };

    await expect(
      connectRoleControlWithRetry(
        '/tmp/proxy.sock',
        {} as ControlClientModule.ControlClientTimer,
        freshSetConnectRetry(role.retry, guardian, new AbortController().signal),
      ),
    ).resolves.toBe(role.client);
  });

  it.each([
    { exitCode: 1, signalCode: null, says: 'guardian exited (1)' },
    { exitCode: null, signalCode: 'SIGKILL' as const, says: 'guardian exited (SIGKILL)' },
  ])('stops waiting for a fresh set once its $says', async ({ says, ...guardian }) => {
    const role = startingRole(Number.POSITIVE_INFINITY);

    await expect(
      connectRoleControlWithRetry(
        '/tmp/proxy.sock',
        {} as ControlClientModule.ControlClientTimer,
        freshSetConnectRetry(role.retry, guardian, new AbortController().signal),
      ),
    ).rejects.toThrow(says);
    expect(role.elapsedMs()).toBe(0);
  });

  it('still opens a cancelled set within one role budget, and waits no longer than that', async () => {
    const connect = (readyAtMs: number) => {
      const role = startingRole(readyAtMs);
      const retry = freshSetConnectRetry(role.retry, { exitCode: null, signalCode: null }, AbortSignal.abort());
      const timer = {} as ControlClientModule.ControlClientTimer;
      return { role, connected: connectRoleControlWithRetry('/tmp/proxy.sock', timer, retry) };
    };

    const ordinary = connect(4_000);
    await expect(ordinary.connected).resolves.toBe(ordinary.role.client);

    const slow = connect(28_000);
    await expect(slow.connected).rejects.toThrow('cancelled');
    expect(slow.role.elapsedMs()).toBe(slow.role.retry.overallDeadlineMs);
  });
});
