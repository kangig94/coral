import { assertNever } from '../infra/error-format.js';
import { PROCESS_INCARNATION_PROBE_TIMEOUT_MS, type AsyncRecordedProcessObserver } from '../infra/node-process.js';
import type { MonotonicClock, MonotonicInstant } from '../infra/monotonic-clock.js';
import {
  ProcessContainmentError,
  createFailureDomainContainmentObservation,
  reapRecordedContainment,
  type ProcessContainmentEnvironment,
  type RecordedContainmentIdentity,
  type RecordedProcessIdentity,
} from '../infra/process-containment.js';
import {
  containmentExecutionDeadline,
  PROXY_ENFORCER_MAX_WAKE_LATENCY_MS,
  PROXY_TEARDOWN_RESERVE_MS,
  type EnforcerDeadlineStateMachine,
} from './orphan-deadline.js';
import {
  controlHolderAuthorizationIsCurrent,
  controlHolderIdentityIsCurrent,
  observeControlHolder,
  type ControlHolderAuthority,
  type ExplicitTeardownAuthorization,
  type HolderObservation,
  type ObservedHolderAbsenceAuthorization,
} from './holder-lifecycle.js';
import { providerProxyDisappearanceReceipt } from './protocol.js';

/** The subset of the deadline machine this loop drives. */
export type EnforcementDeadlineMachine<Scope extends symbol> = Pick<
  EnforcerDeadlineStateMachine<Scope>,
  'beginAdoptionWindow' | 'bounds' | 'latchTeardown' | 'markContainmentAbsent' | 'renewHolderCheck'
>;

/** How the enforcement loop schedules its own wakeups. Injected so the bound is testable. */
export interface EnforcementScheduler {
  schedule(callback: () => void, ms: number): { unref?: () => void };
  cancel(handle: { unref?: () => void }): void;
}

export type EnforcementOutcome =
  | Readonly<{ kind: 'containment-absent'; disappearanceReceipt: string }>
  | Readonly<{ kind: 'reap-failed'; reason: string }>
  | Readonly<{ kind: 'recorded-group-unattributable'; reason: string }>;

type SettledEnforcementOutcome = Extract<EnforcementOutcome, { kind: 'containment-absent' }>;
type HoldingEnforcementOutcome = Exclude<EnforcementOutcome, { kind: 'containment-absent' }>;

type PairingLossContainmentObservation = 'absent' | 'present' | 'unobservable';

/** A superseded capability remains in the return value so no consumer can mistake refusal for completion. */
export type EnforcementConsumptionDisposition<Authorization> =
  | Readonly<{ kind: 'settled'; outcome: SettledEnforcementOutcome }>
  | Readonly<{ kind: 'holding'; outcome: HoldingEnforcementOutcome }>
  | Readonly<{ kind: 'authorization-superseded'; authorization: Authorization }>;

/** A local signal can authorize a teardown attempt, but cannot turn unobservable containment into absence. */
export type LocalSignalTeardownDisposition =
  | Readonly<{ kind: 'settled'; outcome: SettledEnforcementOutcome }>
  | Readonly<{ kind: 'holding'; outcome: HoldingEnforcementOutcome }>;

/** How many distinct provider processes one containment may hold as teardown targets. */
export const MAX_PROXY_RECORDED_PROVIDER_ROOTS = 128;

export type EnforcementErrorCode = 'provider_root_cap_exceeded';

export class EnforcementError extends Error {
  readonly code: EnforcementErrorCode;

  constructor(code: EnforcementErrorCode, message: string) {
    super(message);
    this.name = 'EnforcementError';
    this.code = code;
    Object.setPrototypeOf(this, EnforcementError.prototype);
  }
}

declare const localSignalTeardownBrand: unique symbol;
/**
 * Constructible only inside a role's own OS-signal handler. It authorizes attempting teardown, never
 * inferring absence, and is not substitutable for absence or explicit teardown authority.
 */
export type LocalSignalTeardownAuthorization = Readonly<{ readonly [localSignalTeardownBrand]: true }>;

/**
 * Call only from the role's OS-signal handler; no remote peer may mint local signal authority.
 */
export function mintLocalSignalTeardownAuthorization(): LocalSignalTeardownAuthorization {
  return {} as LocalSignalTeardownAuthorization;
}

