import { afterEach, expect, it, vi } from 'vitest';

import {
  ProviderOperationReconciler,
  PROVIDER_OPERATION_STARTUP_BOUND_MS,
} from '#src/coordinator/services/provider-operation-reconciler.js';
import { applyBundledStoreSchema } from '#src/store/db.js';
import { currentCoralStoreFormat } from '#src/store-format.js';
import { newRawDatabase } from '#tests/helpers/test-db.js';

afterEach(() => vi.useRealTimers());

it.each([
  { platform: 'linux', boundMs: PROVIDER_OPERATION_STARTUP_BOUND_MS },
  { platform: 'win32', boundMs: 5_000 },
])(
  'keeps recovery visible after the $platform startup deadline and retries a rejected initializer',
  async ({ platform, boundMs }) => {
    vi.useFakeTimers();
    const db = newRawDatabase(':memory:');
    applyBundledStoreSchema(db, currentCoralStoreFormat());
    let monotonic = 0n;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const errors: string[] = [];
    const initialize = vi
      .fn()
      .mockImplementationOnce(async () => {
        await pending;
        throw new Error('temporary lifecycle storage failure');
      })
      .mockRejectedValueOnce(new Error('second transient failure'))
      .mockResolvedValue(undefined);
    const reconciler = new ProviderOperationReconciler({
      platform,
      getProgressStore: () => ({ getDb: () => db }),
      initializeAtStartup: initialize,
      time: {
        now: () => 0,
        monotonicNow: () => monotonic,
        setTimeout,
        clearTimeout,
      },
      onError: (message: string) => errors.push(message),
    } as never);

    const startup = reconciler.reconcileAtStartup({ records: [] } as never, new AbortController().signal);
    await Promise.resolve();
    monotonic = BigInt(boundMs - 1);
    await vi.advanceTimersByTimeAsync(boundMs - 1);
    expect(reconciler.startupStatus()).toMatchObject({ phase: 'recovering', boundMs });
    monotonic++;
    await vi.advanceTimersByTimeAsync(1);
    await expect(startup).resolves.toMatchObject({
      incidents: [{ kind: 'startup-initialization-detached' }],
    });

    release();
    await vi.waitFor(() =>
      expect(errors).toContain('Detached startup initialization failed: temporary lifecycle storage failure'),
    );

    expect(reconciler.startupStatus()).toMatchObject({
      phase: 'detached',
      initialization: expect.objectContaining({
        successor: 'provider-proxy-lifecycle-initialization',
      }),
    });

    await vi.advanceTimersByTimeAsync(25);
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(reconciler.startupStatus()?.initialization?.successor).toBe('provider-proxy-lifecycle-initialization');
    await vi.advanceTimersByTimeAsync(50);
    expect(initialize).toHaveBeenCalledTimes(3);
    expect(reconciler.startupStatus()).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(initialize).toHaveBeenCalledTimes(3);
    reconciler.stop();
    db.close();
    vi.useRealTimers();
  },
);
