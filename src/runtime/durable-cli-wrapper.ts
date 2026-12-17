import { z } from 'zod';
import { enterPayloadDomain, inheritedFailureDomainRoot } from '../infra/failure-domain.js';
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { observeProcessLiveness, probeProcessIncarnation } from '../infra/node-process.js';
import {
  bindCustodyProcessTicket,
  CUSTODY_PROCESS_TICKET_ENV,
  custodyProcessArgument,
  parseCustodyProcessTicket,
  recordCustodyPayloadEntry,
} from '../infra/custody-process-ticket.js';
import type { ChildProcessLike } from '../infra/port-types.js';
import {
  gracefulKill,
  type GracefulKillDisposition,
  type GracefulKillPendingDisposition,
} from '../infra/process-supervision.js';
import { providerHostObservationSchema } from '../infra/provider-host-observation.js';
import { createRealTimePort } from '../infra/time.js';
import { resolveProviderLaunch, windowsCommandName } from '../infra/windows-shell.js';
import { bindWindowsWrapperJob } from '../infra/windows-provider-job.js';

const GROUP_FINALIZER_MODE = '--finalize-group';
const PROVIDER_HOST_MODE = '--provider-host';
const WINDOWS_PROVIDER_HOST_MODE = '--windows-provider-host';
const WINDOWS_PAYLOAD_MODE = '--windows-payload';
const GROUP_OBSERVATION_INTERVAL_MS = 50;
const GROUP_OBSERVATION_TIMEOUT_MS = 1_000;
const GROUP_FINALIZER_RETRY_DELAYS_MS = [250, 500, 1_000] as const;
const RETAINED_GROUP_TERMINATION_INTERVAL_MS = 1_000;

const observedChildKills = new WeakMap<ChildProcessLike, GracefulKillPendingDisposition>();

function requestObservedChildKill(
  child: ChildProcessLike,
  time: ReturnType<typeof createRealTimePort>,
): GracefulKillDisposition {
  const current = observedChildKills.get(child);
  if (current !== undefined) return current;
  const disposition = gracefulKill(child, { time }, observeProcessLiveness);
  if ('settlement' in disposition) {
    observedChildKills.set(child, disposition);
    void disposition.settlement.then(() => {
      if (observedChildKills.get(child) === disposition) observedChildKills.delete(child);
    });
  }
  return disposition;
}

type LaunchPayload = Readonly<{
  version: 1;
  command: string;
  args: string[];
  cwd: string | null;
  prompt: string;
  startTime: string;
}>;

type PendingExit = Readonly<{
  code: number | null;
  signal: NodeJS.Signals | null;
  wrapperExitCode: number;
}>;

const runtimeStartPublicationSchema = z.object({
  kind: z.literal('runtime-start-published'),
  failureDomain: z.object({ root: z.string().min(1), path: z.string().min(1) }).nullable(),
});
type RuntimeStartPublicationDisposition =
  | Readonly<{ kind: 'published'; failureDomain: { root: string; path: string } | null }>
  | Readonly<{ kind: 'terminated' }>;

export type GroupMemberObservationSubject = Readonly<{
  kind: 'process';
  pid: number | null;
}>;

export type GroupMemberObservationOwnershipAcceptance = Readonly<{
  kind: 'accepted';
  successor: Readonly<{ owner: 'group-member-observation-retention'; acceptance: 'accepted' }>;
}>;

export type GroupMemberObservationTransferred = Readonly<{
  kind: 'transferred';
  subject: GroupMemberObservationSubject;
  successor: Readonly<{ owner: 'group-member-observation-retention'; acceptance: 'accepted' }>;
}>;

export type SettledGroupMemberObservationDisposition =
  | Readonly<{ kind: 'observed'; members: readonly number[] }>
  | Readonly<{
      kind: 'unobservable';
      observation: 'unobservable';
      exit: 'retry-group-observation';
    }>;

export type GroupMemberObservationHold =
  | Readonly<{
      kind: 'held-alive';
      subject: GroupMemberObservationSubject;
      observation: 'alive';
      settled: Promise<void>;
      exit: 'observer-settlement-or-accepted-handoff';
      handoff(): GroupMemberObservationTransferred;
      retry(): Promise<GroupMemberObservationDisposition>;
    }>
  | Readonly<{
      kind: 'held-unobservable';
      subject: GroupMemberObservationSubject;
      observation: 'unobservable';
      settled: Promise<void>;
      exit: 'observer-settlement-or-accepted-handoff';
      handoff(): GroupMemberObservationTransferred;
      retry(): Promise<GroupMemberObservationDisposition>;
    }>;