export type ArmedEnforcerOptions<Scope extends symbol> = Readonly<{
  clock: MonotonicClock<Scope>;
  deadlines: EnforcementDeadlineMachine<Scope>;
  containment: RecordedContainmentIdentity;
  containmentEnvironment: ProcessContainmentEnvironment<Scope>;
  scheduler: EnforcementScheduler;
  /** This module must never install a holder identity. */
  holderAuthority: ControlHolderAuthority;
  /** Holder observation must remain non-blocking and identity-bound. */
  observeHolder: AsyncRecordedProcessObserver;
  /** Pairing loss may authorize absence only when it proves no successor can remain in flight. */
  acceleratedCheckMayAuthorizeAbsence: boolean;
  /** Only a permanent pairing loss may enable the independent containment-absence observation. */
  pairingLossObserved?(): boolean;
  /** Any outcome without confirmed absence is non-terminal and may be reported again after a later probe. */
  onOutcome(outcome: EnforcementOutcome): void;
  /**
   * A wake later than the model's bound. Reported as the detected progress-premise failure it is — but it
   * is a diagnostic, not a terminal state: abandoning teardown here would leave the containment alive on
   * exactly the loaded host the guarantee is about.
   */
  onProgressViolation(observedWakeLatencyMs: number): void;
}>;

export interface ArmedEnforcer {
  /**
   * Records one provider root before it may execute. Recording is what makes the root reachable by
   * identity-directed signalling, so an unrecorded root is outside the containment claim by construction.
   * Roots are keyed by process identity: one shared app-server root serving many operations is one target,
   * which is what the reaper's own set-agreement check already assumes.
   */
  registerProviderRoot(root: RecordedProcessIdentity): void;
  /**
   * Whether recording `root` would hit the cap `registerProviderRoot` enforces, without recording anything.
   * A caller that stages the same root on a peer authority before recording it here needs to know it will
   * be accepted *before* committing to that round trip — finding out only afterward would leave the two
   * authorities disagreeing about what this containment holds.
   */
  wouldExceedProviderRootCap(root: RecordedProcessIdentity): boolean;
  recordedRoots(): readonly RecordedProcessIdentity[];
  reapAbsentHolder(
    authorization: ObservedHolderAbsenceAuthorization,
  ): Promise<EnforcementConsumptionDisposition<ObservedHolderAbsenceAuthorization>>;
  stopAndReap(
    authorization: ExplicitTeardownAuthorization,
  ): Promise<EnforcementConsumptionDisposition<ExplicitTeardownAuthorization>>;
  /** A local signal is irrevocable authority to attempt teardown, not to settle an unattributable result. */
  giveUp(authorization: LocalSignalTeardownAuthorization): Promise<LocalSignalTeardownDisposition>;
  /** Re-observation is authorized only while an unconfirmed teardown hold remains current. */
  retryUnattributable(): Promise<EnforcementOutcome> | null;
  /** Must be idempotent. */
  arm(): void;
  /** Disarming must not reap. */
  disarm(): void;
}

/** The only key under which a root can be signalled. */
function rootKey(root: RecordedProcessIdentity): string {
  return `${root.pid}@${root.incarnation}`;
}

type ArmedEnforcerState<Scope extends symbol> = {
  roots: Map<string, RecordedProcessIdentity>;
  handle: { unref?: () => void } | null;
  armedGeneration: symbol | null;
  teardownInFlight: Promise<EnforcementOutcome> | null;
  settledOutcome: SettledEnforcementOutcome | null;
  holdingUnconfirmed: boolean;
  holderProbe: { forCheckAt: MonotonicInstant<Scope>; promise: Promise<HolderObservation<Scope>> } | null;
  consuming: boolean;
};

