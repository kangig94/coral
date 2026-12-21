import { ADMISSION_READ_TIMEOUT_MS, readAdmissionProjection } from '../jobs/admission-read.js';
import type { ProgressVisit } from '../jobs/wait/contract.js';
import { currentEventMetadata, withInvocationScope } from './invocation-scope.js';
import type { InvocationContext } from '../runtime/invocation-context.js';
import type { ExecutionServiceDeps, ListResult, ProjectRequestPort } from './contracts.js';
import type {
  ProviderRecoveryAuthority,
  RecoveredAppServerInterruptResult,
  RecoveryCapableService,
} from '../jobs/reconcile/contracts.js';
import type {
  JobLaunchRequest,
  JobResumeRequest,
  ProviderJobLaunchDecision,
  WorkflowLaunchDecision,
} from '../jobs/launch.js';
import type { AppServerRuntime, JobLaunch, JobRuntime, LaunchReadiness } from '../jobs/records.js';
import type { DurableCliRuntimeRecord } from '../runtime/durable-runtime.js';
import type { WaitStreamEvent, WaitStreamOnceResult, WaitStreamRequest } from '../jobs/wait/contract.js';
import type { PipelineAST } from '../workflow/ast.js';
import type { CanonicalWorkflowCommand } from '../workflow/compile.js';
import type { CanonicalWorkDir } from '../runtime/canonical-work-dir.js';
import type { AbortResult } from '../jobs/contracts/abort-registry.js';
import { AbortRegistry } from '../jobs/shell/abort-registry.js';
import type { ConversationExecutionPort, ConversationRecoveryPort } from '../jobs/conversation/contracts.js';
import { ConversationManager } from '../jobs/conversation/shell.js';
import { LaunchOrchestrator } from '../jobs/shell/launch.js';
import { WaitCoordinator } from '../jobs/shell/wait.js';
import type { TypedEventBus } from './event-bus.js';
import { normalizeCoralIntent, type CoralIntent } from './services/execution-policies.js';
import { JobLaunchService } from './services/job-launch.js';
import { WorkflowExecutionService } from './services/workflow-execution.js';
import { JobAbortService } from './services/job-abort.js';
import { JobSendService, type JobSendRequest } from './services/job-send.js';
import { refuseLaunch } from '../jobs/launch.js';
import type { JobSendResult } from '../jobs/send.js';
import type { ProviderSendInput } from '../providers/contract.js';
import type { ProviderTurnSendResult } from '../providers/turn-send.js';
import { JobWaitService } from './services/job-wait.js';
import { RecoveryService } from './services/recovery/service.js';
import { appendProviderTerminalInCommit } from './services/terminal-materializer.js';

/**
 * Handoff quiesce port: the dying daemon calls this immediately before
 * provider-host drain, so subsequent transport closure cannot record provider
 * terminals or release admission/session claim for active app-server jobs.
 *
 * Implementations synchronously close admission, then may await only durability
 * operations already admitted to the handoff fence. They never await provider
 * work or start new persistence after the fence.
 */
export interface HandoffQuiescePort {
  quiesceAppServerJobsForHandoff(): Promise<void>;
}

export class ExecutionService implements RecoveryCapableService, ProjectRequestPort, HandoffQuiescePort {
  private readonly runtime: ExecutionServiceDeps['runtime'];
  private readonly conversationManager: ConversationExecutionPort & ConversationRecoveryPort;
  private readonly abortRegistry: AbortRegistry;
  private readonly backendNamespace: string;
  private readonly bundleHash: string;
  private readonly progressStore: ExecutionServiceDeps['progressStore'];
  private readonly projectRoot: string;
  private readonly eventBus: TypedEventBus;
  private readonly launchOrchestrator: LaunchOrchestrator;
  private readonly launchService: JobLaunchService;
  private readonly workflowService: WorkflowExecutionService;
  private readonly abortService: JobAbortService;
  private readonly sendService: JobSendService;
  private readonly waitService: JobWaitService;
  private readonly recoveryService: RecoveryService;
  private invocationCorrelationSeq = 0;

