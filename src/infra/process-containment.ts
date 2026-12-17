import type { FailureDomainContainment, FailureDomainObservation } from './failure-domain.js';
import { z } from 'zod';

import {
  incarnationMayAuthorizeSignal,
  isProcessIncarnation,
  probeProcessIncarnation,
  type AsyncRecordedProcessObserver,
  type ProcessIncarnation,
  type ProcessLiveness,
} from './node-process.js';
import type { LiveChildAuthority } from './process-supervision.js';
import type { MonotonicClock, MonotonicInstant } from './monotonic-clock.js';
import { persistedProcessIncarnationSchema } from './persisted-scalar-contracts.js';
import {
  CONTAINMENT_DISAPPEARANCE_CONFIRM_MS,
  CONTAINMENT_PROCESS_CONTROL_CALL_MAX_MS,
  SIGKILL_GRACE_MS,
  SIGTERM_GRACE_MS,
} from './process-constants.js';
import type { ProcessIdentityObservation } from './port-types.js';

/** Once a leaf exists, its disappearance cannot restore legacy process-group authority. */
export function createFailureDomainAbsenceObserver(
  domain: Pick<FailureDomainContainment, 'observe'> | undefined,
): (observation?: FailureDomainObservation) => boolean {
  let existing = false;
  return (observation = domain?.observe()) => {
    if (observation === undefined) return !existing;
    if (observation.kind === 'missing') return !existing;
    if (observation.kind === 'unresolved') return false;
    existing = true;
    return observation.kind === 'absent';
  };
}

/** A true predicate result alone does not prove containment absence; independent absence evidence is required. */
export function createFailureDomainContainmentObservation<Domain extends Pick<FailureDomainContainment, 'observe'>>(
  failureDomain: Domain | undefined,
  permitsIndependentAbsenceDecision = createFailureDomainAbsenceObserver(failureDomain),
): Readonly<{
  permitsIndependentAbsenceDecision: ReturnType<typeof createFailureDomainAbsenceObserver>;
  failureDomain: Domain | undefined;
}> {
  permitsIndependentAbsenceDecision(failureDomain?.observe());
  return {
    permitsIndependentAbsenceDecision,
    failureDomain:
      failureDomain === undefined
        ? undefined
        : {
            ...failureDomain,
            observe: () => {
              const observation = failureDomain.observe();
              permitsIndependentAbsenceDecision(observation);
              return observation;
            },
          },
  };
}

/** How often a disappearance wait re-observes its targets. Shared by every caller that polls for a signalled
 *  process or process group to disappear, so the poll interval has exactly one owner rather than being
 *  hand-retyped per caller and drifting the moment one of them changes without the others. */
export const ABSENCE_POLL_MS = 25;

/** A recorded process identity that is safe to target only while both fields match. */
export type RecordedProcessIdentity = Readonly<{
  pid: number;
  incarnation: ProcessIncarnation;
}>;

export const recordedProcessIdentitySchema: z.ZodType<RecordedProcessIdentity> = z
  .object({
    pid: z.number().int().positive().safe(),
    incarnation: persistedProcessIncarnationSchema,
  })
  .strict()
  .readonly();

/** A detached process leader and the process group it established. */
export type RecordedContainmentIdentity = RecordedProcessIdentity &
  Readonly<{
    processGroupId: number;
  }>;

/** A recorded process inside a process group it does not lead. */
export type RecordedGroupMember = RecordedProcessIdentity &
  Readonly<{
    processGroupId: number;
  }>;

export type RecordedGroupMemberSubject = RecordedGroupMember &
  Readonly<{
    childRoot: RecordedProcessIdentity | null;
  }>;

export type RecordedContainmentObservationSubject = RecordedContainmentIdentity &
  Readonly<{
    childRoot: RecordedProcessIdentity | null;
  }>;

/** Observation authority must not expose process-control capability. */
export type ProcessContainmentObservationEnvironment = {
  readonly failureDomain?: Pick<FailureDomainContainment, 'observe' | 'hasEntered'>;
  readonly process: {
    observeLiveness(pid: number): ProcessLiveness;
    readonly observeRecordedProcessAsync?: AsyncRecordedProcessObserver;
    readonly observeProcessIdentities?: (
      owners: readonly RecordedProcessIdentity[],
      deadlineMs: number,
    ) => Promise<readonly ProcessIdentityObservation[]>;
  };
  readonly platform: NodeJS.Platform;
  readonly readProcessIncarnation?: (pid: number, platform: NodeJS.Platform) => ProcessIncarnation | null;
};

/** Runtime capabilities required to reap one recorded containment. */
export type ProcessContainmentEnvironment<Scope extends symbol> = ProcessContainmentObservationEnvironment & {
  readonly failureDomain?: FailureDomainContainment;
  /** Only the enforcers which bound this Windows job may address it. */
  readonly windowsJob?: (identity: RecordedContainmentIdentity) => FailureDomainContainment;
  /** Only a wrapper which owns the last handle to its kill-on-close job. */
  readonly terminateWindowsWrapper?: (identity: RecordedProcessIdentity) => boolean;
  /**
   * The largest recorded set this containment will act on. It is injected because "how many targets" is the
   * caller's bound, not a process-control constant — naming a provider concept here would put a domain
   * vocabulary in infra.
   */
  readonly maxRecordedRoots: number;
  readonly clock: MonotonicClock<Scope>;
  readonly process: {
    kill(pid: number, signal: NodeJS.Signals | 0): boolean;
    observeLiveness(pid: number): ProcessLiveness;
  };
  readonly platform: NodeJS.Platform;
  readonly readProcessIncarnation?: (pid: number, platform: NodeJS.Platform) => ProcessIncarnation | null;
  readonly knownLiveChildFor?: (pid: number) => LiveChildAuthority | undefined;
  /** Revalidates the caller's authority immediately before each process-control signal. */
  readonly assertSignalAuthorized?: () => void;
  /** Reports only signals whose process-control call returned success. */
  readonly onSignal?: (effect: Readonly<{ pid: number; signal: NodeJS.Signals }>) => void;
  readonly signal?: AbortSignal;
};

function containmentAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Recorded containment reclamation was aborted.', { cause: signal.reason });
}

function assertContainmentAuthorized(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw containmentAbortError(signal);
}

/** Closed failures reported by recorded-containment teardown. */
export type ProcessContainmentErrorCode = 'process_identity_unverified' | 'process_containment_reap_failed';

/** A fail-closed recorded-containment teardown failure. */
export class ProcessContainmentError extends Error {
  readonly code: ProcessContainmentErrorCode;
  readonly context: Readonly<Record<string, unknown>>;

  constructor(code: ProcessContainmentErrorCode, message: string, context: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'ProcessContainmentError';
    this.code = code;
    this.context = context;
    Object.setPrototypeOf(this, ProcessContainmentError.prototype);
  }
}

export class ProcessContainmentInvariantError extends ProcessContainmentError {
  constructor(code: ProcessContainmentErrorCode, message: string, context: Readonly<Record<string, unknown>> = {}) {
    super(code, message, context);
    Object.setPrototypeOf(this, ProcessContainmentInvariantError.prototype);
  }
}

export class ContainmentObservationDeadlineError extends ProcessContainmentError {
  constructor(deadlineName: string) {
    super(
      'process_containment_reap_failed',
      `Recorded containment observation could not complete before the ${deadlineName}.`,
    );
    this.name = 'ContainmentObservationDeadlineError';
    Object.setPrototypeOf(this, ContainmentObservationDeadlineError.prototype);
  }
}

class ContainmentIdentityObservationError extends ProcessContainmentError {
  constructor() {
    super('process_identity_unverified', 'Recorded containment liveness could not be observed.');
    this.name = 'ContainmentIdentityObservationError';
    Object.setPrototypeOf(this, ContainmentIdentityObservationError.prototype);
  }
}

type TargetObservation = 'absent' | 'present' | 'recorded-group-unattributable';

type RecordedSetObservation = Readonly<{
  containment: TargetObservation;
  recordedRoots: readonly TargetObservation[];
}>;

type RecordedSetAbsenceVerdict = 'absent' | 'not-confirmed' | 'recorded-group-unattributable';

type AsyncTargetObservation =
  | Readonly<{ kind: 'observed'; observation: TargetObservation }>
  | Readonly<{ kind: 'unobservable'; reason: 'deadline' | 'identity' }>;

type AsyncRecordedSetObservation =
  | Readonly<{ kind: 'observed'; observation: RecordedSetObservation }>
  | Readonly<{ kind: 'unobservable'; reason: 'deadline' | 'identity' }>;

type AsyncRecordedSetAbsenceVerdict = RecordedSetAbsenceVerdict | 'unobservable-deadline' | 'unobservable-identity';

function throwObservationFailure(reason: 'deadline' | 'identity', deadlineName: string): never {
  if (reason === 'deadline') {
    throw new ContainmentObservationDeadlineError(deadlineName);
  }
  throw new ContainmentIdentityObservationError();
}

function requireObservedSet(result: AsyncRecordedSetObservation, deadlineName: string): RecordedSetObservation {
  if (result.kind === 'unobservable') throwObservationFailure(result.reason, deadlineName);
  return result.observation;
}

function requireAbsenceVerdict(
  verdict: AsyncRecordedSetAbsenceVerdict,
  deadlineName: string,
): RecordedSetAbsenceVerdict {
  if (verdict === 'unobservable-deadline') throwObservationFailure('deadline', deadlineName);
  if (verdict === 'unobservable-identity') throwObservationFailure('identity', deadlineName);
  return verdict;
}

export type RecordedContainmentObservation =
  | Readonly<{ kind: 'alive' }>
  | Readonly<{ kind: 'absent' }>
  | Readonly<{ kind: 'unobservable'; reason: string }>;

export type RecordedContainmentAbortResult =
  | Readonly<{ kind: 'accepted' }>
  | Readonly<{ kind: 'refused'; reason: string }>;

export type RecordedContainmentReapResult =
  | Readonly<{ kind: 'containment-absent' }>
  | Readonly<{ kind: 'recorded-group-unattributable' }>
  | Readonly<{ kind: 'signal-authorization-refused' }>
  | Readonly<{ kind: 'identity-unobservable'; signalDelivered: boolean }>;

function reapFailure(message: string, context: Readonly<Record<string, unknown>> = {}): ProcessContainmentError {
  return new ProcessContainmentError('process_containment_reap_failed', message, context);
}

function assertPositiveSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ProcessContainmentInvariantError(
      'process_identity_unverified',
      `${field} must be a positive safe integer.`,
      {
        field,
        value,
      },
    );
  }
}

function assertProcessIdentity(identity: RecordedProcessIdentity, field: string): void {
  assertPositiveSafeInteger(identity.pid, `${field}.pid`);
  if (!isProcessIncarnation(identity.incarnation)) {
    throw new ProcessContainmentInvariantError(
      'process_identity_unverified',
      `${field}.incarnation must be a non-empty incarnation token.`,
      { field: `${field}.incarnation`, value: identity.incarnation },
    );
  }
}

/** Verifies that a recorded containment names its detached process-group leader. */
export function assertRecordedContainmentIdentity(containment: RecordedContainmentIdentity): void {
  assertProcessIdentity(containment, 'containment');
  assertPositiveSafeInteger(containment.processGroupId, 'containment.processGroupId');
  if (containment.processGroupId !== containment.pid) {
    throw new ProcessContainmentInvariantError(
      'process_identity_unverified',
      'Recorded containment is not a detached process-group leader.',
      { pid: containment.pid, processGroupId: containment.processGroupId },
    );
  }
}

