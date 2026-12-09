import { parseHostPressurePolicy } from '../../../infra/host-pressure.js';
import type { FailureDomainContainment } from '../../../infra/failure-domain.js';
import {
  createFailureDomainContainmentObservation,
  ProcessContainmentError,
} from '../../../infra/process-containment.js';
import { localProviderHostRoot } from '../../../infra/bundle-manifest.js';
import type { ProviderRequest } from '../../../providers/contract.js';
import type { ProviderContinuityBlob } from '../../../jobs/conversation/continuity.js';
import { backendLog } from '../../../infra/backend-log.js';
import { createMonotonicClock } from '../../../infra/monotonic-clock.js';
import type { AppServerRuntime, JobLaunch, JobRuntime, JobTerminal } from '../../../jobs/records.js';
import type { ExecutionFinisher } from '../../../jobs/finishing.js';
import { isTerminalPhase } from '../../../jobs/phase.js';
import {
  deleteProviderOperation,
  hasProviderOperationForJob,
  readProviderOperationForJob,
} from '../../../store/provider-operation-journal.js';
import { isDurableCliRuntime } from '../../../runtime/durable-runtime.js';
import type { DurableCliRuntimeRecord, DurableProcessExit } from '../../../runtime/durable-runtime.js';
import { jobConversationProvider, type JobConversation } from '../../../jobs/conversation/entry.js';
import type { ProviderBindingCatalog } from '../../../providers/catalog.js';
import type { ProviderBindingFailure } from '../../../providers/contracts/binding.js';
import type {
  JobAdmissionPort,
  JobLaunchRecoveryPort,
  LaunchPermit,
  QueuedHandle,
} from '../../../jobs/contracts/admission.js';
import type { JobProgressStore } from '../../../jobs/contracts/job-store.js';
import { ConversationReadError, type ConversationRecoveryPort } from '../../../jobs/conversation/contracts.js';
import type { Runtime } from '../../../runtime/ports.js';
import type { BoundProvider, BoundProviderHostPreparationInput } from '../../../providers/bound-provider-contract.js';
import type { JobAbortRegistryPort } from '../../../jobs/contracts/abort-registry.js';
import type { RecoveredJobLifecyclePort } from '../../../jobs/contracts/job-runner.js';
import type {
  ProviderRecoveryAuthority,
  ProviderRecoveryAuthorityCapture,
  ProviderRecoveryLaunch,
  ProviderRecoverySession,
  RecoveredAppServerInterruptResult,
} from '../../../jobs/reconcile/contracts.js';
import { toProviderRequest } from '../../../jobs/provider-request.js';
import type { RecoveredAppServerFinalizationReason } from '../../../jobs/reconcile/interrupted-reason.js';
import { CHILD_PRINCIPAL_CAPABILITIES, type ChildPrincipalRegistry } from '../../child-principal-registry.js';
import { CORAL_CHILD_CREDENTIAL_ID, CORAL_CHILD_CREDENTIAL_KEY } from '../../../security/child-principal-env.js';
import type { ProviderOperationProtectedEnvironment } from '../../../jobs/contracts/provider-operation-lifecycle.js';
import type { Principal } from '../../../security/principal.js';
import { snapshotProviderRecoveryAuthority } from './authority-snapshot.js';
import { planInterruptedAppServerRecovery, planInterruptedDurableRecovery } from './interrupted-plan.js';
import {
  performInterruptedAppServerRecovery,
  performInterruptedDurableRecovery,
  reapProviderOperationCarrier,
} from './interrupted-performer.js';
import {
  finalizeInterruptedAppServerRecovery,
  finalizeInterruptedDurableRecovery,
  RecoveryOwnershipReleaseError,
} from './interrupted-finalizer.js';

const carrierDetachedRecoveryClockScope: unique symbol = Symbol('coral.recovery.carrier-detached');

function requireProviderLaunchRecord(
  launchRecord: JobLaunch,
  operation: string,
): asserts launchRecord is ProviderRecoveryLaunch {
  if (launchRecord.jobKind !== 'provider' || launchRecord.jobId === null || launchRecord.provider === null) {
    throw new Error(`${operation} requires a provider launch record.`);
  }
}