  constructor(ctx: InvocationContext, deps: ExecutionServiceDeps) {
    this.projectRoot = ctx.projectRoot;
    this.runtime = deps.runtime;
    this.eventBus = deps.eventBus;
    const coordinatorCommit = deps.coordinatorCommit;
    const scopedConversations = new ConversationManager(
      ctx.projectRoot,
      deps.runtime,
      coordinatorCommit,
      deps.progressStore.getDb(),
    );
    this.conversationManager = scopedConversations.forExecutionOwner();
    this.abortRegistry = new AbortRegistry();
    this.backendNamespace = deps.backendNamespace;
    this.bundleHash = deps.bundleHash ?? 'unknown';
    this.progressStore = deps.progressStore;

    this.launchOrchestrator = new LaunchOrchestrator({
      conversationManager: this.conversationManager,
      abortRegistry: this.abortRegistry,
      progressStore: this.progressStore,
      launchAdmission: deps.launchCoordinator,
      providerOperationBinding: deps.launchCoordinator,
      durableSpawner: deps.launchCoordinator,
      providerRegistry: deps.providerRegistry,
      runtime: this.runtime,
      coordinatorCommit,
      currentJobEpochKey: deps.currentJobEpochKey,
      backendNamespace: this.backendNamespace,
      bundleHash: this.bundleHash,
      settlementRefusalRecorder: deps.settlementRefusalRecorder,
      getEventMetadata: () => {
        try {
          return currentEventMetadata();
        } catch {
          return null;
        }
      },
      terminalMaterializer: { appendProviderTerminalInCommit },
      executionFinisher: deps.executionFinisher,
      ...(deps.operations === undefined ? {} : { operations: deps.operations }),
      ...(deps.appServerProxyRoute === undefined ? {} : { appServerProxyRoute: deps.appServerProxyRoute }),
    });
    deps.providerOperationCleanup?.register(this.launchOrchestrator);
    const waitCoordinator = new WaitCoordinator({
      conversationManager: scopedConversations,
      launchQueue: deps.launchCoordinator,
      eventBus: this.eventBus,
      time: this.runtime.time,
      loadJobWaitDetail: deps.loadJobWaitDetail,
      readJobLastSeq: deps.readJobLastSeq,
      readExecutionFinishingStatus: deps.readExecutionFinishingStatus,

      visitProgress: deps.visitProgress,
      aggregateWorkflowUsage: deps.aggregateWorkflowUsage,
      subscribeJobEvents: deps.subscribeJobEvents,
      getCurrentJournalSeq: deps.getCurrentJournalSeq,
      currentJobEpochKey: deps.currentJobEpochKey,
      internalWait: deps.internalWait,
      observeJobAbsence: deps.observeJobAbsence,
      resultJobsRoot: this.runtime.paths.coral.exports.jobsRoot,
      observeResultAvailability: deps.observeResultAvailability,
      hintResultRepair: deps.hintResultRepair,
      observeCarriers: deps.observeCarriers,
    });

    this.recoveryService = new RecoveryService({
      executionFinisher: deps.executionFinisher,
      runtime: this.runtime,
      conversationManager: this.conversationManager,
      abortRegistry: this.abortRegistry,
      backendNamespace: this.backendNamespace,
      bundleHash: this.bundleHash,
      progressStore: this.progressStore,
      launchAdmission: deps.launchCoordinator,
      launchRecovery: deps.launchCoordinator,
      providerRegistry: deps.providerRegistry,
      launchOrchestrator: this.launchOrchestrator,
      childPrincipalRegistry: deps.childPrincipalRegistry,
      parentPrincipal: ctx.principal,
      ...(deps.operations === undefined ? {} : { operations: deps.operations }),
    });
    this.launchService = new JobLaunchService({
      runtime: this.runtime,
      conversationManager: this.conversationManager,
      backendNamespace: this.backendNamespace,
      bundleHash: this.bundleHash,
      providerRegistry: deps.providerRegistry,
      pluginRegistry: deps.pluginRegistry,
      progressStore: this.progressStore,
      launchOrchestrator: this.launchOrchestrator,
      childPrincipalRegistry: deps.childPrincipalRegistry,
    });
    this.waitService = new JobWaitService({
      jobAttention: deps.jobAttention,
      runtime: this.runtime,
      waitCoordinator,
      loadJobProjectionDetail: deps.loadJobProjectionDetail,
      subscribeJobEvents: deps.subscribeJobEvents,
      getCurrentJournalSeq: deps.getCurrentJournalSeq,
    });
    this.workflowService = new WorkflowExecutionService({
      executionFinisher: deps.executionFinisher,
      currentJobEpochKey: deps.currentJobEpochKey,
      runningJobs: deps.runningWorkflowJobs,
      runtime: this.runtime,
      abortRegistry: this.abortRegistry,
      backendNamespace: this.backendNamespace,
      bundleHash: this.bundleHash,
      progressStore: this.progressStore,
      providerRegistry: deps.providerRegistry,
      coordinatorCommit,
      launchOrchestrator: this.launchOrchestrator,
      admitTopLevelLaunch: (workerLimit) => deps.launchCoordinator.admitTopLevelLaunch?.(workerLimit) ?? true,
      executionPort: {
        coralDispatch: (providerName, coralName, input, requestCtx) =>
          this.runWithInvocationScope(requestCtx, () =>
            this.dispatchCoralIntent(providerName, coralName, input as CoralIntent, requestCtx),
          ),
        resume: (providerName, input, requestCtx) =>
          this.runWithInvocationScope(requestCtx, () =>
            this.launchService.resume(providerName, input as JobResumeRequest, requestCtx),
          ),
        abort: (jobIds) => this.abortService.abort(jobIds),
        awaitLaunch: (jobId, timeoutMs) => this.waitService.awaitLaunch(jobId, timeoutMs),
        waitStream: (req) => this.waitService.waitStream(req),
      },
    });
    this.abortService = new JobAbortService({
      abortRegistry: this.abortRegistry,
      readStatus: (jobId) => this.progressStore.readStatus(jobId),
    });
    this.sendService = new JobSendService({
      time: this.runtime.time,
      progressStore: this.progressStore,
      jobLocations: deps.jobLocations,
      attempts: deps.jobSendAttempts,
      currentJobEpochKey: () => this.launchOrchestrator.currentJobEpochKey(),
      resume: (request, requestCtx) => this.resumeContinuation(request, requestCtx),
      authorityFor: (identity) => deps.providerProxyAuthorityFor?.(identity) ?? null,
      sendToLocalExecution: (jobId, execution, message) =>
        deps.sendToLocalAppServerExecution?.(jobId, execution, message) ?? null,
    });
  }

