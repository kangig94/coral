import type { ExecutionRetryStatus } from '../jobs/records.js';
import type { ExecutionWaitDetail } from '../jobs/wait/execution-detail.js';
import type { ExecutionFinisher } from '../jobs/finishing.js';
import type { JobAttention } from './services/job-attention.js';
import type { JobSendRequest, JobSendServiceDeps } from './services/job-send.js';
import type { JobSendResult } from '../jobs/send.js';
import type { ProgressVisit } from '../jobs/wait/contract.js';
import type { WaitAdmission } from '../jobs/wait/session.js';
import type { ResultAvailability } from '../jobs/terminal/export.js';
import type {
  JobLaunchRequest,
  JobResumeRequest,
  ProviderJobLaunchDecision,
  WorkflowLaunchDecision,
} from '../jobs/launch.js';
import type { LaunchCoordinatorPort, SettlementRefusalRecorder } from '../jobs/contracts/admission.js';
import type { ProviderDurableSpawner } from '../providers/cli-runner.js';
import type { JobProgressStore } from '../jobs/contracts/job-store.js';
import type { JobProjectionDetail } from '../jobs/read-queries.js';
import type { JobEvent, LaunchReadiness } from '../jobs/records.js';
import type { JobPhase } from '../jobs/phase.js';
import type {
  WaitStreamEvent,
  WaitStreamOnceResult,
  WaitStreamRequest,
  WaitCarrierCoverage,
} from '../jobs/wait/contract.js';
import type { ProviderSendInput, ProviderStopCause, UsageSummary } from '../providers/contract.js';
import type { ProviderTurnSendResult } from '../providers/turn-send.js';
import type { InvocationContext } from '../runtime/invocation-context.js';
import type { AbortResult } from '../jobs/contracts/abort-registry.js';
import type { Runtime } from '../runtime/ports.js';
import type { JobConversation } from '../jobs/conversation/entry.js';
import type { CommitEventsFn } from '../store/append.js';
import type { ProviderBindingCatalog } from '../providers/catalog.js';
import type { PipelineAST } from '../workflow/ast.js';
import type { CanonicalWorkflowCommand } from '../workflow/compile.js';
import type { CanonicalWorkDir } from '../runtime/canonical-work-dir.js';
import type { TypedEventBus } from './event-bus.js';
import type { ChildPrincipalRegistry } from './child-principal-registry.js';
import type { AppServerProxyRoute } from '../jobs/contracts/app-server-proxy-route.js';
import type {
  ProviderOperationBindingPort,
  ProviderOperationCleanupRegistrar,
  SettledUnboundStatusHydrationPort,
} from '../jobs/contracts/provider-operation-lifecycle.js';

interface CoordinatorSessionOps {
  start(
    providerName: string,
    input: JobLaunchRequest,
    ctx: InvocationContext,
    signal?: AbortSignal,
  ): Promise<ProviderJobLaunchDecision>;
  resume(providerName: string, input: JobResumeRequest, ctx: InvocationContext): Promise<ProviderJobLaunchDecision>;
}

interface CoordinatorJobOps {
  readWaitAdmissions?(jobIds: readonly string[], epochKey: string, session?: object): WaitAdmission[];
  observeWaitCarriers?(jobIds: readonly string[], signal: AbortSignal): Promise<WaitCarrierCoverage>;
  readWaitAdmission?(jobId: string, epochKey: string, session?: object): WaitAdmission | null;
  holdsLocalAppServerExecution?(jobId: string, execution: number): boolean;
  /** Null when this service runs no local app-server turn for the execution. */
  sendToLocalAppServerExecution?(
    jobId: string,
    execution: number,
    input: ProviderSendInput,
  ): Promise<ProviderTurnSendResult> | null;
  abort(jobIds: string[]): AbortResult;
  send(request: JobSendRequest, ctx: InvocationContext): Promise<JobSendResult>;
  waitStream(req: WaitStreamRequest): AsyncGenerator<WaitStreamEvent>;
  waitStreamOnce(jobId: string, timeoutMs?: number): Promise<WaitStreamOnceResult>;
  awaitLaunch(jobId: string, timeoutMs: number): Promise<LaunchReadiness>;
  list(providerName: string): ListResult;
}

interface CoordinatorWorkflowOps {
  executeWorkflow(
    providerName: string,
    ast: PipelineAST,
    input: CanonicalWorkflowCommand,
    ctx: InvocationContext,
    workDir: CanonicalWorkDir,
    signal?: AbortSignal,
  ): Promise<WorkflowLaunchDecision>;
}

