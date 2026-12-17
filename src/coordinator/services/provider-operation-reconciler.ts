import { isTerminalPhase } from '../../jobs/phase.js';
import { createBackgroundPhaseObserver, type RecoveryPhaseObservation } from '../../recovery/phase-observation.js';
import { observeDatabaseReads } from '../../recovery/read-observation.js';
import { ControlClientError } from '../../provider-proxy/control-client.js';
import type { ProcessIncarnation } from '../../infra/node-process.js';
import { AsyncLocalStorage } from 'node:async_hooks';

import type { TimePort, TimerHandle } from '../../infra/port-types.js';
import type { ProviderOperationStartupStatus } from '../../transport/server-ports.js';
import type { Runtime } from '../../runtime/ports.js';
import { assertNever, errorMessage } from '../../infra/error-format.js';
import type { AppServerProxyPlacementResult } from '../../jobs/contracts/app-server-proxy-route.js';
import type { ProviderOperationBindingPort } from '../../jobs/contracts/provider-operation-lifecycle.js';
import type { ProviderOperationStartupOwnership } from '../../jobs/startup.js';
import type { JobProgressStore } from '../../jobs/contracts/job-store.js';
import { buildJobEventRefs } from '../../jobs/refs.js';
import {
  providerHostUnserviceableLastError,
  type ProviderOperationTerminalizationPort,
  type ProviderOperationTerminalizationResult,
} from '../../jobs/provider-operation-terminalization.js';
import { isAbortStopCause, type ProviderStopCause } from '../../providers/contract.js';
import { operationPrepareAttemptKey } from '../../provider-proxy/ledger.js';
import {
  providerOperationPreparePermanentRefusalSchema,
  type ProviderOperationPreparePermanentRefusal,
  type ProxyOperationActivationOutcome,
} from '../../provider-proxy/protocol.js';
import {
  providerOperationCleanupIdentity,
  readProviderOperationJobLaunch,
} from '../../jobs/provider-operation-state.js';
import {
  compareAndSwapProviderOperation,
  completeExecutingProviderOperationAttachment,
  deleteProviderOperation,
  finishProviderOperationDueSelection,
  insertProviderOperation,
  insertProviderOperationWithCustody,
  ProviderOperationMutationSetClosedError,
  providerOperationMutationAdmission,
  readProviderOperation,
  readProviderOperationDueSelections,
  readProviderOperationForJob,
  readProviderOperations,
  readProviderOperationsDue,
  ProviderOperationJournalError,
  type ProviderOperationDueSelection,
  type ProviderOperationMutationAdmission,
  type ProviderOperationMutationAdmissionDisposition,
  type ProviderOperationRetryOwnership,
} from '../../store/provider-operation-journal.js';
import {
  providerOperationRecordSchema,
  type ProviderOperationAfterReleaseDirective,
  type ProviderOperationActivationAck,
  type ProviderOperationIdentity,
  type ProviderOperationNeverStartedDirective,
  type ProviderOperationRecord,
  type ProviderOperationTerminalDirective,
} from '../../store/provider-operation-record.js';
import {
  providerProxyOperationControlIsHeld,
  type DurableProviderProxyOperationAuthority,
} from '../live/provider-proxy/operation-route.js';
import type { LocalOperationRegistry } from './operation-registry.js';
import type { ProviderOperationContainmentRequest } from './provider-proxy-set/claim-mirror.js';
import {
  providerOperationErrorCode,
  providerOperationErrorIsAmbiguous,
  providerOperationErrorReason,
  providerOperationPrepareAttempt,
  type ProviderOperationPrepareAttempt,
} from './provider-proxy-operation-activation.js';
import type { ProviderOperationPrepareMaterializationResult } from './provider-operation-prepare.js';
import {
  providerProxySetIdentitiesEqual,
  ProviderProxySetIdentityIndex,
  providerProxySetIdentityFromRecord,
  providerProxySetKey,
  providerProxySetReference,
  type ProviderProxySetKey,
  type ProviderProxySetIdentity,
} from './provider-proxy-set/identity.js';
import type { ProviderOperationRecoveryAcceptance } from './recovery/provider-operation-job-recovery.js';
import type { ProviderOperationStartupRelease } from './recovery/provider-operation-startup-ownership.js';
import {
  type ContainmentAbsenceAcceptance,
  type ContainmentAbsenceOperationalIncident,
  type ProviderProxyRepresentationReleasedUndischarged,
} from './provider-proxy-set/index.js';
import {
  containmentDisappearanceNoticeSchema,
  type ContainmentDisappearanceAcceptance,
  type ContainmentDisappearanceNotice,
  type DisappearanceDeliveryAttemptOutcome,
  type ProviderContainmentDisappearanceConsumer,
} from './provider-containment-disappearance.js';
import {
  providerRepresentationAbandonmentNoticeSchema,
  type ProviderRepresentationAbandonmentAcceptance,
  type ProviderRepresentationAbandonmentConsumer,
  type ProviderRepresentationAbandonmentNotice,
  type RepresentationAbandonmentDeliveryAttemptOutcome,
} from './provider-representation-abandonment.js';
import {
  isProviderProxyRecoveryFatalError,
  type ProviderProxyRecoveryDispatcher,
} from './provider-proxy-recovery-policy.js';

export type ProviderOperationReconciliationEvidence =
  | Readonly<{ kind: 'unresolved' }>
  | Readonly<{
      kind: 'activation-ack-replayed';
      activationAck: ProviderOperationActivationAck;
      localRuntimeCommitCompleted: boolean;
    }>
  | Readonly<{
      kind: 'released-never-started';
      operation: ProviderOperationIdentity;
      prepareAttemptNumber: number;
      prepareAttemptKey: string;
    }>
  | Readonly<{ kind: 'released-after-terminal'; settledThroughProviderSeq: number }>;

export type ProviderStopOutcome =
  | Readonly<{ kind: 'no-operation' }>
  | Readonly<{ kind: 'recorded'; lastError?: ProviderOperationRecord['lastError'] }>
  | Readonly<{ kind: 'unrecorded'; reason: string }>;

export type ProviderStopDecision =
  | Readonly<{ kind: 'admission-closed'; jobIds: readonly string[] }>
  | Readonly<{ kind: 'answered'; outcomes: ReadonlyMap<string, ProviderStopOutcome> }>;

type ProviderControlIntentRequestResult =
  | Readonly<{ kind: 'wrote' }>
  | Readonly<{ kind: 'already-carried' }>
  | Readonly<{ kind: 'not-applicable' }>;

export type StartupProviderSetWork = Readonly<{
  key: ProviderProxySetKey;
  identity: ProviderProxySetIdentity;
  operations: readonly ProviderOperationIdentity[];
}>;

export type StartupSetRecoveryResult =
  | Readonly<{ kind: 'authority'; authority: DurableProviderProxyOperationAuthority }>
  | Readonly<{ kind: 'absence-accepted'; acceptance: ContainmentAbsenceAcceptance }>
  | Readonly<{ kind: 'retry-scheduled'; reason: string; nextAttemptAtMs: number }>;

export type StartupOperationReconciliationResult =
  | Readonly<{ kind: 'pass-completed' }>
  | Readonly<{
      kind: 'retry-scheduled';
      operation: ProviderOperationIdentity;
      reason: string;
      nextAttemptAtMs: number;
    }>;

export type StartupReconciliationIncident =
  | Readonly<{ kind: 'startup-initialization-detached' }>
  | Readonly<{
      kind: 'startup-deadline-expired';
      setIdentity: ProviderProxySetIdentity;
      setKey: ProviderProxySetKey;
      operations: readonly ProviderOperationIdentity[];
      successor: 'detached-startup-recovery';
    }>
  | Readonly<{
      kind: 'set-retry-scheduled';
      setIdentity: ProviderProxySetIdentity;
      operations: readonly ProviderOperationIdentity[];
      reason: string;
      nextAttemptAtMs: number;
    }>
  | Readonly<{
      kind: 'operation-retry-scheduled';
      setIdentity: ProviderProxySetIdentity;
      operation: ProviderOperationIdentity;
      reason: string;
      nextAttemptAtMs: number;
    }>
  | Readonly<{
      kind: 'absence-retry-owned';
      setIdentity: ProviderProxySetIdentity;
      disappearanceReceipt: string;
      incident: ContainmentAbsenceOperationalIncident;
    }>
  | Readonly<{
      kind: 'absence-released-undischarged';
      setIdentity: ProviderProxySetIdentity;
      disappearanceReceipt: string;
      witness: ProviderProxyRepresentationReleasedUndischarged['witness'];
    }>;

export type StartupReconciliationReport = Readonly<{
  setsVisited: number;
  operationsVisited: number;
  incidents: readonly StartupReconciliationIncident[];
}>;

export function describeStartupReconciliationIncident(incident: StartupReconciliationIncident): string {
  if (incident.kind === 'startup-initialization-detached')
    return 'startup initialization detached; owner=provider-proxy-lifecycle-initialization';
  const set = `set=${providerProxySetReference(incident.setIdentity)}`;
  switch (incident.kind) {
    case 'startup-deadline-expired':
      return `${set} kind=${incident.kind} successor=${incident.successor}`;
    case 'set-retry-scheduled':
      return `${set} kind=${incident.kind} operations=${incident.operations.map(operationKey).join(',')} nextAttemptAtMs=${incident.nextAttemptAtMs} reason=${incident.reason}`;
    case 'operation-retry-scheduled':
      return `${set} kind=${incident.kind} operation=${operationKey(incident.operation)} nextAttemptAtMs=${incident.nextAttemptAtMs} reason=${incident.reason}`;
    case 'absence-retry-owned':
      return `${set} kind=${incident.kind} stage=${incident.incident.stage} code=${incident.incident.code} nextAttemptAtMs=${incident.incident.nextAttemptAtMs} reason=${incident.incident.reason}`;
    case 'absence-released-undischarged':
      return `${set} kind=${incident.kind} witness=${incident.witness}`;
    default:
      return assertNever(incident);
  }
}

export type ProviderOperationReconcilerStopDisposition =
  | ProviderOperationMutationAdmissionDisposition
  | Readonly<{
      kind: 'holding';
      pendingMutations: readonly string[];
      exit: 'provider-operation-mutation-admission-availability';
      retryAfter: Promise<void>;
    }>;

export interface StartupSetRecoveryPort {
  recoverSetAtStartup(work: StartupProviderSetWork, signal: AbortSignal): Promise<StartupSetRecoveryResult>;
}

function runReportedEffect(effect: () => void | Promise<void>, report: (error: unknown) => void): void {
  try {
    void Promise.resolve(effect()).catch(report);
  } catch (error: unknown) {
    report(error);
  }
}

function startupOperationCanReconcile(ownership: ProviderOperationStartupOwnership['records'][number]): boolean {
  if (ownership.bindingDisposition.kind === 'not-reconciled') return false;
  if (ownership.bindingDisposition.kind === 'refused') return false;
  if (ownership.phase === 'settlement-pending') return true;
  if (ownership.phase === 'local-recovery-pending') return false;
  if (ownership.phase === 'prestart-cleanup-pending') return ownership.restoredPermit !== null;
  return (
    ownership.bindingDisposition.kind === 'prepared' ||
    ownership.bindingDisposition.kind === 'bound' ||
    ownership.bindingDisposition.kind === 'already-settled'
  );
}

function groupStartupProviderSetWork(records: readonly ProviderOperationRecord[]): StartupProviderSetWork[] {
  const identityIndex = new ProviderProxySetIdentityIndex();
  const groups = new Map<ProviderProxySetKey, StartupProviderSetWork>();
  for (const record of records) {
    if (record.phase === 'local-recovery-pending') continue;
    const identity = providerProxySetIdentityFromRecord(record);
    const key = identityIndex.add(identity);
    const group = groups.get(key);
    groups.set(key, {
      key,
      identity,
      operations: group === undefined ? [record.operation] : [...group.operations, record.operation],
    });
  }
  return [...groups.values()]
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((group) => ({
      ...group,
      operations: [...group.operations].sort((left, right) => operationKey(left).localeCompare(operationKey(right))),
    }));
}

export class StartupSetRecoveryProducer implements StartupSetRecoveryPort {
  readonly #recoveries = new Map<ProviderProxySetKey, Promise<StartupSetRecoveryResult>>();
  readonly #recoverSet: (work: StartupProviderSetWork, signal: AbortSignal) => Promise<StartupSetRecoveryResult>;

  constructor(recoverSet: (work: StartupProviderSetWork, signal: AbortSignal) => Promise<StartupSetRecoveryResult>) {
    this.#recoverSet = recoverSet;
  }

  recoverSetAtStartup(work: StartupProviderSetWork, signal: AbortSignal): Promise<StartupSetRecoveryResult> {
    const existing = this.#recoveries.get(work.key);
    if (existing !== undefined) return existing;
    const started = this.#recoverSet(work, signal);
    this.#recoveries.set(work.key, started);
    return started;
  }
}

export type ProviderOperationTerminationVerdict =
  | Readonly<{ kind: 'pending' }>
  | Readonly<{ kind: 'executing'; activationAck: ProviderOperationActivationAck }>
  | Readonly<{ kind: 'released-never-started' }>
  | Readonly<{ kind: 'released-after-terminal' }>;

const activationMayHaveBegun = (record: ProviderOperationRecord): boolean =>
  record.phase === 'proxy-activation-pending' || record.phase === 'activation-resolution-pending';

export function providerOperationTerminationVerdict(
  record: ProviderOperationRecord,
  evidence: ProviderOperationReconciliationEvidence,
): ProviderOperationTerminationVerdict {
  if (
    evidence.kind === 'activation-ack-replayed' &&
    evidence.localRuntimeCommitCompleted &&
    activationMayHaveBegun(record)
  ) {
    return { kind: 'executing', activationAck: evidence.activationAck };
  }
  if (
    evidence.kind === 'released-never-started' &&
    record.phase === 'prestart-cleanup-pending' &&
    operationKey(evidence.operation) === operationKey(record.operation) &&
    evidence.prepareAttemptNumber === record.prepareAttemptNumber &&
    evidence.prepareAttemptKey === record.prepareAttemptKey
  ) {
    return { kind: 'released-never-started' };
  }
  if (
    evidence.kind === 'released-after-terminal' &&
    record.phase === 'settlement-pending' &&
    evidence.settledThroughProviderSeq >= record.terminalProviderSeq
  ) {
    return { kind: 'released-after-terminal' };
  }
  return { kind: 'pending' };
}

type ActivePublication = Readonly<{
  operation: ProviderOperationIdentity;
  attempt: ProviderOperationPrepareAttempt;
  resolve: (result: AppServerProxyPlacementResult) => void;
  reject: (error: Error) => void;
  disposeAbort: () => void;
}>;

export type ProviderOperationAuthorityAcquisitionResult =
  | DurableProviderProxyOperationAuthority
  | null
  | Readonly<{ kind: 'temporarily-unavailable'; reason: string }>;

function isTemporarilyUnavailableAcquisition(
  value: ProviderOperationAuthorityAcquisitionResult,
): value is Extract<ProviderOperationAuthorityAcquisitionResult, { kind: 'temporarily-unavailable' }> {
  return value !== null && 'kind' in value && value.kind === 'temporarily-unavailable';
}

type ProviderOperationReconcilerDeps = Readonly<{
  platform?: string;
  observation?: { bootId: string; log(message: string): void };
  requestContainment(identity: ProviderProxySetIdentity, request: ProviderOperationContainmentRequest): void;
  getProgressStore: () => Pick<JobProgressStore, 'getDb' | 'commit' | 'readStatus' | 'readLaunchProjection'>;
  custody?: () => Readonly<{ runtime: Runtime; runDir: string; epoch: string; nowMs: number; bindWithinMs: number }>;
  authorityFor: (record: ProviderOperationRecord) => DurableProviderProxyOperationAuthority | null;
  acquireAuthority?: (
    record: ProviderOperationRecord,
    signal: AbortSignal,
  ) => Promise<ProviderOperationAuthorityAcquisitionResult>;
  startupSetRecovery: StartupSetRecoveryPort;
  initializeAtStartup?: (signal: AbortSignal) => Promise<void>;
  registry: Pick<LocalOperationRegistry, 'activate' | 'attach' | 'settled' | 'stop'>;
  binding: ProviderOperationBindingPort;
  releaseStartupOwnership(operation: ProviderOperationIdentity): ProviderOperationStartupRelease;
  materializePrepare: (
    record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>,
  ) => Promise<ProviderOperationPrepareMaterializationResult> | ProviderOperationPrepareMaterializationResult;
  recoverLocalJob(
    record: Extract<ProviderOperationRecord, { phase: 'local-recovery-pending' }>,
    signal: AbortSignal,
  ): Promise<unknown>;
  completeLocalRecovery(jobId: string): void;
  terminalization: ProviderOperationTerminalizationPort;
  recoveryDispatcher: ProviderProxyRecoveryDispatcher;
  backendNamespace: string;
  time: Pick<TimePort, 'now' | 'monotonicNow' | 'setTimeout' | 'clearTimeout'>;
  batchSize?: number;
  onFatal(error: ProviderOperationReconcilerFatalError): void;
  onError?: (message: string) => void;

  onRecordRemoved?: () => void;
}>;

