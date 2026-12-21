import { describe, expect, it, vi } from 'vitest';

import { LocalAppServerTurn } from '#src/jobs/shell/local-app-server-turn.js';
import type { BoundProviderHostPreparationInput } from '#src/providers/bound-provider-contract.js';
import type {
  HostRef,
  ProviderSendOutcome,
  ProviderSteeringPort,
  ProviderTurnTerminalEvidence,
} from '#src/providers/contract.js';
import { createDeferred } from '#tools/testing/deferred.js';
import { SimulationRuntime } from '#tools/simulation/runtime.js';

const message = { text: 'measure under load', clientMessageId: '33333333-3333-4333-8333-333333333333' };
const continuity = { threadId: 'thread-1', turnId: 'turn-1' };
const hostRef = { provider: 'codex', instanceId: 'host-1' } as unknown as HostRef;
const hostPreparation = { jobId: 'job-1' } as unknown as BoundProviderHostPreparationInput & { jobId: string };
const terminal: ProviderTurnTerminalEvidence = {
  kind: 'provider-turn-terminal',
  providerTurnId: 'turn-1',
  status: 'completed',
};

function fixture() {
  const abort = new AbortController();
  const handoff = { started: false };
  const send = vi.fn(async (): Promise<ProviderSendOutcome> => ({ state: 'delivered' }));
  const recordSend = vi.fn<(message: string) => void>();
  const steering = {
    admit: vi.fn<ProviderSteeringPort['admit']>(() => ({ state: 'admitted' })),
    reportOutcome: vi.fn<ProviderSteeringPort['reportOutcome']>(),
  };
  const turn = new LocalAppServerTurn({
    provider: { appServer: { send } } as unknown as ConstructorParameters<typeof LocalAppServerTurn>[0]['provider'],
    hostPreparation,
    signal: abort.signal,
    time: new SimulationRuntime().time,
    recordSend,
    isHandedOff: () => handoff.started,
  });
  const checkpoint = (write: () => Promise<{ ok: boolean }> = async () => ({ ok: true })) =>
    turn
      .trackContinuity({ checkpointJobContinuityAtomic: write, recordArtifactHandleAtomic: vi.fn() } as never)
      .checkpointJobContinuityAtomic('job-1', { execution: 1, snapshot: { providerContinuity: continuity } } as never);
  const start = async () => {
    turn.observeHostRef(hostRef);
    turn.callbacks.onProviderSteering?.(steering);
    turn.callbacks.onProviderTurnStart?.();
    await checkpoint();
  };
  return { turn, abort, handoff, send, recordSend, steering, checkpoint, start };
}

describe('LocalAppServerTurn', () => {
  it('delivers to the running host and records the message before the write', async () => {
    const f = fixture();
    await f.start();

    await expect(f.turn.send(message)).resolves.toEqual({ state: 'delivered', providerTurnId: 'turn-1' });

    expect(f.send).toHaveBeenCalledExactlyOnceWith(
      hostRef,
      continuity,
      message,
      hostPreparation,
      expect.any(AbortSignal),
    );
    expect(f.recordSend.mock.calls[0]?.[0]).toContain(message.clientMessageId);
    expect(f.recordSend.mock.invocationCallOrder[0]).toBeLessThan(f.send.mock.invocationCallOrder[0]);
  });

  it('writes a message once when it is repeated while its first write is in flight', async () => {
    const f = fixture();
    await f.start();

    const [first, second] = await Promise.all([f.turn.send(message), f.turn.send(message)]);

    expect(second).toEqual(first);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.recordSend).toHaveBeenCalledOnce();
  });

  it('answers a repeated message identity with its original outcome after the turn is gone', async () => {
    const f = fixture();
    await f.start();
    f.send.mockResolvedValueOnce({ state: 'unknown', reason: 'The reply was lost.' });
    const original = await f.turn.send(message);
    f.turn.callbacks.onProviderTurnTerminal(terminal);
    f.handoff.started = true;
    f.abort.abort();

    await expect(f.turn.send(message)).resolves.toEqual(original);

    expect(original).toEqual({ state: 'unknown', reason: 'The reply was lost.' });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.recordSend).toHaveBeenCalledOnce();
  });

  it('accepts a message again after refusing it before the turn was durable', async () => {
    const f = fixture();
    f.turn.observeHostRef(hostRef);
    f.turn.callbacks.onProviderSteering?.(f.steering);
    f.turn.callbacks.onProviderTurnStart?.();
    const write = createDeferred<{ ok: boolean }>();
    const checkpoint = f.checkpoint(() => write.promise);

    await expect(f.turn.send(message)).resolves.toMatchObject({ state: 'refused', code: 'turn_not_started' });
    write.resolve({ ok: true });
    await checkpoint;

    await expect(f.turn.send(message)).resolves.toMatchObject({ state: 'delivered' });
  });

  it('does not steer with continuity whose checkpoint was refused', async () => {
    const f = fixture();
    f.turn.observeHostRef(hostRef);
    f.turn.callbacks.onProviderSteering?.(f.steering);
    f.turn.callbacks.onProviderTurnStart?.();
    await f.checkpoint(async () => ({ ok: false }));

    await expect(f.turn.send(message)).resolves.toMatchObject({ state: 'refused', code: 'turn_not_started' });
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the provider ended the turn',
      'turn_ended',
      (f: ReturnType<typeof fixture>) => f.turn.callbacks.onProviderTurnTerminal(terminal),
    ],
    ['the execution stopped consuming', 'turn_ended', (f: ReturnType<typeof fixture>) => f.turn.close()],
    ['the job is being stopped', 'job_not_running', (f: ReturnType<typeof fixture>) => f.abort.abort()],
  ] as const)('refuses without writing once %s', async (_when, code, end) => {
    const f = fixture();
    await f.start();
    end(f);

    await expect(f.turn.send(message)).resolves.toMatchObject({ state: 'refused', code });
    expect(f.recordSend).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('releases the steering admission and writes nothing when the message cannot be recorded', async () => {
    const f = fixture();
    await f.start();
    f.recordSend.mockImplementation(() => {
      throw new Error('disk full');
    });

    const refusal = await f.turn.send(message);

    expect(refusal).toMatchObject({ state: 'refused', code: 'control_unavailable' });
    expect(f.steering.reportOutcome).toHaveBeenCalledExactlyOnceWith(message.clientMessageId, refusal);
    expect(f.send).not.toHaveBeenCalled();
  });
});