function assertRecordedSet(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  maxRecordedRoots: number,
): void {
  if (recordedRoots.length > maxRecordedRoots) {
    throw new ProcessContainmentInvariantError(
      'process_containment_reap_failed',
      `Recorded target count exceeds the ${maxRecordedRoots} limit.`,
      { observed: recordedRoots.length, limit: maxRecordedRoots },
    );
  }

  assertRecordedContainmentIdentity(containment);
  for (const [index, root] of recordedRoots.entries()) {
    assertProcessIdentity(root, `recordedRoots[${index}]`);
  }
}

function readIncarnation(
  identity: RecordedProcessIdentity,
  environment: ProcessContainmentObservationEnvironment,
): ProcessIncarnation | null {
  const read = environment.readProcessIncarnation ?? probeProcessIncarnation;
  try {
    return read(identity.pid, environment.platform);
  } catch {
    return null;
  }
}

function observeProcessIdentity(
  identity: RecordedProcessIdentity,
  environment: ProcessContainmentObservationEnvironment,
): TargetObservation {
  const observedIncarnation = readIncarnation(identity, environment);
  if (observedIncarnation === identity.incarnation) {
    return 'present';
  }
  if (observedIncarnation !== null) {
    return 'absent';
  }
  if (environment.process.observeLiveness(identity.pid) === 'absent') {
    return 'absent';
  }
  throw new ProcessContainmentError(
    'process_identity_unverified',
    `Refusing to signal pid=${identity.pid} because its process incarnation is unavailable while it is alive.`,
    { pid: identity.pid },
  );
}

function observeContainment(
  containment: RecordedContainmentIdentity,
  environment: ProcessContainmentObservationEnvironment,
): TargetObservation {
  // Windows returns ESRCH for a negative PID even while its leader is alive.
  if (environment.platform === 'win32') return observeProcessIdentity(containment, environment);
  const observedIncarnation = readIncarnation(containment, environment);
  if (observedIncarnation !== null && observedIncarnation !== containment.incarnation) {
    // A mismatched incarnation proves that pid no longer identifies the recorded leader, not that every member
    // of its old group is gone. The group probe may prove absence, but observed life or an unanswered probe
    // cannot prove the numeric group is still ours and therefore authorizes no signal. This can strand original
    // members: the guarantee is never to signal the wrong group, not always to reap ours.
    return environment.process.observeLiveness(-containment.processGroupId) === 'absent'
      ? 'absent'
      : 'recorded-group-unattributable';
  }
  if (observedIncarnation === null && environment.process.observeLiveness(containment.pid) !== 'absent') {
    throw new ProcessContainmentError(
      'process_identity_unverified',
      `Refusing to signal process group ${containment.processGroupId} because its leader incarnation is unavailable while pid=${containment.pid} is alive.`,
      { pid: containment.pid, processGroupId: containment.processGroupId },
    );
  }

  // Three answers, and only two of them may decide. A group observed absent is absent; one observed alive is
  // present and may be signalled. A group that could not be observed authorizes nothing — reading it as
  // present would deliver SIGTERM and then SIGKILL to a numeric group nobody saw.
  const groupLiveness = environment.process.observeLiveness(-containment.processGroupId);
  if (groupLiveness === 'unknown') {
    throw new ProcessContainmentError(
      'process_identity_unverified',
      `Refusing to signal process group ${containment.processGroupId} because its liveness could not be observed.`,
      { pid: containment.pid, processGroupId: containment.processGroupId },
    );
  }
  if (observedIncarnation === containment.incarnation && groupLiveness === 'absent') {
    return 'absent';
  }
  // A detached group remains signalable after its verified leader exits; treating leader exit as group
  // absence would strand the containment's remaining members.
  return groupLiveness === 'alive' ? 'present' : 'absent';
}

function observeRecordedSetSynchronously(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  environment: ProcessContainmentObservationEnvironment,
): RecordedSetObservation {
  const roots: TargetObservation[] = [];
  let firstFailure: unknown;
  let containmentObservation: TargetObservation = 'absent';

  try {
    containmentObservation = observeContainment(containment, environment);
  } catch (error: unknown) {
    firstFailure = error;
  }
  for (const root of recordedRoots) {
    try {
      roots.push(observeProcessIdentity(root, environment));
    } catch (error: unknown) {
      firstFailure ??= error;
      roots.push('absent');
    }
  }
  if (firstFailure instanceof Error) throw firstFailure;
  if (firstFailure !== undefined) {
    throw reapFailure('Recorded containment observation failed.');
  }
  return { containment: containmentObservation, recordedRoots: roots };
}

function observationMayStart<Scope extends symbol>(
  deadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
  allowAtDeadline = false,
): boolean {
  const comparison = environment.clock.compare(environment.clock.now(), deadline);
  return comparison < 0 || (allowAtDeadline && comparison === 0);
}

async function observeProcessIdentityAsync<Scope extends symbol>(
  identity: RecordedProcessIdentity,
  deadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
  allowAtDeadline = false,
): Promise<AsyncTargetObservation> {
  if (!observationMayStart(deadline, environment, allowAtDeadline)) {
    return { kind: 'unobservable', reason: 'deadline' };
  }
  const child = environment.knownLiveChildFor?.(identity.pid);
  if (child !== undefined && knownLiveChildMayAuthorizeSignal(identity, child)) {
    return { kind: 'observed', observation: 'present' };
  }
  const observe = environment.process.observeRecordedProcessAsync;
  let liveness: ProcessLiveness;
  if (observe !== undefined) {
    liveness = await observe(identity, environment.signal);
  } else {
    const observeMany = environment.process.observeProcessIdentities;
    if (observeMany !== undefined) {
      const remainingMs = environment.clock.millisecondsBetween(environment.clock.now(), deadline);
      const [result] = await observeMany([identity], remainingMs);
      if (result === undefined || result.evidence.kind === 'unobservable') {
        return { kind: 'unobservable', reason: 'identity' };
      }
      liveness =
        result.evidence.kind === 'pid-absent' || result.evidence.incarnation !== identity.incarnation
          ? 'absent'
          : 'alive';
    } else {
      return { kind: 'unobservable', reason: 'identity' };
    }
  }
  assertContainmentAuthorized(environment.signal);
  if (environment.clock.compare(environment.clock.now(), deadline) > 0) {
    return { kind: 'unobservable', reason: 'deadline' };
  }
  if (liveness === 'unknown') return { kind: 'unobservable', reason: 'identity' };
  return { kind: 'observed', observation: liveness === 'alive' ? 'present' : 'absent' };
}