export type BeginProviderOperationPublication = Readonly<{
  record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>;
  attempt: ProviderOperationPrepareAttempt;
  authority: DurableProviderProxyOperationAuthority;
  signal: AbortSignal;
}>;

type ProviderOperationSettlementListener = (identity: ProviderOperationIdentity) => void;
const settlementListeners = new Set<ProviderOperationSettlementListener>();

export function notifyProviderOperationSettlementPending(identity: ProviderOperationIdentity): void {
  for (const listener of settlementListeners) listener(identity);
}

const TIMER_MIN_MS = 25;
const TIMER_MAX_MS = 2_000;
const NEVER_ABORTS = new AbortController().signal;
const CONTAINMENT_DRIVE_FENCE = Symbol('provider-containment-drive-fence');

export class ProviderOperationReconcilerFatalError extends Error {
  readonly stage: 'due-index-corruption' | 'due-turn-repair';
  readonly operation?: ProviderOperationIdentity;
  readonly rawKey?: string;

  constructor(
    stage: ProviderOperationReconcilerFatalError['stage'],
    message: string,
    options?: ErrorOptions & { operation?: ProviderOperationIdentity; rawKey?: string },
  ) {
    super(message, options);
    this.name = 'ProviderOperationReconcilerFatalError';
    this.stage = stage;
    if (options?.operation !== undefined) this.operation = options.operation;
    if (options?.rawKey !== undefined) this.rawKey = options.rawKey;
    Object.setPrototypeOf(this, ProviderOperationReconcilerFatalError.prototype);
  }
}

function awaitStartup<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('Provider operation startup reconciliation was aborted.', { cause: signal.reason }),
      );
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

class RepresentationDriveFencedError extends Error {
  readonly reason = CONTAINMENT_DRIVE_FENCE;

  constructor() {
    super('Provider authority drive was fenced by exact containment disappearance.');
    this.name = 'RepresentationDriveFencedError';
  }
}

type AuthorityDriveContext = Readonly<{
  key: string;
  epoch: number;
  abort: AbortController;
  signal: AbortSignal;
}>;

type ContainmentDisappearanceDeliveryState =
  | Readonly<{ kind: 'ready' }>
  | Readonly<{
      kind: 'delivering';
      promise: Promise<DisappearanceDeliveryAttemptOutcome>;
    }>
  | Readonly<{
      kind: 'consumed';
      acceptance: ContainmentDisappearanceAcceptance;
    }>;

type LatchedContainmentDisappearance = {
  notice: ContainmentDisappearanceNotice;
  delivery: ContainmentDisappearanceDeliveryState;
};

type RepresentationAbandonmentDeliveryState =
  | Readonly<{ kind: 'ready' }>
  | Readonly<{
      kind: 'delivering';
      promise: Promise<RepresentationAbandonmentDeliveryAttemptOutcome>;
    }>
  | Readonly<{
      kind: 'consumed';
      acceptance: ProviderRepresentationAbandonmentAcceptance;
    }>;

type LatchedRepresentationAbandonment = {
  notice: ProviderRepresentationAbandonmentNotice;
  delivery: RepresentationAbandonmentDeliveryState;
};

type OperationSerializer = {
  epoch: number;
  activeAbort: AbortController | null;
  inFlight: Promise<void> | null;
  disappearance: LatchedContainmentDisappearance | null;
  abandonment: LatchedRepresentationAbandonment | null;
};

type ExecutingAttachmentAttempt =
  | Readonly<{
      kind: 'attached';
      record: Extract<ProviderOperationRecord, { phase: 'executing' }>;
    }>
  | Readonly<{ kind: 'operation-absent' }>
  | Readonly<{ kind: 'advanced'; current: ProviderOperationRecord | null }>
  | Readonly<{ kind: 'retry-recorded' }>;

type ExecutingRegistration =
  | Readonly<{ kind: 'registered' }>
  | Readonly<{ kind: 'already-settled' }>
  | Readonly<{ kind: 'rekey-refused'; current: ProviderOperationRecord | null }>;

function operationKey(identity: ProviderOperationIdentity): string {
  return `${identity.jobId}:${identity.operationId}:${identity.proxyInstanceId}:${identity.buildSetId}`;
}

function sameAuthority(record: ProviderOperationRecord, authority: DurableProviderProxyOperationAuthority): boolean {
  return providerProxySetIdentitiesEqual(authority.setIdentity, providerProxySetIdentityFromRecord(record));
}

function retryDelayMs(retryCount: number): number {
  return Math.min(TIMER_MIN_MS * 2 ** Math.min(retryCount, 6), TIMER_MAX_MS);
}

const OPERATION_CONTROL_OUTCOME_UNKNOWN = 'operation-control-outcome-unknown';
// Two reattachment spans leave room beyond semantic cancellation and multiple RPC budgets.
const PRE_EXECUTION_FAILURE_BOUND_MS = 120_000;

class OperationNoProgressError extends Error {}
const ACTIVATION_ACK_INVALID = 'provider_activation_ack_invalid';
const OPERATION_RETRIES_EXHAUSTED = 'provider_operation_retries_exhausted';

class ActivationAckInvalidError extends Error {
  readonly code = ACTIVATION_ACK_INVALID;
}

function permanentOperationFailure(record: ProviderOperationRecord): ProviderOperationTerminalDirective | null {
  const error = record.lastError;
  if (error === null) return null;
  if (error.code === ACTIVATION_ACK_INVALID || error.code === OPERATION_RETRIES_EXHAUSTED) {
    return { kind: 'terminal-failed', code: error.code, reason: error.message };
  }
  if (record.phase !== 'proxy-activation-pending' && record.phase !== 'activation-resolution-pending') return null;
  try {
    const issues: unknown = JSON.parse(error.message);
    if (
      Array.isArray(issues) &&
      issues.some(
        (issue: { path?: unknown }) =>
          Array.isArray(issue.path) && issue.path.join('.') === 'activationAck.hostSetFingerprint',
      )
    ) {
      return {
        kind: 'terminal-failed',
        code: ACTIVATION_ACK_INVALID,
        reason:
          'The proxy activation host does not belong to the durable locator set. Automatic set containment is required.',
      };
    }
  } catch {
    return null;
  }
  return null;
}

function isProviderOperationRecoveryAcceptance(
  value: unknown,
  jobId: string,
): value is ProviderOperationRecoveryAcceptance {
  if (typeof value !== 'object' || value === null) return false;
  const acceptance = value as Partial<ProviderOperationRecoveryAcceptance>;
  return acceptance.state === 'accepted' && acceptance.jobId === jobId && acceptance.owner === 'recovery-coordinator';
}

function boundedPrepareRefusalReason(error: unknown): string {
  const reason = providerOperationErrorReason(error).trim();
  return (reason.length === 0 ? 'Provider operation prepare was refused.' : reason).slice(0, 4096);
}

function boundedRekeyRefusalReason(reason: string): string {
  const diagnostic = reason.trim();
  return (diagnostic.length === 0 ? 'Coordinator ownership re-key was refused.' : diagnostic).slice(0, 4096);
}

function boundedReleaseFailureReason(incident: unknown): string {
  const reason = providerOperationErrorReason(incident).trim();
  return (reason.length === 0 ? 'Provider operation terminalization is temporarily unavailable.' : reason).slice(
    0,
    4096,
  );
}

/**
 * Constraint: on this record `lastError` is an input to the terminal it is still waiting for and not only a
 * diagnostic, so an attempt that failed for another reason may not replace it.
 * see providerHostUnserviceableLastError in src/jobs/provider-operation-terminalization.ts
 */
function preservesHostRefusalEvidence(record: ProviderOperationRecord): boolean {
  return (
    record.phase === 'prestart-cleanup-pending' &&
    record.afterRelease.kind === 'terminal-failed' &&
    record.afterRelease.code === 'provider_host_unserviceable' &&
    record.lastError?.code === 'provider_host_unserviceable'
  );
}

export const PROVIDER_OPERATION_STARTUP_BOUND_MS = 500;

type StartupSetAttempt = {
  work: StartupProviderSetWork;
  signal: AbortSignal;
  state: 'queued' | 'recovering' | 'detached';
  incident: StartupReconciliationIncident | null;
};

type ProviderOperationHold = { identity: string; reason: string };
type ProviderOperationPollObservation = {
  observation: RecoveryPhaseObservation | undefined;
  holds: Map<string, ProviderOperationHold | null>;
};

function providerOperationHold(record: ProviderOperationRecord): ProviderOperationHold | null {
  return record.phase === 'executing' && record.lastError === null
    ? null
    : {
        identity: operationKey(record.operation),
        reason: JSON.stringify({
          phase: record.phase,
          code: record.lastError?.code ?? null,
          reason: record.lastError?.message ?? null,
        }),
      };
}

function updateProviderOperationHolds(
  previous: string | null,
  observations: ReadonlyMap<string, ProviderOperationHold | null>,
): string | null {
  const current = new Map<string, ProviderOperationHold>(
    ((previous === null ? [] : JSON.parse(previous)) as ProviderOperationHold[]).map((hold) => [hold.identity, hold]),
  );
  for (const [identity, hold] of observations) {
    if (hold === null) current.delete(identity);
    else current.set(identity, hold);
  }
  const state = [...current.values()].sort((left, right) => left.identity.localeCompare(right.identity));
  return state.length === 0 ? null : JSON.stringify(state);
}