function createEnforcementReap<Scope extends symbol>(
  options: ArmedEnforcerOptions<Scope>,
  state: ArmedEnforcerState<Scope>,
  orderedRecordedRoots: () => readonly RecordedProcessIdentity[],
) {
  const { clock, deadlines, containment, containmentEnvironment, onOutcome } = options;
  const leaf = createFailureDomainContainmentObservation(containmentEnvironment.failureDomain);
  const environment = { ...containmentEnvironment, failureDomain: leaf.failureDomain };
  const confirmedContainmentAbsentOutcome = (): Extract<EnforcementOutcome, { kind: 'containment-absent' }> => {
    return {
      kind: 'containment-absent',
      disappearanceReceipt: providerProxyDisappearanceReceipt(containment, orderedRecordedRoots()),
    };
  };

  const settle = (outcome: SettledEnforcementOutcome): EnforcementOutcome => {
    if (state.settledOutcome === null) {
      if (!leaf.permitsIndependentAbsenceDecision()) {
        const held = {
          kind: 'reap-failed',
          reason: 'Recorded leaf absence changed before enforcement settlement.',
        } as const;
        state.holdingUnconfirmed = true;
        state.teardownInFlight = null;
        onOutcome(held);
        return held;
      }
      deadlines.markContainmentAbsent();
      state.settledOutcome = outcome;
      onOutcome(outcome);
    }
    return state.settledOutcome;
  };

  const runTeardown = async (exitDeadline: MonotonicInstant<Scope>): Promise<EnforcementOutcome> => {
    // Latch before any awaited work so a concurrent path cannot observe an un-latched machine and act as if
    // the set were still adoptable.
    deadlines.latchTeardown();
    try {
      const outcome = await reapRecordedContainment(containment, orderedRecordedRoots(), exitDeadline, environment);
      if (outcome.kind === 'recorded-group-unattributable') {
        return {
          kind: 'recorded-group-unattributable',
          reason: 'The recorded leader identity is gone, but the surviving process group cannot be attributed.',
        };
      }
      if (outcome.kind === 'signal-authorization-refused') {
        return {
          kind: 'reap-failed',
          reason: 'Signal authorization could not be established for every recorded-containment target.',
        };
      }
      if (outcome.kind === 'identity-unobservable') {
        return {
          kind: 'reap-failed',
          reason: outcome.signalDelivered
            ? 'Process identity became unobservable after a recorded-containment signal was delivered.'
            : 'Process identity could not be observed before recorded-containment signal authorization.',
        };
      }
    } catch (error: unknown) {
      return { kind: 'reap-failed', reason: error instanceof Error ? error.message : 'reap failed' };
    }
    return leaf.permitsIndependentAbsenceDecision()
      ? confirmedContainmentAbsentOutcome()
      : { kind: 'reap-failed', reason: 'Recorded leaf absence changed after enforcement reaping.' };
  };

  /** Pairing loss authorizes observation only; this path must never deliver a process-control signal. */
  const probeContainmentAfterPairingLoss = async (): Promise<PairingLossContainmentObservation> => {
    const containmentPresent = new ProcessContainmentError(
      'process_containment_reap_failed',
      'The recorded containment is still present.',
    );
    try {
      const outcome = await reapRecordedContainment(
        containment,
        orderedRecordedRoots(),
        containmentExecutionDeadline(clock, clock.now()),
        {
          ...environment,
          assertSignalAuthorized: () => {
            throw containmentPresent;
          },
          process: {
            ...environment.process,
            kill: () => {
              throw containmentPresent;
            },
          },
        },
      );
      return outcome.kind === 'containment-absent' && leaf.permitsIndependentAbsenceDecision()
        ? 'absent'
        : 'unobservable';
    } catch (error: unknown) {
      return error === containmentPresent ? 'present' : 'unobservable';
    }
  };

  return { confirmedContainmentAbsentOutcome, settle, runTeardown, probeContainmentAfterPairingLoss };
}