export type ProjectRequestPort = CoordinatorSessionOps & CoordinatorJobOps & CoordinatorWorkflowOps;

export interface ListResult {
  sessions: JobConversation[];
}

type CoordinatorLaunchCoordinator = LaunchCoordinatorPort &
  ProviderOperationBindingPort &
  SettledUnboundStatusHydrationPort &
  ProviderDurableSpawner & { admitTopLevelLaunch?: (workerLimit?: number) => boolean };

export type ExecutionServiceDeps = {
  readonly executionFinisher: ExecutionFinisher;
  jobLocations: JobSendServiceDeps['jobLocations'];
  jobSendAttempts: JobSendServiceDeps['attempts'];
  runningWorkflowJobs: Set<string>;
  runtime: Runtime;
  progressStore: JobProgressStore;
  bundleHash?: string;
  backendNamespace: string;
  launchCoordinator: CoordinatorLaunchCoordinator;
  settlementRefusalRecorder: SettlementRefusalRecorder;
  eventBus: TypedEventBus;
  providerRegistry: ProviderBindingCatalog;
  childPrincipalRegistry: ChildPrincipalRegistry;
  pluginRegistry: {
    discoverPluginRoot: (namespace: string) => string | null;
  };
  coordinatorCommit: CommitEventsFn;
  jobAttention?: JobAttention;
  loadJobProjectionDetail: (jobId: string) => JobProjectionDetail;
  loadJobWaitDetail: (jobId: string, requestedSeq?: number, jobIds?: readonly string[]) => ExecutionWaitDetail;
  readExecutionFinishingStatus?: (address: { jobId: string; execution: number }) => ExecutionRetryStatus | null;
  readJobLastSeq: (jobId: string) => number | null;
  visitProgress: ProgressVisit;

  aggregateWorkflowUsage: (workflowJobId: string) => UsageSummary | undefined;
  subscribeJobEvents: (options: {
    afterSeq: number;
    jobIds: readonly string[];
    abortSignal?: AbortSignal;
  }) => AsyncIterable<JobEvent>;
  getCurrentJournalSeq: () => number;
  currentJobEpochKey?: () => string | null;
  /** Internal waits admit children through job addressing and read each child's progress from its admitted epoch. */
  internalWait?: Readonly<{
    admissions: (jobIds: readonly string[], session: WaitStreamRequest) => WaitAdmission[];
    visitProgress: ProgressVisit;
  }>;
  observeJobAbsence?: (jobId: string) => boolean;
  observeResultAvailability: (jobId: string, execution?: number) => ResultAvailability;
  hintResultRepair?: (jobId: string, execution?: number) => void;
  /** Tries to route an app-server operation through a live provider proxy set (W2.3). Optional because most
   *  compositions (every test, and any coordinator with no live set) never wire it — `LaunchOrchestrator`
   *  falls back to in-process execution when absent, identically to the port returning `null`. */
  appServerProxyRoute?: AppServerProxyRoute;
  /** The registry's abort-side capability (W2.3) — see `LaunchOrchestratorDeps.operations` in
   *  `jobs/shell/launch.ts` for the full contract. Optional for the same reason `appServerProxyRoute` is. */
  operations?: { stop(jobId: string, cause: ProviderStopCause): void };
  providerOperationCleanup?: ProviderOperationCleanupRegistrar;
  providerProxyAuthorityFor?: JobSendServiceDeps['authorityFor'];
  sendToLocalAppServerExecution?: JobSendServiceDeps['sendToLocalExecution'];
  /**
   * Reports what is carrying each still-pending job, local-registry classification only. Optional because a
   * wait works without it — see `WaitCoordinatorDeps.observeCarriers` in `jobs/shell/wait.ts`.
   *
   * The result shape mirrors `CarrierWaitObservation` (`jobs/shell/wait.ts`) field-for-field rather than
   * importing it: this contracts module must stay a leaf per
   * `tests/invariants/api-export-scope.test.ts`, which bans `/shell/` and `/live/` imports here outright.
   */
  observeCarriers?: (jobIds: readonly string[]) => Promise<
    Array<
      Readonly<{
        jobId: string;
        liveness: 'live' | 'absent' | 'unknown';
        storedPhase: JobPhase;
        observedMaxJournalSeq: number;
      }>
    >
  >;
};