async function observeContainmentAsync<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  deadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
  allowAtDeadline = false,
): Promise<AsyncTargetObservation> {
  const leader = await observeProcessIdentityAsync(containment, deadline, environment, allowAtDeadline);
  if (environment.platform === 'win32') return leader;
  if (leader.kind === 'unobservable') return leader;
  if (!observationMayStart(deadline, environment, allowAtDeadline)) {
    return { kind: 'unobservable', reason: 'deadline' };
  }

  const groupLiveness = environment.process.observeLiveness(-containment.processGroupId);
  if (groupLiveness === 'unknown') {
    return leader.observation === 'absent'
      ? { kind: 'observed', observation: 'recorded-group-unattributable' }
      : { kind: 'unobservable', reason: 'identity' };
  }
  if (groupLiveness === 'absent') return { kind: 'observed', observation: 'absent' };
  return leader.observation === 'present'
    ? { kind: 'observed', observation: 'present' }
    : { kind: 'observed', observation: 'recorded-group-unattributable' };
}

async function observeRecordedSet<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  deadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): Promise<AsyncRecordedSetObservation> {
  const containmentResult = await observeContainmentAsync(containment, deadline, environment);
  if (containmentResult.kind === 'unobservable') return containmentResult;
  if (containmentResult.observation === 'recorded-group-unattributable') {
    return {
      kind: 'observed',
      observation: { containment: containmentResult.observation, recordedRoots: [] },
    };
  }

  const roots: TargetObservation[] = [];
  for (const root of recordedRoots) {
    const result = await observeProcessIdentityAsync(root, deadline, environment);
    if (result.kind === 'unobservable') return result;
    roots.push(result.observation);
  }
  return {
    kind: 'observed',
    observation: { containment: containmentResult.observation, recordedRoots: roots },
  };
}

async function observeRecordedSetAbsence<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  deadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
  allowAtDeadline = false,
): Promise<AsyncRecordedSetAbsenceVerdict> {
  const containmentResult = await observeContainmentAsync(containment, deadline, environment, allowAtDeadline);
  if (containmentResult.kind === 'unobservable') return `unobservable-${containmentResult.reason}`;
  if (containmentResult.observation === 'recorded-group-unattributable') {
    return 'recorded-group-unattributable';
  }
  if (containmentResult.observation === 'present') return 'not-confirmed';

  for (const root of recordedRoots) {
    const result = await observeProcessIdentityAsync(root, deadline, environment, allowAtDeadline);
    if (result.kind === 'unobservable') return `unobservable-${result.reason}`;
    if (result.observation !== 'absent') return 'not-confirmed';
  }
  return 'absent';
}

function allRecordedTargetsAbsent(observation: RecordedSetObservation): boolean {
  return observation.containment === 'absent' && observation.recordedRoots.every((root) => root === 'absent');
}

function recordedSetAbsenceVerdict(observation: RecordedSetObservation): RecordedSetAbsenceVerdict {
  if (observation.containment === 'recorded-group-unattributable') return 'recorded-group-unattributable';
  return allRecordedTargetsAbsent(observation) ? 'absent' : 'not-confirmed';
}

/** Unanswerable evidence must never establish recorded containment absence. */
export function observeRecordedContainment(
  subject: RecordedContainmentObservationSubject,
  environment: ProcessContainmentObservationEnvironment,
): RecordedContainmentObservation {
  try {
    const recordedRoots = subject.childRoot === null ? [] : [subject.childRoot];
    assertRecordedSet(subject, recordedRoots, 1);
    const domain = environment.platform === 'linux' ? environment.failureDomain : undefined;
    const leaf = domain?.observe();
    const leafAllowsAbsence = createFailureDomainAbsenceObserver(domain);
    leafAllowsAbsence(leaf);
    if (domain !== undefined && leaf !== undefined && leaf.kind !== 'missing') {
      if (leaf.kind === 'absent' && domain.hasEntered?.() === true) {
        const identities = subject.childRoot === null ? [subject] : [subject, subject.childRoot];
        if (!identities.every((identity) => observeProcessIdentity(identity, environment) === 'absent'))
          return { kind: 'alive' };
        const confirmed = domain.observe();
        leafAllowsAbsence(confirmed);
        if (confirmed.kind === 'absent' && domain.hasEntered?.() === true) return { kind: 'absent' };
        if (confirmed.kind === 'populated') return { kind: 'alive' };
        if (confirmed.kind !== 'absent')
          return {
            kind: 'unobservable',
            reason:
              confirmed.kind === 'unknown' || confirmed.kind === 'unresolved'
                ? confirmed.reason
                : 'the observed failure domain disappeared',
          };
      }
      if (leaf.kind === 'populated') return { kind: 'alive' };
      if (leaf.kind !== 'absent')
        return {
          kind: 'unobservable',
          reason: leaf.kind === 'unknown' || leaf.kind === 'unresolved' ? leaf.reason : 'population unobservable',
        };
    }
    const verdict = recordedSetAbsenceVerdict(observeRecordedSetSynchronously(subject, recordedRoots, environment));
    if (verdict === 'absent') {
      const confirmed = domain?.observe();
      const leafAbsent = leafAllowsAbsence(confirmed);
      if (confirmed?.kind === 'populated') return { kind: 'alive' };
      if (confirmed?.kind === 'unknown' || confirmed?.kind === 'unresolved')
        return { kind: 'unobservable', reason: confirmed.reason };
      if (!leafAbsent) return { kind: 'unobservable', reason: 'the observed failure domain disappeared' };
      return { kind: 'absent' };
    }
    if (verdict === 'not-confirmed') return { kind: 'alive' };
    return { kind: 'unobservable', reason: 'the recorded process group is no longer attributable' };
  } catch (error: unknown) {
    return {
      kind: 'unobservable',
      reason: error instanceof Error ? error.message : 'recorded containment observation failed',
    };
  }
}