export interface RecoveryServiceDeps {
  runtime: Runtime;
  executionFinisher: ExecutionFinisher;
  conversationManager: ConversationRecoveryPort;
  abortRegistry: JobAbortRegistryPort;
  backendNamespace: string;
  bundleHash: string;
  progressStore: JobProgressStore;
  launchAdmission: Pick<JobAdmissionPort, 'releaseLaunch'>;
  launchRecovery: JobLaunchRecoveryPort;
  providerRegistry: ProviderBindingCatalog;
  launchOrchestrator: RecoveredJobLifecyclePort;
  childPrincipalRegistry: ChildPrincipalRegistry;
  parentPrincipal: Principal;
}

export class RecoveryService {
  private readonly deps: RecoveryServiceDeps;
  private readonly carrierObservations = new Map<
    string,
    ReturnType<typeof createFailureDomainContainmentObservation<FailureDomainContainment>>
  >();
  constructor(deps: RecoveryServiceDeps) {
    this.deps = deps;
  }

  private boundHostInput(
    session: ProviderRecoverySession,
    request: ProviderRequest,
  ): BoundProviderHostPreparationInput {
    return {
      hostRoot: localProviderHostRoot(),
      request,
      persistedContinuity: session.providerContinuity ?? undefined,
      baseEnv: this.deps.runtime.env.fullSnapshot(),
      platform: this.deps.runtime.env.platform(),
      storage: this.deps.runtime.storage,
    };
  }

  private queuedRecoveryChildEnv(
    session: ProviderRecoverySession,
    launch: ProviderRecoveryLaunch,
  ): ProviderOperationProtectedEnvironment {
    const childCredential = this.deps.childPrincipalRegistry.register({
      issuer: 'job-recovery',
      parentPrincipal: this.deps.parentPrincipal,
      namespace: this.deps.backendNamespace,
      parentJobId: launch.jobId,
      execution: launch.execution,
      nowMs: this.deps.runtime.time.now(),
      childCaps: CHILD_PRINCIPAL_CAPABILITIES,
    });
    return {
      env: Object.freeze({
        CORAL_JOB_ID: launch.jobId,
        [CORAL_CHILD_CREDENTIAL_ID]: childCredential.credentialId,
        [CORAL_CHILD_CREDENTIAL_KEY]: childCredential.privateKey,
      }),
      childAuthorization: childCredential.authorization,
    };
  }

  private async readJobConversation(launchRecord: JobLaunch): Promise<
    | {
        ok: true;
        session: JobConversation;
        bound: BoundProvider;
        continuity: ProviderContinuityBlob | undefined;
      }
    | { ok: false; failure: ProviderBindingFailure }
  > {
    const provider = launchRecord.provider;
    if (provider === null || launchRecord.jobId === null) {
      throw new TypeError('Provider recovery requires a provider launch record with a job id.');
    }
    const session = this.deps.conversationManager.readById(launchRecord.jobId);
    if (session === null) throw new ConversationReadError('missing', launchRecord.jobId);
    if (jobConversationProvider(session) !== launchRecord.provider) {
      throw new ConversationReadError('provider_mismatch', launchRecord.jobId);
    }
    const binding = this.deps.providerRegistry.rehydrateBinding(session.binding);
    if (!binding.ok) return { ok: false, failure: binding.failure };
    if (binding.value.name !== provider) {
      throw new ConversationReadError('provider_mismatch', launchRecord.jobId);
    }
    const continuity = binding.value.decodeContinuity(session.providerContinuity);
    if (!continuity.ok) return { ok: false, failure: continuity.failure };
    const readiness = await binding.value.readiness('recovery', this.deps.runtime.storage);
    if (!readiness.ok) return { ok: false, failure: readiness.failure };
    return { ok: true, session, bound: binding.value, continuity: continuity.value };
  }

  async captureProviderRecoveryAuthority(launchRecord: JobLaunch): Promise<ProviderRecoveryAuthorityCapture> {
    requireProviderLaunchRecord(launchRecord, 'captureProviderRecoveryAuthority');
    const result = await this.readJobConversation(launchRecord);
    if (result.ok) {
      return {
        ok: true,
        authority: snapshotProviderRecoveryAuthority(launchRecord, result.session, result.bound, result.continuity),
      };
    }
    return result;
  }

