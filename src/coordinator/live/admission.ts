import {
  assessHostPressure,
  HOST_PRESSURE_MODE_ENV,
  HOST_PRESSURE_IO_THRESHOLD_ENV,
  parseHostPressurePolicy,
  type HostPressure,
  type HostPressureObservation,
  type HostPressurePolicy,
} from '../../infra/host-pressure.js';
import { backendLog } from '../../infra/backend-log.js';
import { hostFailureDomainName } from '../../infra/failure-domain.js';
import { parseCustodyProcessTicket } from '../../infra/custody-process-ticket.js';
import { raceObserved } from '../../infra/promise-signal.js';
import type { Runtime } from '../../runtime/ports.js';
import {
  type CliExecResult,
  type DurableProcessRetention,
  type DurableProcessCleanup,
  type DurableProcessCleanupOutcome,
  type PendingDurableLaunch,
  type PendingDurableLaunchIdentity,
  type SpawnDurableJobOptions,
  spawnDurableJobTransport,
} from './durable-transport.js';
import { AbortRegistry } from '../../jobs/shell/abort-registry.js';
import {
  type ContainedProviderServerHandle,
  type HeldProviderServerSpawn,
  type ProviderContainmentAcceptance,
  type ProviderServerFailedSpawnCleanupAcceptor,
  type ProviderResponseObservationSink,
  type SpawnProviderServerOptions,
  spawnProviderServerTransport,
} from '../../providers/app-server-transport.js';
import { CliBusyError } from '../../runtime/cli-busy.js';
import { getActiveLimit, parsePositiveInt } from './worker-limits.js';
import {
  SuccessionAdmissionPausedError,
  type AdmissionResult,
  type LaunchAdmissionPolicy,
  type LaunchCoordinatorPort,
  type LaunchPermit,
  type LaunchPermitDiagnostic,
  type LaunchPermitReclamationDiagnostic,
  type LaunchPermitReclamationEvidence,
  type LaunchReclamationProbeResult,
  type LaunchPool,
  type LaunchRelease,
  type LaunchReleaseDiagnostic,
  type LaunchReservationView,
  type PermitHolder,
  type QueueCancellation,
  type QueuedHandle,
  type ReclaimablePermitHolderKind,
} from '../../jobs/contracts/admission.js';
import type {
  ProviderOperationCancellationResult,
  ProviderOperationCommitResult,
  ProviderOperationBindingIdentity,
  ProviderOperationBindingPort,
  ProviderOperationBindingRetirementDisposition,
  ProviderOperationJournalProbeResult,
  ProviderOperationPrepareResult,
  ProviderOperationSettlementResult,
  SettledUnboundStatusHydrationResult,
  SettledUnboundStatusAbsence,
  SettledUnboundStatusOwnership,
  SettledUnboundStatusSubject,
  SettledUnboundStatusPort,
} from '../../jobs/contracts/provider-operation-lifecycle.js';
import type { ExecutionOwner } from '../../runtime/execution-owner.js';
import { assertProviderHostPlatformSupported } from '../../providers/host-admission.js';
import type { TimerHandle } from '../../infra/port-types.js';

export function getMaxQueueSize(env: Pick<Runtime['env'], 'get'>): number {
  return Math.min(Math.max(parsePositiveInt(env.get('CORAL_MAX_QUEUE_SIZE'), 20), 1), 1000);
}

type QueuedLaunchEntry = {
  reservationId: string;
  jobId: string;
  provider: string;
  executionOwner: ExecutionOwner;
  targetHolder: PermitHolder;
  pressurePolicy: HostPressurePolicy;
  pressureReason: string | undefined;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  admittedPermit: LaunchPermit | null;
  claimedPermit: LaunchPermit | null;
  permitPromise: Promise<LaunchPermit> | null;
  cancellation: QueueCancellation | null;
};

type ActiveLaunchReservation = Readonly<{
  permit: LaunchPermit;
  executionOwner: ExecutionOwner;
}>;

type PoolState = { active: Map<string, ActiveLaunchReservation>; queued: QueuedLaunchEntry[] };

type ProviderOperationBindingState =
  | Readonly<{
      kind: 'settled-unbound';
      identity: ProviderOperationBindingIdentity;
      unknownObservations: number;
      successor:
        | Readonly<{ kind: 'mailbox' }>
        | Readonly<{ kind: 'provider-operation-journal' }>
        | Readonly<{ kind: 'recovery-quarantine'; ownership: SettledUnboundStatusOwnership }>
        | Readonly<{ kind: 'status-recording-refused' }>;
    }>
  | Readonly<{ kind: 'prepared'; sourcePermit: LaunchPermit }>
  | Readonly<{ kind: 'bound'; proxyPermit: LaunchPermit }>
  | Readonly<{ kind: 'settled'; reservationId: string }>;

const QUEUE_CANCELED_MESSAGE = 'Launch canceled while queued';
const QUEUE_DRAINED_MESSAGE = 'Launch canceled while queue was drained';
const SHUTDOWN_LAUNCH_REJECTED_MESSAGE = 'Launch rejected because shutdown has begun';
const TERMINATION_RETRY_INTERVAL_MS = 50;
export const SUCCESSION_PAUSE_ATTEMPT_MS = 5_000;
export const SUCCESSION_PAUSE_TOTAL_MS = 15_000;
export const SUCCESSION_PAUSE_ROLLING_WINDOW_MS = 60_000;
export const MAX_LAUNCH_RELEASE_DIAGNOSTICS = 100;
export const MAX_LAUNCH_RECLAMATION_DIAGNOSTICS = 100;
// Admission precedes the first job journal append, so journal absence cannot authorize release inside this window.
export const LAUNCH_RECLAMATION_AGE_FLOOR_MS = 30_000;
export const LAUNCH_RECLAMATION_SWEEP_INTERVAL_MS = 5_000;
export const MAX_SETTLED_UNBOUND_BINDINGS = 1_024;
export const SETTLED_UNBOUND_ABSENCE_CHECK_MS = 30_000;
export const SETTLED_UNBOUND_UNKNOWN_OBSERVATION_LIMIT = 3;

function unknownLaunchPool(pool: never): never {
  throw new Error(`Launch admission invariant violated: unknown pool ${JSON.stringify(pool)}.`);
}

export class DuplicateLaunchReservationError extends Error {
  constructor(jobId: string, pool: LaunchPool) {
    super(`Launch reservation already exists for job ${jobId} in pool ${pool}.`);
    this.name = 'DuplicateLaunchReservationError';
  }
}

export type PendingLaunchSettlementDisposition =
  | Readonly<{ kind: 'all-pending-launches-settled' }>
  | Readonly<{
      kind: 'pending-launches-unresolved-at-deadline';
      pendingLaunches: number;
      retainedLaunches: readonly PendingDurableLaunchIdentity[];
      owner: 'launch-coordinator';
    }>;

export type SuccessionPauseDecision =
  | Readonly<{ kind: 'paused'; attemptId: string; deadlineAtMs: number; deadlineMonotonicMs: number }>
  | Readonly<{ kind: 'refused'; reason: 'stale-preparation' | 'pause-active' | 'aggregate-budget-exhausted' }>;

type PauseInterval = Readonly<{ startedAtMs: number; endedAtMs: number }>;
type ActiveSuccessionPause = Readonly<{
  attemptId: string;
  startedAtMs: number;
  timer: TimerHandle;
}>;

export type ChildTerminationDisposition =
  | Readonly<{ kind: 'all-children-observed-absent' }>
  | Readonly<{
      kind: 'children-unresolved-at-deadline';
      processes: readonly Exclude<DurableProcessCleanupOutcome, { kind: 'observed-absent' }>[];
      cleanupHandles: number;
      retainedProcesses: readonly DurableProcessRetention[];
      cleanupFailures: number;
      owner: 'launch-coordinator';
    }>;

type CleanupAttemptState =
  | Readonly<{ kind: 'running'; task: Promise<DurableProcessCleanupOutcome> }>
  | Readonly<{
      kind: 'settled';
      task: Promise<DurableProcessCleanupOutcome>;
      outcome: PromiseSettledResult<DurableProcessCleanupOutcome>;
    }>;

