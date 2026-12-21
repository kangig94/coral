import { errorMessage } from '../infra/error-format.js';
import type { TimePort } from '../infra/port-types.js';
import { raceWithSignal } from '../infra/promise-signal.js';
import type { ProviderContinuityBlob } from '../jobs/conversation/continuity.js';
import type { BoundProviderAppServerCapability, BoundProviderHostPreparationInput } from './bound-provider-contract.js';
import {
  providerSendOutcomeSchema,
  type HostRef,
  type ProviderSendInput,
  type ProviderSendOutcome,
  type ProviderSteeringPort,
} from './contract.js';

export const PROVIDER_TURN_SEND_TIMEOUT_MS = 10_000;

export type ProviderSendRefusal = Extract<ProviderSendOutcome, { state: 'refused' }>;

export type ProviderTurnSendResult =
  | Readonly<{ state: 'delivered'; providerTurnId: string }>
  | Exclude<ProviderSendOutcome, { state: 'delivered' }>;

export type ProviderTurnSendAdmission =
  | ProviderSendRefusal
  | Readonly<{
      state: 'admitted';
      refuse(outcome: ProviderSendRefusal): void;
      write(): Promise<ProviderTurnSendResult>;
    }>;

/** One running provider turn, as its owner sees it when a message arrives. */
export type ProviderTurnSendTarget = Readonly<{
  appServer: Pick<BoundProviderAppServerCapability, 'send'> | undefined;
  steering: ProviderSteeringPort | null;
  hostRef: HostRef | null;
  hostPreparation: (BoundProviderHostPreparationInput & Readonly<{ jobId: string }>) | null;
  /** Must be continuity whose checkpoint has committed. */
  continuity: ProviderContinuityBlob | null;
  /** Must be false while a message could name a turn that is not yet durable. */
  steerable: boolean;
  turnClaimed: boolean;
  /** Must read current state: a turn can end between admission and the write. */
  isOpen(): boolean;
}>;

export const TURN_ENDED = { state: 'refused', code: 'turn_ended', reason: 'The current turn has ended.' } as const;

export function activeContinuityTurnId(continuity: ProviderContinuityBlob | null | undefined): string | null {
  const turnId = continuity?.turnId ?? continuity?.brokerTurnId;
  return typeof turnId === 'string' && turnId.length > 0 ? turnId : null;
}

/** The progress line recorded before a write. A later refusal can leave it behind, so it claims no delivery. */
export function providerSendRecord(input: ProviderSendInput): string {
  const preview = input.text.slice(0, 240).replace(/\s+/gu, ' ') + (input.text.length > 240 ? '…' : '');
  return `Sending message ${input.clientMessageId} (jobs send): ${preview}. This line does not prove delivery.`;
}

/** An expired attempt leaves the turn running and its delivery unknown. */
async function writeWithinDeadline(
  write: (signal: AbortSignal) => Promise<ProviderSendOutcome>,
  time: Pick<TimePort, 'setTimeout' | 'clearTimeout'>,
): Promise<ProviderSendOutcome> {
  const deadline = new AbortController();
  const timer = time.setTimeout(() => {
    deadline.abort(new Error('Provider send attempt exceeded its deadline.'));
  }, PROVIDER_TURN_SEND_TIMEOUT_MS);
  timer.unref?.();
  try {
    return providerSendOutcomeSchema.parse(
      await raceWithSignal(write(deadline.signal), deadline.signal, () => {
        throw deadline.signal.reason;
      }),
    );
  } catch (error: unknown) {
    return { state: 'unknown', reason: errorMessage(error) };
  } finally {
    time.clearTimeout(timer);
  }
}

/** Synchronous, so the owner can record the message before anything else changes the turn. */
export function admitProviderTurnSend(
  target: ProviderTurnSendTarget,
  input: ProviderSendInput,
  time: Pick<TimePort, 'setTimeout' | 'clearTimeout'>,
): ProviderTurnSendAdmission {
  if (!target.isOpen()) return TURN_ENDED;
  if (!target.steerable) {
    return { state: 'refused', code: 'turn_not_started', reason: 'The current turn is not steerable yet.' };
  }
  const { appServer, steering, hostRef, hostPreparation, continuity } = target;
  if (appServer === undefined || steering === null) {
    return { state: 'refused', code: 'transport_unsupported', reason: 'The provider does not support send.' };
  }
  const providerTurnId = activeContinuityTurnId(continuity);
  if (continuity === null || providerTurnId === null) {
    return {
      state: 'refused',
      code: target.turnClaimed ? 'turn_ended' : 'turn_not_started',
      reason: 'The provider has no active turn.',
    };
  }
  if (hostRef === null || hostPreparation === null) {
    return { state: 'refused', code: 'control_unavailable', reason: 'The active provider host is unavailable.' };
  }
  const admission = steering.admit(continuity, input.clientMessageId);
  if (admission.state === 'refused') return admission;

  return {
    state: 'admitted',
    refuse: (outcome) => steering.reportOutcome(input.clientMessageId, outcome),
    write: async () => {
      if (!target.isOpen()) {
        steering.reportOutcome(input.clientMessageId, TURN_ENDED);
        return TURN_ENDED;
      }
      const outcome = await writeWithinDeadline(
        (signal) => appServer.send(hostRef, continuity, input, hostPreparation, signal),
        time,
      );
      try {
        steering.reportOutcome(input.clientMessageId, outcome);
        return outcome.state === 'delivered' ? { ...outcome, providerTurnId } : outcome;
      } catch (error: unknown) {
        return { state: 'unknown', reason: errorMessage(error) };
      }
    },
  };
}