  async interruptAppServerJob(
    authority: ProviderRecoveryAuthority,
    runtimeRecord: AppServerRuntime,
  ): Promise<RecoveredAppServerInterruptResult> {
    const { launchRecord, session, boundProvider } = authority;
    if (runtimeRecord.providerMeta.leaseState !== 'acquired') {
      return {
        kind: 'refused',
        reason: 'no acquired provider lease evidence identifies an interruptible host',
        nextStep:
          `Run coral-cli jobs detail ${launchRecord.jobId}; after provider lease recovery completes, run ` +
          'coral-cli backend recovery-quarantine list and use its exact retry command.',
      };
    }
    // The provider-operation reconciler alone resolves saga-owned hosts; generic recovery must not address
    // their shared proxy set or infer absence from missing process-local attachment state.
    if (hasProviderOperationForJob(this.deps.progressStore.getDb(), launchRecord.jobId)) {
      return {
        kind: 'refused',
        reason: 'a durable provider proxy operation owns the acquired host',
        nextStep:
          `Run coral-cli jobs detail ${launchRecord.jobId}; after provider-operation recovery transfers or settles ` +
          'that ownership, run coral-cli backend recovery-quarantine list and use its exact retry command.',
      };
    }
    const appServer = boundProvider.appServer;
    if (appServer?.supportsInterrupt !== true) {
      return {
        kind: 'refused',
        reason: `provider '${launchRecord.provider}' does not support app-server interruption`,
        nextStep:
          `Run coral-cli jobs detail ${launchRecord.jobId}; repair the provider binding, then run coral-cli backend ` +
          'recovery-quarantine list and use its exact retry command.',
      };
    }
    const continuity = this.sessionProviderContinuity(session);
    if (!continuity) {
      return {
        kind: 'refused',
        reason: 'the recovered session has no provider continuity that can identify the active turn',
        nextStep:
          `Run coral-cli jobs detail ${launchRecord.jobId}; restore provider continuity, then run coral-cli backend ` +
          'recovery-quarantine list and use its exact retry command.',
      };
    }

    const request = toProviderRequest(launchRecord, session.conversationRef);
    if (
      await appServer.interrupt(runtimeRecord.providerMeta.hostRef, continuity, {
        ...this.boundHostInput(session, request),
        jobId: launchRecord.jobId,
      })
    ) {
      return { kind: 'acknowledged' };
    }
    return {
      kind: 'refused',
      reason: 'the provider did not acknowledge interruption for the recorded host and turn',
      nextStep:
        `Run coral-cli jobs detail ${launchRecord.jobId}; when the recorded provider host is available, run ` +
        'coral-cli backend recovery-quarantine list and use its exact retry command.',
    };
  }