type CleanupOutcomeConsumption = Readonly<{ kind: 'observed-absent' }> | Readonly<{ kind: 'retained' }>;

type LaunchReclamationOracle<K extends ReclaimablePermitHolderKind = ReclaimablePermitHolderKind> = (
  permit: LaunchPermit & { holder: Extract<PermitHolder, { kind: K }> },
) => LaunchReclamationProbeResult<K>;

export class LaunchCoordinator implements LaunchCoordinatorPort, ProviderOperationBindingPort {
  private readonly cleanupHandles = new Map<symbol, DurableProcessCleanup>();
  private readonly cleanupRetentions = new Map<DurableProcessCleanup, DurableProcessRetention>();
  private readonly cleanupAttempts = new Map<DurableProcessCleanup, CleanupAttemptState>();
  private readonly pendingDurableLaunches = new Set<PendingDurableLaunch>();
  private nextProviderServerGeneration = 1;
  private readonly ownedProviderHostDomains = new Set<string>();
  private readonly pools: Record<LaunchPool, PoolState> = {
    default: { active: new Map(), queued: [] },
    discuss: { active: new Map(), queued: [] },
    curate: { active: new Map(), queued: [] },
  };
  private readonly operationBindings = new Map<string, ProviderOperationBindingState>();
  private readonly settledUnboundChecks = new Map<string, TimerHandle>();
  private readonly nonReleasedLaunches = new Map<string, LaunchReleaseDiagnostic>();
  private readonly reclaimedLaunches = new Map<string, LaunchPermitReclamationDiagnostic>();
  private readonly launchReclamationOracles = new Map<ReclaimablePermitHolderKind, LaunchReclamationOracle>();
  private readonly internalAbortRegistry: AbortRegistry;
  private readonly bootPressurePolicy: HostPressurePolicy;
  private defaultWorkerLimit?: number;
  private pressureTimer: TimerHandle | null = null;
  private pressureRefreshPending = false;
  private shutdownRequested = false;
  private successionAdmissionRevision = 0;
  private readonly successionObligationListeners = new Set<() => void>();
  private successionPause: ActiveSuccessionPause | null = null;
  private successionWriterParkAttemptId: string | null = null;
  private readonly successionPauseIntervals: PauseInterval[] = [];
  private providerOperationJournalProbe:
    | ((identity: ProviderOperationBindingIdentity) => ProviderOperationJournalProbeResult)
    | null = null;
  private settledUnboundStatus: SettledUnboundStatusPort | null = null;
  private readonly runtime: Runtime;
  private activeEpochPath: string | null = null;
  private activeEpochKey: string | null = null;

  constructor(options: { runtime: Runtime }) {
    this.runtime = options.runtime;
    const mode = this.runtime.env.get(HOST_PRESSURE_MODE_ENV);
    this.bootPressurePolicy = parseHostPressurePolicy({
      [HOST_PRESSURE_MODE_ENV]: mode,
      [HOST_PRESSURE_IO_THRESHOLD_ENV]: this.runtime.env.get(HOST_PRESSURE_IO_THRESHOLD_ENV),
    });
    if (mode !== undefined && mode !== 'observe' && mode !== 'ignore') {
      backendLog.warn('Invalid CORAL_HOST_PRESSURE; expected "observe" or "ignore". Using "observe".');
    }
    this.internalAbortRegistry = new AbortRegistry();
  }

  bindActiveEpochPath(path: string, epochKey: string | null = null): void {
    this.activeEpochPath = path;
    this.activeEpochKey = epochKey;
  }

  activeStoreEpochDirectory(): string | null {
    return this.activeEpochPath;
  }

  activeStoreEpochLineageKey(): string | null {
    return this.activeEpochKey;
  }

  getInternalAbortRegistry(): AbortRegistry {
    return this.internalAbortRegistry;
  }

  connectProviderOperationBindingJournal(
    probe: (identity: ProviderOperationBindingIdentity) => ProviderOperationJournalProbeResult,
  ): void {
    this.providerOperationJournalProbe = probe;
  }

  connectSettledUnboundStatus(status: SettledUnboundStatusPort): void {
    this.settledUnboundStatus = status;
  }

  connectLaunchReclamationOracle(kind: 'local-execution', oracle: LaunchReclamationOracle<'local-execution'>): void;
  connectLaunchReclamationOracle(kind: 'recovery', oracle: LaunchReclamationOracle<'recovery'>): void;
  connectLaunchReclamationOracle(kind: 'proxy-operation', oracle: LaunchReclamationOracle<'proxy-operation'>): void;
  connectLaunchReclamationOracle(
    kind: 'undecided-provider-operation',
    oracle: LaunchReclamationOracle<'undecided-provider-operation'>,
  ): void;
  connectLaunchReclamationOracle(kind: ReclaimablePermitHolderKind, oracle: unknown): void {
    this.launchReclamationOracles.set(kind, oracle as LaunchReclamationOracle);
  }

  get active(): number {
    let total = 0;
    for (const state of Object.values(this.pools)) {
      total += state.active.size;
    }
    return total;
  }

  admissionRevision(): number {
    return this.successionAdmissionRevision;
  }

  subscribeSuccessionObligationChanges(listener: () => void): () => void {
    this.successionObligationListeners.add(listener);
    return () => this.successionObligationListeners.delete(listener);
  }

  private notifySuccessionObligationChange(): void {
    for (const listener of this.successionObligationListeners) listener();
  }

  beginSuccessionCommitWindow(attemptId: string, expectedRevision: number): SuccessionPauseDecision {
    if (this.successionAdmissionRevision !== expectedRevision) {
      return { kind: 'refused', reason: 'stale-preparation' };
    }
    if (this.successionPause !== null || this.successionWriterParkAttemptId !== null) {
      return { kind: 'refused', reason: 'pause-active' };
    }

    const now = this.successionClockMs();
    const windowStart = now - SUCCESSION_PAUSE_ROLLING_WINDOW_MS;
    let spentMs = 0;
    for (const interval of this.successionPauseIntervals) {
      spentMs += Math.max(0, interval.endedAtMs - Math.max(interval.startedAtMs, windowStart));
    }
    if (spentMs + SUCCESSION_PAUSE_ATTEMPT_MS > SUCCESSION_PAUSE_TOTAL_MS) {
      return { kind: 'refused', reason: 'aggregate-budget-exhausted' };
    }

    const deadlineAtMs = this.runtime.time.now() + SUCCESSION_PAUSE_ATTEMPT_MS;
    const timer = this.runtime.time.setTimeout(() => {
      this.finishSuccessionPause(attemptId);
    }, SUCCESSION_PAUSE_ATTEMPT_MS);
    this.successionPause = { attemptId, startedAtMs: now, timer };
    return { kind: 'paused', attemptId, deadlineAtMs, deadlineMonotonicMs: now + SUCCESSION_PAUSE_ATTEMPT_MS };
  }

  endSuccessionCommitWindow(attemptId: string): boolean {
    if (this.successionWriterParkAttemptId === attemptId) this.successionWriterParkAttemptId = null;
    return this.finishSuccessionPause(attemptId);
  }

  private finishSuccessionPause(attemptId: string): boolean {
    const pause = this.successionPause;
    if (pause === null || pause.attemptId !== attemptId) return false;
    this.runtime.time.clearTimeout(pause.timer);
    this.successionPause = null;
    const now = this.successionClockMs();
    this.successionPauseIntervals.push({ startedAtMs: pause.startedAtMs, endedAtMs: now });
    const windowStart = now - SUCCESSION_PAUSE_ROLLING_WINDOW_MS;
    while (this.successionPauseIntervals[0]?.endedAtMs <= windowStart) {
      this.successionPauseIntervals.shift();
    }
    return true;
  }

  successionAdmissionPaused(): boolean {
    return this.successionPause !== null || this.successionWriterParkAttemptId !== null;
  }

  beginSuccessionWriterPark(attemptId: string): void {
    if (this.successionPause?.attemptId !== attemptId) throw new Error('Succession commit window is not active.');
    this.successionWriterParkAttemptId = attemptId;
  }