/**
 * A group member records its own identity and the group it ran in, never its group leader's incarnation: the group
 * can be proven gone but never attributed, so no member observation may authorize a signal.
 */
export function observeRecordedGroupMember(
  subject: RecordedGroupMemberSubject,
  environment: ProcessContainmentObservationEnvironment,
): RecordedContainmentObservation {
  try {
    const leafAbsent = createFailureDomainAbsenceObserver(
      environment.platform === 'linux' ? environment.failureDomain : undefined,
    );
    if (!leafAbsent()) return { kind: 'unobservable', reason: 'recorded leaf absence is not established' };
    assertProcessIdentity(subject, 'member');
    assertPositiveSafeInteger(subject.processGroupId, 'member.processGroupId');
    const processes = subject.childRoot === null ? [subject] : [subject, subject.childRoot];
    if (processes.some((identity) => observeProcessIdentity(identity, environment) === 'present')) {
      return { kind: 'alive' };
    }
    // Windows has no negative-PID group probe. A live proxy may still have
    // descendants even when both recorded member identities have departed.
    const groupLiveness = environment.process.observeLiveness(
      environment.platform === 'win32' ? subject.processGroupId : -subject.processGroupId,
    );
    if (groupLiveness === 'absent')
      return leafAbsent()
        ? { kind: 'absent' }
        : { kind: 'unobservable', reason: 'recorded leaf absence changed during process probes' };
    return {
      kind: 'unobservable',
      reason:
        groupLiveness === 'unknown'
          ? 'the recorded process group could not be observed'
          : 'the recorded process group survives its member and cannot be attributed to it',
    };
  } catch (error: unknown) {
    return {
      kind: 'unobservable',
      reason: error instanceof Error ? error.message : 'recorded group member observation failed',
    };
  }
}

/** Member absence counts only when it holds for the member and every recorded root across the whole window. */
export async function confirmRecordedGroupMemberAbsence<Scope extends symbol>(
  member: RecordedGroupMember,
  recordedRoots: readonly RecordedProcessIdentity[],
  environment: ProcessContainmentObservationEnvironment &
    Readonly<{ clock: MonotonicClock<Scope>; signal?: AbortSignal }>,
): Promise<RecordedContainmentObservation> {
  const observation = createFailureDomainContainmentObservation(
    environment.platform === 'linux' ? environment.failureDomain : undefined,
  );
  const leafAbsent = observation.permitsIndependentAbsenceDecision;
  const observedEnvironment = { ...environment, failureDomain: observation.failureDomain };
  if (!leafAbsent()) return { kind: 'unobservable', reason: 'recorded leaf absence is not established' };
  const subjects = [null, ...recordedRoots].map((childRoot) => ({ ...member, childRoot }));
  const confirmationDeadline = environment.clock.shiftMilliseconds(
    environment.clock.now(),
    CONTAINMENT_DISAPPEARANCE_CONFIRM_MS,
  );
  while (true) {
    const notAbsent = subjects
      .map((subject) => observeRecordedGroupMember(subject, observedEnvironment))
      .find((observed) => observed.kind !== 'absent');
    if (notAbsent !== undefined) return notAbsent;
    const remainingMs = environment.clock.millisecondsBetween(environment.clock.now(), confirmationDeadline);
    if (remainingMs <= 0)
      return leafAbsent()
        ? { kind: 'absent' }
        : { kind: 'unobservable', reason: 'recorded leaf absence changed during confirmation' };
    await sleepWhileAuthorized(Math.min(ABSENCE_POLL_MS, remainingMs), environment);
  }
}

function assertSignalCallWithinBounds<Scope extends symbol>(
  callStartedAt: MonotonicInstant<Scope>,
  exitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): void {
  const now = environment.clock.now();
  const callDurationMs = environment.clock.millisecondsBetween(callStartedAt, now);
  if (callDurationMs > CONTAINMENT_PROCESS_CONTROL_CALL_MAX_MS) {
    throw reapFailure(
      `Recorded containment process-control call exceeded ${CONTAINMENT_PROCESS_CONTROL_CALL_MAX_MS}ms.`,
      {
        callDurationMs,
        limit: CONTAINMENT_PROCESS_CONTROL_CALL_MAX_MS,
      },
    );
  }
  if (environment.clock.compare(now, exitDeadline) > 0) {
    throw reapFailure('Recorded containment process-control call exceeded the exit deadline.', {
      remainingMs: environment.clock.millisecondsBetween(now, exitDeadline),
    });
  }
}

type RecordedSetSignalResult =
  | Readonly<{ kind: 'delivered'; count: number }>
  | Readonly<{ kind: 'recorded-group-unattributable' }>
  | Readonly<{ kind: 'signal-authorization-refused' }>;

type RecordedSignalDelivery = 'delivered' | 'not-delivered' | 'authorization-refused';

function knownLiveChildMayAuthorizeSignal(identity: RecordedProcessIdentity, child: LiveChildAuthority): boolean {
  return child.pid === identity.pid && child.hasExited() === false;
}