export type GroupMemberObservationDisposition =
  | SettledGroupMemberObservationDisposition
  | GroupMemberObservationTransferred
  | GroupMemberObservationHold;

type ObservedGroupMembers = Extract<GroupMemberObservationDisposition, { kind: 'observed' }>;

type ContainedGroupObservation =
  | Readonly<{ kind: 'absent'; evidence: ObservedGroupMembers }>
  | Readonly<{ kind: 'alive'; evidence: GroupMemberObservationDisposition }>
  | Readonly<{ kind: 'unobservable'; evidence: GroupMemberObservationDisposition }>;

type FinalizerState =
  | Readonly<{ kind: 'available'; failures: number }>
  | Readonly<{ kind: 'starting' }>
  | Readonly<{ kind: 'attempting'; process: ReturnType<typeof spawn> }>
  | Readonly<{ kind: 'retrying'; failures: number; timer: NodeJS.Timeout }>
  | Readonly<{ kind: 'accepted'; process: ReturnType<typeof spawn> }>;

type ActiveGroupSettlement = {
  kind: 'active';
  exit: PendingExit;
  observationInFlight: boolean;
  observationHold: Extract<GroupMemberObservationDisposition, { kind: 'held-alive' | 'held-unobservable' }> | null;
  poll: NodeJS.Timeout | null;
  finalizer: FinalizerState;
};

type GroupSettlementState = Readonly<{ kind: 'idle' }> | ActiveGroupSettlement | Readonly<{ kind: 'finished' }>;

type GroupSettlementTerminationDisposition =
  | Readonly<{ kind: 'not-started' }>
  | Readonly<{ kind: 'settling' }>
  | Readonly<{ kind: 'finished' }>;

type ContainedGroupSettlement = Readonly<{
  begin(exit: PendingExit): Promise<void>;
  requestTermination(): GroupSettlementTerminationDisposition;
}>;

const groupMemberObservationOwnershipBrand: unique symbol = Symbol('coral.group-member-observation-ownership');

export type GroupMemberObservationOwnership = Readonly<{
  accept(hold: GroupMemberObservationHold): GroupMemberObservationOwnershipAcceptance;
  owns(hold: GroupMemberObservationHold): boolean;
  [groupMemberObservationOwnershipBrand]: true;
}>;

/** A handoff succeeds only after this owner retains the exact unsettled observation. */
export function createGroupMemberObservationOwnership(): GroupMemberObservationOwnership {
  const held = new Set<GroupMemberObservationHold>();
  return {
    accept: (hold) => {
      held.add(hold);
      void hold.settled.then(() => held.delete(hold));
      if (!held.has(hold)) throw new Error('Group-member observation ownership handoff was not accepted.');
      return {
        kind: 'accepted',
        successor: { owner: 'group-member-observation-retention', acceptance: 'accepted' },
      };
    },
    owns: (hold) => held.has(hold),
    [groupMemberObservationOwnershipBrand]: true,
  };
}

function parseLaunchPayload(payloadPath: string): LaunchPayload {
  let raw: string;
  try {
    raw = readFileSync(payloadPath, 'utf8');
  } finally {
    unlinkSync(payloadPath);
  }
  const parsed = JSON.parse(raw) as Partial<LaunchPayload>;
  if (
    parsed.version !== 1 ||
    typeof parsed.command !== 'string' ||
    !Array.isArray(parsed.args) ||
    parsed.args.some((argument) => typeof argument !== 'string') ||
    (parsed.cwd !== null && typeof parsed.cwd !== 'string') ||
    typeof parsed.prompt !== 'string' ||
    typeof parsed.startTime !== 'string'
  ) {
    throw new Error('Durable wrapper launch payload is invalid.');
  }
  return parsed as LaunchPayload;
}