  private async resumeContinuation(
    request: JobSendRequest,
    ctx: InvocationContext,
  ): Promise<ProviderJobLaunchDecision> {
    const status = await readAdmissionProjection(
      () => this.progressStore.readStatus(request.jobId),
      this.runtime.time,
      request.conversationReadDeadline ?? this.runtime.time.now() + ADMISSION_READ_TIMEOUT_MS,
    );
    if (status?.provider === null || status?.provider === undefined)
      return Promise.resolve(refuseLaunch('transport_unsupported', 'The job has no provider.'));
    return this.launchService.resume(
      status.provider,
      {
        jobId: request.jobId,
        prompt: request.input,
        originatingClientMessageId: request.clientMessageId,
        continuationTarget: request.target,
        conversationReadDeadline: request.conversationReadDeadline,
      },
      ctx,
    );
  }

  holdsLocalAppServerExecution(jobId: string, execution: number): boolean {
    return this.launchOrchestrator.holdsLocalAppServerExecution(jobId, execution);
  }

  sendToLocalAppServerExecution(
    jobId: string,
    execution: number,
    input: ProviderSendInput,
  ): Promise<ProviderTurnSendResult> | null {
    return this.launchOrchestrator.sendToLocalAppServerExecution(jobId, execution, input);
  }

  private runWithInvocationScope<T>(ctx: InvocationContext, run: () => T): T {
    return withInvocationScope(
      {
        namespace: this.backendNamespace,
        project: ctx.projectRoot,
        correlationId: `${this.backendNamespace}:${this.projectRoot}:${++this.invocationCorrelationSeq}`,
      },
      run,
    );
  }

  private async dispatchCoralIntent(
    providerName: string,
    coralName: string,
    input: CoralIntent,
    ctx: InvocationContext,
  ): Promise<ProviderJobLaunchDecision> {
    const normalized = normalizeCoralIntent(input);
    if ('status' in normalized) return normalized;
    return this.launchService.coralDispatch(providerName, coralName, normalized, ctx);
  }

  async start(
    providerName: string,
    input: JobLaunchRequest,
    ctx: InvocationContext,
    signal?: AbortSignal,
  ): Promise<ProviderJobLaunchDecision> {
    return this.runWithInvocationScope(ctx, async () => this.launchService.start(providerName, input, ctx, signal));
  }

  async resume(
    providerName: string,
    input: JobResumeRequest,
    ctx: InvocationContext,
  ): Promise<ProviderJobLaunchDecision> {
    return this.runWithInvocationScope(ctx, async () => this.launchService.resume(providerName, input, ctx));
  }

