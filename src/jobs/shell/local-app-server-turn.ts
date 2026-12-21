import { errorMessage } from '../../infra/error-format.js';
import type { TimePort } from '../../infra/port-types.js';
import type {
  BoundProvider,
  BoundProviderAppServerExecutionRuntime,
  BoundProviderHostPreparationInput,
} from '../../providers/bound-provider-contract.js';
import type { HostRef, ProviderSendInput, ProviderSteeringPort } from '../../providers/contract.js';
import {
  activeContinuityTurnId,
  admitProviderTurnSend,
  providerSendRecord,
  type ProviderSendRefusal,
  type ProviderTurnSendResult,
} from '../../providers/turn-send.js';
import type { ProviderContinuityBlob } from '../conversation/continuity.js';
import type { ConversationContinuityPort } from '../conversation/contracts.js';

type LocalAppServerTurnDeps = Readonly<{
  provider: Pick<BoundProvider, 'appServer'>;
  /** Must compile to the host the execution runs on, or the send cannot attach to it. */
  hostPreparation: BoundProviderHostPreparationInput & Readonly<{ jobId: string }>;
  signal: AbortSignal;
  time: Pick<TimePort, 'setTimeout' | 'clearTimeout'>;
  recordSend(message: string): void;
  isHandedOff(): boolean;
}>;

type ExecutionConversationApi = Pick<
  ConversationContinuityPort,
  'checkpointJobContinuityAtomic' | 'recordArtifactHandleAtomic'
>;

/** The turn of an app-server execution this coordinator runs itself, and the messages sent into it. */
export class LocalAppServerTurn {
  private readonly deps: LocalAppServerTurnDeps;
  private readonly sends = new Map<string, Promise<ProviderTurnSendResult>>();
  private steering: ProviderSteeringPort | null = null;
  private hostRef: HostRef | null = null;
  private continuity: ProviderContinuityBlob | null = null;
  private checkpointInFlight = false;
  private submitted = false;
  private turnClaimed = false;
  private turnEnded = false;
  private closed = false;

  constructor(deps: LocalAppServerTurnDeps) {
    this.deps = deps;
  }

  readonly callbacks: Pick<
    BoundProviderAppServerExecutionRuntime,
    'onProviderSteering' | 'onProviderTurnStart' | 'onProviderTurnTerminal'
  > = {
    onProviderSteering: (steering) => {
      this.steering = steering;
    },
    onProviderTurnStart: () => {
      this.submitted = true;
      this.turnEnded = false;
    },
    onProviderTurnTerminal: () => {
      this.turnEnded = true;
      this.continuity = null;
    },
  };

  observeHostRef(hostRef: HostRef): void {
    this.hostRef = hostRef;
  }

  /** A message may name only continuity that is already durable. */
  trackContinuity(api: ExecutionConversationApi): ExecutionConversationApi {
    return {
      ...api,
      checkpointJobContinuityAtomic: async (jobId, checkpoint) => {
        this.checkpointInFlight = true;
        try {
          const result = await api.checkpointJobContinuityAtomic(jobId, checkpoint);
          if (result.ok) {
            this.continuity = checkpoint.snapshot.providerContinuity;
            if (activeContinuityTurnId(this.continuity) !== null) this.turnClaimed = true;
          }
          return result;
        } finally {
          this.checkpointInFlight = false;
        }
      },
    };
  }

  close(): void {
    this.closed = true;
  }

  async send(input: ProviderSendInput): Promise<ProviderTurnSendResult> {
    const original = this.sends.get(input.clientMessageId);
    if (original !== undefined) return original;
    if (this.deps.isHandedOff()) {
      return {
        state: 'refused',
        code: 'control_unavailable',
        reason: 'The execution is being handed to another coordinator.',
      };
    }
    if (this.deps.signal.aborted) {
      return { state: 'refused', code: 'job_not_running', reason: 'The job is being stopped.' };
    }

    const admission = admitProviderTurnSend(
      {
        appServer: this.deps.provider.appServer,
        steering: this.steering,
        hostRef: this.hostRef,
        hostPreparation: this.deps.hostPreparation,
        continuity: this.continuity,
        steerable: this.submitted && !this.checkpointInFlight,
        turnClaimed: this.turnClaimed,
        isOpen: () => !this.closed && !this.turnEnded && !this.deps.signal.aborted,
      },
      input,
      this.deps.time,
    );
    if (admission.state === 'refused') return admission;
    try {
      this.deps.recordSend(providerSendRecord(input));
    } catch (error: unknown) {
      const refusal: ProviderSendRefusal = {
        state: 'refused',
        code: 'control_unavailable',
        reason: `The send record was not written: ${errorMessage(error)}`,
      };
      admission.refuse(refusal);
      return refusal;
    }
    const result = admission.write();
    this.sends.set(input.clientMessageId, result);
    return result;
  }
}