/** The observation cannot settle until its observer child closes or is observed absent. */
export function groupMembers(
  processGroupId: number,
  time: ReturnType<typeof createRealTimePort>,
  ownership: GroupMemberObservationOwnership,
): Promise<GroupMemberObservationDisposition> {
  return new Promise((resolve) => {
    const observed = spawn('ps', ['-axo', 'pid=,pgid='], { stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    let initialDispositionReturned = false;
    let settledDisposition: SettledGroupMemberObservationDisposition | null = null;
    let transferredDisposition: GroupMemberObservationTransferred | null = null;
    let resolveSettled: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
      observed.once('close', resolve);
    });
    const subject: GroupMemberObservationSubject = { kind: 'process', pid: observed.pid ?? null };
    const returnInitialDisposition = (disposition: GroupMemberObservationDisposition): void => {
      if (initialDispositionReturned) return;
      initialDispositionReturned = true;
      time.clearTimeout(timeout);
      resolve(disposition);
    };
    const settle = (disposition: SettledGroupMemberObservationDisposition): void => {
      if (settledDisposition !== null) return;
      settledDisposition = disposition;
      resolveSettled();
      returnInitialDisposition(disposition);
    };
    const retry = async (): Promise<GroupMemberObservationDisposition> => {
      if (transferredDisposition !== null) return transferredDisposition;
      if (settledDisposition !== null) return settledDisposition;
      const held = (observation: 'alive' | 'unobservable'): GroupMemberObservationHold => {
        if (observation === 'alive') {
          return {
            kind: 'held-alive',
            subject,
            observation,
            settled: settled,
            exit: 'observer-settlement-or-accepted-handoff',
            handoff() {
              const acceptance = ownership.accept(this);
              transferredDisposition = { kind: 'transferred', subject, successor: acceptance.successor };
              return transferredDisposition;
            },
            retry,
          };
        }
        return {
          kind: 'held-unobservable',
          subject,
          observation,
          settled: settled,
          exit: 'observer-settlement-or-accepted-handoff',
          handoff() {
            const acceptance = ownership.accept(this);
            transferredDisposition = { kind: 'transferred', subject, successor: acceptance.successor };
            return transferredDisposition;
          },
          retry,
        };
      };
      if (observed.pid === undefined) {
        return held('unobservable');
      }
      const termination = requestObservedChildKill(observed as unknown as ChildProcessLike, time);
      if (!('settlement' in termination)) return held('unobservable');
      void termination.settlement.then((outcome) => {
        if (outcome.kind === 'observed-absent' && settledDisposition === null) {
          settle({ kind: 'unobservable', observation: 'unobservable', exit: 'retry-group-observation' });
        }
      });
      try {
        const observation = observeProcessLiveness(observed.pid);
        if (observation === 'absent') {
          const disposition = {
            kind: 'unobservable',
            observation: 'unobservable',
            exit: 'retry-group-observation',
          } as const;
          settle(disposition);
          return disposition;
        }
        if (observation === 'alive') {
          return held(observation);
        }
      } catch {
        // Unknown cannot discharge the observer process obligation.
      }
      return held('unobservable');
    };
    const timeout = time.setTimeout(() => {
      void retry().then(returnInitialDisposition);
    }, GROUP_OBSERVATION_TIMEOUT_MS);
    observed.stdout?.setEncoding('utf8');
    observed.stdout?.on('data', (chunk: string | Buffer) => {
      if (output.length <= 1024 * 1024) output += chunk.toString();
    });
    observed.once('error', () => undefined);
    observed.once('close', (code) => {
      if (code !== 0 || output.length > 1024 * 1024) {
        settle({ kind: 'unobservable', observation: 'unobservable', exit: 'retry-group-observation' });
        return;
      }
      const members: number[] = [];
      for (const line of output.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
        if (match?.[1] === undefined || match[2] === undefined) continue;
        const pid = Number(match[1]);
        if (Number(match[2]) === processGroupId && pid !== observed.pid) members.push(pid);
      }
      settle({ kind: 'observed', members });
    });
  });
}

function writeControlExit(exit: PendingExit): void {
  const exitRecord = {
    exitCode: exit.code,
    signal: exit.signal,
    endTime: new Date().toISOString(),
  };
  process.stdout.write(JSON.stringify({ type: 'exit', exitRecord }) + '\n');
  process.exitCode = exit.wrapperExitCode;
}

function runGroupFinalizer(processGroupIdArgument: string | undefined, exitArgument: string | undefined): void {
  const processGroupId = Number(processGroupIdArgument);
  if (!Number.isSafeInteger(processGroupId) || processGroupId <= 0 || exitArgument === undefined) {
    throw new Error('Durable group finalizer requires a process group and exit record.');
  }
  const exit = JSON.parse(exitArgument) as PendingExit;
  const poll = setInterval(() => {
    if (observeProcessLiveness(-processGroupId) !== 'absent') return;
    clearInterval(poll);
    writeControlExit(exit);
  }, GROUP_OBSERVATION_INTERVAL_MS);
  process.on('message', (message: unknown) => {
    if (message !== 'cancel') return;
    clearInterval(poll);
    process.disconnect?.();
    process.exitCode = 0;
  });
  process.send?.('ready');
}