  async finalizeInterruptedAppServerJob(
    authority: ProviderRecoveryAuthority,
    runtimeRecord: AppServerRuntime,
    options: {
      reason: RecoveredAppServerFinalizationReason;
      signal: AbortSignal;
      onCommitStart(): void;
    },
  ): Promise<void> {
    const { launchRecord, boundProvider } = authority;
    const status = this.deps.progressStore.readStatus(launchRecord.jobId);
    if (!status || isTerminalPhase(status.phase) || status.execution !== launchRecord.execution) {
      if (status && options.reason === 'handoff') {
        backendLog.warn(`skipping finalize for already-terminal job ${launchRecord.jobId} during handoff recovery`);
      }
      return;
    }

    const providerOperation = readProviderOperationForJob(this.deps.progressStore.getDb(), launchRecord.jobId);
    if (
      providerOperation !== null &&
      providerOperation.phase !== 'executing' &&
      providerOperation.phase !== 'settlement-pending'
    ) {
      throw new Error(
        `Running job '${launchRecord.jobId}' has provider operation phase '${providerOperation.phase}' without executing evidence.`,
      );
    }
    const plan = planInterruptedAppServerRecovery(
      authority,
      runtimeRecord,
      options.reason,
      {
        recovery: boundProvider.recovery !== undefined,
      },
      providerOperation,
    );
    const carrier = plan.kind === 'carrier-detached' && options.reason !== 'user_abort' ? plan.carrier : null;
    const key =
      carrier === null
        ? undefined
        : JSON.stringify([
            carrier.operation.jobId,
            carrier.operation.operationId,
            carrier.operation.proxyInstanceId,
            carrier.operation.buildSetId,
          ]);
    let observation: ReturnType<typeof createFailureDomainContainmentObservation<FailureDomainContainment>> | undefined;
    if (carrier !== null && key !== undefined) {
      observation =
        this.carrierObservations.get(key) ??
        createFailureDomainContainmentObservation(
          this.deps.runtime.process.failureDomainContainment(`set-${carrier.locator.proxy.instanceId}/containment`),
        );
      this.carrierObservations.set(key, observation);
    }
    const fence = {
      signal: options.signal,
      onCommitStart: () => {
        options.signal.throwIfAborted();
        if (observation !== undefined && !observation.permitsIndependentAbsenceDecision()) {
          throw new ProcessContainmentError(
            'process_containment_reap_failed',
            'Carrier leaf absence changed; automatic recovery polling will retry reclamation and finalization.',
          );
        }
        options.onCommitStart();
      },
    };
    const reapCarrier = (record: NonNullable<typeof carrier>) =>
      reapProviderOperationCarrier(record, {
        process: this.deps.runtime.process,
        platform: this.deps.runtime.env.platform() as NodeJS.Platform,
        clock: createMonotonicClock(carrierDetachedRecoveryClockScope),
        signal: options.signal,
        observation,
      });
    const retireCarrier = () => {
      if (carrier === null) return;
      fence.onCommitStart();
      try {
        const deletion = deleteProviderOperation(this.deps.progressStore.getDb(), carrier);
        if (deletion.kind === 'conflict' && deletion.current !== null) {
          throw new Error('the provider operation changed before retirement');
        }
        if (key !== undefined) this.carrierObservations.delete(key);
      } catch (error: unknown) {
        throw new ProcessContainmentError(
          'process_containment_reap_failed',
          `Carrier operation retirement is unconfirmed: ${String(error)}. Automatic recovery polling will retry retirement.`,
        );
      }
    };
    if (status.finishing === true && status.execution === launchRecord.execution) {
      if (carrier !== null) await reapCarrier(carrier);
      fence.onCommitStart();
      this.deps.abortRegistry.remove(launchRecord.jobId, launchRecord.execution);
      retireCarrier();
      this.deps.executionFinisher.schedule({ jobId: launchRecord.jobId, execution: launchRecord.execution });
      return;
    }
    if (this.deps.executionFinisher.owns({ jobId: launchRecord.jobId, execution: launchRecord.execution })) return;
    options.signal.throwIfAborted();
    const performed =
      options.reason === 'user_abort'
        ? ({ kind: 'user-aborted' } as const)
        : await performInterruptedAppServerRecovery(plan, boundProvider, {
            reapCarrier,
          });
    fence.onCommitStart();
    await finalizeInterruptedAppServerRecovery(plan, performed, status, {
      runtime: this.deps.runtime,
      conversationManager: this.deps.conversationManager,
      executionFinisher: this.deps.executionFinisher,
      abortRegistry: this.deps.abortRegistry,
      launchAdmission: this.deps.launchAdmission,
      launchPermit: null,
      finalizationFence: fence,
    });
    retireCarrier();
  }

  async recoverQueuedJob(authority: ProviderRecoveryAuthority): Promise<string> {
    const { launchRecord, session, boundProvider } = authority;
    const pool = launchRecord.pool;
    const jobId = launchRecord.jobId;

    let queuedHandle: QueuedHandle | null = null;
    try {
      queuedHandle = this.deps.launchRecovery.restoreQueuedLaunch(
        jobId,
        launchRecord.provider,
        launchRecord.owner,
        pool,
        parseHostPressurePolicy(launchRecord.request.coralEnv),
      );
      this.deps.progressStore.rebindNamespace(jobId, this.deps.backendNamespace, this.deps.bundleHash);

      this.deps.launchOrchestrator.runRecoveredQueuedJob(
        boundProvider,
        launchRecord,
        queuedHandle,
        pool,
        this.queuedRecoveryChildEnv(session, launchRecord),
      );

      return jobId;
    } catch (error: unknown) {
      this.cleanupRecoveryRegistration(jobId, launchRecord.execution, queuedHandle);
      throw error;
    }
  }