  async coralDispatch(
    providerName: string,
    coralName: string,
    input: CoralIntent,
    ctx: InvocationContext,
  ): Promise<ProviderJobLaunchDecision> {
    return this.runWithInvocationScope(ctx, async () => this.dispatchCoralIntent(providerName, coralName, input, ctx));
  }

  async executeWorkflow(
    providerName: string,
    ast: PipelineAST,
    input: CanonicalWorkflowCommand,
    ctx: InvocationContext,
    workDir: CanonicalWorkDir,
    signal?: AbortSignal,
  ): Promise<WorkflowLaunchDecision> {
    return this.workflowService.executeWorkflow({ providerName, ast, input, ctx, workDir, signal });
  }

  list(providerName: string): ListResult {
    return this.launchService.list(providerName);
  }

  abort(jobIds: string[]): AbortResult {
    return this.abortService.abort(jobIds);
  }

  send(request: JobSendRequest, ctx: InvocationContext): Promise<JobSendResult> {
    return this.runWithInvocationScope(ctx, () => this.sendService.send(request, ctx));
  }

  async waitForJobTerminal(jobId: string, timeoutMs?: number): Promise<void> {
    return this.waitService.waitForJobTerminal(jobId, timeoutMs);
  }

  recoverQueuedJob(authority: ProviderRecoveryAuthority): Promise<string> {
    return this.recoveryService.recoverQueuedJob(authority);
  }

  captureProviderRecoveryAuthority(
    launchRecord: JobLaunch,
  ): ReturnType<RecoveryService['captureProviderRecoveryAuthority']> {
    return this.recoveryService.captureProviderRecoveryAuthority(launchRecord);
  }

  adoptRunningJob(
    authority: ProviderRecoveryAuthority,
    runtimeRecord: JobRuntime,
  ): Promise<{ adopted: boolean; cleanup: () => void }> {
    return this.recoveryService.adoptRunningJob(authority, runtimeRecord);
  }

  async finalizeInterruptedDurableJob(
    authority: ProviderRecoveryAuthority,
    runtimeRecord: DurableCliRuntimeRecord,
    observation: Parameters<RecoveryCapableService['finalizeInterruptedDurableJob']>[2],
    fence: Parameters<RecoveryCapableService['finalizeInterruptedDurableJob']>[3],
  ): Promise<void> {
    return this.recoveryService.finalizeInterruptedDurableJob(authority, runtimeRecord, observation, fence);
  }

  async interruptAppServerJob(
    authority: ProviderRecoveryAuthority,
    runtimeRecord: AppServerRuntime,
  ): Promise<RecoveredAppServerInterruptResult> {
    return this.recoveryService.interruptAppServerJob(authority, runtimeRecord);
  }

  async finalizeInterruptedAppServerJob(
    authority: ProviderRecoveryAuthority,
    runtimeRecord: AppServerRuntime,
    context: Parameters<RecoveryCapableService['finalizeInterruptedAppServerJob']>[2],
  ): Promise<void> {
    return this.recoveryService.finalizeInterruptedAppServerJob(authority, runtimeRecord, context);
  }

  quiesceAppServerJobsForHandoff(): Promise<void> {
    return this.launchOrchestrator.quiesceAppServerJobsForHandoff();
  }

  async awaitLaunch(jobId: string, timeoutMs: number): Promise<LaunchReadiness> {
    return this.waitService.awaitLaunch(jobId, timeoutMs);
  }

  visitProgress: ProgressVisit = (epoch, read) => this.waitService.visitProgress(epoch, read);

  readWaitAdmissions(jobIds: readonly string[], epochKey: string, session?: object) {
    return this.waitService.readWaitAdmissions?.(jobIds, epochKey, session) ?? [];
  }

  observeWaitCarriers(jobIds: readonly string[], signal: AbortSignal) {
    return (
      this.waitService.observeWaitCarriers?.(jobIds, signal) ??
      Promise.resolve({ unknownJobIds: [...jobIds], interrupted: [], frontier: 0 })
    );
  }

  readWaitAdmission(jobId: string, epochKey: string, session?: object) {
    return this.waitService.readWaitAdmission(jobId, epochKey, session);
  }

  async *waitStream(req: WaitStreamRequest): AsyncGenerator<WaitStreamEvent> {
    yield* this.waitService.waitStream(req);
  }

  async waitStreamOnce(jobId: string, timeoutMs?: number): Promise<WaitStreamOnceResult> {
    return this.waitService.waitStreamOnce(jobId, timeoutMs);
  }
}