function deliverSignal<Scope extends symbol>(
  identity: RecordedProcessIdentity,
  pid: number,
  signal: NodeJS.Signals,
  exitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): RecordedSignalDelivery {
  const callStartedAt = environment.clock.now();
  assertContainmentAuthorized(environment.signal);
  assertSignalCallWithinBounds(callStartedAt, exitDeadline, environment);
  const child = environment.knownLiveChildFor?.(identity.pid);
  if (environment.platform === 'win32' && pid < 0) return 'authorization-refused';
  if (child === undefined && !incarnationMayAuthorizeSignal(environment.platform)) return 'authorization-refused';
  if (environment.process.observeLiveness(pid) !== 'alive') return 'not-delivered';
  environment.assertSignalAuthorized?.();
  let delivered: boolean;
  if (child !== undefined) {
    if (!knownLiveChildMayAuthorizeSignal(identity, child)) return 'authorization-refused';
    delivered = environment.process.kill(pid, signal);
  } else {
    // Recovered records have no reap handle, so Node-only check-then-kill cannot be atomic. Measured on Ubuntu
    // 24.04.4 under WSL2 Linux 6.18.33.2, kernel.pid_max is 4194304 and Linux pid allocation is cyclic:
    // misdelivery requires collection by the target's own parent, pid wrap and reuse, and, for a group, a new
    // holder calling setsid or setpgid, all within the read/kill adjacent-syscall gap with no await, bounded by
    // scheduler latency. See liveChildAuthority in src/infra/process-supervision.ts.
    if (readIncarnation(identity, environment) !== identity.incarnation) return 'authorization-refused';
    delivered = environment.process.kill(pid, signal);
  }
  if (delivered) environment.onSignal?.({ pid, signal });
  assertSignalCallWithinBounds(callStartedAt, exitDeadline, environment);
  return delivered ? 'delivered' : 'not-delivered';
}

async function signalRecordedSet<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  observation: RecordedSetObservation,
  signal: NodeJS.Signals,
  exitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): Promise<RecordedSetSignalResult> {
  assertContainmentAuthorized(environment.signal);
  if (environment.clock.compare(environment.clock.now(), exitDeadline) >= 0) {
    throw reapFailure(`Recorded containment had no time remaining for ${signal}.`, {
      remainingMs: environment.clock.millisecondsBetween(environment.clock.now(), exitDeadline),
    });
  }

  let delivered = 0;
  let authorizationRefused = false;
  try {
    if (environment.platform === 'win32' && environment.terminateWindowsWrapper) {
      // The wrapper owns the job. Child roots are absence witnesses, never
      // independent signal targets, even when the wrapper is already gone.
      if (observation.containment !== 'present') return { kind: 'delivered', count: 0 };
      environment.assertSignalAuthorized?.();
      assertContainmentAuthorized(environment.signal);
      const started = environment.clock.now();
      assertSignalCallWithinBounds(started, exitDeadline, environment);
      const terminated = environment.terminateWindowsWrapper(containment);
      if (terminated) environment.onSignal?.({ pid: containment.pid, signal: 'SIGKILL' });
      assertSignalCallWithinBounds(started, exitDeadline, environment);
      if (!terminated) return { kind: 'signal-authorization-refused' };
      return { kind: 'delivered', count: 1 };
    }
    if (observation.containment === 'present') {
      const refreshed = await observeContainmentAsync(containment, exitDeadline, environment);
      if (refreshed.kind === 'unobservable') throwObservationFailure(refreshed.reason, 'exit deadline');
      if (refreshed.observation === 'recorded-group-unattributable') return { kind: refreshed.observation };
      if (refreshed.observation === 'present') {
        const delivery = deliverSignal(containment, -containment.processGroupId, signal, exitDeadline, environment);
        if (delivery === 'authorization-refused') authorizationRefused = true;
        else if (delivery === 'delivered') delivered += 1;
      }
    }
    for (const [index, root] of recordedRoots.entries()) {
      if (observation.recordedRoots[index] !== 'present') continue;
      const refreshed = await observeProcessIdentityAsync(root, exitDeadline, environment);
      if (refreshed.kind === 'unobservable') throwObservationFailure(refreshed.reason, 'exit deadline');
      if (refreshed.observation !== 'present') continue;
      const delivery = deliverSignal(root, root.pid, signal, exitDeadline, environment);
      if (delivery === 'authorization-refused') authorizationRefused = true;
      else if (delivery === 'delivered') delivered += 1;
    }
  } catch (error: unknown) {
    if (error instanceof ProcessContainmentError) throw error;
    throw reapFailure(`Recorded containment ${signal} delivery failed.`, { signal });
  }
  return authorizationRefused ? { kind: 'signal-authorization-refused' } : { kind: 'delivered', count: delivered };
}

function signalRecordedSetSynchronously<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  observation: RecordedSetObservation,
  signal: NodeJS.Signals,
  exitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): RecordedSetSignalResult {
  let delivered = 0;
  let authorizationRefused = false;
  try {
    if (observation.containment === 'present' && observeContainment(containment, environment) === 'present') {
      const delivery = deliverSignal(containment, -containment.processGroupId, signal, exitDeadline, environment);
      if (delivery === 'authorization-refused') authorizationRefused = true;
      else if (delivery === 'delivered') delivered += 1;
    }
    for (const [index, root] of recordedRoots.entries()) {
      if (observation.recordedRoots[index] === 'present' && observeProcessIdentity(root, environment) === 'present') {
        const delivery = deliverSignal(root, root.pid, signal, exitDeadline, environment);
        if (delivery === 'authorization-refused') authorizationRefused = true;
        else if (delivery === 'delivered') delivered += 1;
      }
    }
  } catch (error: unknown) {
    if (error instanceof ProcessContainmentError) throw error;
    throw reapFailure(`Recorded containment ${signal} delivery failed.`, { signal });
  }
  return authorizationRefused ? { kind: 'signal-authorization-refused' } : { kind: 'delivered', count: delivered };
}

