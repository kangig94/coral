import type { HostPressureObservation } from '../infra/host-pressure.js';
import type { AsyncRecordedProcessObserver, ProcessIncarnation, ProcessLiveness } from '../infra/node-process.js';
import type {
  failureDomainContainment,
  FailureDomainRoot,
  FailureDomainRefusal,
  createFailureDomain,
  removeFailureDomain,
} from '../infra/failure-domain.js';
import type { BuildFlavor } from '../infra/build-flavor.js';
import type { CoralPaths } from '../infra/path/index.js';
import type {
  ChildProcessLike,
  EnvPort,
  ExecResult,
  ProcessIdentityObservation,
  StoragePort,
  TimePort,
} from '../infra/port-types.js';
import type { RecordedProcessIdentity } from '../infra/process-containment.js';
import type { GracefulKillDisposition, LiveChildAuthority } from '../infra/process-supervision.js';
import type { DurableCliRuntimeRecord, DurableProcessExit } from './durable-runtime.js';

export interface RuntimePaths {
  projectSource(projectRoot: string): string;
  /** Per-project data directory under the composed coral root (`<coralRoot>/projects/<slug>`). */
  projectData(projectRoot: string): string;
  readonly coral: CoralPaths;
}

export interface Disposable {
  [Symbol.dispose](): void;
}