export class ProviderOperationReconciler
  implements ProviderContainmentDisappearanceConsumer, ProviderRepresentationAbandonmentConsumer
{
  readonly #deps: ProviderOperationReconcilerDeps;
  readonly #startPollObservation: ReturnType<typeof createBackgroundPhaseObserver> | undefined;
  #activePollObservation: ProviderOperationPollObservation | null = null;
  readonly #failureWindows = new Map<
    string,
    { phase: ProviderOperationRecord['phase']; elapsedMs: number; observedAt: bigint | null }
  >();
  readonly #batchSize: number;
  readonly #publications = new Map<string, ActivePublication>();
  readonly #attachments = new Map<string, ProviderOperationIdentity>();
  readonly #settlements = new Map<string, ProviderOperationIdentity>();
  readonly #serializers = new Map<string, OperationSerializer>();
  readonly #driveContext = new AsyncLocalStorage<AuthorityDriveContext>();
  #mutationAdmission: ProviderOperationMutationAdmission | null = null;
  #admissionClosed = false;
  #unsubscribeSettlement: (() => void) | null = null;
  #timer: TimerHandle | null = null;
  #started = false;
  #polling = false;
  #pollRequested = false;
  #fatal = false;
  #startupInitializationSignal: AbortSignal | null = null;
  readonly #startupAbort = new AbortController();
  readonly #startupBoundMs: number;
  #startupStartedAt: bigint | null = null;
  #startupExpiredAt: bigint | null = null;
  readonly #startupSets = new Map<ProviderProxySetKey, StartupSetAttempt>();

  startupStatus(): ProviderOperationStartupStatus | null {
    if (this.#startupStartedAt === null || (this.#startupSets.size === 0 && this.#startupInitializationSignal === null))
      return null;
    return {
      phase: this.#startupExpiredAt === null ? 'recovering' : 'detached',
      elapsedMs: Number(this.#deps.time.monotonicNow() - this.#startupStartedAt),
      boundMs: this.#startupBoundMs,
      initialization:
        this.#startupInitializationSignal === null
          ? null
          : {
              state: this.#startupExpiredAt === null ? 'recovering' : 'detached',
              ...this.#admission().pendingRecovery(this.#startupInitializationSignal),
              incident: this.#startupExpiredAt === null ? null : 'startup-initialization-detached',
              successor: 'provider-proxy-lifecycle-initialization',
            },
      sets: [...this.#startupSets.values()].map((attempt) => {
        const pending = this.#admission().pendingSet(attempt.work.identity);
        return {
          setKey: attempt.work.key,
          state: attempt.state,
          ...pending,
          incident: attempt.incident === null ? null : describeStartupReconciliationIncident(attempt.incident),
          successor: 'detached-startup-recovery' as const,
        };
      }),
    };
  }

  constructor(deps: ProviderOperationReconcilerDeps) {
    // Windows authenticates a transferred set through PowerShell process and
    // ACL probes. A cold probe can exhaust the POSIX startup window. Keep
    // one bounded window shared by all sets, including during succession.
    this.#startupBoundMs = deps.platform === 'win32' ? 5_000 : PROVIDER_OPERATION_STARTUP_BOUND_MS;
    const batchSize = deps.batchSize ?? 32;
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
      throw new RangeError('batchSize must be a positive safe integer.');
    }
    this.#deps = deps;
    this.#startPollObservation =
      deps.observation === undefined
        ? undefined
        : createBackgroundPhaseObserver({
            ...deps.observation,
            time: deps.time,
            phase: 'provider-operation-reconciliation',
          });
    this.#batchSize = batchSize;
  }

  start(): void {
    if (this.#started || this.#fatal || this.#admissionClosed) return;
    this.#started = true;
    const listener = (identity: ProviderOperationIdentity): void => this.settlementPending(identity);
    settlementListeners.add(listener);
    this.#unsubscribeSettlement = () => settlementListeners.delete(listener);
    this.#schedule(TIMER_MIN_MS);
  }

  stop(): ProviderOperationReconcilerStopDisposition {
    this.#admissionClosed = true;
    this.#startupAbort.abort();
    this.#started = false;
    if (this.#timer !== null) {
      this.#deps.time.clearTimeout(this.#timer);
      this.#timer = null;
    }
    let admission = this.#mutationAdmission;
    if (admission === null) {
      try {
        admission = this.#admission();
      } catch {
        const retryAfter = new Promise<void>((resolve) => {
          const timer = this.#deps.time.setTimeout(resolve, TIMER_MIN_MS);
          timer.unref?.();
        });
        return {
          kind: 'holding',
          pendingMutations: ['provider-operation-mutation-admission'],
          exit: 'provider-operation-mutation-admission-availability',
          retryAfter,
        };
      }
    }
    const disposition = admission.close();
    if (disposition.kind === 'drained') {
      this.#unsubscribeSettlement?.();
      this.#unsubscribeSettlement = null;
    }
    return disposition;
  }

  reconcileAtStartup(
    ownership: ProviderOperationStartupOwnership,
    signal: AbortSignal,
  ): Promise<StartupReconciliationReport> {
    if (!this.#canMutate()) return Promise.reject(new Error('Provider operation mutation admission is closed.'));
    return this.#reconcileAtStartup(ownership, signal);
  }

  async #reconcileAtStartup(
    ownership: ProviderOperationStartupOwnership,
    signal: AbortSignal,
  ): Promise<StartupReconciliationReport> {
    signal = AbortSignal.any([signal, this.#startupAbort.signal]);
    this.#startupStartedAt = this.#deps.time.monotonicNow();
    const hydratedOperations = new Set(
      ownership.records.filter(startupOperationCanReconcile).map(({ operation }) => operationKey(operation)),
    );
    const records = readProviderOperations(this.#deps.getProgressStore().getDb()).records.filter((record) =>
      hydratedOperations.has(operationKey(record.operation)),
    );
    const incidents: StartupReconciliationIncident[] = [];
    let setsVisited = 0;
    let operationsVisited = 0;
    const deadline = this.#startupStartedAt + BigInt(this.#startupBoundMs);
    const expiry = new Error('Provider operation startup reconciliation deadline expired.');
    const deadlineAbort = new AbortController();
    let timer: TimerHandle;
    const expire = (): void => {
      const remaining = Number(deadline - this.#deps.time.monotonicNow());
      if (remaining > 0) {
        timer = this.#deps.time.setTimeout(expire, remaining);
        return;
      }
      this.#startupExpiredAt = this.#deps.time.monotonicNow();
      deadlineAbort.abort(expiry);
      for (const attempt of this.#startupSets.values()) {
        if (attempt.state === 'recovering') attempt.state = 'detached';
        attempt.incident = {
          kind: 'startup-deadline-expired',
          setIdentity: attempt.work.identity,
          setKey: attempt.work.key,
          operations: attempt.work.operations,
          successor: 'detached-startup-recovery',
        };
        incidents.push(attempt.incident);
      }
      if (this.#startupInitializationSignal !== null) incidents.push({ kind: 'startup-initialization-detached' });
    };
    timer = this.#deps.time.setTimeout(expire, this.#startupBoundMs);
    const startupSignal = AbortSignal.any([signal, deadlineAbort.signal]);
    for (const work of groupStartupProviderSetWork(records)) {
      this.#startupSets.set(work.key, { work, signal: AbortSignal.any([signal]), state: 'queued', incident: null });
    }
    const recover = async (): Promise<void> => {
      const initializeAtStartup = this.#deps.initializeAtStartup;
      if (initializeAtStartup !== undefined) {
        this.#startupInitializationSignal = signal;
        try {
          let retryCount = 0;
          for (;;) {
            signal.throwIfAborted();
            try {
              await initializeAtStartup(signal);
              signal.throwIfAborted();
              break;
            } catch (error: unknown) {
              signal.throwIfAborted();
              if (this.#observeFatal(error)) throw error;
              const phase = this.#startupExpiredAt === null ? 'Startup' : 'Detached startup';
              this.#deps.onError?.(`${phase} initialization failed: ${providerOperationErrorReason(error)}`);
              let retryTimer!: TimerHandle;
              try {
                await awaitStartup(
                  new Promise<void>((resolve) => {
                    retryTimer = this.#deps.time.setTimeout(resolve, retryDelayMs(retryCount++));
                    retryTimer.unref?.();
                  }),
                  signal,
                );
              } finally {
                this.#deps.time.clearTimeout(retryTimer);
              }
            }
          }
        } finally {
          this.#startupInitializationSignal = null;
        }
      }
      await Promise.all(
        [...this.#startupSets.values()].map(async (attempt) => {
          signal.throwIfAborted();
          const currentRecords = this.#readCurrentStartupSet(attempt.work);
          if (currentRecords.length === 0) {
            this.#startupSets.delete(attempt.work.key);
            return;
          }
          setsVisited += 1;
          operationsVisited += currentRecords.length;
          attempt.state = this.#startupExpiredAt === null ? 'recovering' : 'detached';
          try {
            const outcome = await this.#admission().runRecovery(
              'provider-operation-startup-reconciliation',
              () => this.#reconcileStartupSet(attempt.work, currentRecords, attempt.signal),
              attempt.work.identity,
              attempt.signal,
            );
            if (this.#startupExpiredAt === null) incidents.push(...outcome);
            else for (const incident of outcome) this.#deps.onError?.(describeStartupReconciliationIncident(incident));
          } catch (error: unknown) {
            signal.throwIfAborted();
            if (this.#startupExpiredAt === null || this.#observeFatal(error)) throw error;
            const reason = providerOperationErrorReason(error);
            for (const record of this.#readCurrentStartupSet(attempt.work)) {
              this.#scheduleStartupSetRetry(record, reason, this.#deps.time.now() + TIMER_MIN_MS);
            }
            this.#deps.onError?.(`Detached provider operation startup reconciliation failed: ${reason}`);
          } finally {
            this.#startupSets.delete(attempt.work.key);
          }
        }),
      );
    };
    const recovery = recover();
    void recovery.catch((error: unknown) => {
      if (this.#startupExpiredAt !== null && !this.#observeFatal(error)) {
        this.#deps.onError?.(`Detached startup initialization failed: ${providerOperationErrorReason(error)}`);
      }
    });
    try {
      await awaitStartup(recovery, startupSignal);
    } catch (error: unknown) {
      signal.throwIfAborted();
      if (error !== expiry) throw error;
    } finally {
      this.#deps.time.clearTimeout(timer);
    }
    return { setsVisited, operationsVisited, incidents };
  }

  #readCurrentStartupSet(work: StartupProviderSetWork): ProviderOperationRecord[] {
    const currentRecords: ProviderOperationRecord[] = [];
    for (const operation of [...work.operations].sort((left, right) =>
      operationKey(left).localeCompare(operationKey(right)),
    )) {
      const current = readProviderOperation(this.#deps.getProgressStore().getDb(), operation);
      if (current === null || current.phase === 'local-recovery-pending') continue;
      if (!providerProxySetIdentitiesEqual(providerProxySetIdentityFromRecord(current), work.identity)) {
        throw new Error(`provider_proxy_startup_set_identity_changed:${operationKey(operation)}`);
      }
      currentRecords.push(current);
    }
    return currentRecords;
  }

  async #reconcileStartupSet(
    work: StartupProviderSetWork,
    currentRecords: readonly ProviderOperationRecord[],
    signal: AbortSignal,
  ): Promise<StartupReconciliationIncident[]> {
    const currentWork: StartupProviderSetWork = {
      ...work,
      operations: currentRecords.map((record) => record.operation),
    };
    const recovery = await this.#deps.startupSetRecovery.recoverSetAtStartup(currentWork, signal);
    signal.throwIfAborted();
    if (recovery.kind === 'absence-accepted') {
      const disposition = await recovery.acceptance.initialDisposition;
      signal.throwIfAborted();
      switch (disposition.kind) {
        case 'completed':
          return [];
        case 'operational-retry-owned':
          return disposition.incidents.map(
            (incident): StartupReconciliationIncident => ({
              kind: 'absence-retry-owned',
              setIdentity: work.identity,
              disappearanceReceipt: recovery.acceptance.disappearanceReceipt,
              incident,
            }),
          );
        case 'released-undischarged':
          return [
            {
              kind: 'absence-released-undischarged',
              setIdentity: work.identity,
              disappearanceReceipt: recovery.acceptance.disappearanceReceipt,
              witness: disposition.witness,
            },
          ];
        default:
          return assertNever(disposition);
      }
    }
    if (recovery.kind === 'retry-scheduled') {
      for (const record of currentRecords) {
        this.#scheduleStartupSetRetry(record, recovery.reason, recovery.nextAttemptAtMs);
      }
      return [
        {
          kind: 'set-retry-scheduled',
          setIdentity: work.identity,
          operations: currentRecords.map((record) => record.operation),
          reason: recovery.reason,
          nextAttemptAtMs: recovery.nextAttemptAtMs,
        },
      ];
    }

    const incidents: StartupReconciliationIncident[] = [];
    for (const record of currentRecords) {
      const result = await this.#reconcileStartupOperation(record, recovery.authority, signal);
      signal.throwIfAborted();
      if (result.kind === 'retry-scheduled') {
        incidents.push({
          kind: 'operation-retry-scheduled',
          setIdentity: work.identity,
          operation: result.operation,
          reason: result.reason,
          nextAttemptAtMs: result.nextAttemptAtMs,
        });
      }
    }
    return incidents;
  }

  async #reconcileStartupOperation(
    record: ProviderOperationRecord,
    authority: DurableProviderProxyOperationAuthority,
    signal: AbortSignal,
  ): Promise<StartupOperationReconciliationResult> {
    await this.reconcile(record, authority, signal);
    const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
    if (current === null) return { kind: 'pass-completed' };
    if (!providerProxySetIdentitiesEqual(providerProxySetIdentityFromRecord(current), authority.setIdentity)) {
      throw new Error(`provider_proxy_startup_set_identity_changed:${operationKey(record.operation)}`);
    }
    if (current.retryCount <= record.retryCount || current.lastError === null) return { kind: 'pass-completed' };
    this.#verifyStartupRetry(current);
    return {
      kind: 'retry-scheduled',
      operation: current.operation,
      reason: current.lastError.message,
      nextAttemptAtMs: current.retryNotBeforeMs,
    };
  }

  #scheduleStartupSetRetry(record: ProviderOperationRecord, reason: string, nextAttemptAtMs: number): void {
    this.#pauseFailureWindow(record);
    const now = this.#deps.time.now();
    const next = providerOperationRecordSchema.parse({
      ...record,
      revision: record.revision + 1,
      retryCount: record.retryCount + 1,
      retryNotBeforeMs: nextAttemptAtMs,
      lastError: {
        observedAtMs: now,
        code: 'provider_proxy_set_recovery_unavailable',
        message: reason,
      },
    });
    const result = compareAndSwapProviderOperation(this.#deps.getProgressStore().getDb(), record, next);
    if (result.kind !== 'updated') {
      throw new Error(`provider_proxy_startup_retry_mutation_conflict:${operationKey(record.operation)}`);
    }
    this.#verifyStartupRetry(result.record);
  }

  #verifyStartupRetry(record: ProviderOperationRecord): void {
    const db = this.#deps.getProgressStore().getDb();
    const current = readProviderOperation(db, record.operation);
    if (
      current === null ||
      current.revision !== record.revision ||
      current.retryNotBeforeMs !== record.retryNotBeforeMs ||
      current.lastError === null
    ) {
      throw new Error(`provider_proxy_startup_retry_record_missing:${operationKey(record.operation)}`);
    }
    const recordCount = readProviderOperations(db).records.length;
    const verificationCutoff = Math.min(record.retryNotBeforeMs + 1, Number.MAX_SAFE_INTEGER);
    const due = readProviderOperationsDue(db, verificationCutoff, Math.max(recordCount, 1));
    if (!due.some((candidate) => operationKey(candidate.operation) === operationKey(record.operation))) {
      throw new Error(`provider_proxy_startup_retry_due_index_missing:${operationKey(record.operation)}`);
    }
  }

  begin(input: BeginProviderOperationPublication): Promise<AppServerProxyPlacementResult> {
    if (!this.#canMutate()) {
      return Promise.reject(new Error('Provider operation mutation admission is closed.'));
    }
    if (this.#startupSets.has(providerProxySetKey(providerProxySetIdentityFromRecord(input.record)))) {
      return Promise.reject(new ProviderOperationMutationSetClosedError());
    }
    const key = operationKey(input.record.operation);
    if (this.#publications.has(key)) {
      return Promise.reject(new Error('Provider operation publication is already active.'));
    }

    return new Promise<AppServerProxyPlacementResult>((resolve, reject) => {
      let inserted = false;
      let abortRequestedAt: string | null = null;
      const onAbort = (): void => {
        abortRequestedAt ??= new Date(this.#deps.time.now()).toISOString();
        if (!inserted) return;
        this.#requestControlIntent(input.record.operation, 'signal_abort', abortRequestedAt, input.authority);
      };
      input.signal.addEventListener('abort', onAbort, { once: true });
      this.#publications.set(key, {
        operation: input.record.operation,
        attempt: input.attempt,
        resolve,
        reject,
        disposeAbort: () => input.signal.removeEventListener('abort', onAbort),
      });
      if (input.signal.aborted) onAbort();
      try {
        const db = this.#deps.getProgressStore().getDb();
        const custody = this.#deps.custody?.();
        if (custody === undefined) insertProviderOperation(db, input.record);
        else insertProviderOperationWithCustody(db, input.record, custody);
      } catch (error: unknown) {
        this.#failPublication(
          input.record.operation,
          new Error(`Provider operation journal insert failed: ${providerOperationErrorReason(error)}`, {
            cause: error,
          }),
        );
        return;
      }
      inserted = true;
      if (abortRequestedAt !== null) {
        this.#requestControlIntent(input.record.operation, 'signal_abort', abortRequestedAt, input.authority);
        return;
      }
      runReportedEffect(
        () => this.reconcile(input.record, input.authority),
        (error) =>
          this.#failPublication(input.record.operation, error instanceof Error ? error : new Error(String(error))),
      );
    });
  }

  requestStops(jobIds: readonly string[], cause: ProviderStopCause): ProviderStopDecision {
    const outcomes = new Map<string, ProviderStopOutcome>();
    if (!this.#canMutate()) {
      for (const jobId of jobIds) {
        try {
          if (readProviderOperationForJob(this.#deps.getProgressStore().getDb(), jobId) !== null) {
            return { kind: 'admission-closed', jobIds };
          }
          outcomes.set(jobId, { kind: 'no-operation' });
        } catch (error: unknown) {
          this.#deps.onError?.(
            `Provider operation stop intent failed for job '${jobId}': ${providerOperationErrorReason(error)}`,
          );
          return { kind: 'admission-closed', jobIds };
        }
      }
      return { kind: 'answered', outcomes };
    }

    for (const jobId of jobIds) {
      try {
        const record = readProviderOperationForJob(this.#deps.getProgressStore().getDb(), jobId);
        if (record === null) {
          outcomes.set(jobId, { kind: 'no-operation' });
          continue;
        }
        const result = this.#requestControlIntent(
          record.operation,
          cause,
          new Date(this.#deps.time.now()).toISOString(),
        );
        outcomes.set(
          jobId,
          result.kind === 'not-applicable'
            ? { kind: 'no-operation' }
            : { kind: 'recorded', ...(record.lastError === null ? {} : { lastError: record.lastError }) },
        );
      } catch (error: unknown) {
        const reason = providerOperationErrorReason(error);
        outcomes.set(jobId, { kind: 'unrecorded', reason });
        this.#deps.onError?.(`Provider operation stop intent failed for job '${jobId}': ${reason}`);
      }
    }
    return { kind: 'answered', outcomes };
  }

  requestStop(jobId: string, cause: ProviderStopCause): void {
    this.requestStops([jobId], cause);
  }

  onControlEstablished(authority: DurableProviderProxyOperationAuthority): void {
    if (this.#admissionClosed) return;
    void this.#reconcileActiveForAuthority(authority).catch((error: unknown) => {
      this.#deps.onError?.(
        `Provider operation control-established reconciliation failed: ${providerOperationErrorReason(error)}`,
      );
    });
  }

  settlementPending(identity: ProviderOperationIdentity): void {
    if (this.#admissionClosed) return;
    this.#settlements.set(operationKey(identity), identity);
    this.wake();
  }

  wake(): void {
    if (this.#fatal || this.#admissionClosed) return;
    if (this.#startupSets.size > 0 && !this.#started) return;
    if (this.#polling) {
      this.#pollRequested = true;
      return;
    }
    runReportedEffect(
      () => this.#poll(),
      (error) => this.#deps.onError?.(`Provider operation due poll failed: ${providerOperationErrorReason(error)}`),
    );
  }

  containmentDisappeared(notice: ContainmentDisappearanceNotice): Promise<DisappearanceDeliveryAttemptOutcome> {
    if (!this.#canMutate()) return Promise.reject(new Error('Provider operation mutation admission is closed.'));
    return this.#admission().run(
      'provider-containment-disappearance',
      () => {
        const parsed = containmentDisappearanceNoticeSchema.parse(notice);
        if (
          parsed.operation.buildSetId !== parsed.setIdentity.buildSetId ||
          parsed.operation.proxyInstanceId !== parsed.setIdentity.proxyInstanceId
        ) {
          return Promise.reject(new Error('containment_disappearance_identity_mismatch'));
        }
        const key = operationKey(parsed.operation);
        const serializer = this.#serializerFor(key);
        if (serializer.disappearance === null) {
          serializer.disappearance = { notice: parsed, delivery: { kind: 'ready' } };
          serializer.epoch += 1;
          serializer.activeAbort?.abort(new RepresentationDriveFencedError());
        } else if (!this.#sameDisappearanceNotice(serializer.disappearance.notice, parsed)) {
          return Promise.reject(new Error('containment_disappearance_conflict'));
        }

        const disappearance = serializer.disappearance;
        switch (disappearance.delivery.kind) {
          case 'consumed':
            return Promise.resolve({ kind: 'accepted', acceptance: disappearance.delivery.acceptance });
          case 'delivering':
            return disappearance.delivery.promise;
          case 'ready':
            return this.#deliverLatchedDisappearance(serializer, disappearance);
        }
      },
      notice.operation,
    );
  }

  #deliverLatchedDisappearance(
    serializer: OperationSerializer,
    disappearance: LatchedContainmentDisappearance,
  ): Promise<DisappearanceDeliveryAttemptOutcome> {
    const notice = disappearance.notice;
    const active = serializer.inFlight ?? Promise.resolve();
    const consume = async (): Promise<DisappearanceDeliveryAttemptOutcome> => {
      const outcome = await this.#driveContext.exit(() => this.#consumeContainmentDisappearance(notice));
      return outcome.kind === 'operational-failure' ? outcome : { kind: 'accepted', acceptance: outcome };
    };
    const promise = active.then(consume, consume);
    disappearance.delivery = { kind: 'delivering', promise };
    void promise.then(
      (outcome) => {
        if (disappearance.delivery.kind !== 'delivering' || disappearance.delivery.promise !== promise) return;
        if (outcome.kind === 'operational-failure') {
          disappearance.delivery = { kind: 'ready' };
          return;
        }
        disappearance.delivery = { kind: 'consumed', acceptance: outcome.acceptance };
        this.wake();
      },
      () => {
        if (disappearance.delivery.kind !== 'delivering' || disappearance.delivery.promise !== promise) return;
        disappearance.delivery = { kind: 'ready' };
      },
    );
    return promise;
  }

  representationAbandoned(
    notice: ProviderRepresentationAbandonmentNotice,
  ): Promise<RepresentationAbandonmentDeliveryAttemptOutcome> {
    if (!this.#canMutate()) return Promise.reject(new Error('Provider operation mutation admission is closed.'));
    return this.#admission().run(
      'provider-representation-abandonment',
      () => {
        const parsed = providerRepresentationAbandonmentNoticeSchema.parse(notice);
        if (
          parsed.operation.buildSetId !== parsed.setIdentity.buildSetId ||
          parsed.operation.proxyInstanceId !== parsed.setIdentity.proxyInstanceId
        ) {
          return Promise.reject(new Error('provider_representation_abandonment_identity_mismatch'));
        }
        const key = operationKey(parsed.operation);
        const serializer = this.#serializerFor(key);
        if (serializer.disappearance !== null) {
          return Promise.reject(new Error('provider_representation_abandonment_after_disappearance'));
        }
        if (serializer.abandonment === null) {
          serializer.abandonment = { notice: parsed, delivery: { kind: 'ready' } };
          serializer.epoch += 1;
          serializer.activeAbort?.abort(new RepresentationDriveFencedError());
        } else if (!this.#sameAbandonmentNotice(serializer.abandonment.notice, parsed)) {
          return Promise.reject(new Error('provider_representation_abandonment_conflict'));
        }

        const abandonment = serializer.abandonment;
        switch (abandonment.delivery.kind) {
          case 'consumed':
            return Promise.resolve({ kind: 'accepted', acceptance: abandonment.delivery.acceptance });
          case 'delivering':
            return abandonment.delivery.promise;
          case 'ready':
            return this.#deliverLatchedAbandonment(serializer, abandonment);
        }
      },
      notice.operation,
    );
  }

  #deliverLatchedAbandonment(
    serializer: OperationSerializer,
    abandonment: LatchedRepresentationAbandonment,
  ): Promise<RepresentationAbandonmentDeliveryAttemptOutcome> {
    const notice = abandonment.notice;
    const active = serializer.inFlight ?? Promise.resolve();
    const consume = async (): Promise<RepresentationAbandonmentDeliveryAttemptOutcome> => {
      const outcome = await this.#driveContext.exit(() => this.#consumeRepresentationAbandonment(notice));
      return outcome.kind === 'operational-failure' ? outcome : { kind: 'accepted', acceptance: outcome };
    };
    const promise = active.then(consume, consume);
    abandonment.delivery = { kind: 'delivering', promise };
    void promise.then(
      (outcome) => {
        if (abandonment.delivery.kind !== 'delivering' || abandonment.delivery.promise !== promise) return;
        if (outcome.kind === 'operational-failure') {
          abandonment.delivery = { kind: 'ready' };
          return;
        }
        abandonment.delivery = { kind: 'consumed', acceptance: outcome.acceptance };
        this.wake();
      },
      () => {
        if (abandonment.delivery.kind !== 'delivering' || abandonment.delivery.promise !== promise) return;
        abandonment.delivery = { kind: 'ready' };
      },
    );
    return promise;
  }

  reconcile(
    record: ProviderOperationRecord,
    preferredAuthority?: DurableProviderProxyOperationAuthority,
    signal?: AbortSignal,
  ): Promise<void> {
    const startup = this.#startupSets.get(providerProxySetKey(providerProxySetIdentityFromRecord(record)));
    if (startup !== undefined && signal !== startup.signal) {
      return Promise.reject(new ProviderOperationMutationSetClosedError());
    }
    if (!this.#canMutate()) return Promise.reject(new Error('Provider operation mutation admission is closed.'));
    return this.#admission().run(
      `provider-operation:${operationKey(record.operation)}`,
      () => {
        const key = operationKey(record.operation);
        const serializer = this.#serializerFor(key);
        if (serializer.disappearance !== null) {
          const disappearance = serializer.disappearance;
          switch (disappearance.delivery.kind) {
            case 'ready':
              return Promise.resolve();
            case 'delivering':
              return disappearance.delivery.promise.then(() => undefined);
            case 'consumed':
              break;
          }
        }
        if (serializer.abandonment !== null) {
          const abandonment = serializer.abandonment;
          switch (abandonment.delivery.kind) {
            case 'ready':
              return Promise.resolve();
            case 'delivering':
              return abandonment.delivery.promise.then(() => undefined);
            case 'consumed':
              break;
          }
        }
        if (serializer.inFlight !== null) return serializer.inFlight;
        serializer.epoch += 1;
        const abort = new AbortController();
        serializer.activeAbort = abort;
        const context: AuthorityDriveContext = {
          key,
          epoch: serializer.epoch,
          abort,
          signal: signal === undefined ? abort.signal : AbortSignal.any([abort.signal, signal]),
        };
        const running = this.#driveContext
          .run(context, () => this.#drive(record, preferredAuthority, context.signal))
          .catch((error: unknown) => {
            if (error instanceof RepresentationDriveFencedError) return;
            throw error;
          })
          .finally(() => {
            if (serializer.inFlight === running) serializer.inFlight = null;
            if (serializer.activeAbort === abort) serializer.activeAbort = null;
            if (record.phase !== 'settlement-pending' && this.#settlements.has(key)) this.wake();
          });
        serializer.inFlight = running;
        return running;
      },
      record.operation,
    );
  }

  #serializerFor(key: string): OperationSerializer {
    const existing = this.#serializers.get(key);
    if (existing !== undefined) return existing;
    const created: OperationSerializer = {
      epoch: 0,
      activeAbort: null,
      inFlight: null,
      disappearance: null,
      abandonment: null,
    };
    this.#serializers.set(key, created);
    return created;
  }

  // A reclaimed writer registers a new admission for the same database; until this reconciler is stopped, it
  // must mutate through whichever admission is registered now, never one a succession park already closed.
  #admission(): ProviderOperationMutationAdmission {
    if (this.#mutationAdmission === null || !this.#admissionClosed) {
      this.#mutationAdmission = providerOperationMutationAdmission(this.#deps.getProgressStore().getDb());
    }
    return this.#mutationAdmission;
  }

  #canMutate(): boolean {
    if (!this.#admissionClosed) return this.#admission().accepting;
    return this.#mutationAdmission?.admitted === true;
  }

  #sameDisappearanceNotice(left: ContainmentDisappearanceNotice, right: ContainmentDisappearanceNotice): boolean {
    return (
      operationKey(left.operation) === operationKey(right.operation) &&
      left.disappearanceReceipt === right.disappearanceReceipt &&
      providerProxySetIdentitiesEqual(left.setIdentity, right.setIdentity)
    );
  }

  #sameAbandonmentNotice(
    left: ProviderRepresentationAbandonmentNotice,
    right: ProviderRepresentationAbandonmentNotice,
  ): boolean {
    return (
      operationKey(left.operation) === operationKey(right.operation) &&
      providerProxySetIdentitiesEqual(left.setIdentity, right.setIdentity)
    );
  }

  async #awaitAuthority<T>(pending: Promise<T>): Promise<T> {
    const context = this.#driveContext.getStore();
    if (context === undefined) return pending;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(
          context.abort.signal.aborted
            ? new RepresentationDriveFencedError()
            : context.signal.reason instanceof Error
              ? context.signal.reason
              : new Error('Provider authority drive was aborted.'),
        );
      };
      if (context.signal.aborted) {
        onAbort();
        return;
      }
      context.signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        (value) => {
          context.signal.removeEventListener('abort', onAbort);
          try {
            this.#assertActiveDrive();
            resolve(value);
          } catch (error: unknown) {
            reject(error instanceof Error ? error : new Error(errorMessage(error)));
          }
        },
        (error: unknown) => {
          context.signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(errorMessage(error)));
        },
      );
    });
  }

  #assertActiveDrive(): void {
    const context = this.#driveContext.getStore();
    if (context === undefined) return;
    const serializer = this.#serializers.get(context.key);
    if (
      context.abort.signal.aborted ||
      serializer === undefined ||
      serializer.epoch !== context.epoch ||
      serializer.activeAbort !== context.abort
    ) {
      throw new RepresentationDriveFencedError();
    }
  }

  async #drive(
    initial: ProviderOperationRecord,
    preferredAuthority?: DurableProviderProxyOperationAuthority,
    signal?: AbortSignal,
  ): Promise<void> {
    let record: ProviderOperationRecord | null = initial;
    if (initial.phase === 'executing') {
      this.#attachments.set(operationKey(initial.operation), initial.operation);
    }
    const preferredOperationalAuthority =
      preferredAuthority !== undefined &&
      sameAuthority(initial, preferredAuthority) &&
      !providerProxyOperationControlIsHeld(preferredAuthority)
        ? preferredAuthority
        : null;
    let authority = preferredOperationalAuthority;

    for (let transitionCount = 0; transitionCount < 8 && record !== null; transitionCount += 1) {
      if (record.phase === 'local-recovery-pending') {
        record = await this.#driveLocalRecovery(record, signal ?? NEVER_ABORTS);
        continue;
      }
      if (record.lastError?.code === OPERATION_CONTROL_OUTCOME_UNKNOWN && authority === null) return;
      authority =
        authority !== null && sameAuthority(record, authority) && !providerProxyOperationControlIsHeld(authority)
          ? authority
          : this.#deps.authorityFor(record);
      if (authority === null && this.#deps.acquireAuthority !== undefined) {
        this.#pauseFailureWindow(record);
        const acquired = await this.#awaitAuthority(this.#deps.acquireAuthority(record, signal ?? NEVER_ABORTS));
        if (isTemporarilyUnavailableAcquisition(acquired)) {
          await this.#waitForAuthority(record, acquired.reason);
          return;
        }
        authority = acquired;
      }
      if (authority === null) {
        await this.#waitForAuthority(record, 'No live control authority is available for this proxy set.');
        return;
      }

      const key = operationKey(record.operation);
      let window = this.#failureWindows.get(key);
      if (window === undefined || window.phase !== record.phase) {
        window = {
          phase: record.phase,
          elapsedMs: record.phase === 'settlement-pending' ? record.settlementFailure.elapsedMs : 0,
          observedAt: this.#deps.time.monotonicNow(),
        };
        this.#failureWindows.set(key, window);
      }
      window.observedAt ??= this.#deps.time.monotonicNow();
      const permanent = permanentOperationFailure(record);
      const exhausted =
        record.phase !== 'executing' &&
        record.phase !== 'settlement-pending' &&
        window.elapsedMs >= PRE_EXECUTION_FAILURE_BOUND_MS;
      if (permanent !== null || exhausted) {
        await this.#releaseFailedOperation(
          record,
          authority,
          permanent ?? {
            kind: 'terminal-failed',
            code: OPERATION_RETRIES_EXHAUSTED,
            reason: `Provider operation ${record.phase} made no progress for ${PRE_EXECUTION_FAILURE_BOUND_MS} ms of decisive proxy failures.`,
          },
        );
        return;
      }

      if (record.phase === 'executing') {
        record = await this.#driveExecuting(record, authority);
        continue;
      }
      if (record.phase === 'prepare-pending') {
        record = await this.#drivePrepare(record, authority);
        continue;
      }
      if (record.phase === 'guardian-activation-pending') {
        record = await this.#driveGuardianActivation(record, authority);
        continue;
      }
      if (record.phase === 'proxy-activation-pending') {
        record = await this.#driveProxyActivation(record, authority);
        continue;
      }
      if (record.phase === 'prestart-cleanup-pending') {
        record = await this.#drivePrestartCleanup(record, authority);
        continue;
      }
      if (record.phase === 'activation-resolution-pending') {
        record = await this.#driveActivationResolution(record, authority);
        continue;
      }
      if (record.phase === 'settlement-pending') {
        record = await this.#driveSettlement(record, authority);
        continue;
      }
      assertNever(record);
    }
    if (record !== null) this.#schedule(TIMER_MIN_MS);
  }

  async #driveLocalRecovery(
    record: Extract<ProviderOperationRecord, { phase: 'local-recovery-pending' }>,
    signal: AbortSignal,
  ): Promise<ProviderOperationRecord | null> {
    this.#assertActiveDrive();
    const publication = this.#publications.get(operationKey(record.operation));
    if (publication !== undefined) {
      let deleted: ReturnType<typeof deleteProviderOperation>;
      try {
        this.#assertActiveDrive();
        deleted = this.#deleteRecord(record);
      } catch (error: unknown) {
        const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
        if (current === null) {
          this.#complete(record.operation, { kind: 'local-authorized', reason: record.reason });
          return null;
        }
        if (current.revision !== record.revision) return current;
        await this.#recordRetry(record, error);
        return null;
      }
      if (deleted.kind === 'conflict' && deleted.current !== null) return deleted.current;
      this.#complete(record.operation, { kind: 'local-authorized', reason: record.reason });
      return null;
    }

    try {
      const acceptance = await this.#awaitAuthority(this.#deps.recoverLocalJob(record, signal));
      if (!isProviderOperationRecoveryAcceptance(acceptance, record.operation.jobId)) {
        throw new Error(`Exact recovery did not accept provider-operation job '${record.operation.jobId}'.`);
      }
    } catch (error: unknown) {
      await this.#recordRetry(record, error);
      return null;
    }

    let deleted: ReturnType<typeof deleteProviderOperation>;
    try {
      this.#assertActiveDrive();
      deleted = this.#deleteRecord(record);
    } catch (error: unknown) {
      const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
      if (current === null) {
        this.#deps.completeLocalRecovery(record.operation.jobId);
        return null;
      }
      if (current.revision !== record.revision) return current;
      await this.#recordRetry(record, error);
      return null;
    }
    if (deleted.kind === 'conflict' && deleted.current !== null) return deleted.current;
    this.#deps.completeLocalRecovery(record.operation.jobId);
    return null;
  }

  async #drivePrepare(
    record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<ProviderOperationRecord | null> {
    const publication = this.#publications.get(operationKey(record.operation));
    if (publication === undefined || !this.#attemptMatchesRecord(record, publication.attempt)) {
      return this.#recoverPrepare(record, authority);
    }

    let result: Awaited<ReturnType<DurableProviderProxyOperationAuthority['prepareOperation']>>;
    try {
      const send = await this.#sendJournaledPrepare(record, publication.attempt, authority);
      if (send.kind !== 'sent') {
        await this.#recordRetry(record, new Error(`Provider recovery credential is ${send.kind}.`));
        return null;
      }
      result = send.result;
    } catch (error: unknown) {
      if (!providerOperationErrorIsAmbiguous(error)) {
        return this.#transition(
          record,
          this.#prepareRefusalRecord(
            record,
            providerOperationPreparePermanentRefusalSchema.parse({
              state: 'permanent-refusal',
              code: 'proxy_prepare_refused',
              disposition: 'local-fallback',
              reason: boundedPrepareRefusalReason(error),
            }),
          ),
        );
      }
      try {
        const inspected = await this.#awaitAuthority(
          authority.inspectOperation(record.operation, record.prepareAttemptKey),
        );
        if (inspected.state === 'prepared') {
          return this.#acceptPreparedEvidence(record, inspected);
        }
        if (inspected.state === 'permanent-refusal') return this.#acceptPrepareResult(record, inspected);
        if (inspected.state === 'absent' || inspected.state === 'released-never-started') {
          return this.#recoverPrepare(record, authority, inspected);
        }
        await this.#recordRetry(
          record,
          new Error(
            `${providerOperationErrorReason(error)}; proxy reports '${inspected.state}' for the ambiguous prepare.`,
          ),
        );
        return null;
      } catch (inspectionError: unknown) {
        await this.#recordRetry(
          record,
          new Error(
            `${providerOperationErrorReason(error)}; inspect failed: ${providerOperationErrorReason(inspectionError)}`,
          ),
        );
        return null;
      }
    }
    try {
      return this.#acceptPrepareResult(record, result);
    } catch (error: unknown) {
      await this.#recordRetry(record, error);
      return null;
    }
  }

  #attemptMatchesRecord(
    record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>,
    attempt: ProviderOperationPrepareAttempt,
  ): boolean {
    return (
      attempt.request.prepareAttemptNumber === record.prepareAttemptNumber &&
      attempt.prepareAttemptKey === record.prepareAttemptKey &&
      operationPrepareAttemptKey(attempt.request) === record.prepareAttemptKey &&
      operationKey(attempt.request.operation) === operationKey(record.operation)
    );
  }

  async #sendJournaledPrepare(
    record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>,
    attempt: ProviderOperationPrepareAttempt,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<
    | Readonly<{
        kind: 'sent';
        result: Awaited<ReturnType<DurableProviderProxyOperationAuthority['prepareOperation']>>;
      }>
    | Exclude<
        Awaited<ReturnType<DurableProviderProxyOperationAuthority['registerSuccessionOperation']>>,
        { kind: 'registered' }
      >
  > {
    if (!this.#attemptMatchesRecord(record, attempt)) {
      throw new Error('Provider operation prepare send is not backed by the committed journal attempt.');
    }
    const registration = await this.#awaitAuthority(authority.registerSuccessionOperation(record.operation));
    if (registration.kind !== 'registered') return registration;
    return { kind: 'sent', result: await this.#awaitAuthority(authority.prepareOperation(attempt)) };
  }

  #acceptPrepareResult(
    record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>,
    result: Awaited<ReturnType<DurableProviderProxyOperationAuthority['prepareOperation']>>,
  ): ProviderOperationRecord | null {
    if (result.state === 'permanent-refusal') {
      if (result.reason.startsWith('provider_host_fingerprint_mismatch:'))
        this.#deps.onError?.(`Provider placement refused job=${record.operation.jobId}: ${result.reason}`);
      return this.#transition(record, this.#prepareRefusalRecord(record, result));
    }
    if (result.state === 'capacity') {
      return this.#transition(record, this.#toLocalRecoveryPending(record, result.reason, this.#deps.time.now()));
    }
    return this.#acceptPreparedEvidence(record, result);
  }

  #acceptPreparedEvidence(
    record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>,
    evidence: Readonly<{
      reservation: string;
      providerRoot: Readonly<{ pid: number; incarnation: ProcessIncarnation }>;
      jointContainmentReceipt: string;
    }>,
  ): ProviderOperationRecord | null {
    return this.#transition(
      record,
      providerOperationRecordSchema.parse({
        version: record.version,
        operation: record.operation,
        jobLaunchEventSeq: record.jobLaunchEventSeq,
        locator: record.locator,
        prepareAttemptNumber: record.prepareAttemptNumber,
        prepareAttemptKey: record.prepareAttemptKey,
        phase: 'guardian-activation-pending',
        reservation: evidence.reservation,
        providerRoot: evidence.providerRoot,
        jointContainmentReceipt: evidence.jointContainmentReceipt,
        revision: record.revision + 1,
        retryNotBeforeMs: this.#deps.time.now(),
        retryCount: 0,
        lastError: null,
      }),
    );
  }

  async #recoverPrepare(
    record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>,
    authority: DurableProviderProxyOperationAuthority,
    knownInspection?: Extract<
      Awaited<ReturnType<DurableProviderProxyOperationAuthority['inspectOperation']>>,
      { state: 'absent' | 'released-never-started' }
    >,
  ): Promise<ProviderOperationRecord | null> {
    try {
      const inspected =
        knownInspection ??
        (await this.#awaitAuthority(authority.inspectOperation(record.operation, record.prepareAttemptKey)));
      if (inspected.state === 'prepared') return this.#acceptPreparedEvidence(record, inspected);
      if (inspected.state === 'permanent-refusal') return this.#acceptPrepareResult(record, inspected);
      if (inspected.state === 'preparing') {
        await this.#recordRetry(record, new Error('Proxy still reports the journaled prepare attempt as preparing.'));
        return null;
      }
      if (inspected.state !== 'absent' && inspected.state !== 'released-never-started') {
        await this.#recordRetry(
          record,
          new Error(`Proxy reported incompatible state '${inspected.state}' for a prepare-pending operation.`),
        );
        return null;
      }

      const released =
        inspected.state === 'released-never-started'
          ? inspected
          : await this.#awaitAuthority(
              authority.cancelOperation(record.operation, record.prepareAttemptNumber, record.prepareAttemptKey),
            );
      if (
        operationKey(released.operation) !== operationKey(record.operation) ||
        released.prepareAttemptNumber !== record.prepareAttemptNumber ||
        released.prepareAttemptKey !== record.prepareAttemptKey
      ) {
        throw new Error('Cancellation acknowledgement did not fence the journaled prepare attempt.');
      }
      this.#failureWindows.delete(operationKey(record.operation));

      const materialized = await this.#awaitAuthority(Promise.resolve(this.#deps.materializePrepare(record)));
      if (materialized.state === 'permanent-refusal') {
        return this.#transition(record, this.#prepareRefusalRecord(record, materialized));
      }
      const nextAttemptNumber = record.prepareAttemptNumber + 1;
      if (!Number.isSafeInteger(nextAttemptNumber))
        throw new Error('Provider operation prepare attempts are exhausted.');
      const attempt = providerOperationPrepareAttempt(
        authority,
        record.operation,
        materialized.prepared,
        nextAttemptNumber,
      );
      const rotated = providerOperationRecordSchema.parse({
        ...record,
        prepareAttemptNumber: nextAttemptNumber,
        prepareAttemptKey: attempt.prepareAttemptKey,
        revision: record.revision + 1,
        retryNotBeforeMs: this.#deps.time.now(),
        retryCount: record.retryCount,
        lastError: null,
      });
      if (rotated.phase !== 'prepare-pending') throw new Error('Prepare attempt rotation failed validation.');

      const rotation = compareAndSwapProviderOperation(this.#deps.getProgressStore().getDb(), record, rotated);
      if (rotation.kind === 'conflict') return rotation.current;
      this.#recordPollProgress(record, rotation.record);

      try {
        const send = await this.#sendJournaledPrepare(rotated, attempt, authority);
        if (send.kind !== 'sent') {
          await this.#recordRetry(rotated, new Error(`Provider recovery credential is ${send.kind}.`));
          return null;
        }
        return this.#acceptPrepareResult(rotated, send.result);
      } catch (error: unknown) {
        if (!providerOperationErrorIsAmbiguous(error)) {
          return this.#transition(
            rotated,
            this.#prepareRefusalRecord(
              rotated,
              providerOperationPreparePermanentRefusalSchema.parse({
                state: 'permanent-refusal',
                code: 'proxy_prepare_refused',
                disposition: 'local-fallback',
                reason: boundedPrepareRefusalReason(error),
              }),
            ),
          );
        }
        await this.#recordRetry(rotated, error);
        return null;
      }
    } catch (error: unknown) {
      await this.#recordRetry(record, error);
      return null;
    }
  }

  #prepareRefusalRecord(
    record: Extract<ProviderOperationRecord, { phase: 'prepare-pending' }>,
    refusal: ProviderOperationPreparePermanentRefusal,
  ): Extract<ProviderOperationRecord, { phase: 'prestart-cleanup-pending' }> {
    if (refusal.disposition !== 'terminal-failure') {
      return this.#prestartCleanupRecord(record, { kind: 'local-authorized', reason: refusal.reason });
    }
    const directive = { kind: 'terminal-failed', code: refusal.code, reason: refusal.reason } as const;
    return refusal.code === 'provider_host_unserviceable'
      ? this.#prestartCleanupRecord(
          record,
          directive,
          providerHostUnserviceableLastError(refusal, this.#deps.time.now()),
        )
      : this.#prestartCleanupRecord(record, directive);
  }

  async #driveGuardianActivation(
    record: Extract<ProviderOperationRecord, { phase: 'guardian-activation-pending' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<ProviderOperationRecord | null> {
    try {
      const result = await this.#awaitAuthority(
        authority.authorizeOperation(record.operation, {
          reservation: record.reservation,
          providerRoot: record.providerRoot,
          jointContainmentReceipt: record.jointContainmentReceipt,
        }),
      );
      return this.#transition(
        record,
        providerOperationRecordSchema.parse({
          ...record,
          phase: 'proxy-activation-pending',
          jointActivationReceipt: result.jointActivationReceipt,
          revision: record.revision + 1,
          retryNotBeforeMs: this.#deps.time.now(),
          retryCount: 0,
          lastError: null,
        }),
      );
    } catch (error: unknown) {
      if (providerOperationErrorIsAmbiguous(error)) {
        await this.#recordRetry(record, error);
        return null;
      }
      return this.#transition(
        record,
        this.#prestartCleanupRecord(
          record,
          {
            kind: 'local-authorized',
            reason: 'Guardian authorization was refused before proxy activation.',
          },
          {
            observedAtMs: this.#deps.time.now(),
            code: providerOperationErrorCode(error),
            message: providerOperationErrorReason(error),
          },
        ),
      );
    }
  }

  async #driveProxyActivation(
    record: Extract<ProviderOperationRecord, { phase: 'proxy-activation-pending' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<ProviderOperationRecord | null> {
    let activationOutcome: Awaited<ReturnType<DurableProviderProxyOperationAuthority['activatePreparedOperation']>>;
    try {
      activationOutcome = await this.#awaitAuthority(
        authority.activatePreparedOperation(record.operation, {
          reservation: record.reservation,
          jointContainmentReceipt: record.jointContainmentReceipt,
          jointActivationReceipt: record.jointActivationReceipt,
        }),
      );
    } catch (error: unknown) {
      if (providerOperationErrorIsAmbiguous(error)) {
        await this.#recordRetry(record, error);
        return null;
      }
      return this.#transition(
        record,
        this.#activationResolutionRecord(
          record,
          {
            kind: 'local-authorized',
            reason: 'The proxy proved that semantic execution never began.',
          },
          {
            observedAtMs: this.#deps.time.now(),
            code: providerOperationErrorCode(error),
            message: providerOperationErrorReason(error),
          },
        ),
      );
    }
    if (activationOutcome.state === 'released-never-started') {
      return this.#transition(
        record,
        this.#prestartCleanupRecord(record, {
          kind: 'local-authorized',
          reason: 'The proxy proved that semantic execution never began.',
        }),
      );
    }
    if (activationOutcome.state === 'released-activation-indeterminate') {
      return this.#transition(
        record,
        this.#activationResolutionRecord(
          record,
          {
            kind: 'local-authorized',
            reason: 'The proxy proved that semantic execution never began.',
          },
          {
            observedAtMs: this.#deps.time.now(),
            code: 'activation_indeterminate',
            message: 'The proxy released an activation whose start boundary could not be proven.',
          },
        ),
      );
    }
    try {
      return await this.#commitExecuting(record, activationOutcome);
    } catch (error: unknown) {
      const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
      if (current?.phase === 'executing') return current;
      if (current !== null && current.revision !== record.revision) return current;
      if (error instanceof ActivationAckInvalidError) {
        await this.#releaseFailedOperation(record, authority, {
          kind: 'terminal-failed',
          code: error.code,
          reason: error.message,
        });
        return null;
      }
      await this.#recordRetry(record, error);
      return null;
    }
  }

  async #driveActivationResolution(
    record: Extract<ProviderOperationRecord, { phase: 'activation-resolution-pending' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<ProviderOperationRecord | null> {
    let inspected: Awaited<ReturnType<DurableProviderProxyOperationAuthority['inspectOperation']>>;
    try {
      inspected = await this.#awaitAuthority(authority.inspectOperation(record.operation, record.prepareAttemptKey));
    } catch (error: unknown) {
      await this.#recordRetry(record, error);
      return null;
    }

    if (
      inspected.state === 'prepared' ||
      inspected.state === 'released-never-started' ||
      (inspected.state === 'releasing' && inspected.releaseKind === 'never-started')
    ) {
      return this.#transition(record, this.#prestartCleanupRecord(record, record.onNeverStarted));
    }
    if (inspected.state === 'released-activation-indeterminate') {
      try {
        return this.#terminalize(record, this.#stopAbortDirective(record) ?? record.activationIndeterminate);
      } catch (error: unknown) {
        await this.#recordRetry(record, error);
        return null;
      }
    }
    if (inspected.state === 'absent') {
      try {
        const released = await this.#awaitAuthority(
          authority.cancelOperation(record.operation, record.prepareAttemptNumber, record.prepareAttemptKey),
        );
        const cleanup = this.#prestartCleanupRecord(record, record.onNeverStarted);
        const verdict = providerOperationTerminationVerdict(cleanup, {
          kind: 'released-never-started',
          operation: released.operation,
          prepareAttemptNumber: released.prepareAttemptNumber,
          prepareAttemptKey: released.prepareAttemptKey,
        });
        if (verdict.kind !== 'released-never-started') {
          throw new Error('Cancellation acknowledgement did not match the journal attempt.');
        }
        return this.#transition(record, cleanup);
      } catch (error: unknown) {
        await this.#recordRetry(record, error);
        return null;
      }
    }
    if (inspected.state === 'released-after-terminal' || inspected.state === 'releasing') {
      await this.#recordRetry(record, new Error('Remote release is pending; the proxy retains operation ownership.'));
      return null;
    }
    if (inspected.state === 'preparing') {
      await this.#recordRetry(record, new Error('Proxy still reports the operation as preparing.'));
      return null;
    }
    if (inspected.state === 'started-awaiting-publication' && record.onNeverStarted.kind === 'terminal-aborted') {
      try {
        await this.#awaitAuthority(authority.buildOperationControl(record.operation).stop(record.onNeverStarted.cause));
        const stopped = await this.#awaitAuthority(
          authority.inspectOperation(record.operation, record.prepareAttemptKey),
        );
        if (stopped.state === 'released-activation-indeterminate') {
          return this.#terminalize(record, record.onNeverStarted);
        }
        await this.#recordRetry(
          record,
          new OperationNoProgressError('Unpublished provider stop has not released the operation.'),
        );
      } catch (error: unknown) {
        await this.#recordRetry(record, error);
      }
      return null;
    }

    try {
      const activationOutcome = await this.#awaitAuthority(
        authority.activatePreparedOperation(record.operation, {
          reservation: record.reservation,
          jointContainmentReceipt: record.jointContainmentReceipt,
          jointActivationReceipt: record.jointActivationReceipt,
        }),
      );
      if (activationOutcome.state === 'released-never-started') {
        return this.#transition(record, this.#prestartCleanupRecord(record, record.onNeverStarted));
      }
      if (activationOutcome.state === 'released-activation-indeterminate') {
        return this.#terminalize(record, this.#stopAbortDirective(record) ?? record.activationIndeterminate);
      }
      return await this.#commitExecuting(record, activationOutcome);
    } catch (error: unknown) {
      const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
      if (current?.phase === 'executing') return current;
      if (current !== null && current.revision !== record.revision) return current;
      if (error instanceof ActivationAckInvalidError) {
        await this.#releaseFailedOperation(record, authority, {
          kind: 'terminal-failed',
          code: error.code,
          reason: error.message,
        });
        return null;
      }
      await this.#recordRetry(record, error);
      return null;
    }
  }

  async #drivePrestartCleanup(
    record: Extract<ProviderOperationRecord, { phase: 'prestart-cleanup-pending' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<ProviderOperationRecord | null> {
    try {
      const released = await this.#awaitAuthority(
        authority.cancelOperation(record.operation, record.prepareAttemptNumber, record.prepareAttemptKey),
      );
      const verdict = providerOperationTerminationVerdict(record, {
        kind: 'released-never-started',
        operation: released.operation,
        prepareAttemptNumber: released.prepareAttemptNumber,
        prepareAttemptKey: released.prepareAttemptKey,
      });
      if (verdict.kind !== 'released-never-started') {
        await this.#recordRetry(
          record,
          new Error('Cancellation acknowledgement did not match the journal attempt.'),
          providerProxyOperationControlIsHeld(authority),
        );
        return null;
      }
      if (record.afterRelease.kind !== 'local-authorized') {
        return this.#terminalize(record, record.afterRelease);
      }
      return this.#transition(
        record,
        this.#toLocalRecoveryPending(record, record.afterRelease.reason, this.#deps.time.now()),
      );
    } catch (error: unknown) {
      await this.#recordRetry(record, error, providerProxyOperationControlIsHeld(authority));
      return null;
    }
  }

  #terminalize(
    record: ProviderOperationRecord,
    directive: Extract<ProviderOperationAfterReleaseDirective, { kind: 'terminal-failed' | 'terminal-aborted' }>,
  ): ProviderOperationRecord | null {
    this.#assertActiveDrive();
    this.#settleBindingOrThrow(record.operation);
    this.#releaseStartupAndRetireBindingOrThrow(record);
    const result = this.#deps.terminalization.terminalize(record, directive);
    if (result.kind === 'conflict') return result.current;
    this.#completeTerminalized(record);
    return null;
  }

  async #driveSettlement(
    record: Extract<ProviderOperationRecord, { phase: 'settlement-pending' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<ProviderOperationRecord | null> {
    try {
      if (record.settlementFailure.containmentRequested)
        this.#deps.requestContainment(authority.setIdentity, {
          kind: 'settlement-retries-exhausted',
          operation: record.operation,
        });
      const released = await this.#awaitAuthority(
        authority.settleOperation(record.operation, record.terminalProviderSeq),
      );
      const verdict = providerOperationTerminationVerdict(record, {
        kind: 'released-after-terminal',
        settledThroughProviderSeq: released.settledThroughProviderSeq,
      });
      if (verdict.kind !== 'released-after-terminal') {
        await this.#recordSettlementFailure(
          record,
          authority,
          new Error('Settlement acknowledgement did not cover the terminal watermark.'),
        );
        return null;
      }
      const deleted = this.#deleteSettledOperation(record);
      if (deleted.kind === 'conflict' && deleted.current !== null) return deleted.current;
      this.#settlements.delete(operationKey(record.operation));
      this.#completeTerminalized(record);
      return null;
    } catch (error: unknown) {
      await this.#recordSettlementFailure(record, authority, error);
      return null;
    }
  }

  async #recordSettlementFailure(
    record: Extract<ProviderOperationRecord, { phase: 'settlement-pending' }>,
    authority: DurableProviderProxyOperationAuthority,
    error: unknown,
  ): Promise<void> {
    const now = this.#deps.time.now();
    const window = this.#failureWindows.get(operationKey(record.operation));
    const observedAt = this.#deps.time.monotonicNow();
    const elapsedMs =
      record.settlementFailure.elapsedMs +
      (window?.observedAt === null || window === undefined ? 0 : Math.max(0, Number(observedAt - window.observedAt)));
    if (window !== undefined) {
      window.elapsedMs = elapsedMs;
      window.observedAt = observedAt;
    }
    const containmentRequested =
      record.settlementFailure.containmentRequested || elapsedMs >= PRE_EXECUTION_FAILURE_BOUND_MS;
    const next = this.#transition(
      record,
      providerOperationRecordSchema.parse({
        ...record,
        settlementFailure: { elapsedMs, observedAtMs: now, containmentRequested },
        revision: record.revision + 1,
        retryCount: record.retryCount + 1,
        retryNotBeforeMs: now + retryDelayMs(record.retryCount),
        lastError: {
          observedAtMs: now,
          code: providerOperationErrorCode(error),
          message: providerOperationErrorReason(error),
        },
      }),
    );
    if (next !== null) this.#schedule(retryDelayMs(record.retryCount));
    if (next?.phase === 'settlement-pending' && containmentRequested)
      this.#deps.requestContainment(authority.setIdentity, {
        kind: 'settlement-retries-exhausted',
        operation: next.operation,
      });
  }

  async #consumeContainmentDisappearance(
    notice: ContainmentDisappearanceNotice,
  ): Promise<
    ContainmentDisappearanceAcceptance | Extract<DisappearanceDeliveryAttemptOutcome, { kind: 'operational-failure' }>
  > {
    for (;;) {
      const record = readProviderOperation(this.#deps.getProgressStore().getDb(), notice.operation);
      if (record === null) {
        return { kind: 'accepted', operation: notice.operation, disposition: 'record-absent' };
      }
      if (!providerProxySetIdentitiesEqual(providerProxySetIdentityFromRecord(record), notice.setIdentity)) {
        throw new Error('containment_disappearance_record_identity_mismatch');
      }
      if (record.phase === 'settlement-pending') {
        const deleted = this.#deleteSettledOperation(record);
        if (deleted.kind === 'conflict' && deleted.current !== null) continue;
        this.#settlements.delete(operationKey(record.operation));
        this.#completeTerminalized(record);
        return { kind: 'accepted', operation: notice.operation, disposition: 'settlement-deleted' };
      }
      if (
        record.phase === 'proxy-activation-pending' ||
        record.phase === 'activation-resolution-pending' ||
        record.phase === 'executing' ||
        permanentOperationFailure(record) !== null
      ) {
        const fallback =
          record.phase === 'activation-resolution-pending'
            ? record.activationIndeterminate
            : record.phase === 'proxy-activation-pending'
              ? {
                  kind: 'terminal-failed' as const,
                  code: 'activation_indeterminate',
                  reason: `Provider containment disappeared after activation may have begun (${notice.disappearanceReceipt}).`,
                }
              : {
                  kind: 'terminal-failed' as const,
                  code: 'provider_lost',
                  reason: 'The provider became unavailable, so this job stopped before completion. Retry the job.',
                };
        const directive =
          this.#stopAbortDirective(record) ??
          permanentOperationFailure(record) ??
          this.#rekeyRefusalDirective(record) ??
          fallback;
        const terminalized = await this.#terminalizeDisappearance(record, directive);
        if (terminalized.kind === 'operational-failure') return terminalized;
        if (terminalized.kind === 'conflict') continue;
        this.#completeTerminalized(record);
        return { kind: 'accepted', operation: notice.operation, disposition: 'terminalization-committed' };
      }
      if (record.phase === 'prestart-cleanup-pending' && record.afterRelease.kind !== 'local-authorized') {
        const terminalized = await this.#terminalizeDisappearance(record, record.afterRelease);
        if (terminalized.kind === 'operational-failure') return terminalized;
        if (terminalized.kind === 'conflict') continue;
        this.#completeTerminalized(record);
        return { kind: 'accepted', operation: notice.operation, disposition: 'terminalization-committed' };
      }
      if (record.phase === 'local-recovery-pending') {
        return { kind: 'accepted', operation: notice.operation, disposition: 'local-recovery-committed' };
      }
      const reason =
        record.phase === 'prestart-cleanup-pending' && record.afterRelease.kind === 'local-authorized'
          ? record.afterRelease.reason
          : `Remote start is impossible because the exact provider containment disappeared (${notice.disappearanceReceipt}).`;
      const transitioned = this.#transition(
        record,
        this.#toLocalRecoveryPending(record, reason, this.#deps.time.now()),
      );
      if (transitioned?.phase !== 'local-recovery-pending') continue;
      return { kind: 'accepted', operation: notice.operation, disposition: 'local-recovery-committed' };
    }
  }

  async #consumeRepresentationAbandonment(
    notice: ProviderRepresentationAbandonmentNotice,
  ): Promise<
    | ProviderRepresentationAbandonmentAcceptance
    | Extract<RepresentationAbandonmentDeliveryAttemptOutcome, { kind: 'operational-failure' }>
  > {
    const directive: ProviderOperationTerminalDirective = {
      kind: 'terminal-failed',
      code: 'coral_representation_abandoned',
      reason:
        'Coral released its representation of this provider operation without observing the process stop. Verify the process externally.',
    };
    for (;;) {
      const record = readProviderOperation(this.#deps.getProgressStore().getDb(), notice.operation);
      if (record === null) {
        return { kind: 'accepted', operation: notice.operation, disposition: 'record-absent' };
      }
      if (!providerProxySetIdentitiesEqual(providerProxySetIdentityFromRecord(record), notice.setIdentity)) {
        throw new Error('provider_representation_abandonment_record_identity_mismatch');
      }
      if (record.phase === 'settlement-pending') {
        const deleted = this.#deleteSettledOperation(record);
        if (deleted.kind === 'conflict' && deleted.current !== null) continue;
        this.#settlements.delete(operationKey(record.operation));
        this.#completeTerminalized(record);
        return { kind: 'accepted', operation: notice.operation, disposition: 'settlement-deleted' };
      }
      if (record.phase === 'local-recovery-pending') {
        return { kind: 'accepted', operation: notice.operation, disposition: 'local-recovery-committed' };
      }
      const terminalized = await this.#terminalizeAbandonment(record, this.#rekeyRefusalDirective(record) ?? directive);
      if (terminalized.kind === 'operational-failure') return terminalized;
      if (terminalized.kind === 'conflict') continue;
      this.#completeTerminalized(record);
      return { kind: 'accepted', operation: notice.operation, disposition: 'terminalization-committed' };
    }
  }

  #terminalizeDisappearance(
    record: ProviderOperationRecord,
    directive: ProviderOperationTerminalDirective,
  ): Promise<
    | ProviderOperationTerminalizationResult
    | Extract<DisappearanceDeliveryAttemptOutcome, { kind: 'operational-failure' }>
  > {
    this.#settleBindingOrThrow(record.operation);
    this.#releaseStartupAndRetireBindingOrThrow(record);
    return new Promise((resolve, reject) => {
      const turn = this.#deps.recoveryDispatcher.begin(
        'disappearance-delivery',
        { operation: record.operation, setIdentity: providerProxySetIdentityFromRecord(record) },
        {
          evidence: (value) => resolve(value as ProviderOperationTerminalizationResult),
          retry: ({ incident }) =>
            resolve({
              kind: 'operational-failure',
              code: 'disappearance_consumer_unavailable',
              reason: boundedReleaseFailureReason(incident),
            }),
          fatal: reject,
          cancel: reject,
        },
      );
      turn.start({
        sourceId: 'terminalization',
        producerId: 'disappearance-terminalization',
        input: {
          record,
          directive: this.#withProviderProxySetReference(directive, providerProxySetIdentityFromRecord(record)),
        },
      });
    });
  }

  #terminalizeAbandonment(
    record: ProviderOperationRecord,
    directive: ProviderOperationTerminalDirective,
  ): Promise<
    | ProviderOperationTerminalizationResult
    | Extract<RepresentationAbandonmentDeliveryAttemptOutcome, { kind: 'operational-failure' }>
  > {
    this.#settleBindingOrThrow(record.operation);
    this.#releaseStartupAndRetireBindingOrThrow(record);
    return new Promise((resolve, reject) => {
      const turn = this.#deps.recoveryDispatcher.begin(
        'representation-abandonment-delivery',
        { operation: record.operation, setIdentity: providerProxySetIdentityFromRecord(record) },
        {
          evidence: (value) => resolve(value as ProviderOperationTerminalizationResult),
          retry: ({ incident }) =>
            resolve({
              kind: 'operational-failure',
              code: 'representation_abandonment_consumer_unavailable',
              reason: boundedReleaseFailureReason(incident),
            }),
          fatal: reject,
          cancel: reject,
        },
      );
      turn.start({
        sourceId: 'terminalization',
        producerId: 'disappearance-terminalization',
        input: {
          record,
          directive: this.#withProviderProxySetReference(directive, providerProxySetIdentityFromRecord(record)),
        },
      });
    });
  }

  #withProviderProxySetReference(
    directive: ProviderOperationTerminalDirective,
    identity: ProviderProxySetIdentity,
  ): ProviderOperationTerminalDirective {
    if (directive.kind === 'terminal-aborted') return directive;
    const reference = providerProxySetReference(identity);
    if (directive.reason.includes(`Reference: ${reference}.`)) return directive;
    return { ...directive, reason: `${directive.reason} Reference: ${reference}.` };
  }

  async #commitExecuting(
    record: Extract<ProviderOperationRecord, { phase: 'proxy-activation-pending' | 'activation-resolution-pending' }>,
    activationAck: Extract<ProxyOperationActivationOutcome, { state: 'executing' }>,
  ): Promise<Extract<ProviderOperationRecord, { phase: 'executing' }>> {
    this.#assertActiveDrive();
    if (activationAck.committedThroughProviderSeq !== 0) {
      throw new ActivationAckInvalidError('A fresh activation acknowledgement must begin at provider watermark zero.');
    }
    const validated = providerOperationRecordSchema.safeParse({
      version: record.version,
      operation: record.operation,
      jobLaunchEventSeq: record.jobLaunchEventSeq,
      locator: record.locator,
      prepareAttemptNumber: record.prepareAttemptNumber,
      prepareAttemptKey: record.prepareAttemptKey,
      reservation: record.reservation,
      providerRoot: record.providerRoot,
      jointContainmentReceipt: record.jointContainmentReceipt,
      jointActivationReceipt: record.jointActivationReceipt,
      phase: 'executing',
      activationAck,
      committedThroughProviderSeq: 0,
      controlIntent:
        record.phase === 'activation-resolution-pending' && record.onNeverStarted.kind === 'terminal-aborted'
          ? {
              kind: 'stop',
              cause: record.onNeverStarted.cause,
              requestedAt: record.onNeverStarted.requestedAt,
            }
          : { kind: 'run' },
      revision: record.revision + 1,
      retryNotBeforeMs: this.#deps.time.now(),
      retryCount: 0,
      lastError: null,
    });
    if (!validated.success) throw new ActivationAckInvalidError(validated.error.message);
    const next = validated.data;
    if (next.phase !== 'executing') throw new Error('Executing journal transition failed validation.');

    const progressStore = this.#deps.getProgressStore();
    const launch = readProviderOperationJobLaunch(progressStore, record.operation.jobId, record.jobLaunchEventSeq);
    const status = progressStore.readStatus(record.operation.jobId);
    if (
      status === null ||
      status.execution !== launch.execution ||
      status.finishing === true ||
      isTerminalPhase(status.phase)
    ) {
      throw new Error('Provider operation runtime publication lacks matching durable job metadata.');
    }
    if (launch.provider !== activationAck.hostRef.provider) {
      throw new ActivationAckInvalidError('Activation acknowledgement provider does not match the durable job launch.');
    }
    let updated = false;
    progressStore.commit((commit) => {
      const result = compareAndSwapProviderOperation(progressStore.getDb(), record, next);
      if (result.kind === 'conflict') {
        return undefined;
      }
      updated = true;
      commit.append({
        type: 'job.execution.started',
        stream: { kind: 'job', id: record.operation.jobId },
        namespace: launch.backendNamespace,
        project: status.projectRoot,
        refs: buildJobEventRefs({ jobId: record.operation.jobId }),
        body: {
          execution: launch.execution,
          transport: 'app-server',
          startedAt: activationAck.startedAt,
          providerMeta: {
            provider: activationAck.hostRef.provider,
            leaseState: 'acquired',
            hostRef: activationAck.hostRef,
          },
        },
      });
      return undefined;
    });

    if (!updated) {
      const current = readProviderOperation(progressStore.getDb(), record.operation);
      if (current?.phase === 'executing') {
        return current;
      }
      throw new Error('Provider operation journal changed before execution could be committed.');
    }

    this.#recordPollProgress(record, next);
    return next;
  }

  async #driveExecuting(
    record: Extract<ProviderOperationRecord, { phase: 'executing' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<ProviderOperationRecord | null> {
    const key = operationKey(record.operation);
    this.#attachments.set(key, record.operation);
    const retryOwnership: ProviderOperationRetryOwnership = {
      retryCount: record.retryCount,
      retryNotBeforeMs: record.retryNotBeforeMs,
      lastError: record.lastError,
    };
    const attempt = await this.#attemptExecutingAttachment(record, authority);
    if (attempt.kind === 'retry-recorded') return null;
    if (attempt.kind === 'advanced') {
      this.#attachments.delete(key);
      this.#deps.registry.settled(record.operation);
      if (attempt.current === null) {
        const release = this.#deps.releaseStartupOwnership(record.operation);
        if (release.kind !== 'transferred') {
          this.#retireBindingOrThrow(record.operation);
        }
      }
      return attempt.current;
    }
    if (attempt.kind === 'operation-absent') {
      this.#attachments.delete(key);
      return this.#terminalize(
        record,
        this.#rekeyRefusalDirective(record) ??
          this.#stopAbortDirective(record) ?? {
            kind: 'terminal-failed',
            code: 'provider_lost',
            reason: 'The provider proxy proved that the committed operation is absent.',
          },
      );
    }

    if (attempt.record.controlIntent.kind === 'rekey-refusal-containment') {
      return this.#completeExecutingAttachment(record, retryOwnership, false);
    }

    const registration = this.#registerExecuting(attempt.record, authority);
    if (registration.kind === 'rekey-refused') return registration.current;
    if (registration.kind === 'already-settled') {
      const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
      if (current?.phase === 'executing') {
        await this.#recordRetry(current, new Error('Operation settlement preceded local ownership binding.'));
        return null;
      }
      if (current === null) {
        const release = this.#deps.releaseStartupOwnership(record.operation);
        if (release.kind !== 'transferred') {
          this.#retireBindingOrThrow(record.operation);
        }
      }
      return current;
    }
    return this.#completeExecutingAttachment(record, retryOwnership, true);
  }

  async #attemptExecutingAttachment(
    record: Extract<ProviderOperationRecord, { phase: 'executing' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<ExecutingAttachmentAttempt> {
    const key = operationKey(record.operation);
    try {
      const result = await this.#awaitAuthority(
        authority.attachOperation(record.operation, record.committedThroughProviderSeq),
      );
      if (result.state === 'operation-absent') {
        if (operationKey(result.operation) !== key) {
          throw new Error('Operation-absent proof named a different operation.');
        }
        return { kind: 'operation-absent' };
      }
      if (result.replayFromProviderSeq !== record.committedThroughProviderSeq + 1) {
        throw new Error('Attachment reply named a different replay boundary.');
      }

      const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
      const attachedRecord = current?.phase === 'executing' ? current : record;
      if (attachedRecord.controlIntent.kind !== 'run') {
        await this.#awaitAuthority(
          authority.buildOperationControl(attachedRecord.operation).stop(attachedRecord.controlIntent.cause),
        );
      }
      return current?.phase === 'executing' || current === null
        ? { kind: 'attached', record: attachedRecord }
        : { kind: 'advanced', current };
    } catch (error: unknown) {
      const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
      if (current?.phase !== 'executing') {
        return { kind: 'advanced', current };
      }
      await this.#recordRetry(current, error);
      return { kind: 'retry-recorded' };
    }
  }

  async #completeExecutingAttachment(
    record: Extract<ProviderOperationRecord, { phase: 'executing' }>,
    retryOwnership: ProviderOperationRetryOwnership,
    completePublication: boolean,
  ): Promise<ProviderOperationRecord | null> {
    const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
    if (current?.phase === 'executing' && current.controlIntent.kind === 'stop') {
      await this.#recordRetry(
        current,
        Object.assign(new Error('The provider stop is pending; waiting for terminal or absence evidence.'), {
          code: 'provider_stop_pending',
        }),
      );
      if (completePublication) this.#complete(record.operation, { kind: 'remote-executing' });
      return null;
    }
    const result = completeExecutingProviderOperationAttachment(
      this.#deps.getProgressStore().getDb(),
      record.operation,
      retryOwnership,
      this.#deps.time.now(),
    );
    switch (result.kind) {
      case 'completed':
      case 'already-completed': {
        this.#observeKnownChange(operationKey(record.operation), null, result.kind === 'completed');
        this.#attachments.delete(operationKey(record.operation));
        if (completePublication) this.#complete(record.operation, { kind: 'remote-executing' });
        return null;
      }
      case 'advanced':
        this.#attachments.delete(operationKey(record.operation));
        this.#deps.registry.settled(record.operation);
        if (result.current === null) {
          const release = this.#deps.releaseStartupOwnership(record.operation);
          if (release.kind !== 'transferred') {
            this.#retireBindingOrThrow(record.operation);
          }
        }
        return result.current;
      case 'retry-superseded':
        return null;
    }
  }

  #registerExecuting(
    record: Extract<ProviderOperationRecord, { phase: 'executing' }>,
    authority: DurableProviderProxyOperationAuthority,
  ): ExecutingRegistration {
    this.#assertActiveDrive();
    const launch = readProviderOperationJobLaunch(
      this.#deps.getProgressStore(),
      record.operation.jobId,
      record.jobLaunchEventSeq,
    );
    const cleanup = providerOperationCleanupIdentity(launch);
    const control = authority.buildOperationControl(record.operation);
    const binding = this.#deps.binding.commitProviderOperationBinding(record.operation);
    if (binding.kind === 'already-settled') return { kind: 'already-settled' };
    if (binding.kind === 'refused') {
      return {
        kind: 'rekey-refused',
        current: this.#recordRekeyRefusalContainment(record, binding.reason),
      };
    }
    if (this.#publications.has(operationKey(record.operation))) {
      this.#deps.registry.activate(record, control, cleanup);
    } else {
      this.#deps.registry.attach(record, control, cleanup);
    }
    return { kind: 'registered' };
  }

  #prestartCleanupRecord(
    record: ProviderOperationRecord,
    afterRelease: ProviderOperationAfterReleaseDirective,
    lastError: ProviderOperationRecord['lastError'] = record.lastError,
  ): Extract<ProviderOperationRecord, { phase: 'prestart-cleanup-pending' }> {
    const next = providerOperationRecordSchema.parse({
      version: record.version,
      operation: record.operation,
      jobLaunchEventSeq: record.jobLaunchEventSeq,
      locator: record.locator,
      prepareAttemptNumber: record.prepareAttemptNumber,
      prepareAttemptKey: record.prepareAttemptKey,
      phase: 'prestart-cleanup-pending',
      cleanupIntent: 'release-never-started',
      afterRelease,
      revision: record.revision + 1,
      retryNotBeforeMs: this.#deps.time.now(),
      retryCount: 0,
      lastError,
    });
    if (next.phase !== 'prestart-cleanup-pending') {
      throw new Error('Prestart cleanup journal transition failed validation.');
    }
    return next;
  }

  #toLocalRecoveryPending(
    record: ProviderOperationRecord,
    reason: string,
    nowMs: number,
  ): Extract<ProviderOperationRecord, { phase: 'local-recovery-pending' }> {
    const boundedReason = reason.trim() || 'Provider operation authorized local recovery.';
    const next = providerOperationRecordSchema.parse({
      version: record.version,
      operation: record.operation,
      jobLaunchEventSeq: record.jobLaunchEventSeq,
      locator: record.locator,
      prepareAttemptNumber: record.prepareAttemptNumber,
      prepareAttemptKey: record.prepareAttemptKey,
      phase: 'local-recovery-pending',
      recoveryIntent: 'recover-local',
      reason: boundedReason.slice(0, 4_096),
      revision: record.revision + 1,
      retryNotBeforeMs: nowMs,
      retryCount: 0,
      lastError: null,
    });
    if (next.phase !== 'local-recovery-pending') {
      throw new Error('Local recovery journal transition failed validation.');
    }
    return next;
  }

  #activationResolutionRecord(
    record: Extract<ProviderOperationRecord, { phase: 'proxy-activation-pending' | 'activation-resolution-pending' }>,
    onNeverStarted: ProviderOperationNeverStartedDirective,
    lastError: ProviderOperationRecord['lastError'],
  ): Extract<ProviderOperationRecord, { phase: 'activation-resolution-pending' }> {
    const next = providerOperationRecordSchema.parse({
      ...record,
      phase: 'activation-resolution-pending',
      onNeverStarted,
      activationIndeterminate: {
        kind: 'terminal-failed',
        code: 'activation_indeterminate',
        reason: 'The provider activation boundary could not be proven after release.',
      },
      revision: record.revision + 1,
      retryNotBeforeMs: this.#deps.time.now(),
      retryCount: 0,
      lastError,
    });
    if (next.phase !== 'activation-resolution-pending') {
      throw new Error('Activation resolution journal transition failed validation.');
    }
    return next;
  }

  #recordRekeyRefusalContainment(
    record: Extract<ProviderOperationRecord, { phase: 'executing' }>,
    reason: string,
  ): ProviderOperationRecord | null {
    const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
    if (current?.phase !== 'executing') return current;
    if (current.controlIntent.kind === 'rekey-refusal-containment') return current;
    const now = this.#deps.time.now();
    const next = providerOperationRecordSchema.parse({
      ...current,
      controlIntent: {
        kind: 'rekey-refusal-containment',
        cause: 'coordinator_rekey_refused',
        reason: boundedRekeyRefusalReason(reason),
        requestedAt: new Date(now).toISOString(),
      },
      revision: current.revision + 1,
      retryNotBeforeMs: now,
      retryCount: 0,
      lastError: null,
    });
    return this.#transition(current, next);
  }

  #requestControlIntent(
    identity: ProviderOperationIdentity,
    cause: ProviderStopCause,
    requestedAt: string,
    preferredAuthority?: DurableProviderProxyOperationAuthority,
  ): ProviderControlIntentRequestResult {
    let current = readProviderOperation(this.#deps.getProgressStore().getDb(), identity);
    while (current !== null) {
      const aborted = isAbortStopCause(cause) ? ({ kind: 'terminal-aborted', cause, requestedAt } as const) : null;
      let next: ProviderOperationRecord;
      if (current.phase === 'prepare-pending' || current.phase === 'guardian-activation-pending') {
        if (aborted === null) return { kind: 'not-applicable' };
        next = this.#prestartCleanupRecord(current, aborted);
      } else if (current.phase === 'proxy-activation-pending') {
        if (aborted === null) return { kind: 'not-applicable' };
        next = this.#activationResolutionRecord(current, aborted, current.lastError);
      } else if (current.phase === 'activation-resolution-pending') {
        if (current.onNeverStarted.kind === 'terminal-aborted') {
          if (aborted === null) return { kind: 'not-applicable' };
          this.#runControlIntentFollowUp(current, preferredAuthority);
          return { kind: 'already-carried' };
        }
        if (aborted === null) return { kind: 'not-applicable' };
        next = providerOperationRecordSchema.parse({
          ...current,
          onNeverStarted: aborted,
          revision: current.revision + 1,
          retryNotBeforeMs: this.#deps.time.now(),
          retryCount: 0,
          lastError: current.lastError,
        });
      } else if (current.phase === 'prestart-cleanup-pending') {
        if (current.afterRelease.kind === 'terminal-aborted') {
          if (aborted === null) return { kind: 'not-applicable' };
          this.#runControlIntentFollowUp(current, preferredAuthority);
          return { kind: 'already-carried' };
        }
        if (aborted === null || current.afterRelease.kind !== 'local-authorized') {
          return { kind: 'not-applicable' };
        }
        next = providerOperationRecordSchema.parse({
          ...current,
          afterRelease: aborted,
          revision: current.revision + 1,
          retryNotBeforeMs: this.#deps.time.now(),
          retryCount: 0,
          lastError: current.lastError,
        });
      } else if (current.phase === 'executing') {
        if (current.controlIntent.kind === 'rekey-refusal-containment') {
          this.#runControlIntentFollowUp(current, preferredAuthority);
          return { kind: 'already-carried' };
        }
        if (current.controlIntent.kind === 'stop') {
          if (!isAbortStopCause(current.controlIntent.cause)) return { kind: 'not-applicable' };
          this.#runControlIntentFollowUp(current, preferredAuthority);
          return { kind: 'already-carried' };
        }
        next = providerOperationRecordSchema.parse({
          ...current,
          controlIntent: { kind: 'stop', cause, requestedAt },
          revision: current.revision + 1,
          retryNotBeforeMs: this.#deps.time.now(),
          retryCount: 0,
          lastError: current.lastError,
        });
      } else {
        return { kind: 'not-applicable' };
      }

      const result = compareAndSwapProviderOperation(this.#deps.getProgressStore().getDb(), current, next);
      if (result.kind === 'conflict') {
        current = result.current;
        continue;
      }
      this.#runControlIntentFollowUp(result.record, preferredAuthority);
      return { kind: 'wrote' };
    }
    return { kind: 'not-applicable' };
  }

  #runControlIntentFollowUp(
    record: ProviderOperationRecord,
    preferredAuthority?: DurableProviderProxyOperationAuthority,
  ): void {
    if (this.#startupSets.has(providerProxySetKey(providerProxySetIdentityFromRecord(record)))) return;
    const report = (error: unknown): void => {
      this.#deps.onError?.(
        `Provider operation stop follow-up failed for job '${record.operation.jobId}': ${providerOperationErrorReason(error)}`,
      );
    };
    if (record.phase === 'executing' && record.controlIntent.kind === 'stop') {
      const cause = record.controlIntent.cause;
      runReportedEffect(() => this.#deps.registry.stop(record.operation.jobId, cause), report);
    }
    runReportedEffect(async () => {
      const precedingDrive = this.#serializerFor(operationKey(record.operation)).inFlight;
      await this.reconcile(record, preferredAuthority);
      if (precedingDrive === null) return;
      const current = readProviderOperation(this.#deps.getProgressStore().getDb(), record.operation);
      if (current !== null && current.retryNotBeforeMs <= this.#deps.time.now()) {
        if (this.#startupSets.has(providerProxySetKey(providerProxySetIdentityFromRecord(current)))) return;
        await this.reconcile(current, preferredAuthority);
      }
    }, report);
  }

  #observePollRecord(record: ProviderOperationRecord): void {
    this.#observeKnownChange(operationKey(record.operation), record, false);
  }

  #observeKnownChange(identity: string, record: ProviderOperationRecord | null, work: boolean): void {
    const poll = this.#activePollObservation;
    const observation = poll?.observation ?? this.#startPollObservation?.(this.#startupAbort.signal);
    const holds = poll?.holds ?? new Map<string, ProviderOperationHold | null>();
    holds.set(identity, record === null ? null : providerOperationHold(record));
    if (work) observation?.record('provider-operations', { subjects: 1 });
    if (poll === null || poll === undefined) {
      observation?.reportState((previous) => updateProviderOperationHolds(previous, holds));
      observation?.finish();
    }
  }

  #recordPollProgress(expected: ProviderOperationRecord, next: ProviderOperationRecord): void {
    const progress = (record: ProviderOperationRecord): string => {
      const {
        revision: _revision,
        retryCount: _retryCount,
        retryNotBeforeMs: _retryAt,
        lastError: _error,
        ...state
      } = record;
      return JSON.stringify(
        record.phase === 'settlement-pending'
          ? { ...state, settlementFailure: { containmentRequested: record.settlementFailure.containmentRequested } }
          : state,
      );
    };
    this.#observeKnownChange(operationKey(next.operation), next, progress(expected) !== progress(next));
  }

  #transition(expected: ProviderOperationRecord, next: ProviderOperationRecord): ProviderOperationRecord | null {
    this.#assertActiveDrive();
    const result = compareAndSwapProviderOperation(this.#deps.getProgressStore().getDb(), expected, next);
    if (result.kind === 'updated') {
      this.#recordPollProgress(expected, result.record);
      if (next.phase !== expected.phase || next.lastError === null)
        this.#failureWindows.delete(operationKey(expected.operation));
      return result.record;
    }
    if (result.current !== null) this.#observePollRecord(result.current);
    else this.#observeKnownChange(operationKey(expected.operation), null, false);
    return result.current;
  }

  #deleteRecord(record: ProviderOperationRecord): ReturnType<typeof deleteProviderOperation> {
    const deleted = deleteProviderOperation(this.#deps.getProgressStore().getDb(), record);
    if (deleted.kind === 'deleted') {
      this.#observeKnownChange(operationKey(record.operation), null, true);
      this.#failureWindows.delete(operationKey(record.operation));
      this.#deps.onRecordRemoved?.();
    }
    return deleted;
  }

  #deleteSettledOperation(
    record: Extract<ProviderOperationRecord, { phase: 'settlement-pending' }>,
  ): ReturnType<typeof deleteProviderOperation> {
    this.#assertActiveDrive();
    this.#settleBindingOrThrow(record.operation);
    this.#releaseStartupAndRetireBindingOrThrow(record);
    return this.#deleteRecord(record);
  }

  #releaseStartupAndRetireBindingOrThrow(record: ProviderOperationRecord): void {
    const release = this.#deps.releaseStartupOwnership(record.operation);
    if (release.kind === 'transferred') return;
    if (
      record.phase !== 'executing' &&
      this.#publications.has(operationKey(record.operation)) &&
      release.kind === 'not-owned'
    ) {
      return;
    }
    this.#retireBindingOrThrow(record.operation);
  }

  #settleBindingOrThrow(operation: ProviderOperationIdentity): void {
    const settlement = this.#deps.binding.settleProviderOperationBinding(operation);
    if (settlement.kind === 'refused') {
      throw new Error(`Provider operation binding settlement was refused: ${settlement.reason}`);
    }
    this.#deps.registry.settled(operation);
  }

  #retireBindingOrThrow(operation: ProviderOperationIdentity): void {
    const retirement = this.#deps.binding.retireProviderOperationBinding(operation);
    if (retirement.kind === 'refused') {
      throw new Error(`Provider operation binding retirement was refused: ${retirement.reason}`);
    }
  }

  #rekeyRefusalDirective(
    record: ProviderOperationRecord,
  ): Extract<ProviderOperationTerminalDirective, { kind: 'terminal-failed' }> | null {
    if (
      (record.phase !== 'executing' && record.phase !== 'settlement-pending') ||
      record.controlIntent.kind !== 'rekey-refusal-containment'
    ) {
      return null;
    }
    return {
      kind: 'terminal-failed',
      code: 'coordinator_rekey_refused',
      reason: record.controlIntent.reason,
    };
  }

  #stopAbortDirective(
    record: ProviderOperationRecord,
  ): Extract<ProviderOperationTerminalDirective, { kind: 'terminal-aborted' }> | null {
    if (record.phase === 'prestart-cleanup-pending' && record.afterRelease.kind === 'terminal-aborted')
      return record.afterRelease;
    if (record.phase === 'activation-resolution-pending' && record.onNeverStarted.kind === 'terminal-aborted') {
      return record.onNeverStarted;
    }
    if (
      record.phase !== 'executing' ||
      record.controlIntent.kind !== 'stop' ||
      !isAbortStopCause(record.controlIntent.cause)
    ) {
      return null;
    }
    return {
      kind: 'terminal-aborted',
      cause: record.controlIntent.cause,
      requestedAt: record.controlIntent.requestedAt,
    };
  }

  #completeTerminalized(record: ProviderOperationRecord): void {
    const directive = this.#rekeyRefusalDirective(record);
    this.#complete(
      record.operation,
      directive === null
        ? { kind: 'terminalized' }
        : {
            kind: 'rekey-refused-contained',
            operationId: record.operation.operationId,
            reason: directive.reason,
          },
    );
  }

  async #releaseFailedOperation(
    record: ProviderOperationRecord,
    authority: DurableProviderProxyOperationAuthority,
    directive: ProviderOperationTerminalDirective,
  ): Promise<void> {
    if (directive.kind !== 'terminal-failed') throw new Error('Permanent operation failure requires a named cause.');
    const exhausted = directive.code === OPERATION_RETRIES_EXHAUSTED;
    const firstOccurrence = record.lastError?.code !== directive.code;
    const next = this.#transition(
      record,
      providerOperationRecordSchema.parse({
        ...record,
        revision: record.revision + 1,
        retryNotBeforeMs: this.#deps.time.now() + TIMER_MAX_MS,
        lastError: {
          observedAtMs: this.#deps.time.now(),
          code: directive.code,
          message: directive.reason.slice(0, 4096),
        },
      }),
    );
    if (next === null) return;
    if (firstOccurrence)
      this.#deps.onError?.(
        `Provider operation permanent failure job=${record.operation.jobId} code=${directive.code}; exit=single-operation-release: ${directive.reason}`,
      );
    let release: 'released-never-started' | 'released-activation-indeterminate' | 'pending';
    try {
      release = await this.#releaseSingleOperation(next, authority);
    } catch (error: unknown) {
      this.#assertActiveDrive();
      this.#deps.requestContainment(authority.setIdentity, directive.code);
      await this.#recordRetry(next, error);
      return;
    }
    if (release === 'pending') {
      await this.#recordRetry(next, new Error('Single-operation release is pending; remote ownership is retained.'));
      return;
    }
    try {
      if (release === 'released-activation-indeterminate') {
        this.#terminalize(next, this.#stopAbortDirective(next) ?? directive);
        return;
      }
      const afterRelease =
        this.#stopAbortDirective(next) ??
        (exhausted
          ? { kind: 'local-authorized' as const, reason: directive.reason }
          : next.phase === 'prestart-cleanup-pending'
            ? next.afterRelease
            : directive);
      const cleanup = this.#transition(next, this.#prestartCleanupRecord(next, afterRelease));
      if (cleanup?.phase === 'prestart-cleanup-pending') await this.#drivePrestartCleanup(cleanup, authority);
    } catch (error: unknown) {
      await this.#recordRetry(next, error);
    }
  }

  async #releaseSingleOperation(
    record: ProviderOperationRecord,
    authority: DurableProviderProxyOperationAuthority,
  ): Promise<'released-never-started' | 'released-activation-indeterminate' | 'pending'> {
    const neverStarted =
      record.phase === 'prepare-pending' ||
      record.phase === 'guardian-activation-pending' ||
      record.phase === 'prestart-cleanup-pending';
    if (!neverStarted) {
      await this.#awaitAuthority(
        authority.buildOperationControl(record.operation).stop(this.#stopAbortDirective(record)?.cause ?? 'restart'),
      );
    }
    const released = neverStarted
      ? await this.#awaitAuthority(
          authority.cancelOperation(record.operation, record.prepareAttemptNumber, record.prepareAttemptKey),
        )
      : await this.#awaitAuthority(authority.inspectOperation(record.operation, record.prepareAttemptKey));
    if (released.state === 'releasing') return 'pending';
    if (released.state !== 'released-never-started' && released.state !== 'released-activation-indeterminate') {
      throw new Error(`Single-operation release failed: proxy still reports ${released.state}.`);
    }
    if (
      operationKey(released.operation) !== operationKey(record.operation) ||
      released.prepareAttemptNumber !== record.prepareAttemptNumber ||
      released.prepareAttemptKey !== record.prepareAttemptKey
    ) {
      throw new Error('Release acknowledgement did not fence the journaled prepare attempt.');
    }
    return released.state;
  }

  async #waitForAuthority(record: ProviderOperationRecord, reason: string): Promise<void> {
    this.#pauseFailureWindow(record);
    await this.#recordRetry(record, new Error(reason));
  }

  #pauseFailureWindow(record: ProviderOperationRecord): void {
    const window = this.#failureWindows.get(operationKey(record.operation));
    if (window !== undefined) window.observedAt = null;
  }

  async #recordRetry(record: ProviderOperationRecord, error: unknown, operationControlHeld = false): Promise<void> {
    this.#assertActiveDrive();
    const now = this.#deps.time.now();
    const window = this.#failureWindows.get(operationKey(record.operation));
    if (window !== undefined) {
      const observedAt = this.#deps.time.monotonicNow();
      const decisive =
        error instanceof OperationNoProgressError ||
        (error instanceof ControlClientError && error.origin === 'remote-response');
      if (decisive && !operationControlHeld && window.observedAt !== null)
        window.elapsedMs += Number(observedAt - window.observedAt);
      window.observedAt = decisive && !operationControlHeld ? observedAt : null;
    }
    const preserveHostRefusal =
      permanentOperationFailure(record) !== null || (!operationControlHeld && preservesHostRefusalEvidence(record));
    const next = providerOperationRecordSchema.parse({
      ...record,
      revision: record.revision + 1,
      retryCount: record.retryCount + 1,
      retryNotBeforeMs: operationControlHeld ? Number.MAX_SAFE_INTEGER : now + retryDelayMs(record.retryCount),
      lastError: preserveHostRefusal
        ? record.lastError
        : {
            observedAtMs: now,
            code: operationControlHeld ? OPERATION_CONTROL_OUTCOME_UNKNOWN : providerOperationErrorCode(error),
            message: providerOperationErrorReason(error),
          },
    });
    const transitioned = this.#transition(record, next);
    if (transitioned !== null && !operationControlHeld) this.#schedule(retryDelayMs(record.retryCount));
  }

  #complete(identity: ProviderOperationIdentity, result: AppServerProxyPlacementResult): void {
    const key = operationKey(identity);
    const publication = this.#publications.get(key);
    if (publication === undefined) return;
    this.#publications.delete(key);
    publication.disposeAbort();
    publication.resolve(result);
  }

  #failPublication(identity: ProviderOperationIdentity, error: Error): void {
    const key = operationKey(identity);
    const publication = this.#publications.get(key);
    if (publication === undefined) return;
    this.#publications.delete(key);
    publication.disposeAbort();
    publication.reject(error);
  }

  #poll(preferredAuthority?: DurableProviderProxyOperationAuthority): Promise<void> {
    if (!this.#canMutate()) {
      if (!this.#admissionClosed) this.#schedule(TIMER_MAX_MS);
      return Promise.resolve();
    }
    return this.#admission().runDetached('provider-operation-due-poll', async () => {
      if (this.#fatal) return;
      if (this.#polling) {
        this.#pollRequested = true;
        return;
      }
      this.#polling = true;
      const observation = this.#startPollObservation?.(this.#startupAbort.signal);
      const holds = new Map<string, ProviderOperationHold | null>();
      const poll = { observation, holds };
      this.#activePollObservation = poll;
      let failed = false;
      try {
        const progressStore = this.#deps.getProgressStore();
        const getDb = (): ReturnType<typeof progressStore.getDb> => {
          const db = progressStore.getDb();
          return observation === undefined ? db : observeDatabaseReads(db, observation, 'provider-operations');
        };
        const scanCutoffMs = this.#deps.time.now();
        let selections: readonly ProviderOperationDueSelection[];
        try {
          selections = readProviderOperationDueSelections(
            getDb(),
            scanCutoffMs,
            this.#batchSize,
            (record) => !this.#startupSets.has(providerProxySetKey(providerProxySetIdentityFromRecord(record))),
            [...this.#startupSets.values()].map((attempt) => attempt.work.identity),
          );
        } catch (error: unknown) {
          if (error instanceof ProviderOperationJournalError) {
            this.#latchFatal(
              new ProviderOperationReconcilerFatalError(
                'due-index-corruption',
                `Provider operation due-index selection failed: ${providerOperationErrorReason(error)}`,
                { cause: error },
              ),
            );
            return;
          }
          throw error;
        }
        for (const selection of selections) {
          this.#observePollRecord(selection.record);
          const startup = this.#startupSets.get(
            providerProxySetKey(providerProxySetIdentityFromRecord(selection.record)),
          );
          if (startup !== undefined) continue;
          const result = await this.#reconcileDueSelection(selection, scanCutoffMs, preferredAuthority);
          failed ||= result === 'fatal' || result === 'finished-with-drive-error';
          if (result === 'deferred-to-set-fence') {
            holds.set(operationKey(selection.record.operation), {
              identity: operationKey(selection.record.operation),
              reason: 'provider-operation-set-fence',
            });
          }
          if (result === 'fatal') return;
        }
        if (this.#fatal) return;
        for (const [key, identity] of this.#settlements) {
          const record = readProviderOperation(getDb(), identity);
          if (record !== null) this.#observePollRecord(record);
          if (record === null) {
            holds.set(key, null);
            this.#settlements.delete(key);
            continue;
          }
          if (this.#startupSets.has(providerProxySetKey(providerProxySetIdentityFromRecord(record)))) continue;
          if (record.phase !== 'settlement-pending' || record.retryNotBeforeMs > this.#deps.time.now()) continue;
          if (preferredAuthority !== undefined && !sameAuthority(record, preferredAuthority)) continue;
          await this.reconcile(record, preferredAuthority);
        }
        for (const [key, identity] of this.#attachments) {
          const record = readProviderOperation(getDb(), identity);
          if (record !== null) this.#observePollRecord(record);
          if (record === null || record.phase !== 'executing') {
            if (record === null) holds.set(key, null);
            this.#attachments.delete(key);
            continue;
          }
          if (this.#startupSets.has(providerProxySetKey(providerProxySetIdentityFromRecord(record)))) continue;
          if (record.retryNotBeforeMs > this.#deps.time.now()) continue;
          if (preferredAuthority !== undefined && !sameAuthority(record, preferredAuthority)) continue;
          await this.reconcile(record, preferredAuthority);
        }
        holds.set('provider-operation-poll', null);
      } catch (error: unknown) {
        failed = true;
        if (!this.#observeFatal(error)) {
          const reason = providerOperationErrorReason(error);
          holds.set('provider-operation-poll', { identity: 'provider-operation-poll', reason });
          if (observation === undefined) this.#deps.onError?.(`Provider operation reconciliation failed: ${reason}`);
        }
      } finally {
        if (this.#admissionClosed || this.#startupAbort.signal.aborted) {
          observation?.finish('cancelled');
        } else {
          observation?.reportState((previous) => updateProviderOperationHolds(previous, holds));
          observation?.finish(failed || this.#fatal ? 'failed' : 'complete');
        }
        this.#activePollObservation = null;
        this.#polling = false;
        const pollRequested = this.#pollRequested;
        this.#pollRequested = false;
        if (!this.#fatal) {
          if (pollRequested) {
            this.wake();
          } else if (this.#started) {
            this.#schedule(TIMER_MAX_MS);
          }
        }
      }
    });
  }

  async #reconcileDueSelection(
    selection: ProviderOperationDueSelection,
    scanCutoffMs: number,
    preferredAuthority?: DurableProviderProxyOperationAuthority,
  ): Promise<'finished' | 'finished-with-drive-error' | 'deferred-to-set-fence' | 'fatal'> {
    let driveError: unknown;
    try {
      if (preferredAuthority === undefined || sameAuthority(selection.record, preferredAuthority)) {
        const serializer = this.#serializerFor(operationKey(selection.record.operation));
        const precedingDrive = serializer.inFlight;
        await this.reconcile(selection.record, preferredAuthority);
        if (precedingDrive !== null) {
          const current = readProviderOperation(this.#deps.getProgressStore().getDb(), selection.record.operation);
          if (current !== null && current.retryNotBeforeMs <= scanCutoffMs) {
            await this.reconcile(current, preferredAuthority);
          }
        }
      }
    } catch (error: unknown) {
      driveError = error;
    }

    try {
      void finishProviderOperationDueSelection(
        this.#deps.getProgressStore().getDb(),
        selection,
        scanCutoffMs,
        scanCutoffMs + TIMER_MIN_MS,
      );
    } catch (repairError: unknown) {
      // A fenced set is a refusal, not corruption.
      if (repairError instanceof ProviderOperationMutationSetClosedError) {
        if (driveError !== undefined && this.#observeFatal(driveError)) return 'fatal';
        return 'deferred-to-set-fence';
      }
      const cause =
        driveError === undefined
          ? repairError
          : new AggregateError([repairError, driveError], 'Due-turn repair failed after a domain drive error.', {
              cause: repairError,
            });
      this.#latchFatal(
        new ProviderOperationReconcilerFatalError(
          'due-turn-repair',
          `Provider operation due-turn repair failed: ${providerOperationErrorReason(repairError)}`,
          { cause, operation: selection.record.operation, rawKey: selection.rawKey },
        ),
      );
      return 'fatal';
    }

    if (driveError === undefined) return 'finished';
    if (this.#observeFatal(driveError)) return 'fatal';
    const poll = this.#activePollObservation;
    const identity = operationKey(selection.record.operation);
    const reason = providerOperationErrorReason(driveError);
    poll?.holds.set(identity, { identity, reason });
    if (poll?.observation === undefined)
      this.#deps.onError?.(`Provider operation reconciliation failed for '${identity}': ${reason}`);
    return 'finished-with-drive-error';
  }

  #sealFatal(): boolean {
    if (this.#fatal) return false;
    this.#fatal = true;
    this.#started = false;
    if (this.#timer !== null) {
      this.#deps.time.clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#pollRequested = false;
    return true;
  }

  #latchFatal(error: ProviderOperationReconcilerFatalError): void {
    if (this.#sealFatal()) this.#deps.onFatal(error);
  }

  #observeFatal(error: unknown): boolean {
    if (isProviderProxyRecoveryFatalError(error)) {
      this.#sealFatal();
      return true;
    }
    if (error instanceof ProviderOperationReconcilerFatalError) {
      this.#latchFatal(error);
      return true;
    }
    return this.#fatal;
  }

  async #reconcileActiveForAuthority(authority: DurableProviderProxyOperationAuthority): Promise<void> {
    const db = this.#deps.getProgressStore().getDb();
    for (const record of readProviderOperations(db).records) {
      if (this.#startupSets.has(providerProxySetKey(providerProxySetIdentityFromRecord(record)))) continue;
      if (sameAuthority(record, authority)) await this.reconcile(record, authority);
    }
  }

  #schedule(delayMs: number): void {
    if (!this.#started || this.#fatal) return;
    if (this.#timer !== null) this.#deps.time.clearTimeout(this.#timer);
    this.#timer = this.#deps.time.setTimeout(
      () => {
        this.#timer = null;
        this.wake();
      },
      Math.max(TIMER_MIN_MS, Math.min(delayMs, TIMER_MAX_MS)),
    );
    this.#timer.unref?.();
  }
}