function waitForRuntimeStartPublication(terminationSignal: AbortSignal): Promise<RuntimeStartPublicationDisposition> {
  if (typeof process.send !== 'function') {
    return Promise.reject(new Error('Durable wrapper requires an IPC launch-publication gate.'));
  }
  if (terminationSignal.aborted) {
    process.disconnect();
    return Promise.resolve({ kind: 'terminated' });
  }
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      process.off('disconnect', onDisconnect);
      process.off('message', onMessage);
      terminationSignal.removeEventListener('abort', onTermination);
    };
    const onDisconnect = (): void => {
      cleanup();
      reject(new Error('Durable wrapper lost its coordinator before launch publication completed.'));
    };
    const onMessage = (message: unknown): void => {
      const parsed = runtimeStartPublicationSchema.safeParse(message);
      if (!parsed.success && message !== 'runtime-start-published') return;
      cleanup();
      resolve({ kind: 'published', failureDomain: parsed.success ? parsed.data.failureDomain : null });
    };
    const onTermination = (): void => {
      cleanup();
      process.disconnect();
      resolve({ kind: 'terminated' });
    };
    process.once('disconnect', onDisconnect);
    process.on('message', onMessage);
    terminationSignal.addEventListener('abort', onTermination, { once: true });
  });
}

function createContainedGroupSettlement(
  time: ReturnType<typeof createRealTimePort>,
  closeOutputFiles: () => void,
  terminationRequested: () => boolean,
): ContainedGroupSettlement {
  const ownership = createGroupMemberObservationOwnership();
  const closeListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const groupHandle: ChildProcessLike = {
    pid: process.pid,
    exitCode: null,
    signalCode: null,
    stdin: null,
    stdout: null,
    stderr: null,
    on(event, listener) {
      if (event === 'close')
        closeListeners.push(listener as (code: number | null, signal: NodeJS.Signals | null) => void);
      return this;
    },
    kill(signal) {
      if (signal === undefined) return false;
      process.kill(-process.pid, signal);
      return true;
    },
  };
  let state: GroupSettlementState = { kind: 'idle' };
  let retainedTermination: NodeJS.Timeout | null = null;

  const classifyObservation = (evidence: GroupMemberObservationDisposition): ContainedGroupObservation => {
    if (evidence.kind === 'observed') {
      return evidence.members.every((pid) => pid === process.pid)
        ? { kind: 'absent', evidence }
        : { kind: 'alive', evidence };
    }
    return evidence.kind === 'held-alive' ? { kind: 'alive', evidence } : { kind: 'unobservable', evidence };
  };

  const observeChildren = async (active: ActiveGroupSettlement): Promise<ContainedGroupObservation> => {
    const evidence =
      active.observationHold === null
        ? await groupMembers(process.pid, time, ownership)
        : await active.observationHold.retry();
    active.observationHold = evidence.kind === 'held-alive' || evidence.kind === 'held-unobservable' ? evidence : null;
    return classifyObservation(evidence);
  };

  function finish(absence: Extract<ContainedGroupObservation, { kind: 'absent' }>): void {
    if (state.kind !== 'active') return;
    if (absence.evidence.members.some((pid) => pid !== process.pid)) return;
    const completed = state;
    state = { kind: 'finished' };
    if (completed.poll !== null) clearInterval(completed.poll);
    if (completed.finalizer.kind === 'retrying') clearTimeout(completed.finalizer.timer);
    if (retainedTermination !== null) clearInterval(retainedTermination);
    for (const listener of closeListeners) listener(null, null);
    const finalizer =
      completed.finalizer.kind === 'attempting' || completed.finalizer.kind === 'accepted'
        ? completed.finalizer.process
        : null;
    if (finalizer?.connected) finalizer.send('cancel');
    closeOutputFiles();
    writeControlExit(completed.exit);
  }

  async function observe(): Promise<void> {
    if (state.kind !== 'active' || state.observationInFlight) return;
    const active = state;
    active.observationInFlight = true;
    try {
      const observation = await observeChildren(active);
      if (observation.kind === 'absent') finish(observation);
    } finally {
      if (state === active) active.observationInFlight = false;
    }
  }

  function retain(): void {
    if (state.kind !== 'active' || retainedTermination !== null) return;
    const active = state;
    retainedTermination = setInterval(() => {
      if (state !== active || active.finalizer.kind === 'accepted') return;
      try {
        groupHandle.kill('SIGTERM');
      } catch {
        // The absence poll must decide whether a rejected signal raced with group disappearance.
      }
      if (active.finalizer.kind === 'available') handoff();
    }, RETAINED_GROUP_TERMINATION_INTERVAL_MS);
    const termination = requestObservedChildKill(groupHandle, time);
    if ('settlement' in termination) {
      void termination.settlement.then((outcome) => {
        if (outcome.kind !== 'observed-absent' && state === active) handoff();
      });
    }
    handoff();
  }

  function scheduleHandoffRetry(failures: number, retained: boolean): void {
    if (state.kind !== 'active') return;
    const active = state;
    active.finalizer = { kind: 'available', failures };
    if (retained) return;
    const delay = GROUP_FINALIZER_RETRY_DELAYS_MS[failures - 1];
    if (delay === undefined) {
      retain();
      return;
    }
    const timer = setTimeout(() => {
      if (state !== active || active.finalizer.kind !== 'retrying' || active.finalizer.timer !== timer) return;
      active.finalizer = { kind: 'available', failures };
      handoff();
    }, delay);
    active.finalizer = { kind: 'retrying', failures, timer };
    timer.unref?.();
  }

  function handoff(): void {
    if (state.kind !== 'active') return;
    const active = state;
    if (active.finalizer.kind === 'retrying') {
      clearTimeout(active.finalizer.timer);
      active.finalizer = { kind: 'available', failures: active.finalizer.failures };
    }
    if (active.finalizer.kind !== 'available') return;
    const failures = active.finalizer.failures;
    const retained = retainedTermination !== null;
    active.finalizer = { kind: 'starting' };

    let finalizer: ReturnType<typeof spawn>;
    try {
      finalizer = spawn(
        process.execPath,
        [process.argv[1] ?? '', GROUP_FINALIZER_MODE, String(process.pid), JSON.stringify(active.exit)],
        { detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] },
      );
    } catch {
      scheduleHandoffRetry(failures + 1, retained);
      return;
    }
    active.finalizer = { kind: 'attempting', process: finalizer };

    const failAttempt = (): void => {
      if (state !== active || active.finalizer.kind !== 'attempting' || active.finalizer.process !== finalizer) {
        return;
      }
      scheduleHandoffRetry(failures + 1, retained);
    };

    finalizer.once('message', (message: unknown) => {
      if (
        message !== 'ready' ||
        state !== active ||
        active.finalizer.kind !== 'attempting' ||
        active.finalizer.process !== finalizer
      ) {
        return;
      }
      active.finalizer = { kind: 'accepted', process: finalizer };
      if (retainedTermination !== null) {
        clearInterval(retainedTermination);
        retainedTermination = null;
      }
      const termination = requestObservedChildKill(groupHandle, time);
      if ('settlement' in termination) {
        void termination.settlement.then((outcome) => {
          if (outcome.kind !== 'observed-absent' && state === active) retain();
        });
      } else {
        retain();
      }
    });
    finalizer.once('error', failAttempt);
    finalizer.once('exit', failAttempt);
    finalizer.once('close', failAttempt);
    finalizer.unref();
    finalizer.channel?.unref();
  }

  const begin = async (exit: PendingExit): Promise<void> => {
    if (state.kind !== 'idle') return;
    const active: ActiveGroupSettlement = {
      kind: 'active',
      exit,
      observationInFlight: false,
      observationHold: null,
      poll: null,
      finalizer: { kind: 'available', failures: 0 },
    };
    state = active;
    await observe();
    if (state !== active) return;
    if (terminationRequested()) handoff();
    active.poll = setInterval(() => {
      void observe();
    }, GROUP_OBSERVATION_INTERVAL_MS);
  };

  const requestTermination = (): GroupSettlementTerminationDisposition => {
    if (state.kind === 'idle') return { kind: 'not-started' };
    if (state.kind === 'finished') return { kind: 'finished' };
    handoff();
    return { kind: 'settling' };
  };

  return { begin, requestTermination };
}