  async finalizeInterruptedDurableJob(
    authority: ProviderRecoveryAuthority,
    runtimeRecord: DurableCliRuntimeRecord,
    observation: Readonly<{
      exit: DurableProcessExit | null;
      terminal: JobTerminal | null;
      cancelled: boolean;
    }>,
    fence: Readonly<{ signal: AbortSignal; onCommitStart(): void }>,
  ): Promise<void> {
    const { launchRecord, boundProvider } = authority;
    const status = this.deps.progressStore.readStatus(launchRecord.jobId);
    if (status === null) {
      throw new Error(`Interrupted durable recovery lost job status for ${launchRecord.jobId}.`);
    }
    if (status.finishing === true && status.execution === launchRecord.execution) {
      fence.signal.throwIfAborted();
      fence.onCommitStart();
      this.deps.abortRegistry.remove(launchRecord.jobId, launchRecord.execution);
      this.deps.executionFinisher.schedule({ jobId: launchRecord.jobId, execution: launchRecord.execution });
      return;
    }
    if (isTerminalPhase(status.phase) || status.execution !== launchRecord.execution) return;
    if (this.deps.executionFinisher.owns({ jobId: launchRecord.jobId, execution: launchRecord.execution })) return;
    const plan = planInterruptedDurableRecovery(authority, runtimeRecord, observation, {
      recovery: boundProvider.recovery !== undefined,
    });
    fence.signal.throwIfAborted();
    const performed = await performInterruptedDurableRecovery(plan, boundProvider, {
      time: this.deps.runtime.time,
      storage: this.deps.runtime.storage,
    });
    fence.signal.throwIfAborted();
    fence.onCommitStart();
    await finalizeInterruptedDurableRecovery(plan, performed, status, {
      runtime: this.deps.runtime,
      conversationManager: this.deps.conversationManager,
      executionFinisher: this.deps.executionFinisher,
      abortRegistry: this.deps.abortRegistry,
      launchAdmission: this.deps.launchAdmission,
      launchPermit: null,
      finalizationFence: fence,
    });
  }

  async adoptRunningJob(
    authority: ProviderRecoveryAuthority,
    runtimeRecord: JobRuntime,
  ): Promise<{ adopted: boolean; cleanup: () => void }> {
    const { launchRecord } = authority;
    const pool = launchRecord.pool;
    const jobId = launchRecord.jobId;

    if (!isDurableCliRuntime(runtimeRecord)) {
      throw new Error(`Unsupported runtime transport for adoptRunningJob(${jobId}): ${runtimeRecord.transport}`);
    }
    let permit: LaunchPermit | null = null;
    try {
      permit = this.deps.launchRecovery.restoreActiveLaunch(jobId, launchRecord.provider, launchRecord.owner, pool);
      this.deps.progressStore.rebindNamespace(jobId, this.deps.backendNamespace, this.deps.bundleHash);
    } catch (error: unknown) {
      this.cleanupRecoveryRegistration(jobId, launchRecord.execution, null, permit);
      throw error;
    }

    let cleaned = false;
    return {
      adopted: true,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        this.cleanupRecoveryRegistration(jobId, launchRecord.execution, null, permit);
      },
    };
  }

  private cleanupRecoveryRegistration(
    jobId: string,
    execution: number,
    queuedHandle: QueuedHandle | null = null,
    permit: LaunchPermit | null = null,
  ): void {
    try {
      if (queuedHandle !== null) {
        void queuedHandle.waitForPermit().catch(() => undefined);
        const cancellation = queuedHandle.cancel();
        if (cancellation.kind === 'admitted') this.releaseRecoveryOwnership(cancellation.permit);
      }
      this.deps.abortRegistry.remove(jobId, execution);
      if (permit !== null) this.releaseRecoveryOwnership(permit);
    } catch (error: unknown) {
      if (error instanceof RecoveryOwnershipReleaseError) throw error;
      throw new RecoveryOwnershipReleaseError(jobId, error);
    }
  }

  private releaseRecoveryOwnership(permit: LaunchPermit): void {
    const release = this.deps.launchAdmission.releaseLaunch(permit);
    if (release.kind === 'transferred') {
      throw new RecoveryOwnershipReleaseError(
        permit.jobId,
        new Error(`Launch ownership transferred to ${JSON.stringify(release.holder)}.`),
      );
    }
  }

  private sessionProviderContinuity(
    session: Pick<ProviderRecoverySession, 'providerContinuity'>,
  ): ProviderContinuityBlob | undefined {
    return session.providerContinuity ?? undefined;
  }
}