/** A recycled leader forbids every signal, and a signal attempt cannot erase a refusal disposition. */
export function abortRecordedContainment<Scope extends symbol>(
  subject: RecordedContainmentObservationSubject,
  exitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): RecordedContainmentAbortResult {
  try {
    const recordedRoots = subject.childRoot === null ? [] : [subject.childRoot];
    assertRecordedSet(subject, recordedRoots, 1);
    const leaderIncarnation = readIncarnation(subject, environment);
    if (leaderIncarnation !== null && leaderIncarnation !== subject.incarnation) {
      return { kind: 'refused', reason: 'the recorded containment leader pid has been recycled' };
    }

    const observation = observeRecordedSetSynchronously(subject, recordedRoots, environment);
    const verdict = recordedSetAbsenceVerdict(observation);
    if (verdict === 'recorded-group-unattributable') {
      return { kind: 'refused', reason: 'the recorded process group is no longer attributable' };
    }
    if (verdict === 'absent')
      return observeRecordedContainment(subject, environment).kind === 'absent'
        ? { kind: 'accepted' }
        : { kind: 'refused', reason: 'recorded leaf absence is not established' };

    const delivery = signalRecordedSetSynchronously(
      subject,
      recordedRoots,
      observation,
      'SIGTERM',
      exitDeadline,
      environment,
    );
    const targeted =
      (observation.containment === 'present' ? 1 : 0) +
      observation.recordedRoots.filter((root) => root === 'present').length;
    if (delivery.kind !== 'delivered') {
      return { kind: 'refused', reason: 'the platform cannot authorize every recorded containment signal' };
    }
    if (delivery.count === targeted) return { kind: 'accepted' };

    return observeRecordedContainment(subject, environment).kind === 'absent'
      ? { kind: 'accepted' }
      : { kind: 'refused', reason: 'SIGTERM was not accepted for every recorded containment target' };
  } catch (error: unknown) {
    return {
      kind: 'refused',
      reason: error instanceof Error ? error.message : 'recorded containment abort was refused',
    };
  }
}

async function sleepWhileAuthorized<Scope extends symbol>(
  milliseconds: number,
  environment: Pick<ProcessContainmentEnvironment<Scope>, 'clock' | 'signal'>,
): Promise<void> {
  const signal = environment.signal;
  if (signal === undefined) {
    await environment.clock.sleep(milliseconds);
    return;
  }
  assertContainmentAuthorized(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(containmentAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    void environment.clock.sleep(milliseconds).then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error('Containment wait failed.', { cause: error }));
      },
    );
  });
  assertContainmentAuthorized(signal);
}

async function waitForAbsence<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  waitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): Promise<RecordedSetAbsenceVerdict> {
  while (true) {
    assertContainmentAuthorized(environment.signal);
    const remainingMs = environment.clock.millisecondsBetween(environment.clock.now(), waitDeadline);
    if (remainingMs <= 0) return 'not-confirmed';
    const verdict = requireAbsenceVerdict(
      await observeRecordedSetAbsence(containment, recordedRoots, waitDeadline, environment),
      'wait deadline',
    );
    if (verdict !== 'not-confirmed') return verdict;
    const remainingAfterObservationMs = environment.clock.millisecondsBetween(environment.clock.now(), waitDeadline);
    if (remainingAfterObservationMs <= 0) return 'not-confirmed';
    await sleepWhileAuthorized(Math.min(ABSENCE_POLL_MS, remainingAfterObservationMs), environment);
  }
}

async function confirmAbsence<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  exitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): Promise<RecordedSetAbsenceVerdict> {
  const confirmationDeadline = environment.clock.shiftMilliseconds(
    environment.clock.now(),
    CONTAINMENT_DISAPPEARANCE_CONFIRM_MS,
  );
  if (environment.clock.compare(confirmationDeadline, exitDeadline) > 0) return 'not-confirmed';

  while (environment.clock.compare(environment.clock.now(), confirmationDeadline) < 0) {
    assertContainmentAuthorized(environment.signal);
    const verdict = requireAbsenceVerdict(
      await observeRecordedSetAbsence(containment, recordedRoots, exitDeadline, environment),
      'exit deadline',
    );
    if (verdict !== 'absent') return verdict;
    const remainingMs = environment.clock.millisecondsBetween(environment.clock.now(), confirmationDeadline);
    await sleepWhileAuthorized(Math.max(0, Math.min(ABSENCE_POLL_MS, remainingMs)), environment);
  }
  return requireAbsenceVerdict(
    await observeRecordedSetAbsence(containment, recordedRoots, exitDeadline, environment, true),
    'exit deadline',
  );
}

async function observeLeafTargets<Scope extends symbol>(
  identities: readonly RecordedProcessIdentity[],
  deadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): Promise<'absent' | 'present' | 'unobservable'> {
  for (const identity of identities) {
    const observation = await observeProcessIdentityAsync(identity, deadline, environment, true);
    if (observation.kind === 'unobservable') return 'unobservable';
    if (observation.observation !== 'absent') return 'present';
  }
  return 'absent';
}

/**
 * An empty leaf proves whole-tree absence only with positive payload-entry evidence.
 * Without it, `containment-absent` is bounded by process-group evidence and does not prove escaped descendants are gone.
 */
