import { describe, expect, it, vi } from 'vitest';

import { createDeferred } from '#tools/testing/deferred.js';
import type { RecordedContainmentIdentity } from '#src/infra/process-containment.js';
import { backendLog } from '#src/infra/backend-log.js';
import {
  StubbedContainmentProviderHostManager,
  noCarrierBlocksRetirement,
  createFakeProviderServerHandle,
  createSharedSpec,
  createSpawnProviderServerMock,
  runtime,
} from './helpers.js';

const retirementCauses = ['idle timeout', 'unexpected exit'] as const;

async function createCloseRace(cause?: (typeof retirementCauses)[number]) {
  vi.useFakeTimers();
  const finishReap = createDeferred<void>();
  const retiring = createFakeProviderServerHandle({ generation: 701 });
  const replacement = createFakeProviderServerHandle({ generation: 702 });
  const spawnProviderServer = createSpawnProviderServerMock(retiring.handle, replacement.handle);
  const reapContainment = vi.fn(async (containment: RecordedContainmentIdentity) => {
    if (containment.pid === retiring.handle.pid) await finishReap.promise;
  });
  const manager = new StubbedContainmentProviderHostManager({
    runtime,
    idleTimeoutMs: 10,
    carrierBlocksRetirement: noCarrierBlocksRetirement,
    spawnProviderServer,
    reapContainment,
  });
  const spec = createSharedSpec({ provider: 'codex', idleRetirement: 'unleased' });
  const first = await manager.openSession(spec, { jobId: 'old-job' });
  if (cause === 'unexpected exit') {
    retiring.resolveClosed();
    await vi.advanceTimersByTimeAsync(0);
  }
  first.close();
  if (cause === 'idle timeout') vi.advanceTimersByTime(10);
  return { manager, spec, first, finishReap, retiring, replacement, spawnProviderServer, reapContainment };
}

describe('provider host acquisition during retirement', () => {
  it.each(retirementCauses)(
    'waits for reaping after %s and shares one fresh host between arriving jobs',
    async (cause) => {
      const { manager, spec, first, finishReap, retiring, replacement, spawnProviderServer, reapContainment } =
        await createCloseRace(cause);
      expect(reapContainment).toHaveBeenCalledOnce();
      const outcomes: unknown[] = [];
      const arriving = ['job-a', 'job-b'].map((jobId) =>
        manager.openSession(spec, { jobId }).then(
          (session) => {
            outcomes.push(session);
            return session;
          },
          (error: unknown) => {
            outcomes.push(error);
            throw error;
          },
        ),
      );
      const acquired = Promise.all(arriving);
      void acquired.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(outcomes).toEqual([]);
      expect(spawnProviderServer).toHaveBeenCalledOnce();
      expect(await manager.attachSession(first.hostRef, { spec, jobId: 'old-job' })).toBeNull();

      finishReap.resolve();
      const [a, b] = await acquired;
      expect(retiring.finishCloseAfterReapMock).toHaveBeenCalledOnce();
      expect(retiring.handle.isClosed()).toBe(true);
      expect(spawnProviderServer).toHaveBeenCalledTimes(2);
      expect(a.hostRef.instanceId).not.toBe(first.hostRef.instanceId);
      expect(b.hostRef).toEqual(a.hostRef);
      await expect(a.session.rpc('job/start', {})).resolves.toEqual({});
      expect(replacement.requestMock).toHaveBeenCalledWith('job/start', {});
      a.close();
      b.close();
      await manager.shutdown();
    },
  );

  it('cancels the idle timer when acquisition pins the host before close commits', async () => {
    const { manager, spec, first, finishReap, retiring, spawnProviderServer, reapContainment } =
      await createCloseRace();
    vi.advanceTimersByTime(9);
    const arriving = await manager.openSession(spec, { jobId: 'new-job' });
    await vi.advanceTimersByTimeAsync(1);
    expect(arriving.hostRef).toEqual(first.hostRef);
    expect(reapContainment).not.toHaveBeenCalled();
    expect(retiring.markExpectedCloseMock).not.toHaveBeenCalled();
    expect(spawnProviderServer).toHaveBeenCalledOnce();
    finishReap.resolve();
    arriving.close();
    await manager.shutdown();
  });

  it.each(retirementCauses)('bounds acquisition waiting after %s without interrupting reaping', async (cause) => {
    const { manager, spec, finishReap, retiring, spawnProviderServer, reapContainment } = await createCloseRace(cause);
    const acquired = manager.openSession(spec).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(acquired).resolves.toMatchObject({ message: expect.stringContaining('provider_host_draining:') });
    expect(spawnProviderServer).toHaveBeenCalledOnce();
    expect(reapContainment).toHaveBeenCalledOnce();
    expect(retiring.finishCloseAfterReapMock).not.toHaveBeenCalled();

    finishReap.resolve();
    await manager.shutdown();
    expect(retiring.finishCloseAfterReapMock).toHaveBeenCalledOnce();
  });

  it.each(retirementCauses)('aborts an arriving job without cancelling cleanup after %s', async (cause) => {
    const { manager, spec, finishReap, retiring, spawnProviderServer } = await createCloseRace(cause);
    const controller = new AbortController();
    const acquired = manager.openSession(spec, { signal: controller.signal }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(acquired).resolves.toBeInstanceOf(Error);
    expect(spawnProviderServer).toHaveBeenCalledOnce();
    expect(retiring.finishCloseAfterReapMock).not.toHaveBeenCalled();

    finishReap.resolve();
    await manager.shutdown();
    expect(retiring.finishCloseAfterReapMock).toHaveBeenCalledOnce();
  });

  it.each(retirementCauses)('refuses fresh placement when shutdown starts during cleanup after %s', async (cause) => {
    const { manager, spec, finishReap, retiring, spawnProviderServer } = await createCloseRace(cause);
    const acquired = manager.openSession(spec).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const shutdown = manager.shutdown();
    await expect(acquired).resolves.toMatchObject({ message: expect.stringContaining('provider_host_draining:') });
    expect(spawnProviderServer).toHaveBeenCalledOnce();

    finishReap.resolve();
    await shutdown;
    expect(retiring.finishCloseAfterReapMock).toHaveBeenCalledOnce();
  });

  it.each(retirementCauses)('keeps admission closed when reclamation fails after %s', async (cause) => {
    const { manager, spec, finishReap, spawnProviderServer, reapContainment } = await createCloseRace(cause);
    vi.spyOn(backendLog, 'error').mockImplementation(() => undefined);
    const acquired = manager.openSession(spec).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    finishReap.reject(new Error('fixture reap failure'));
    await expect(acquired).resolves.toMatchObject({ message: expect.stringContaining('provider_host_draining:') });
    await expect(manager.openSession(spec)).rejects.toThrow('provider_host_draining:');
    expect(spawnProviderServer).toHaveBeenCalledOnce();
    expect(reapContainment).toHaveBeenCalledOnce();
    expect(manager.listProviderHosts()).toMatchObject([{ status: 'reclamation-failed' }]);
  });
});