function createEnforcementTeardown<Scope extends symbol>(
  options: ArmedEnforcerOptions<Scope>,
  state: ArmedEnforcerState<Scope>,
  runTeardown: (exitDeadline: MonotonicInstant<Scope>) => Promise<EnforcementOutcome>,
  settle: (outcome: SettledEnforcementOutcome) => EnforcementOutcome,
) {
  const { clock, scheduler, holderAuthority, onOutcome } = options;
  /** Concurrent teardown callers must join one reap; only confirmed absence may prevent a later reap. */
  const teardown = (exitDeadline: MonotonicInstant<Scope>): Promise<EnforcementOutcome> => {
    if (state.handle !== null) {
      scheduler.cancel(state.handle);
      state.handle = null;
    }
    if (state.settledOutcome !== null) return Promise.resolve(state.settledOutcome);
    if (state.teardownInFlight === null) {
      state.holdingUnconfirmed = false;
      state.teardownInFlight = runTeardown(exitDeadline).then((outcome) => {
        if (outcome.kind !== 'containment-absent') {
          state.holdingUnconfirmed = true;
          state.teardownInFlight = null;
          onOutcome(outcome);
          return outcome;
        }
        return settle(outcome);
      });
    }
    return state.teardownInFlight;
  };

  const consumeAbsence = async (
    authorization: ObservedHolderAbsenceAuthorization,
  ): Promise<EnforcementConsumptionDisposition<ObservedHolderAbsenceAuthorization>> => {
    if (!controlHolderAuthorizationIsCurrent(holderAuthority, authorization)) {
      return { kind: 'authorization-superseded', authorization };
    }
    const outcome = await teardown(containmentExecutionDeadline(clock, clock.now()));
    return outcome.kind === 'containment-absent' ? { kind: 'settled', outcome } : { kind: 'holding', outcome };
  };

  const consumeExplicit = async (
    authorization: ExplicitTeardownAuthorization,
  ): Promise<EnforcementConsumptionDisposition<ExplicitTeardownAuthorization>> => {
    if (!controlHolderAuthorizationIsCurrent(holderAuthority, authorization)) {
      return { kind: 'authorization-superseded', authorization };
    }
    const outcome = await teardown(containmentExecutionDeadline(clock, clock.now()));
    return outcome.kind === 'containment-absent' ? { kind: 'settled', outcome } : { kind: 'holding', outcome };
  };

  const consumeLocalSignal = async (
    _authorization: LocalSignalTeardownAuthorization,
  ): Promise<LocalSignalTeardownDisposition> => {
    // Local-signal teardown must receive a fresh full reserve from the signal instant.
    const outcome = await teardown(clock.shiftMilliseconds(clock.now(), PROXY_TEARDOWN_RESERVE_MS));
    return outcome.kind === 'containment-absent' ? { kind: 'settled', outcome } : { kind: 'holding', outcome };
  };

  return { teardown, consumeAbsence, consumeExplicit, consumeLocalSignal };
}

function createHolderObservationConsumer<Scope extends symbol>(
  options: ArmedEnforcerOptions<Scope>,
  state: ArmedEnforcerState<Scope>,
  consumeAbsence: (
    authorization: ObservedHolderAbsenceAuthorization,
  ) => Promise<EnforcementConsumptionDisposition<ObservedHolderAbsenceAuthorization>>,
  schedule: (generation: symbol) => void,
) {
  const { clock, deadlines, holderAuthority, acceleratedCheckMayAuthorizeAbsence } = options;
  const consumeHolderObservation = (
    generation: symbol,
    observation: HolderObservation<Scope>,
    checkedAt: MonotonicInstant<Scope>,
  ): void => {
    if (state.armedGeneration !== generation) return;
    state.consuming = false;
    const lateness = clock.millisecondsBetween(checkedAt, clock.now());
    if (lateness > PROXY_ENFORCER_MAX_WAKE_LATENCY_MS) {
      options.onProgressViolation(lateness);
    }
    if (state.teardownInFlight !== null || state.settledOutcome !== null) return;
    if (!controlHolderIdentityIsCurrent(holderAuthority, observation.subject)) {
      deadlines.renewHolderCheck(checkedAt);
      schedule(generation);
      return;
    }
    if (observation.disposition === 'absent') {
      if (
        deadlines.bounds().holderCheckAccelerated &&
        !(acceleratedCheckMayAuthorizeAbsence && options.pairingLossObserved?.() === true)
      ) {
        // Coordinator EOF alone must leave an in-flight successor its adoption window.
        deadlines.renewHolderCheck(checkedAt);
        schedule(generation);
        return;
      }
      void consumeAbsence(observation.authorization).then((disposition) => {
        if (state.armedGeneration !== generation) return;
        switch (disposition.kind) {
          case 'settled':
          case 'holding':
            return;
          case 'authorization-superseded':
            deadlines.renewHolderCheck(checkedAt);
            schedule(generation);
            return;
          default:
            return assertNever(disposition);
        }
      });
      return;
    }
    // Alive and unobservable observations must not authorize teardown; later evidence or explicit teardown
    // ends the hold.
    deadlines.renewHolderCheck(observation.disposition === 'alive' ? observation.observedAt : checkedAt);
    schedule(generation);
  };

  return consumeHolderObservation;
}