export async function reapRecordedContainment<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  exitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): Promise<RecordedContainmentReapResult> {
  assertContainmentAuthorized(environment.signal);
  assertRecordedSet(containment, recordedRoots, environment.maxRecordedRoots);

  let signalDelivered = false;
  const trackedEnvironment: ProcessContainmentEnvironment<Scope> = {
    ...environment,
    onSignal: (effect) => {
      signalDelivered = true;
      environment.onSignal?.(effect);
    },
  };
  const domain =
    environment.platform === 'win32'
      ? environment.windowsJob?.(containment)
      : environment.platform === 'linux'
        ? environment.failureDomain
        : undefined;
  const leafAbsent = createFailureDomainAbsenceObserver(domain);
  const leaf = domain?.observe();
  leafAbsent(leaf);
  const hasLeaf = domain !== undefined && leaf !== undefined && leaf.kind !== 'missing';
  if (hasLeaf) {
    if (leaf.kind === 'unknown' || leaf.kind === 'unresolved')
      return { kind: 'identity-unobservable', signalDelivered };
    let leafKillAttempted = false;
    const killLeaf = (): boolean => {
      assertContainmentAuthorized(environment.signal);
      environment.assertSignalAuthorized?.();
      assertContainmentAuthorized(environment.signal);
      const callStartedAt = environment.clock.now();
      if (environment.clock.compare(callStartedAt, exitDeadline) >= 0)
        throw reapFailure('Recorded containment had no time remaining for SIGKILL.');
      leafKillAttempted = true;
      const killed = domain.kill();
      if (killed.kind !== 'refused') trackedEnvironment.onSignal?.({ pid: containment.pid, signal: 'SIGKILL' });
      assertSignalCallWithinBounds(callStartedAt, exitDeadline, trackedEnvironment);
      return killed.kind !== 'refused';
    };
    if (leaf.kind === 'populated' && !killLeaf()) return { kind: 'identity-unobservable', signalDelivered };
    while (true) {
      assertContainmentAuthorized(environment.signal);
      const observation = domain.observe();
      if (observation.kind === 'absent') {
        if (domain.hasEntered?.() !== true) break;
        const targets = await observeLeafTargets([containment, ...recordedRoots], exitDeadline, trackedEnvironment);
        if (targets === 'absent') {
          assertContainmentAuthorized(environment.signal);
          const confirmed = domain.observe();
          if (confirmed.kind === 'absent' && domain.hasEntered?.() === true) return { kind: 'containment-absent' };
          if (confirmed.kind === 'absent') break;
          if (confirmed.kind !== 'populated') return { kind: 'identity-unobservable', signalDelivered };
          const remainingMs = environment.clock.millisecondsBetween(environment.clock.now(), exitDeadline);
          if (remainingMs <= 0) throw reapFailure('Recorded failure domain remained populated at the exit deadline.');
          if (!killLeaf()) return { kind: 'identity-unobservable', signalDelivered };
          await sleepWhileAuthorized(Math.min(ABSENCE_POLL_MS, remainingMs), environment);
          continue;
        }
        if (targets === 'unobservable') return { kind: 'identity-unobservable', signalDelivered };
        break;
      }
      if (observation.kind !== 'populated') return { kind: 'identity-unobservable', signalDelivered };
      if (environment.clock.millisecondsBetween(environment.clock.now(), exitDeadline) <= 0)
        throw reapFailure('Recorded failure domain remained populated at the exit deadline.');
      if (!leafKillAttempted && !killLeaf()) return { kind: 'identity-unobservable', signalDelivered };
      await environment.clock.sleep(ABSENCE_POLL_MS);
    }
  }

  try {
    const result = await reapObservedRecordedContainment(containment, recordedRoots, exitDeadline, trackedEnvironment);
    if (result.kind === 'containment-absent' && !leafAbsent())
      return { kind: 'identity-unobservable', signalDelivered };
    return result;
  } catch (error: unknown) {
    if (error instanceof ContainmentIdentityObservationError) {
      return { kind: 'identity-unobservable', signalDelivered };
    }
    throw error;
  }
}

async function reapObservedRecordedContainment<Scope extends symbol>(
  containment: RecordedContainmentIdentity,
  recordedRoots: readonly RecordedProcessIdentity[],
  exitDeadline: MonotonicInstant<Scope>,
  environment: ProcessContainmentEnvironment<Scope>,
): Promise<Exclude<RecordedContainmentReapResult, { kind: 'identity-unobservable' }>> {
  let observationResult = await observeRecordedSet(containment, recordedRoots, exitDeadline, environment);
  let observation = requireObservedSet(observationResult, 'exit deadline');
  let verdict = recordedSetAbsenceVerdict(observation);
  if (verdict === 'recorded-group-unattributable') return { kind: verdict };
  if (verdict === 'absent') {
    verdict = await confirmAbsence(containment, recordedRoots, exitDeadline, environment);
    if (verdict === 'recorded-group-unattributable') return { kind: verdict };
    if (verdict === 'absent') return { kind: 'containment-absent' };
    throw reapFailure('Recorded containment absence could not be confirmed before the exit deadline.');
  }

  let delivery = await signalRecordedSet(containment, recordedRoots, observation, 'SIGTERM', exitDeadline, environment);
  if (delivery.kind !== 'delivered') return delivery;
  const termWaitDeadline = environment.clock.earlier(
    exitDeadline,
    environment.clock.shiftMilliseconds(environment.clock.now(), SIGTERM_GRACE_MS),
  );
  verdict = await waitForAbsence(containment, recordedRoots, termWaitDeadline, environment);
  if (verdict === 'recorded-group-unattributable') return { kind: verdict };
  if (verdict === 'absent') {
    verdict = await confirmAbsence(containment, recordedRoots, exitDeadline, environment);
    if (verdict === 'recorded-group-unattributable') return { kind: verdict };
    if (verdict === 'absent') return { kind: 'containment-absent' };
    throw reapFailure('Recorded containment absence could not be confirmed before the exit deadline.');
  }

  assertContainmentAuthorized(environment.signal);
  observationResult = await observeRecordedSet(containment, recordedRoots, exitDeadline, environment);
  observation = requireObservedSet(observationResult, 'exit deadline');
  delivery = await signalRecordedSet(containment, recordedRoots, observation, 'SIGKILL', exitDeadline, environment);
  if (delivery.kind !== 'delivered') return delivery;
  const killWaitDeadline = environment.clock.earlier(
    exitDeadline,
    environment.clock.shiftMilliseconds(environment.clock.now(), SIGKILL_GRACE_MS),
  );
  verdict = await waitForAbsence(containment, recordedRoots, killWaitDeadline, environment);
  if (verdict === 'recorded-group-unattributable') return { kind: verdict };
  if (verdict === 'absent') {
    verdict = await confirmAbsence(containment, recordedRoots, exitDeadline, environment);
    if (verdict === 'recorded-group-unattributable') return { kind: verdict };
    if (verdict === 'absent') return { kind: 'containment-absent' };
  }

  throw reapFailure('Recorded containment remained present at the exit deadline.', {
    remainingMs: environment.clock.millisecondsBetween(environment.clock.now(), exitDeadline),
  });
}