function bindDurableWrapperCustodyTicket(): void {
  const custodyTicket = process.env[CUSTODY_PROCESS_TICKET_ENV];
  if (custodyTicket !== undefined) {
    const ticket = parseCustodyProcessTicket(custodyTicket);
    if (process.argv.at(-1) !== custodyProcessArgument(ticket.processToken)) {
      throw new Error('Durable wrapper process token does not match its ticket.');
    }
    const incarnation = probeProcessIncarnation(process.pid, process.platform);
    if (incarnation === null) throw new Error('Durable wrapper could not bind its custody incarnation.');
    bindCustodyProcessTicket(ticket, { pid: process.pid, incarnation }, Date.now());
    delete process.env[CUSTODY_PROCESS_TICKET_ENV];
  }
}

function closeDurableWrapperOutputFiles(stdoutFd: number, stderrFd: number): void {
  try {
    closeSync(stdoutFd);
  } catch {
    // Output-close failure must not prevent process-group settlement.
  }
  try {
    closeSync(stderrFd);
  } catch {
    // Output-close failure must not prevent process-group settlement.
  }
}

// Spawn an inert root first. A provider can fork or exit before a Windows
// incarnation probe completes, so it must never run until the root is bound.
function waitForWindowsPayload(): void {
  if (process.platform !== 'win32' || !process.connected) throw new Error('Missing Windows payload channel.');
  process.once('message', (message) => {
    const payload = z
      .object({
        command: z.string(),
        args: z.array(z.string()),
        cwd: z.string().nullable(),
        env: z.record(z.string(), z.string()),
        prompt: z.string(),
      })
      .parse(message);
    const child = spawn(payload.command, payload.args, {
      cwd: payload.cwd ?? undefined,
      env: payload.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    child.stdin.on('error', () => undefined);
    child.once('spawn', () => {
      process.send?.('started', () => {
        if (process.connected) process.disconnect();
      });
      child.stdin.end(payload.prompt);
    });
    child.once('error', (error) => {
      process.stderr.write(`${error.message}\n`);
      if (process.connected) process.disconnect();
      process.exitCode = 1;
    });
    child.once('exit', (code) => {
      process.exitCode = code ?? 1;
    });
  });
}

async function runWrapper(payloadPath: string | undefined): Promise<void> {
  if (payloadPath === undefined) throw new Error('Durable wrapper requires a launch payload path.');
  bindDurableWrapperCustodyTicket();
  const launch = parseLaunchPayload(payloadPath);
  const jobDir = dirname(payloadPath);
  const env = JSON.parse(readFileSync(join(jobDir, 'env.json'), 'utf8')) as NodeJS.ProcessEnv;
  const stdoutPath = join(jobDir, 'stdout');
  const stderrPath = join(jobDir, 'stderr');
  const stdoutFd = openSync(stdoutPath, 'w', 0o600);
  const stderrFd = openSync(stderrPath, 'w', 0o600);
  const time = createRealTimePort();

  let child: ReturnType<typeof spawn> | null = null;
  let terminationRequested = false;
  const publicationGateTermination = new AbortController();
  let terminationStarted = false;

  const closeOutputFiles = (): void => closeDurableWrapperOutputFiles(stdoutFd, stderrFd);

  const groupSettlement = createContainedGroupSettlement(time, closeOutputFiles, () => terminationRequested);

  const terminateChild = (): void => {
    terminationRequested = true;
    publicationGateTermination.abort();
    if (groupSettlement.requestTermination().kind !== 'not-started') return;
    if (child === null || terminationStarted) return;
    terminationStarted = true;
    const activeChild = child as unknown as ChildProcessLike;
    const termination = requestObservedChildKill(activeChild, time);
    const retryTermination = (): void => {
      if (child !== activeChild || groupSettlement.requestTermination().kind !== 'not-started') return;
      terminationStarted = false;
      const retry = time.setTimeout(terminateChild, RETAINED_GROUP_TERMINATION_INTERVAL_MS);
      retry.unref?.();
    };
    if ('settlement' in termination) {
      void termination.settlement.then((outcome) => {
        if (outcome.kind !== 'observed-absent') retryTermination();
      });
    } else {
      retryTermination();
    }
  };

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, terminateChild);
  }

  const publicationDisposition = await waitForRuntimeStartPublication(publicationGateTermination.signal);
  if (publicationDisposition.kind === 'terminated') {
    closeOutputFiles();
    return;
  }
  const placement = publicationDisposition.failureDomain;
  delete process.env.CORAL_FAILURE_DOMAIN;
  delete process.env.CORAL_FAILURE_DOMAIN_ROOT;
  if (placement !== null) process.env.CORAL_FAILURE_DOMAIN_ROOT = placement.root;
  const placementRoot = inheritedFailureDomainRoot();
  const entry = enterPayloadDomain(placementRoot, placement?.path ?? null);
  if (placement !== null && placementRoot.kind === 'placed' && entry.kind === 'entered') {
    try {
      process.send?.({ kind: 'durable-payload-entered' }, () => {
        if (process.connected) process.disconnect();
      });
    } catch {
      // Missing entry publication retains process-group evidence without denying payload availability.
      if (process.connected) process.disconnect();
    }
  } else if (process.connected) process.disconnect();
  delete process.env.CORAL_FAILURE_DOMAIN;
  delete process.env.CORAL_FAILURE_DOMAIN_ROOT;
  delete env.CORAL_FAILURE_DOMAIN;
  delete env.CORAL_FAILURE_DOMAIN_ROOT;
  const windowsLaunch =
    process.platform === 'win32'
      ? resolveProviderLaunch(windowsCommandName(launch.command), launch.args, env, statSync)
      : null;
  child = windowsLaunch
    ? spawn(process.execPath, [fileURLToPath(import.meta.url), WINDOWS_PAYLOAD_MODE], {
        // Keep provider environment (including NODE_OPTIONS) out of the unbound root.
        env: { SystemRoot: process.env.SystemRoot },
        stdio: ['ignore', stdoutFd, stderrFd, 'ipc'],
        windowsHide: true,
      })
    : spawn(launch.command, launch.args, {
        stdio: ['pipe', stdoutFd, stderrFd],
        cwd: launch.cwd ?? undefined,
        env,
      });
  const childPid = child.pid;
  if (childPid === undefined) {
    throw new Error('Durable wrapper could not obtain its child process handle.');
  }

  if (terminationRequested) terminateChild();

  const childIncarnation = probeProcessIncarnation(childPid, process.platform);
  const leaderIncarnation = probeProcessIncarnation(process.pid, process.platform);
  const runtimeRecord = {
    transport: 'durable-cli',
    pid: process.pid,
    stdoutPath,
    stderrPath,
    startTime: launch.startTime,
  };
  const childRoot =
    childIncarnation === null
      ? null
      : {
          pid: childPid,
          incarnation: childIncarnation,
        };
  const publishRuntime = (): void => {
    process.stdout.write(JSON.stringify({ type: 'runtime', runtimeRecord, leaderIncarnation, childRoot }) + '\n');
  };
  if (windowsLaunch) {
    const runner = child;
    try {
      if (!leaderIncarnation || !childRoot) throw new Error('Could not identify the Windows durable process tree.');
      const job = bindWindowsWrapperJob({ pid: process.pid, incarnation: leaderIncarnation }, childRoot);
      runner.once('message', (message) => {
        if (message === 'started') publishRuntime();
      });
      runner.once('close', (code, signal) => {
        const settle = (): void => {
          const observation = job.observe();
          if (observation.kind === 'absent') {
            closeOutputFiles();
            writeControlExit({ code, signal, wrapperExitCode: 0 });
            return;
          }
          if (observation.kind === 'populated') job.kill();
          setTimeout(settle, RETAINED_GROUP_TERMINATION_INTERVAL_MS);
        };
        settle();
      });
      runner.send({ ...windowsLaunch, cwd: launch.cwd, env, prompt: launch.prompt }, (error) => {
        if (error) runner.kill();
      });
    } catch (error) {
      runner.kill();
      closeOutputFiles();
      throw error;
    }
    return;
  }
  const childStdin = child.stdin;
  if (childStdin === null) throw new Error('Durable wrapper could not obtain child stdin.');
  let childCompletionSettled = false;
  const settleChildCompletion = (exit: PendingExit): void => {
    if (childCompletionSettled) return;
    childCompletionSettled = true;
    void groupSettlement.begin(exit);
  };
  child.once('close', (code, signal) => {
    settleChildCompletion({ code, signal, wrapperExitCode: 0 });
  });
  child.once('error', () => {
    settleChildCompletion({ code: null, signal: null, wrapperExitCode: 1 });
  });
  childStdin.on('error', () => undefined);
  publishRuntime();

  if (launch.prompt) childStdin.write(launch.prompt);
  childStdin.end();
}