function createEnforcementScheduler<Scope extends symbol>(
  options: ArmedEnforcerOptions<Scope>,
  state: ArmedEnforcerState<Scope>,
  teardown: (exitDeadline: MonotonicInstant<Scope>) => Promise<EnforcementOutcome>,
  consumeAbsence: (
    authorization: ObservedHolderAbsenceAuthorization,
  ) => Promise<EnforcementConsumptionDisposition<ObservedHolderAbsenceAuthorization>>,
  probeContainmentAfterPairingLoss: () => Promise<PairingLossContainmentObservation>,
  settle: (outcome: SettledEnforcementOutcome) => EnforcementOutcome,
  confirmedContainmentAbsentOutcome: () => Extract<EnforcementOutcome, { kind: 'containment-absent' }>,
) {
  const { clock, deadlines, holderAuthority, observeHolder, scheduler } = options;
  const observationStartAt = (holderCheckAtInstant: MonotonicInstant<Scope>): MonotonicInstant<Scope> =>
    clock.shiftMilliseconds(
      holderCheckAtInstant,
      -(PROCESS_INCARNATION_PROBE_TIMEOUT_MS + PROXY_ENFORCER_MAX_WAKE_LATENCY_MS),
    );

  const consumeHolderObservation = createHolderObservationConsumer(options, state, consumeAbsence, (generation) =>
    schedule(generation),
  );

  const tick = (generation: symbol): void => {
    if (state.armedGeneration !== generation) return;
    state.handle = null;
    if (state.teardownInFlight !== null || state.settledOutcome !== null || state.consuming) return;

    if (holderAuthority.phase() === 'acquisition-provisional') {
      // Provisional acquisition must not derive teardown authority from an unpublished holder.
      const bounds = deadlines.bounds();
      const now = clock.now();
      if (clock.compare(now, bounds.adoptionDeadline) < 0) {
        schedule(generation);
        return;
      }
      const lateness = clock.millisecondsBetween(bounds.adoptionDeadline, now);
      if (lateness > PROXY_ENFORCER_MAX_WAKE_LATENCY_MS) {
        options.onProgressViolation(lateness);
      }
      void teardown(bounds.exitDeadline);
      return;
    }

    const bounds = deadlines.bounds();
    const holderCheckAtInstant = bounds.holderCheckAt;
    const now = clock.now();

    if (state.holderProbe !== null && clock.compare(state.holderProbe.forCheckAt, holderCheckAtInstant) !== 0) {
      // A probe for a superseded check must not authorize teardown.
      state.holderProbe = null;
    }

    if (state.holderProbe === null) {
      const startAt = observationStartAt(holderCheckAtInstant);
      if (clock.compare(now, startAt) < 0) {
        schedule(generation);
        return;
      }
      state.holderProbe = {
        forCheckAt: holderCheckAtInstant,
        promise: observeControlHolder(holderAuthority, observeHolder, clock),
      };
      schedule(generation);
      return;
    }

    if (clock.compare(now, holderCheckAtInstant) < 0) {
      // Probe results must not be consumed before the not-before gate.
      schedule(generation);
      return;
    }

    state.consuming = true;
    const probe = state.holderProbe;
    state.holderProbe = null;
    void probe.promise.then((observation) => {
      if (state.armedGeneration !== generation) return;
      if (options.pairingLossObserved?.() !== true) {
        consumeHolderObservation(generation, observation, holderCheckAtInstant);
        return;
      }
      void probeContainmentAfterPairingLoss().then((containmentObservation) => {
        if (state.armedGeneration !== generation) return;
        if (containmentObservation !== 'absent') {
          consumeHolderObservation(generation, observation, holderCheckAtInstant);
          return;
        }
        state.consuming = false;
        if (state.teardownInFlight !== null || state.settledOutcome !== null) return;
        deadlines.latchTeardown();
        void settle(confirmedContainmentAbsentOutcome());
      });
    });
  };

  const nextWakeTarget = (): MonotonicInstant<Scope> => {
    if (holderAuthority.phase() === 'acquisition-provisional') return deadlines.bounds().adoptionDeadline;
    const holderCheckAtInstant = deadlines.bounds().holderCheckAt;
    return state.holderProbe === null ? observationStartAt(holderCheckAtInstant) : holderCheckAtInstant;
  };

  const schedule = (generation: symbol): void => {
    if (
      state.armedGeneration !== generation ||
      state.handle !== null ||
      state.teardownInFlight !== null ||
      state.settledOutcome !== null
    ) {
      return;
    }
    const target = nextWakeTarget();
    const remaining = clock.millisecondsBetween(clock.now(), target);
    // Never sleep past the wake bound: a long remaining window still gets checked often enough that a
    // deadline moved earlier by control loss cannot be missed.
    const delay = Math.max(0, Math.min(remaining, PROXY_ENFORCER_MAX_WAKE_LATENCY_MS));
    state.handle = scheduler.schedule(() => tick(generation), delay);
    state.handle.unref?.();
  };

  return { schedule };
}