  admitTopLevelLaunch(workerLimit?: number): boolean {
    if (this.successionAdmissionPaused()) return false;
    this.successionAdmissionRevision++;
    if (workerLimit !== undefined && workerLimit !== this.defaultWorkerLimit) {
      this.defaultWorkerLimit = workerLimit;
      this.admitQueuedLaunches('default');
    }
    return true;
  }

  private activeLimit(pool: LaunchPool): number {
    if (pool === 'default' && this.defaultWorkerLimit !== undefined) return this.defaultWorkerLimit;
    return getActiveLimit(pool, this.runtime.env);
  }

  private successionClockMs(): number {
    return Number(this.runtime.time.monotonicNow());
  }

  requestLaunch(
    jobId: string,
    provider: string,
    executionOwner: ExecutionOwner,
    pool: LaunchPool,
    acceptedWork = false,
    { pressurePolicy = this.bootPressurePolicy, workerLimit }: LaunchAdmissionPolicy = {},
  ): AdmissionResult {
    if (this.shutdownRequested) throw new Error(SHUTDOWN_LAUNCH_REJECTED_MESSAGE);
    if (this.successionPause !== null || this.successionWriterParkAttemptId !== null) {
      if (!acceptedWork) throw new SuccessionAdmissionPausedError();
      this.successionAdmissionRevision++;
    }
    const activeLaunches = this.getActiveMap(pool);
    const queuedLaunches = this.getQueue(pool);
    this.rejectDuplicateReservation(jobId);

    // Already accepted workflow steps can carry an older environment than the latest dispatch.
    if (pool === 'default' && !acceptedWork && workerLimit !== undefined) this.defaultWorkerLimit = workerLimit;
    if (queuedLaunches.length > 0) this.admitQueuedLaunches(pool);

    const hasCapacity = activeLaunches.size < this.activeLimit(pool);
    const pressureReason =
      hasCapacity && this.observesPressure(pool, activeLaunches.size, pressurePolicy)
        ? assessHostPressure(this.readAdmissionPressure(), pressurePolicy).holdReason
        : undefined;
    if (hasCapacity && pressureReason === undefined) {
      const permit = this.createPermit({
        reservationId: this.runtime.ids.uuid(),
        jobId,
        pool,
        provider,
        holder: { kind: 'local-execution' },
      });
      activeLaunches.set(jobId, { permit, executionOwner });
      if (queuedLaunches.length > 0) this.syncPressureTimer();
      return { type: 'immediate', permit };
    }

    if (queuedLaunches.length >= getMaxQueueSize(this.runtime.env)) return 'queue_full';

    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });

    const entry: QueuedLaunchEntry = {
      reservationId: this.runtime.ids.uuid(),
      jobId,
      provider,
      executionOwner,
      targetHolder: { kind: 'local-execution' },
      pressurePolicy,
      pressureReason,
      promise,
      resolve,
      reject,
      admittedPermit: null,
      claimedPermit: null,
      permitPromise: null,
      cancellation: null,
    };
    queuedLaunches.push(entry);
    this.syncPressureTimer();
    this.successionAdmissionRevision++;
    return this.queuedHandle(entry, pool);
  }

  releaseLaunch(permit: LaunchPermit): LaunchRelease {
    const activeLaunches = this.getActiveMap(permit.pool);
    const active = activeLaunches.get(permit.jobId);
    if (active === undefined || active.permit.reservationId !== permit.reservationId) {
      return this.recordNonReleasedLaunch(permit, { kind: 'already-released', pool: permit.pool });
    }
    if (!this.sameHolder(active.permit.holder, permit.holder)) {
      return this.recordNonReleasedLaunch(permit, {
        kind: 'transferred',
        pool: permit.pool,
        holder: active.permit.holder,
      });
    }
    activeLaunches.delete(permit.jobId);
    this.successionAdmissionRevision++;
    this.cancelPreparedBindingsForPermit(permit);
    this.notifySuccessionObligationChange();
    return { kind: 'released', pool: permit.pool, admittedNext: this.admitQueuedLaunches(permit.pool) };
  }

  queueDepth(pool: LaunchPool = 'default'): number {
    return this.getQueue(pool).length;
  }

  queuePosition(jobId: string, pool: LaunchPool): number | null {
    const index = this.getQueue(pool).findIndex((entry) => entry.jobId === jobId);
    return index === -1 ? null : index + 1;
  }

  getActiveJobIds(pool: LaunchPool = 'default'): string[] {
    return [...this.getActiveMap(pool).keys()];
  }

  activeLaunchPermits(): LaunchPermitDiagnostic[] {
    const now = this.runtime.time.now();
    return (Object.entries(this.pools) as Array<[LaunchPool, PoolState]>).flatMap(([pool, state]) =>
      [...state.active.values()].map(({ permit, executionOwner }) => ({
        reservationId: permit.reservationId,
        jobId: permit.jobId,
        pool,
        provider: permit.provider,
        holder: permit.holder,
        executionOwner,
        heldForMs: Math.max(0, now - permit.acquiredAt),
      })),
    );
  }

  pendingLaunchJobIds(): readonly string[] {
    return [
      ...new Set([
        ...Object.values(this.pools).flatMap((state) => state.queued.map((entry) => entry.jobId)),
        ...[...this.pendingDurableLaunches]
          .map((launch) => launch.retainedIdentity().jobId)
          .filter((jobId): jobId is string => jobId !== undefined),
      ]),
    ];
  }

  queuedLaunchJobIds(): readonly string[] {
    return Object.values(this.pools).flatMap((state) => state.queued.map((entry) => entry.jobId));
  }

  pendingDurableJobIds(): readonly string[] {
    return [...this.pendingDurableLaunches]
      .map((launch) => launch.retainedIdentity().jobId)
      .filter((jobId): jobId is string => jobId !== undefined);
  }

  pendingDurableLaunchCount(): number {
    return this.pendingDurableLaunches.size;
  }

  launchReleaseDiagnostics(): LaunchReleaseDiagnostic[] {
    return [...this.nonReleasedLaunches.values()];
  }

  launchReclamationDiagnostics(): LaunchPermitReclamationDiagnostic[] {
    return [...this.reclaimedLaunches.values()];
  }

  sweepStaleLaunchPermits(): void {
    const now = this.runtime.time.now();

    for (const state of Object.values(this.pools)) {
      for (const { permit } of state.active.values()) {
        const heldForMs = Math.max(0, now - permit.acquiredAt);
        if (heldForMs < LAUNCH_RECLAMATION_AGE_FLOOR_MS) continue;

        this.reclaimLaunchPermit(permit);
      }
    }
  }

  reservationFor(jobId: string): LaunchReservationView | null {
    for (const [pool, state] of Object.entries(this.pools) as Array<[LaunchPool, PoolState]>) {
      const active = state.active.get(jobId);
      if (active !== undefined) {
        return {
          kind: 'active',
          pool,
          provider: active.permit.provider,
          executionOwner: active.executionOwner,
          holder: active.permit.holder,
          heldForMs: Math.max(0, this.runtime.time.now() - active.permit.acquiredAt),
        };
      }
      const position = state.queued.findIndex((entry) => entry.jobId === jobId);
      const queued = state.queued[position];
      if (queued !== undefined) {
        const reason = state.active.size < this.activeLimit(pool) ? queued.pressureReason : undefined;
        return {
          kind: 'queued',
          reservationId: queued.reservationId,
          pool,
          provider: queued.provider,
          executionOwner: queued.executionOwner,
          position: position + 1,
          ...(reason === undefined ? {} : { reason }),
        };
      }
    }
    return null;
  }

  private rejectedPermitPromise(error: unknown): Promise<never> {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }

  async spawnProviderServer(
    options: SpawnProviderServerOptions,
    observeProviderResponse: ProviderResponseObservationSink = () => {},
    generation = this.allocateProviderServerGeneration(),
    recordContainment:
      | ((containment: ContainedProviderServerHandle['containmentIdentity']) => ProviderContainmentAcceptance)
      | undefined,
    acceptFailedSpawnCleanup: ProviderServerFailedSpawnCleanupAcceptor,
  ): Promise<ContainedProviderServerHandle | HeldProviderServerSpawn> {
    if (this.shutdownRequested) throw new Error(SHUTDOWN_LAUNCH_REJECTED_MESSAGE);
    assertProviderHostPlatformSupported(this.runtime.env.platform());
    if (options.custodyTicket === undefined) throw new Error('Local provider host requires a custody ticket.');
    const ticket = parseCustodyProcessTicket(options.custodyTicket);
    const root = this.runtime.process.failureDomainRoot;
    const failureDomainName = hostFailureDomainName(ticket.processToken, null);
    this.runtime.process.sweepHostFailureDomains(this.ownedProviderHostDomains);
    const intendedPath = root.kind === 'placed' ? `${root.root}/${failureDomainName}` : null;
    if (intendedPath !== null) this.ownedProviderHostDomains.add(intendedPath);
    const leaf = this.runtime.process.createFailureDomain(failureDomainName, true);
    if (leaf.kind !== 'created' && intendedPath !== null) this.ownedProviderHostDomains.delete(intendedPath);
    const domainEnv: Record<string, string> =
      root.kind === 'placed' && leaf.kind === 'created'
        ? { CORAL_FAILURE_DOMAIN_ROOT: root.root, CORAL_FAILURE_DOMAIN: leaf.path }
        : {};
    const retireLeaf = (): void => {
      if (leaf.kind !== 'created') return;
      this.ownedProviderHostDomains.delete(leaf.path);
      void this.runtime.process.removeFailureDomain(leaf.path);
    };
    let processSpawned = false;
    try {
      const handle = await spawnProviderServerTransport({
        runtime: this.runtime,
        options: {
          ...options,
          failureDomainName: failureDomainName,
          ...(options.exactEnv === undefined
            ? { extraEnv: { ...options.extraEnv, ...domainEnv } }
            : { exactEnv: { ...options.exactEnv, ...domainEnv } }),
        },
        generation,
        observeProviderResponse,
        detached: true,
        observeProcessExit: (exited) => {
          processSpawned = true;
          if (this.runtime.process.failureDomainContainment(failureDomainName) === undefined)
            void exited.then(retireLeaf);
        },
        acceptFailedSpawnCleanup,
        ...(recordContainment === undefined ? {} : { recordContainment }),
      });
      if (!('kind' in handle)) void handle.processCessation.then(retireLeaf);
      return handle;
    } catch (error: unknown) {
      if (!processSpawned) retireLeaf();
      throw error;
    }
  }

  allocateProviderServerGeneration(): number {
    return this.nextProviderServerGeneration++;
  }

  spawnDurableJob(options: SpawnDurableJobOptions): Promise<CliExecResult> {
    if (this.shutdownRequested) return this.rejectedPermitPromise(new Error(SHUTDOWN_LAUNCH_REJECTED_MESSAGE));
    const pool = options.pool ?? 'default';
    let internalPermit: LaunchPermit | null;
    try {
      internalPermit = this.reserveInternalPermitOrThrow(options, pool, 'spawndurable');
    } catch (error: unknown) {
      return this.rejectedPermitPromise(error);
    }

    const transport = {
      runtime: this.runtime,
      options,
      ...(this.activeEpochPath === null ? {} : { epochPath: this.activeEpochPath }),
      pool,
      cleanupHandles: this.cleanupHandles,
      cleanupRetentions: this.cleanupRetentions,
      pendingLaunches: {
        add: (launch: PendingDurableLaunch) => {
          this.pendingDurableLaunches.add(launch);
        },
        delete: (launch: PendingDurableLaunch) => {
          if (this.pendingDurableLaunches.delete(launch)) this.notifySuccessionObligationChange();
        },
      },
      releaseLaunch: (permit: LaunchPermit) => this.releaseLaunch(permit),
    };
    if (internalPermit !== null) {
      return spawnDurableJobTransport({
        ...transport,
        ownership: { kind: 'internal', permit: internalPermit, abortRegistry: this.internalAbortRegistry },
      });
    }
    const callerOwnership = options.callerOwnership;
    if (callerOwnership === undefined || !this.permitIsCurrent(callerOwnership.permit)) {
      return this.rejectedPermitPromise(new Error('Caller-owned durable launch requires its active launch permit.'));
    }
    if (
      callerOwnership.permit.jobId !== options.jobId ||
      callerOwnership.permit.provider !== options.provider ||
      callerOwnership.permit.pool !== pool
    ) {
      return this.rejectedPermitPromise(new Error('Caller-owned durable launch permit does not match the launch.'));
    }
    return spawnDurableJobTransport({
      ...transport,
      ownership: {
        kind: 'caller',
        permit: callerOwnership.permit,
        abortRegistry: callerOwnership.abortHoldOwner,
      },
    });
  }

  restoreActiveLaunch(
    jobId: string,
    provider: string,
    executionOwner: ExecutionOwner,
    pool: LaunchPool,
    holder: Extract<PermitHolder, { kind: 'recovery' | 'undecided-provider-operation' }> = { kind: 'recovery' },
  ): LaunchPermit {
    this.rejectDuplicateReservation(jobId);
    if (holder.kind === 'undecided-provider-operation' && holder.recordKeys.length === 0) {
      throw new Error('Undecided provider-operation ownership must name at least one durable record.');
    }
    const permitHolder: PermitHolder =
      holder.kind === 'undecided-provider-operation'
        ? { kind: holder.kind, recordKeys: [...new Set(holder.recordKeys)] }
        : holder;
    const permit = this.createPermit({
      reservationId: this.runtime.ids.uuid(),
      jobId,
      pool,
      provider,
      holder: permitHolder,
    });
    this.getActiveMap(pool).set(jobId, { permit, executionOwner });
    this.admitQueuedLaunches(pool);
    return permit;
  }

  reclaimLaunchPermit(permit: LaunchPermit): boolean {
    const active = this.getActiveMap(permit.pool).get(permit.jobId);
    if (
      active === undefined ||
      active.permit.reservationId !== permit.reservationId ||
      !this.sameHolder(active.permit.holder, permit.holder)
    ) {
      return false;
    }
    if (permit.holder.kind === 'system-task' || permit.holder.kind === 'queue-handoff') return false;
    const reclaimablePermit = permit as LaunchPermit & {
      holder: Extract<PermitHolder, { kind: ReclaimablePermitHolderKind }>;
    };
    const oracle = this.launchReclamationOracles.get(reclaimablePermit.holder.kind);
    if (oracle === undefined) return false;
    let probe: LaunchReclamationProbeResult<ReclaimablePermitHolderKind>;
    try {
      probe = oracle(reclaimablePermit);
    } catch {
      return false;
    }
    const evidence = this.authorizeLaunchReclamation(reclaimablePermit, probe);
    if (evidence === null) return false;

    const reclaimedAtMs = this.runtime.time.now();
    this.getActiveMap(permit.pool).delete(permit.jobId);
    this.retireOperationBindingsForReclaimedPermit(permit);
    this.recordReclaimedLaunch({
      permit,
      heldForMs: Math.max(0, reclaimedAtMs - permit.acquiredAt),
      evidence,
      reclaimedAtMs,
    });
    this.admitQueuedLaunches(permit.pool);
    this.notifySuccessionObligationChange();
    return true;
  }

  private authorizeLaunchReclamation(
    permit: LaunchPermit & {
      holder: Extract<PermitHolder, { kind: ReclaimablePermitHolderKind }>;
    },
    probe: LaunchReclamationProbeResult<ReclaimablePermitHolderKind>,
  ): LaunchPermitReclamationEvidence | null {
    if (probe.kind === 'job-live') return null;
    switch (permit.holder.kind) {
      case 'local-execution':
      case 'recovery':
        return probe.kind === 'job-absent' || probe.kind === 'job-terminal' ? probe : null;
      case 'proxy-operation': {
        if (probe.kind !== 'provider-operation-absent') return null;
        return probe.operationId === permit.holder.operationId ? probe : null;
      }
      case 'undecided-provider-operation': {
        if (probe.kind !== 'provider-operation-records-absent') return null;
        return this.sameRecordKeys(probe.recordKeys, permit.holder.recordKeys) ? probe : null;
      }
    }
  }

  private sameRecordKeys(left: readonly string[], right: readonly string[]): boolean {
    const leftKeys = new Set(left);
    const rightKeys = new Set(right);
    if (leftKeys.size !== rightKeys.size) return false;
    return [...leftKeys].every((key) => rightKeys.has(key));
  }

  holdUndecidedProviderOperationLaunch(permit: LaunchPermit, recordKeys: readonly string[]): LaunchPermit | null {
    const active = this.getActiveMap(permit.pool).get(permit.jobId);
    if (
      (permit.holder.kind !== 'recovery' && permit.holder.kind !== 'undecided-provider-operation') ||
      active === undefined ||
      active.permit.reservationId !== permit.reservationId ||
      !this.sameHolder(active.permit.holder, permit.holder)
    ) {
      return null;
    }
    const existingRecordKeys = permit.holder.kind === 'undecided-provider-operation' ? permit.holder.recordKeys : [];
    const heldRecordKeys = [...new Set([...existingRecordKeys, ...recordKeys])];
    if (heldRecordKeys.length === 0) return null;
    const heldPermit = {
      ...active.permit,
      holder: {
        kind: 'undecided-provider-operation',
        recordKeys: heldRecordKeys,
      },
    } satisfies LaunchPermit;
    this.getActiveMap(permit.pool).set(permit.jobId, { ...active, permit: heldPermit });
    return heldPermit;
  }

  restoreQueuedLaunch(
    jobId: string,
    provider: string,
    executionOwner: ExecutionOwner,
    pool: LaunchPool,
    pressurePolicy = this.bootPressurePolicy,
  ): QueuedHandle {
    this.rejectDuplicateReservation(jobId);
    const queuedLaunches = this.getQueue(pool);

    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });

    const entry: QueuedLaunchEntry = {
      reservationId: this.runtime.ids.uuid(),
      jobId,
      provider,
      executionOwner,
      targetHolder: { kind: 'recovery' },
      pressurePolicy,
      pressureReason: undefined,
      promise,
      resolve,
      reject,
      admittedPermit: null,
      claimedPermit: null,
      permitPromise: null,
      cancellation: null,
    };
    queuedLaunches.push(entry);
    this.admitQueuedLaunches(pool);
    this.successionAdmissionRevision++;

    return this.queuedHandle(entry, pool);
  }

  prepareProviderOperationBinding(
    permit: LaunchPermit,
    identity: ProviderOperationBindingIdentity,
  ): ProviderOperationPrepareResult {
    if (identity.jobId !== permit.jobId) {
      return { kind: 'refused', reason: 'The operation identity does not name the permit job.' };
    }
    if (
      permit.holder.kind !== 'local-execution' &&
      permit.holder.kind !== 'recovery' &&
      permit.holder.kind !== 'undecided-provider-operation'
    ) {
      return { kind: 'refused', reason: 'The source permit holder cannot publish a proxy operation.' };
    }

    const key = this.operationBindingKey(identity);
    const current = this.operationBindings.get(key);
    if (current?.kind === 'settled-unbound') {
      if (!this.permitIsCurrent(permit)) {
        return { kind: 'refused', reason: 'The source permit is not the active reservation.' };
      }
      if (!this.clearSettledUnboundSuccessor(current)) {
        return { kind: 'refused', reason: 'The durable unsettled settlement status could not be cleared.' };
      }
      this.clearSettledUnboundCheck(key);
      this.operationBindings.set(key, { kind: 'settled', reservationId: permit.reservationId });
      void this.releaseLaunch(permit);
      return { kind: 'already-settled' };
    }
    if (current?.kind === 'settled') {
      return current.reservationId === permit.reservationId
        ? { kind: 'already-settled' }
        : { kind: 'refused', reason: 'The operation identity already settled a different reservation.' };
    }
    if (current?.kind === 'prepared') {
      return current.sourcePermit.reservationId === permit.reservationId &&
        this.sameHolder(current.sourcePermit.holder, permit.holder)
        ? { kind: 'prepared' }
        : { kind: 'refused', reason: 'The operation identity is prepared for a different reservation.' };
    }
    if (current?.kind === 'bound') {
      return current.proxyPermit.reservationId === permit.reservationId
        ? { kind: 'bound', successorPermit: current.proxyPermit }
        : { kind: 'refused', reason: 'The operation identity is bound to a different reservation.' };
    }
    if (!this.permitIsCurrent(permit)) {
      return { kind: 'refused', reason: 'The source permit is not the active reservation.' };
    }

    this.operationBindings.set(key, { kind: 'prepared', sourcePermit: permit });
    return { kind: 'prepared' };
  }

  cancelProviderOperationBinding(
    permit: LaunchPermit,
    identity: ProviderOperationBindingIdentity,
  ): ProviderOperationCancellationResult {
    if (identity.jobId !== permit.jobId) {
      return { kind: 'refused', reason: 'The operation identity does not name the permit job.' };
    }
    const key = this.operationBindingKey(identity);
    const current = this.operationBindings.get(key);
    if (
      current?.kind !== 'prepared' ||
      current.sourcePermit.reservationId !== permit.reservationId ||
      !this.sameHolder(current.sourcePermit.holder, permit.holder)
    ) {
      return { kind: 'refused', reason: 'No matching prepared operation binding exists.' };
    }
    this.operationBindings.delete(key);
    return { kind: 'cancelled' };
  }

  commitProviderOperationBinding(identity: ProviderOperationBindingIdentity): ProviderOperationCommitResult {
    const key = this.operationBindingKey(identity);
    const current = this.operationBindings.get(key);
    if (current?.kind === 'settled-unbound' || current?.kind === 'settled') {
      return { kind: 'already-settled' };
    }
    if (current?.kind === 'bound') {
      return { kind: 'bound', successorPermit: current.proxyPermit };
    }
    if (current?.kind !== 'prepared') {
      return { kind: 'refused', reason: 'The operation identity has no prepared reservation.' };
    }

    const sourcePermit = current.sourcePermit;
    const active = this.getActiveMap(sourcePermit.pool).get(sourcePermit.jobId);
    if (active === undefined || active.permit.reservationId !== sourcePermit.reservationId) {
      return { kind: 'refused', reason: 'The prepared source reservation is no longer active.' };
    }
    if (!this.sameHolder(active.permit.holder, sourcePermit.holder)) {
      return { kind: 'refused', reason: 'The prepared source reservation has transferred to another holder.' };
    }

    const successorPermit = {
      ...sourcePermit,
      holder: { kind: 'proxy-operation', operationId: identity.operationId },
    } satisfies LaunchPermit;
    this.getActiveMap(sourcePermit.pool).set(sourcePermit.jobId, {
      permit: successorPermit,
      executionOwner: active.executionOwner,
    });
    this.operationBindings.set(key, { kind: 'bound', proxyPermit: successorPermit });
    return { kind: 'bound', successorPermit };
  }

  settleProviderOperationBinding(identity: ProviderOperationBindingIdentity): ProviderOperationSettlementResult {
    const key = this.operationBindingKey(identity);
    const current = this.operationBindings.get(key);
    if (current === undefined) {
      if (!this.scheduleSettledUnboundCheck(key, identity)) {
        return { kind: 'refused', reason: 'The unsettled binding mailbox is at capacity.' };
      }
      this.operationBindings.set(key, {
        kind: 'settled-unbound',
        identity,
        unknownObservations: 0,
        successor: { kind: 'mailbox' },
      });
      return { kind: 'settled-unbound' };
    }
    if (current.kind === 'settled-unbound' || current.kind === 'settled') {
      return { kind: 'already-settled' };
    }

    const permit = current.kind === 'prepared' ? current.sourcePermit : current.proxyPermit;
    this.operationBindings.set(key, { kind: 'settled', reservationId: permit.reservationId });
    void this.releaseLaunch(permit);
    return { kind: 'settled', reservationId: permit.reservationId };
  }

  hydrateSettledUnboundStatus(subject: SettledUnboundStatusSubject): SettledUnboundStatusHydrationResult {
    const ownership = this.settledUnboundStatus?.rebind(subject) ?? null;
    if (ownership === null) {
      return { kind: 'refused', reason: 'The durable unsettled settlement status could not be rebound.' };
    }
    const identity = ownership.identity;
    const key = this.operationBindingKey(identity);
    const current = this.operationBindings.get(key);
    if (current !== undefined) {
      return current.kind === 'settled-unbound'
        ? { kind: 'already-settled' }
        : { kind: 'refused', reason: 'The operation identity already has another binding owner.' };
    }
    if (this.unresolvedSettledUnboundBindingCount() >= MAX_SETTLED_UNBOUND_BINDINGS) {
      return { kind: 'refused', reason: 'The unsettled binding mailbox is at capacity.' };
    }
    this.operationBindings.set(key, {
      kind: 'settled-unbound',
      identity,
      unknownObservations: 0,
      successor: { kind: 'recovery-quarantine', ownership },
    });
    this.scheduleSettledUnboundCheck(key, identity);
    return { kind: 'settled-unbound' };
  }

  retireProviderOperationBinding(
    identity: ProviderOperationBindingIdentity,
  ): ProviderOperationBindingRetirementDisposition {
    const key = this.operationBindingKey(identity);
    const current = this.operationBindings.get(key);
    if (current?.kind !== 'settled' && current?.kind !== 'settled-unbound') return { kind: 'nothing-to-retire' };
    return this.deleteOperationBinding(key)
      ? { kind: 'retired' }
      : { kind: 'refused', reason: 'The durable unsettled settlement status could not be cleared.' };
  }

  releaseSettledUnboundStatusAfterObservedAbsence(absence: SettledUnboundStatusAbsence): boolean {
    const key = this.operationBindingKey(absence.identity);
    const current = this.operationBindings.get(key);
    if (current === undefined) return true;
    if (current.kind !== 'settled-unbound' || current.successor.kind !== 'recovery-quarantine') return false;
    const [ownedSubject] = current.successor.ownership.subjects;
    if (
      current.successor.ownership.subjects.length !== 1 ||
      ownedSubject?.boundary !== absence.subject.boundary ||
      ownedSubject.key !== absence.subject.key ||
      ownedSubject.revision !== absence.subject.revision ||
      ownedSubject.state !== absence.subject.state
    ) {
      return false;
    }
    this.clearSettledUnboundCheck(key);
    return this.operationBindings.delete(key);
  }

  async settlePendingLaunches(signal?: AbortSignal): Promise<PendingLaunchSettlementDisposition> {
    this.shutdownRequested = true;
    this.syncPressureTimer();
    this.drainQueuedLaunches(QUEUE_DRAINED_MESSAGE);
    await this.runtime.process.stopHostPressure();
    const pendingLaunches = [...this.pendingDurableLaunches];
    if (pendingLaunches.length === 0) return { kind: 'all-pending-launches-settled' };

    const aborted = Symbol('aborted');
    let resolveAborted: ((value: typeof aborted) => void) | null = null;
    const abort =
      signal === undefined
        ? null
        : new Promise<typeof aborted>((resolve) => {
            resolveAborted = resolve;
          });
    const onAbort = (): void => resolveAborted?.(aborted);
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const settlements = Promise.all(pendingLaunches.map((launch) => launch.settled));
      const joined = abort === null ? await settlements : await Promise.race([settlements, abort]);
      if (joined !== aborted) return { kind: 'all-pending-launches-settled' };

      const retainedLaunches = pendingLaunches.filter((launch) => this.pendingDurableLaunches.has(launch));
      if (retainedLaunches.length === 0) return { kind: 'all-pending-launches-settled' };
      return {
        kind: 'pending-launches-unresolved-at-deadline',
        pendingLaunches: retainedLaunches.length,
        retainedLaunches: retainedLaunches.map((launch) => launch.retainedIdentity()),
        owner: 'launch-coordinator',
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async terminateRegisteredChildren(signal?: AbortSignal): Promise<ChildTerminationDisposition> {
    const failures = new Map<DurableProcessCleanup, unknown>();
    const unsettled = new Map<
      DurableProcessCleanup,
      Exclude<DurableProcessCleanupOutcome, { kind: 'observed-absent' }>
    >();
    const aborted = Symbol('aborted');
    let resolveAborted: ((value: typeof aborted) => void) | null = null;
    const abort =
      signal === undefined
        ? null
        : new Promise<typeof aborted>((resolve) => {
            resolveAborted = resolve;
          });
    const onAbort = (): void => resolveAborted?.(aborted);
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const dispositionAtDeadline = (): ChildTerminationDisposition =>
      this.cleanupHandles.size === 0
        ? { kind: 'all-children-observed-absent' }
        : {
            kind: 'children-unresolved-at-deadline',
            processes: [...unsettled.values()],
            cleanupHandles: this.cleanupHandles.size,
            retainedProcesses: [...new Set(this.cleanupHandles.values())].flatMap((cleanup) => {
              const retention = this.cleanupRetentions.get(cleanup);
              return retention === undefined ? [] : [retention];
            }),
            cleanupFailures: failures.size,
            owner: 'launch-coordinator',
          };
    const consumeOutcome = (
      cleanup: DurableProcessCleanup,
      task: Promise<DurableProcessCleanupOutcome>,
      outcome: PromiseSettledResult<DurableProcessCleanupOutcome>,
    ): CleanupOutcomeConsumption => {
      const state = this.cleanupAttempts.get(cleanup);
      if (state?.task === task) this.cleanupAttempts.delete(cleanup);
      if (outcome.status === 'rejected') {
        failures.set(cleanup, outcome.reason);
        return { kind: 'retained' };
      }
      if (outcome.value.kind !== 'observed-absent') {
        unsettled.set(cleanup, outcome.value);
        return { kind: 'retained' };
      }
      failures.delete(cleanup);
      unsettled.delete(cleanup);
      for (const [key, registeredCleanup] of this.cleanupHandles) {
        if (registeredCleanup === cleanup) this.cleanupHandles.delete(key);
      }
      this.cleanupRetentions.delete(cleanup);
      return { kind: 'observed-absent' };
    };
    const startAttempt = (
      cleanup: DurableProcessCleanup,
      task: Promise<DurableProcessCleanupOutcome>,
    ): Promise<DurableProcessCleanupOutcome> => {
      const running = { kind: 'running', task } as const;
      this.cleanupAttempts.set(cleanup, running);
      void task.then(
        (value) => {
          if (this.cleanupAttempts.get(cleanup) === running) {
            this.cleanupAttempts.set(cleanup, { kind: 'settled', task, outcome: { status: 'fulfilled', value } });
          }
        },
        (reason: unknown) => {
          if (this.cleanupAttempts.get(cleanup) === running) {
            this.cleanupAttempts.set(cleanup, { kind: 'settled', task, outcome: { status: 'rejected', reason } });
          }
        },
      );
      return task;
    };

    try {
      while (this.cleanupHandles.size > 0) {
        const attempts: Array<{ cleanup: DurableProcessCleanup; task: Promise<DurableProcessCleanupOutcome> }> = [];
        const seen = new Set<DurableProcessCleanup>();
        for (const cleanup of this.cleanupHandles.values()) {
          if (seen.has(cleanup)) continue;
          seen.add(cleanup);
          try {
            const state = this.cleanupAttempts.get(cleanup);
            if (state?.kind === 'settled') {
              if (consumeOutcome(cleanup, state.task, state.outcome).kind === 'observed-absent') continue;
            }
            const running = this.cleanupAttempts.get(cleanup);
            const task = running?.kind === 'running' ? running.task : startAttempt(cleanup, cleanup());
            attempts.push({ cleanup, task });
          } catch (error: unknown) {
            failures.set(cleanup, error);
          }
        }
        const pendingOutcomes = Promise.allSettled(attempts.map(({ task }) => task));
        const outcomes = abort === null ? await pendingOutcomes : await raceObserved([pendingOutcomes, abort]);
        if (outcomes === aborted) return dispositionAtDeadline();
        for (const [index, outcome] of outcomes.entries()) {
          const attempt = attempts[index];
          if (attempt === undefined) continue;
          void consumeOutcome(attempt.cleanup, attempt.task, outcome);
        }

        if (this.cleanupHandles.size > 0) {
          const retryDelay = this.runtime.time.sleep(TERMINATION_RETRY_INTERVAL_MS).then(() => undefined);
          const retry = abort === null ? await retryDelay : await raceObserved([retryDelay, abort]);
          if (retry === aborted) return dispositionAtDeadline();
        }
      }

      return { kind: 'all-children-observed-absent' };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private getActiveMap(pool: LaunchPool): Map<string, ActiveLaunchReservation> {
    return this.getPoolState(pool).active;
  }

  private recordNonReleasedLaunch(
    permit: LaunchPermit,
    disposition: Exclude<LaunchRelease, { kind: 'released' }>,
  ): LaunchRelease {
    this.nonReleasedLaunches.delete(permit.reservationId);
    this.nonReleasedLaunches.set(permit.reservationId, {
      reservationId: permit.reservationId,
      jobId: permit.jobId,
      pool: permit.pool,
      provider: permit.provider,
      attemptedHolder: permit.holder,
      disposition,
      observedAtMs: this.runtime.time.now(),
    });
    if (this.nonReleasedLaunches.size > MAX_LAUNCH_RELEASE_DIAGNOSTICS) {
      const oldestReservationId = this.nonReleasedLaunches.keys().next().value;
      if (oldestReservationId !== undefined) this.nonReleasedLaunches.delete(oldestReservationId);
    }
    return disposition;
  }

  private recordReclaimedLaunch(input: {
    permit: LaunchPermit;
    heldForMs: number;
    evidence: LaunchPermitReclamationEvidence;
    reclaimedAtMs: number;
  }): void {
    const { permit, heldForMs, evidence, reclaimedAtMs } = input;
    this.reclaimedLaunches.delete(permit.reservationId);
    const diagnostic = {
      reservationId: permit.reservationId,
      jobId: permit.jobId,
      pool: permit.pool,
      provider: permit.provider,
      holder: permit.holder,
      heldForMs,
      evidence,
      reclaimedAtMs,
    } as LaunchPermitReclamationDiagnostic;
    this.reclaimedLaunches.set(permit.reservationId, diagnostic);
    if (this.reclaimedLaunches.size > MAX_LAUNCH_RECLAMATION_DIAGNOSTICS) {
      const oldestReservationId = this.reclaimedLaunches.keys().next().value;
      if (oldestReservationId !== undefined) this.reclaimedLaunches.delete(oldestReservationId);
    }
  }

  private cancelPreparedBindingsForPermit(permit: LaunchPermit): void {
    for (const [key, binding] of this.operationBindings) {
      if (binding.kind === 'prepared' && binding.sourcePermit.reservationId === permit.reservationId) {
        this.deleteOperationBinding(key);
      }
    }
  }

  private retireOperationBindingsForReclaimedPermit(permit: LaunchPermit): void {
    for (const [key, binding] of this.operationBindings) {
      const boundPermit =
        binding.kind === 'prepared' ? binding.sourcePermit : binding.kind === 'bound' ? binding.proxyPermit : null;
      if (boundPermit?.reservationId === permit.reservationId) this.deleteOperationBinding(key);
    }
  }

  private scheduleSettledUnboundCheck(key: string, identity: ProviderOperationBindingIdentity): boolean {
    if (
      !this.operationBindings.has(key) &&
      this.unresolvedSettledUnboundBindingCount() >= MAX_SETTLED_UNBOUND_BINDINGS
    ) {
      return false;
    }
    this.clearSettledUnboundCheck(key);
    const timer = this.runtime.time.setTimeout(() => {
      const current = this.operationBindings.get(key);
      if (current?.kind !== 'settled-unbound') {
        this.clearSettledUnboundCheck(key);
        return;
      }
      let observation: ProviderOperationJournalProbeResult;
      try {
        observation = this.providerOperationJournalProbe?.(identity) ?? {
          kind: 'unknown',
          reason: 'The provider-operation journal probe is not connected.',
        };
      } catch (error: unknown) {
        observation = {
          kind: 'unknown',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      if (observation.kind === 'absent') {
        if (
          current.successor.kind !== 'recovery-quarantine' &&
          this.settledUnboundStatus !== null &&
          !this.settledUnboundStatus.clearAbsent(identity)
        ) {
          this.scheduleSettledUnboundCheck(key, identity);
          return;
        }
        if (this.deleteOperationBinding(key)) return;
        this.scheduleSettledUnboundCheck(key, identity);
        return;
      }
      if (observation.kind === 'present' && current.successor.kind !== 'recovery-quarantine') {
        this.operationBindings.set(key, {
          ...current,
          unknownObservations: 0,
          successor: { kind: 'provider-operation-journal' },
        });
        this.scheduleSettledUnboundCheck(key, identity);
        return;
      }

      let next = current;
      if (observation.kind === 'unknown' && current.successor.kind !== 'recovery-quarantine') {
        const unknownObservations = Math.min(
          current.unknownObservations + 1,
          SETTLED_UNBOUND_UNKNOWN_OBSERVATION_LIMIT,
        );
        next = { ...current, unknownObservations };
        this.operationBindings.set(key, next);
        if (unknownObservations < SETTLED_UNBOUND_UNKNOWN_OBSERVATION_LIMIT) {
          this.scheduleSettledUnboundCheck(key, identity);
          return;
        }
      }

      const successor = this.settledUnboundStatus?.record(identity) ?? {
        kind: 'refused' as const,
        reason: 'The durable unsettled settlement status is not connected.',
      };
      if (successor.kind === 'absent') {
        if (!this.deleteOperationBinding(key)) this.scheduleSettledUnboundCheck(key, identity);
        return;
      }
      if (successor.kind === 'recorded') {
        this.operationBindings.set(key, {
          ...next,
          successor: { kind: 'recovery-quarantine', ownership: successor.ownership },
        });
        this.scheduleSettledUnboundCheck(key, identity);
        return;
      }
      this.operationBindings.set(key, { ...next, successor: { kind: 'status-recording-refused' } });
      this.scheduleSettledUnboundCheck(key, identity);
    }, SETTLED_UNBOUND_ABSENCE_CHECK_MS);
    timer.unref?.();
    this.settledUnboundChecks.set(key, timer);
    return true;
  }

  private unresolvedSettledUnboundBindingCount(): number {
    let count = 0;
    for (const binding of this.operationBindings.values()) {
      if (binding.kind === 'settled-unbound') count += 1;
    }
    return count;
  }

  private clearSettledUnboundCheck(key: string): void {
    const timer = this.settledUnboundChecks.get(key);
    if (timer === undefined) return;
    this.runtime.time.clearTimeout(timer);
    this.settledUnboundChecks.delete(key);
  }

  private deleteOperationBinding(key: string): boolean {
    const current = this.operationBindings.get(key);
    if (current?.kind === 'settled-unbound' && !this.clearSettledUnboundSuccessor(current)) return false;
    this.clearSettledUnboundCheck(key);
    return this.operationBindings.delete(key);
  }

  private clearSettledUnboundSuccessor(
    binding: Extract<ProviderOperationBindingState, { kind: 'settled-unbound' }>,
  ): boolean {
    if (binding.successor.kind === 'status-recording-refused') {
      this.settledUnboundStatus?.clearRefusal(binding.identity);
      return true;
    }
    if (binding.successor.kind !== 'recovery-quarantine') return true;
    if (this.settledUnboundStatus === null) return false;
    return this.settledUnboundStatus.clear(binding.identity, binding.successor.ownership);
  }

  private getQueue(pool: LaunchPool): QueuedLaunchEntry[] {
    return this.getPoolState(pool).queued;
  }

  private getPoolState(pool: LaunchPool): PoolState {
    switch (pool) {
      case 'default':
        return this.pools.default;
      case 'discuss':
        return this.pools.discuss;
      case 'curate':
        return this.pools.curate;
      default:
        return unknownLaunchPool(pool);
    }
  }

  private observesPressure(pool: LaunchPool, active: number, policy: HostPressurePolicy): boolean {
    return pool !== 'curate' && active > 0 && policy.kind === 'observe';
  }

  private readAdmissionPressure(): HostPressureObservation {
    void this.runtime.process.refreshHostPressure();
    return this.runtime.process.readHostPressure();
  }

  hostPressureStatus(): HostPressure {
    return assessHostPressure(this.runtime.process.readHostPressure(), this.bootPressurePolicy).status;
  }

  queuePressureReason(pool: LaunchPool = 'default'): string | undefined {
    const { active, queued } = this.getPoolState(pool);
    if (active.size >= this.activeLimit(pool)) return undefined;
    return queued.find((entry) => entry.pressureReason !== undefined)?.pressureReason;
  }

  private syncPressureTimer(): void {
    const paused =
      !this.shutdownRequested &&
      (['default', 'discuss'] as const).some((pool) => this.queuePressureReason(pool) !== undefined);
    if (!paused && this.pressureTimer !== null) {
      this.runtime.time.clearTimeout(this.pressureTimer);
      this.pressureTimer = null;
    }
    if (!paused || this.pressureTimer !== null || this.pressureRefreshPending) return;
    this.pressureTimer = this.runtime.time.setTimeout(() => {
      this.pressureTimer = null;
      this.pressureRefreshPending = true;
      void this.runtime.process
        .refreshHostPressure()
        .then(() => {
          if (this.shutdownRequested) return;
          const pressure = this.runtime.process.readHostPressure();
          for (const pool of ['default', 'discuss'] as const) this.admitQueuedLaunches(pool, pressure);
        })
        .finally(() => {
          this.pressureRefreshPending = false;
          this.syncPressureTimer();
        });
    }, 5_000);
    this.pressureTimer.unref?.();
  }

  private reserveInternalPermitOrThrow(
    options: Pick<SpawnDurableJobOptions, 'callerOwnership' | 'provider'>,
    pool: LaunchPool,
    prefix: string,
  ): LaunchPermit | null {
    const poolState = this.getPoolState(pool);
    const usingReservedPermit = options.callerOwnership !== undefined;
    if (usingReservedPermit) {
      return null;
    }

    const activeLaunches = poolState.active;
    const queuedLaunches = poolState.queued;
    const globalActive = activeLaunches.size;
    const globalLimit = this.activeLimit(pool);
    if (queuedLaunches.length > 0 || globalActive >= globalLimit) {
      throw new CliBusyError({
        error: 'busy',
        provider: options.provider,
        globalActive,
        // A pressure-held queue can block internal work even without a finite worker cap.
        globalLimit: Number.isFinite(globalLimit) ? globalLimit : -1,
      });
    }

    const internalPermitJobId = `${prefix}-${this.runtime.ids.uuid()}`;
    this.rejectDuplicateReservation(internalPermitJobId);
    const permit = this.createPermit({
      reservationId: this.runtime.ids.uuid(),
      jobId: internalPermitJobId,
      pool,
      provider: options.provider,
      holder: { kind: 'system-task', id: internalPermitJobId },
    });
    activeLaunches.set(internalPermitJobId, {
      permit,
      executionOwner: { kind: 'system-task', id: internalPermitJobId },
    });
    return permit;
  }

  private queuedHandle(entry: QueuedLaunchEntry, pool: LaunchPool): QueuedHandle {
    void entry.promise.catch(() => undefined);
    const queuePosition = this.queuePosition(entry.jobId, pool) ?? this.getQueue(pool).length;
    return {
      type: 'queued',
      queuePosition,
      waitForPermit: () => {
        entry.permitPromise ??= entry.promise.then(() => this.claimQueuedPermit(entry, pool));
        return entry.permitPromise;
      },
      cancel: () => this.cancelQueuedEntry(entry, pool),
    };
  }

  private cancelQueuedEntry(entry: QueuedLaunchEntry, pool: LaunchPool): QueueCancellation {
    if (entry.cancellation !== null) return entry.cancellation;
    const queuedLaunches = this.getQueue(pool);
    const index = queuedLaunches.indexOf(entry);
    if (index !== -1) {
      queuedLaunches.splice(index, 1);
      this.successionAdmissionRevision++;
      entry.cancellation = { kind: 'cancelled' };
      entry.reject(new Error(QUEUE_CANCELED_MESSAGE));
      this.admitQueuedLaunches(pool);
      return entry.cancellation;
    }
    const permit = entry.claimedPermit ?? entry.admittedPermit;
    if (permit === null) {
      entry.cancellation = { kind: 'cancelled' };
      return entry.cancellation;
    }
    entry.cancellation = { kind: 'admitted', permit };
    return entry.cancellation;
  }

  private rejectDuplicateReservation(jobId: string): void {
    for (const [existingPool, state] of Object.entries(this.pools) as Array<[LaunchPool, PoolState]>) {
      if (state.active.has(jobId) || state.queued.some((entry) => entry.jobId === jobId)) {
        throw new DuplicateLaunchReservationError(jobId, existingPool);
      }
    }
  }

  private admitQueuedLaunches(pool: LaunchPool, pressure?: HostPressureObservation): boolean {
    const { queued, active } = this.getPoolState(pool);
    const limit = this.activeLimit(pool);
    let admitted = false;
    let index = 0;
    while (!this.shutdownRequested && index < queued.length && active.size < limit) {
      const entry = queued[index];
      entry.pressureReason = this.observesPressure(pool, active.size, entry.pressurePolicy)
        ? assessHostPressure((pressure ??= this.readAdmissionPressure()), entry.pressurePolicy).holdReason
        : undefined;
      if (entry.pressureReason !== undefined) {
        index++;
        continue;
      }
      queued.splice(index, 1);
      this.rejectDuplicateReservation(entry.jobId);
      const permit = this.createPermit({
        reservationId: entry.reservationId,
        jobId: entry.jobId,
        pool,
        provider: entry.provider,
        holder: { kind: 'queue-handoff' },
      });
      active.set(entry.jobId, { permit, executionOwner: entry.executionOwner });
      entry.admittedPermit = permit;
      entry.resolve();
      admitted = true;
    }
    this.syncPressureTimer();
    return admitted;
  }

  private drainQueuedLaunches(message: string): void {
    const error = new Error(message);
    for (const state of Object.values(this.pools)) {
      const drained = state.queued.splice(0, state.queued.length);
      for (const entry of drained) {
        entry.cancellation = { kind: 'cancelled' };
        entry.reject(error);
      }
    }
  }

  private claimQueuedPermit(entry: QueuedLaunchEntry, pool: LaunchPool): LaunchPermit {
    if (entry.claimedPermit !== null) return entry.claimedPermit;
    if (entry.cancellation?.kind === 'admitted') return entry.cancellation.permit;
    const admittedPermit = entry.admittedPermit;
    const active = this.getActiveMap(pool).get(entry.jobId);
    if (
      admittedPermit === null ||
      active === undefined ||
      active.permit.reservationId !== entry.reservationId ||
      active.permit.holder.kind !== 'queue-handoff'
    ) {
      throw new Error('Launch permit was released before the queued waiter claimed it.');
    }
    const claimedPermit = { ...admittedPermit, holder: entry.targetHolder } satisfies LaunchPermit;
    this.getActiveMap(pool).set(entry.jobId, { permit: claimedPermit, executionOwner: entry.executionOwner });
    entry.claimedPermit = claimedPermit;
    return claimedPermit;
  }

  private createPermit(input: Omit<LaunchPermit, 'acquiredAt'>): LaunchPermit {
    this.successionAdmissionRevision++;
    return { ...input, acquiredAt: this.runtime.time.now() };
  }

  private operationBindingKey(identity: ProviderOperationBindingIdentity): string {
    return `${identity.jobId}\u0000${identity.operationId}`;
  }

  private permitIsCurrent(permit: LaunchPermit): boolean {
    const active = this.getActiveMap(permit.pool).get(permit.jobId);
    return (
      active !== undefined &&
      active.permit.reservationId === permit.reservationId &&
      this.sameHolder(active.permit.holder, permit.holder)
    );
  }

  private sameHolder(left: PermitHolder, right: PermitHolder): boolean {
    if (left.kind !== right.kind) return false;
    if (left.kind === 'system-task' && right.kind === 'system-task') return left.id === right.id;
    if (left.kind === 'proxy-operation' && right.kind === 'proxy-operation') {
      return left.operationId === right.operationId;
    }
    if (left.kind === 'undecided-provider-operation' && right.kind === 'undecided-provider-operation') {
      return (
        left.recordKeys.length === right.recordKeys.length &&
        left.recordKeys.every((recordKey) => right.recordKeys.includes(recordKey))
      );
    }
    return true;
  }
}