export interface SpawnEvent {
  child: ChildProcessLike;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function cloneSpawnEvent(event: SpawnEvent): SpawnEvent {
  return {
    child: event.child,
    command: event.command,
    args: [...event.args],
    ...(event.env ? { env: { ...event.env } } : {}),
  };
}

export type SpawnListener = (event: SpawnEvent) => void;

export interface RuntimeObserver {
  onSpawn(listener: SpawnListener): Disposable;
}

export type RuntimeSpawnOptions = {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  envAdditions?: Record<string, string>;
  inheritEnv?: boolean;
  shell?: boolean;
  detached?: boolean;
  ipc?: boolean;
};

export type DurableLaunchOptions = {
  provider: string;
  command: string;
  args: string[];
  prompt?: string;
  cwd?: string;
  jobDir: string;
  custodyTicket?: string;
  failureDomainName: string;
  envAdditions?: Record<string, string>;
  /** Complete child environment; when present, envAdditions is ignored. */
  env?: Record<string, string>;
  onWrapperSpawned?(obligation: DurablePendingLaunchObligation): DurableLaunchOwnershipAcceptance;
  /** Only a durable execution receipt authorizes creating the job leaf. */
  onWrapperIdentified?(
    launch: Readonly<{
      runtimeRecord: DurableCliRuntimeRecord;
      pid: number;
      leaderIncarnation: ProcessIncarnation;
      signalAuthority?: DurableLaunchSignalAuthority;
    }>,
  ): boolean | void;
  onWrapperEntered?(): void;
  /** Launch readiness must not be returned before this callback completes. */
  onSpawned?(launch: DurableProvisionalLaunch): void;
};

export type DurablePendingLaunchObligation = Readonly<{
  pid: number | null;
  settled: Promise<void>;
  requestTermination(): GracefulKillDisposition;
}>;

export type DurableLaunchOwnershipAcceptance = Readonly<{ kind: 'accepted' }>;

export type DurableCliProcessSubject = RecordedProcessIdentity &
  Readonly<{
    processGroupId: number;
    childRoot: RecordedProcessIdentity;
  }>;

export type DurableProvisionalProcessSubject = Readonly<{
  kind: 'provisional-wrapper';
  pid: number;
  incarnation: ProcessIncarnation;
  processGroupId: number;
  provider: string;
  jobDir: string;
}>;

export type DurableProvisionalLaunch = Readonly<{
  runtimeRecord: DurableCliRuntimeRecord;
  leaderIncarnation: ProcessIncarnation | null;
  childRoot: RecordedProcessIdentity | null;
  signalAuthority?: DurableLaunchSignalAuthority;
}>;

export type DurableLaunchSignalAuthority = LiveChildAuthority &
  Readonly<{
    requestTermination?(): GracefulKillDisposition;
  }>;

export type DurableContainmentStatus =
  | Readonly<{
      kind: 'held';
      reason: string;
      retryIntervalMs: number;
      abandonment: 'abort-job';
    }>
  | Readonly<{ kind: 'absence-confirmed' }>
  | Readonly<{ kind: 'operator-abandoned'; processAbsenceProven: false }>;

declare const durableLaunchHandleBrand: unique symbol;

/** Only the runtime that accepted a launch may mint its exit-registration handle. */
export type DurableLaunchHandle = string & { readonly [durableLaunchHandleBrand]: true };

export type DurableLaunchResult = {
  disposition: 'launched';
  launchHandle: DurableLaunchHandle;
  pid: number;
  stdoutPath: string;
  stderrPath: string;
  runtimeRecord: DurableCliRuntimeRecord;
  processSubject: DurableCliProcessSubject;
  signalAuthority?: DurableLaunchSignalAuthority;
};

export type DurableLaunchHeld = Readonly<{
  disposition: 'held';
  owner: 'launch-caller';
  pid: number | null;
  reason: string;
  retryAfter: Promise<void>;
  retry(): Promise<DurableLaunchRetryDisposition>;
}>;

export type DurableLaunchRetryDisposition = DurableLaunchHeld | Readonly<{ disposition: 'settled' }>;

export type DurableLaunchDisposition = DurableLaunchResult | DurableLaunchHeld;

export interface DurableExecutionTransport {
  launch(options: DurableLaunchOptions): Promise<DurableLaunchDisposition>;
  waitForExit(handle: DurableLaunchResult): Promise<DurableProcessExit>;
}

export type RuntimeExecOptions = {
  cwd?: string;
  timeout?: number;
  encoding?: 'utf-8';
  env?: Record<string, string>;
  maxBuffer?: number;
  inheritEnv?: boolean;
  shell?: boolean;
};

export interface ProcessPort {
  readHostPressure(): HostPressureObservation;
  refreshHostPressure(): Promise<void>;
  stopHostPressure(): Promise<void>;
  readonly failureDomainRoot: FailureDomainRoot;
  failureDomainContainment(name: string): ReturnType<typeof failureDomainContainment>;
  readRecentFailureDomainRefusals(): readonly FailureDomainRefusal[];
  createFailureDomain(relativePath: string, payload?: boolean): ReturnType<typeof createFailureDomain>;
  removeFailureDomain(path: string): ReturnType<typeof removeFailureDomain>;
  sweepHostFailureDomains(ownedPaths: ReadonlySet<string>): void;
  spawn(options: RuntimeSpawnOptions): ChildProcessLike;
  exec(command: string, args: string[], options?: RuntimeExecOptions): Promise<ExecResult>;
  // Sync exec uses spawnSync semantics, including SIGTERM-only timeout handling.
  execSync(command: string, args: string[], options?: RuntimeExecOptions): ExecResult;
  kill(pid: number, signal: NodeJS.Signals | 0): boolean;
  terminateWindowsProcess?(identity: RecordedProcessIdentity): boolean;
  observeLiveness(pid: number): ProcessLiveness;
  readProcessIncarnation(pid: number, platform: NodeJS.Platform): ProcessIncarnation | null;
  /** Process observation must remain non-blocking, tri-state, and bound to exact identity. */
  observeRecordedProcessAsync: AsyncRecordedProcessObserver;
  observeProcessIdentities(
    owners: readonly RecordedProcessIdentity[],
    deadlineMs: number,
  ): Promise<readonly ProcessIdentityObservation[]>;
  durable: DurableExecutionTransport;
}

export interface IdPort {
  /** Canonical lowercase UUID — see canonicalUuidSchema in src/provider-proxy/protocol.ts */
  uuid(): string;
  randomBytes(size: number): Buffer;
  sha256(input: string): string;
}

export interface Runtime {
  readonly flavor: BuildFlavor;
  readonly time: TimePort;
  readonly storage: StoragePort;
  readonly process: ProcessPort;
  readonly ids: IdPort;
  readonly env: EnvPort;
  readonly paths: RuntimePaths;
}