const wrapperOnlyKeys = new Set([
  CUSTODY_PROCESS_TICKET_ENV,
  'CORAL_CUSTODY_EPOCH',
  'CORAL_CUSTODY_EPOCH_KEY',
  'CORAL_FAILURE_DOMAIN',
  'CORAL_FAILURE_DOMAIN_ROOT',
]);

function runProviderHost(command: string | undefined, args: string[], windowsLocal: boolean): void {
  const value = process.env[CUSTODY_PROCESS_TICKET_ENV];
  if (value === undefined) throw new Error('Provider host wrapper requires a custody ticket.');
  const ticket = parseCustodyProcessTicket(value);
  let retry: ReturnType<typeof setInterval> | null = null;
  const publishAbsent = (code: number): void => {
    if (retry !== null) clearInterval(retry);
    process.exitCode = code;
    if (process.connected)
      process.send?.(
        providerHostObservationSchema.parse({ kind: 'provider-host-absent', processToken: ticket.processToken }),
        () => {
          if (process.connected) process.disconnect();
        },
      );
  };
  const spawnProvider = (providerCommand: string, env: NodeJS.ProcessEnv = process.env): void => {
    let child: ReturnType<typeof spawn>;
    try {
      const launch = resolveProviderLaunch(providerCommand, args.slice(0, -1), env, statSync);
      child = spawn(launch.command, launch.args, {
        stdio: 'inherit',
        env,
        shell: false,
        windowsHide: true,
      });
    } catch (error: unknown) {
      publishAbsent(1);
      process.stderr.write(`${String(error)}\n`);
      return;
    }
    const time = createRealTimePort();
    const retainedChild = child as unknown as ChildProcessLike;
    const terminate = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      requestObservedChildKill(retainedChild, time);
      retry ??= setInterval(
        () => requestObservedChildKill(retainedChild, time),
        RETAINED_GROUP_TERMINATION_INTERVAL_MS,
      );
    };
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, terminate);
    process.once('disconnect', terminate);
    let childStarted = false;
    child.once('spawn', () => {
      childStarted = true;
      if (process.connected)
        process.send?.(
          providerHostObservationSchema.parse({
            kind: 'provider-host-started',
            processToken: ticket.processToken,
            pid: child.pid,
            incarnation: child.pid === undefined ? null : probeProcessIncarnation(child.pid, process.platform),
          }),
        );
    });
    child.on('error', () => {
      if (!childStarted) publishAbsent(1);
      else terminate();
    });
    child.once('exit', (code, signal) => publishAbsent(code ?? (signal === null ? 1 : 128)));
  };
  try {
    if (args.at(-1) !== custodyProcessArgument(ticket.processToken)) {
      throw new Error('Provider host wrapper process token does not match its ticket.');
    }
    if (command === undefined) throw new Error('Provider host wrapper requires a command.');
    const incarnation = probeProcessIncarnation(process.pid, process.platform);
    if (incarnation === null) throw new Error('Provider host wrapper could not bind its custody incarnation.');
    bindCustodyProcessTicket(ticket, { pid: process.pid, incarnation }, Date.now());
    delete process.env[CUSTODY_PROCESS_TICKET_ENV];
    delete process.env.CORAL_CUSTODY_EPOCH;
    delete process.env.CORAL_CUSTODY_EPOCH_KEY;
    const root = inheritedFailureDomainRoot();
    const leaf = process.env.CORAL_FAILURE_DOMAIN ?? null;
    const placement = enterPayloadDomain(root, leaf);
    delete process.env.CORAL_FAILURE_DOMAIN;
    delete process.env.CORAL_FAILURE_DOMAIN_ROOT;
    const payloadEntered = placement.kind === 'entered';
    if (windowsLocal) {
      if (process.platform !== 'win32') throw new Error('Windows provider host requires Windows.');
      const self = { pid: process.pid, incarnation };
      bindWindowsWrapperJob(self, self);
    }
    if (payloadEntered) {
      try {
        recordCustodyPayloadEntry(ticket, { pid: process.pid, incarnation });
      } catch {
        // Entry-proof publication failure must not prevent payload startup.
      }
    }
    if (payloadEntered || windowsLocal) {
      if (!process.connected || process.send === undefined)
        throw new Error('Provider host placement channel is unavailable.');
      if (windowsLocal) {
        process.once('message', (message) => {
          const launch = z
            .object({
              kind: z.literal('launch-windows-provider'),
              env: z.record(z.string(), z.string()).nullable(),
            })
            .safeParse(message);
          if (!launch.success || !process.connected) return publishAbsent(1);
          const env = launch.data.env ?? process.env;
          for (const key of Object.keys(env)) {
            if (wrapperOnlyKeys.has(key.toUpperCase())) delete env[key];
          }
          spawnProvider(command, env);
        });
      }
      process.send(
        providerHostObservationSchema.parse({ kind: 'provider-host-placed', processToken: ticket.processToken }),
        (error) => {
          if (error !== null || !process.connected) {
            publishAbsent(1);
            return;
          }
          if (!windowsLocal) spawnProvider(command);
        },
      );
    } else spawnProvider(command);
  } catch (error: unknown) {
    publishAbsent(1);
    process.stderr.write(`${String(error)}\n`);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [modeOrPayloadPath, processGroupIdArgument, exitArgument] = process.argv.slice(2);
  if (modeOrPayloadPath === GROUP_FINALIZER_MODE) {
    runGroupFinalizer(processGroupIdArgument, exitArgument);
  } else if (modeOrPayloadPath === WINDOWS_PAYLOAD_MODE) {
    waitForWindowsPayload();
  } else if (modeOrPayloadPath === PROVIDER_HOST_MODE || modeOrPayloadPath === WINDOWS_PROVIDER_HOST_MODE) {
    runProviderHost(processGroupIdArgument, process.argv.slice(4), modeOrPayloadPath === WINDOWS_PROVIDER_HOST_MODE);
  } else {
    void runWrapper(modeOrPayloadPath);
  }
}