export function createArmedEnforcer<Scope extends symbol>(options: ArmedEnforcerOptions<Scope>): ArmedEnforcer {
  const { clock, scheduler } = options;
  const state: ArmedEnforcerState<Scope> = {
    roots: new Map(),
    handle: null,
    armedGeneration: null,
    teardownInFlight: null,
    settledOutcome: null,
    holdingUnconfirmed: false,
    holderProbe: null,
    consuming: false,
  };

  const orderedRecordedRoots = (): readonly RecordedProcessIdentity[] => [...state.roots.values()];
  const wouldExceedRootCap = (root: RecordedProcessIdentity): boolean =>
    !state.roots.has(rootKey(root)) && state.roots.size >= MAX_PROXY_RECORDED_PROVIDER_ROOTS;

  const { confirmedContainmentAbsentOutcome, settle, runTeardown, probeContainmentAfterPairingLoss } =
    createEnforcementReap(options, state, orderedRecordedRoots);

  const { teardown, consumeAbsence, consumeExplicit, consumeLocalSignal } = createEnforcementTeardown(
    options,
    state,
    runTeardown,
    settle,
  );

  const { schedule } = createEnforcementScheduler(
    options,
    state,
    teardown,
    consumeAbsence,
    probeContainmentAfterPairingLoss,
    settle,
    confirmedContainmentAbsentOutcome,
  );

  return {
    registerProviderRoot(root: RecordedProcessIdentity): void {
      const key = rootKey(root);
      // Nothing is ever removed: entries are indexed by the process that must die, so dropping one would
      // assert it is gone — and only teardown may conclude that.
      if (state.roots.has(key)) return;
      if (wouldExceedRootCap(root)) {
        throw new EnforcementError(
          'provider_root_cap_exceeded',
          `Recorded provider state.roots would exceed the ${MAX_PROXY_RECORDED_PROVIDER_ROOTS} cap.`,
        );
      }
      state.roots.set(key, root);
    },
    wouldExceedProviderRootCap: wouldExceedRootCap,
    recordedRoots(): readonly RecordedProcessIdentity[] {
      return orderedRecordedRoots();
    },
    reapAbsentHolder: consumeAbsence,
    stopAndReap: consumeExplicit,
    giveUp: consumeLocalSignal,
    retryUnattributable(): Promise<EnforcementOutcome> | null {
      if (!state.holdingUnconfirmed) return null;
      return teardown(containmentExecutionDeadline(clock, clock.now()));
    },
    arm(): void {
      if (state.armedGeneration !== null) return;
      const generation = Symbol('armed-enforcer-generation');
      state.armedGeneration = generation;
      options.deadlines.beginAdoptionWindow();
      schedule(generation);
    },
    disarm(): void {
      if (state.armedGeneration === null) return;
      state.armedGeneration = null;
      state.consuming = false;
      state.holderProbe = null;
      if (state.handle !== null) {
        scheduler.cancel(state.handle);
        state.handle = null;
      }
    },
  };
}
