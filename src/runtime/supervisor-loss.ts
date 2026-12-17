import { withCoordinatorLog, type CoordinatorLogPorts } from '../infra/coordinator-log.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { closeHandle } from '../infra/ipc-handle.js';
import type { StrictBundleManifest } from '../infra/bundle-manifest.js';
import { readDiscoveryRecordDisposition } from '../infra/backend-discovery.js';
import { listLaunchSubjects, observeLaunchSubject } from '../infra/launch-admission-record.js';
import { currentLaunchStatus, receiveLaunchStatus, updateLaunchStatus } from '../infra/launch-status.js';
import { readUpgradeIntent } from '../infra/upgrade-intent.js';
import { probeProcessIncarnation, type ProcessIncarnation } from '../infra/node-process.js';
import { SENTINEL_TIMING } from '../infra/sentinel-timing.js';
import { attemptExclusiveFileLockSync } from '../infra/fs-lock.js';
import { supervisorLockPath } from '../infra/path/index.js';
import { validatedRunningBuildRoot } from '../infra/installed-build-root.js';
import { createRealRuntime } from './real.js';
import { hasPendingSupervisorLaunch, installReplacementSupervisorChannel } from './succession-attempt.js';

const RETRY_MS = 1_000;
const ACCEPTANCE_DEADLINE_MS = 10_000;

type ReplacementSupervisorControl = {
  pluginRoot: string;
  runDir: string;
  manifest: StrictBundleManifest;
  onError: (error: Error) => void;
  onAccepted: (pluginRoot: string) => Promise<void>;
  env: NodeJS.ProcessEnv;
  failing: boolean;
  logPorts: CoordinatorLogPorts;
};

type ReplacementSupervisorAttempt = {
  control: ReplacementSupervisorControl;
  root: string;
  sourceIncarnation: ProcessIncarnation;
  challenge: string;
  supervisor: ChildProcess;
  settled: boolean;
  accepted: boolean;
  bridge: 'waiting' | 'succession' | 'inherited';
  repairStarted: boolean;
  lastAnswer: number;
  lastWake: number;
  sequence: number;
  outstanding: number | null;
  launchedIncarnation: ProcessIncarnation | null;
  holdId: string;
  holdObservation: string | null;
  nextHoldProbeAt: number;
  disconnectRequested: boolean;
  retirementAt: number | null;
  termDeliveredAt: number | null;
  killSent: boolean;
  retirementPoll: ReturnType<typeof setInterval>;
  deadline: ReturnType<typeof setTimeout>;
};

function retryReplacementSupervisor(control: ReplacementSupervisorControl, error: Error): void {
  if (!control.failing) control.onError(error);
  control.failing = true;
  setTimeout(() => {
    sourceIdentityHold(control, probeProcessIncarnation(process.pid) === null);
    const path = supervisorLockPath(control.runDir);
    if (existsSync(path)) {
      const lock = attemptExclusiveFileLockSync(path);
      if (lock.kind === 'contended' || lock.kind === 'unobservable') {
        updateLaunchStatus(control.runDir, (status) => ({
          ...status,
          lockHold: {
            path,
            disposition: 'supervisor-lock-unobservable',
            observation: lock.kind === 'contended' ? 'contended' : String(lock.cause),
          },
        }));
        retryReplacementSupervisor(control, error);
        return;
      }
      if (lock.kind === 'acquired') lock.lease();
    }
    const hold = currentLaunchStatus(control.runDir)?.lockHold;
    if (hold?.path === path && hold.disposition === 'supervisor-lock-unobservable')
      updateLaunchStatus(control.runDir, (status) => ({ ...status, lockHold: undefined }));
    launchReplacementSupervisor(control);
  }, RETRY_MS);
}

function sourceIdentityHold(control: ReplacementSupervisorControl, held: boolean): void {
  const path = join(control.runDir, 'coordinator.json');
  if (!held && !currentLaunchStatus(control.runDir)?.admissionHolds?.some((hold) => hold.path === path)) return;
  updateLaunchStatus(control.runDir, (status) => ({
    ...status,
    admissionHolds: [
      ...(status.admissionHolds ?? []).filter((hold) => hold.path !== path),
      ...(held ? [{ path, disposition: 'unknown' as const }] : []),
    ],
  }));
}

function repairReplacementSupervisor(attempt: ReplacementSupervisorAttempt): void {
  const { control, root } = attempt;
  if (attempt.settled) return;
  if (attempt.retirementAt !== null) {
    attempt.repairStarted = false;
    return;
  }
  const retry = (): void => {
    setTimeout(() => {
      if (attempt.settled) return;
      if (attempt.retirementAt !== null) {
        attempt.repairStarted = false;
        return;
      }
      const observed = readUpgradeIntent(control.runDir);
      const completed =
        observed.kind === 'readable' &&
        observed.intent.disposition === 'completed' &&
        observed.intent.incumbent.pid === process.pid &&
        observed.intent.incumbent.incarnation === attempt.sourceIncarnation;
      const source = probeProcessIncarnation(process.pid);
      const discovery = servingSourceDisposition(control, attempt.sourceIncarnation);
      const unknown = source === null || discovery === 'unknown';
      const settled =
        completed || (source !== null && source !== attempt.sourceIncarnation) || discovery === 'superseded';
      sourceIdentityHold(control, unknown && !settled);
      if (settled) return;
      if (source === null) retry();
      else repairReplacementSupervisor(attempt);
    }, RETRY_MS);
  };
  void control
    .onAccepted(root)
    .then(retry)
    .catch((error: unknown) => {
      control.onError(error instanceof Error ? error : new Error(String(error)));
      retry();
    });
}

function finishReplacementAttempt(attempt: ReplacementSupervisorAttempt, error: Error | null): void {
  if (attempt.settled) return;
  attempt.settled = true;
  sourceIdentityHold(attempt.control, false);
  clearInterval(attempt.retirementPoll);
  clearTimeout(attempt.deadline);
  attempt.supervisor.unref();
  if (error !== null) retryReplacementSupervisor(attempt.control, error);
}

function replacementHold(
  attempt: ReplacementSupervisorAttempt,
  held: boolean,
  observed?: ProcessIncarnation | null,
): void {
  const pid = attempt.supervisor.pid;
  const incarnation = attempt.launchedIncarnation ?? 'unavailable';
  if (pid === undefined) return;
  const launchId = attempt.holdId;
  try {
    const observation = held ? ((observed === undefined ? probeProcessIncarnation(pid) : observed) ?? 'unknown') : null;
    if (attempt.holdObservation === observation) return;
    updateLaunchStatus(attempt.control.runDir, (status) => ({
      ...status,
      signalHolds:
        observation !== null
          ? [
              ...status.signalHolds.filter((entry) => entry.launchId !== launchId),
              { launchId, pid, incarnation, observation },
            ]
          : status.signalHolds.filter((entry) => entry.launchId !== launchId),
    }));
    attempt.holdObservation = observation;
  } catch (error: unknown) {
    attempt.control.onError(new Error(`Replacement supervisor signal status could not be written: ${String(error)}`));
  }
}

function soleInheritedLaunch(attempt: ReplacementSupervisorAttempt): boolean {
  const { control, supervisor, sourceIncarnation } = attempt;
  if (attempt.bridge !== 'inherited' || hasPendingSupervisorLaunch(supervisor)) return false;
  try {
    const intent = readUpgradeIntent(control.runDir);
    if (
      intent.kind !== 'absent' &&
      (intent.kind !== 'readable' ||
        (intent.intent.disposition !== 'closed' && intent.intent.disposition !== 'completed'))
    )
      return false;
    if (servingSourceDisposition(control, sourceIncarnation) !== 'matching') return false;
    let found = false;
    for (const subject of listLaunchSubjects(control.runDir)) {
      const disposition = observeLaunchSubject(subject);
      if (disposition === 'absent') continue;
      const { admission } = subject;
      if (
        found ||
        disposition !== 'occupied' ||
        !subject.acquisitionComplete ||
        !admission ||
        admission.launchId !== process.env.CORAL_LAUNCH_ID ||
        admission.child.pid !== process.pid ||
        admission.child.incarnation !== sourceIncarnation ||
        admission.build.buildSetId !== control.manifest.buildSetId
      )
        return false;
      found = true;
    }
    return found;
  } catch {
    return false;
  }
}

function retireSilentWindowsSupervisor(attempt: ReplacementSupervisorAttempt): void {
  const { supervisor } = attempt;
  try {
    if (!attempt.disconnectRequested) {
      // Stop new launch requests and give the supervisor a full grace period
      // to relinquish its own lock. An unsolicited disconnect grants no kill authority.
      if (supervisor.connected) {
        supervisor.disconnect();
        attempt.disconnectRequested = true;
      }
    } else if (!supervisor.connected) {
      // Use only the original child handle. The exit handler owns re-election.
      attempt.killSent = supervisor.kill('SIGKILL');
    }
  } catch {
    // Retain the hold until exit or until a later attempt succeeds.
  }
}

function challengeReplacement(attempt: ReplacementSupervisorAttempt): void {
  attempt.outstanding = ++attempt.sequence;
  attempt.supervisor.send(
    { kind: 'coral-recovery-challenge', challenge: attempt.challenge, id: attempt.outstanding },
    () => undefined,
  );
}

function pollReplacementRetirement(attempt: ReplacementSupervisorAttempt): void {
  const { supervisor } = attempt;
  if (attempt.settled || supervisor.pid === undefined || attempt.killSent) return;
  if (supervisor.exitCode !== null || supervisor.signalCode !== null) return;
  const now = performance.now();
  const gap = now - attempt.lastWake;
  attempt.lastWake = now;
  if (attempt.accepted && gap > SENTINEL_TIMING.schedulingGapMs) {
    attempt.lastAnswer = now;
    attempt.outstanding = null;
    if (process.platform === 'win32' && attempt.retirementAt !== null) {
      if (attempt.disconnectRequested) attempt.nextHoldProbeAt = now + SENTINEL_TIMING.graceMs;
      else {
        attempt.retirementAt = null;
        attempt.nextHoldProbeAt = 0;
      }
    }
  }
  if (attempt.accepted && attempt.retirementAt === null) {
    if (now - attempt.lastAnswer >= SENTINEL_TIMING.lapseMs) attempt.retirementAt = now;
    else if (supervisor.connected && attempt.outstanding === null) challengeReplacement(attempt);
  }
  if (attempt.retirementAt === null) return;
  // An accepted non-Linux supervisor cannot be signalled by PID. Avoid a
  // synchronous identity probe and an identical status write on every tick.
  if (attempt.accepted && process.platform !== 'linux') {
    if (now < attempt.nextHoldProbeAt) return;
    const observed = probeProcessIncarnation(supervisor.pid);
    // A final challenge gets a full grace period before disconnect. Repeat
    // all custody checks after a second grace period before forced exit.
    if (
      process.platform === 'win32' &&
      attempt.nextHoldProbeAt !== 0 &&
      (attempt.disconnectRequested || supervisor.connected) &&
      observed !== null &&
      observed === attempt.launchedIncarnation &&
      soleInheritedLaunch(attempt)
    ) {
      retireSilentWindowsSupervisor(attempt);
    }
    if (supervisor.connected && !attempt.disconnectRequested) challengeReplacement(attempt);
    if (attempt.retirementAt === null) return;
    attempt.nextHoldProbeAt = performance.now() + SENTINEL_TIMING.graceMs;
    replacementHold(attempt, true, observed);
    return;
  }
  const observed = probeProcessIncarnation(supervisor.pid);
  if (observed === null || attempt.launchedIncarnation === null || observed !== attempt.launchedIncarnation) {
    replacementHold(attempt, true, observed);
    return;
  }
  const killDue = attempt.termDeliveredAt !== null && now - attempt.termDeliveredAt >= SENTINEL_TIMING.graceMs;
  if (!killDue && attempt.termDeliveredAt !== null) return;
  let sent = false;
  if (killDue) {
    try {
      sent = supervisor.kill('SIGKILL');
    } catch {
      // A failed signal must not be recorded as delivered.
    }
    attempt.killSent = sent;
  } else {
    try {
      sent = supervisor.kill('SIGTERM');
    } catch {
      // A failed signal must not be recorded as delivered.
    }
    if (sent) attempt.termDeliveredAt = now;
  }
  replacementHold(attempt, !sent, observed);
}

function receiveReplacementMessage(attempt: ReplacementSupervisorAttempt, message: unknown): void {
  if (
    typeof message === 'object' &&
    message !== null &&
    (attempt.accepted || ('challenge' in message && message.challenge === attempt.challenge)) &&
    'kind' in message &&
    message.kind === 'coral-launch-status' &&
    'status' in message
  ) {
    receiveLaunchStatus(attempt.control.runDir, message.status);
    return;
  }
  if (
    typeof message !== 'object' ||
    message === null ||
    !('kind' in message) ||
    !('challenge' in message) ||
    message.challenge !== attempt.challenge
  )
    return;
  if (message.kind === 'coral-recovery-ready') {
    installReplacementSupervisorChannel(attempt.supervisor);
    attempt.supervisor.send({ kind: 'coral-recovery-offer', challenge: attempt.challenge });
  } else if (
    message.kind === 'coral-recovery-answer' &&
    attempt.accepted &&
    !attempt.disconnectRequested &&
    attempt.termDeliveredAt === null &&
    !attempt.killSent &&
    'id' in message &&
    message.id === attempt.outstanding &&
    attempt.outstanding !== null
  ) {
    attempt.lastAnswer = performance.now();
    attempt.outstanding = null;
    attempt.retirementAt = null;
    attempt.nextHoldProbeAt = 0;
    replacementHold(attempt, false);
    if ('normalized' in message && message.normalized === true) finishReplacementAttempt(attempt, null);
  } else if (
    message.kind === 'coral-recovery-owned' &&
    !attempt.accepted &&
    !attempt.settled &&
    attempt.termDeliveredAt === null &&
    !attempt.killSent
  ) {
    attempt.accepted = true;
    attempt.launchedIncarnation ??=
      attempt.supervisor.pid === undefined ? null : probeProcessIncarnation(attempt.supervisor.pid);
    attempt.lastAnswer = performance.now();
    attempt.lastWake = attempt.lastAnswer;
    attempt.retirementAt = null;
    clearTimeout(attempt.deadline);
    replacementHold(attempt, false);
    attempt.supervisor.unref();
  } else if (message.kind === 'coral-repair-bridge-ready') {
    if (attempt.bridge !== 'waiting' || attempt.settled) return;
    attempt.bridge = 'succession';
    // Only the accepted, challenged replacement can adopt this live launch.
    // Keep both the recovery heartbeat and repair bridge active. A same-build
    // succession would otherwise try to send a Windows pipe as a TCP handle.
    if (process.platform === 'win32' && attempt.accepted && 'inherited' in message) {
      const inherited = message.inherited;
      if (
        typeof inherited === 'object' &&
        inherited !== null &&
        'launchId' in inherited &&
        typeof inherited.launchId === 'string' &&
        inherited.launchId === process.env.CORAL_LAUNCH_ID &&
        'buildSetId' in inherited &&
        inherited.buildSetId === attempt.control.manifest.buildSetId &&
        'pid' in inherited &&
        inherited.pid === process.pid &&
        'incarnation' in inherited &&
        inherited.incarnation === attempt.sourceIncarnation &&
        servingSourceDisposition(attempt.control, attempt.sourceIncarnation) === 'matching'
      ) {
        attempt.bridge = 'inherited';
      }
    }
  }
  if (attempt.accepted && attempt.bridge === 'succession' && !attempt.repairStarted && !attempt.settled) {
    attempt.repairStarted = true;
    repairReplacementSupervisor(attempt);
  }
}

function servingSourceDisposition(
  control: ReplacementSupervisorControl,
  sourceIncarnation: ProcessIncarnation,
): 'matching' | 'superseded' | 'unknown' {
  try {
    const runtime = createRealRuntime(control.manifest.flavor, { baseDir: join(control.runDir, '..', '..') });
    const observed = readDiscoveryRecordDisposition(runtime);
    if (observed.kind !== 'record') return 'unknown';
    if (observed.record.incarnation === undefined) return 'unknown';
    if (observed.record.pid !== process.pid) return 'superseded';
    return observed.record.incarnation === sourceIncarnation ? 'matching' : 'superseded';
  } catch {
    return 'unknown';
  }
}

function launchReplacementSupervisor(control: ReplacementSupervisorControl): void {
  const sourceIncarnation = probeProcessIncarnation(process.pid);
  if (sourceIncarnation === null) {
    sourceIdentityHold(control, true);
    retryReplacementSupervisor(control, new Error('Coordinator process incarnation is unavailable'));
    return;
  }
  sourceIdentityHold(control, false);
  const root = validatedRunningBuildRoot(control.pluginRoot, control.manifest);
  if (root === null || !existsSync(join(root, 'bridge', 'coral-sentinel.cjs'))) {
    updateLaunchStatus(control.runDir, (status) => ({
      ...status,
      hold: {
        kind: 'no-eligible-build',
        controller: control.manifest.buildSetId,
        observation: 'supervisor-executable-unavailable',
        retry: 'eligible-build-appears',
      },
    }));
    retryReplacementSupervisor(control, new Error('No validated supervisor executable for the running build'));
    return;
  }
  const hold = currentLaunchStatus(control.runDir)?.hold;
  if (
    hold?.kind === 'no-eligible-build' &&
    hold.controller === control.manifest.buildSetId &&
    hold.observation === 'supervisor-executable-unavailable'
  )
    updateLaunchStatus(control.runDir, (status) => ({ ...status, hold: undefined }));
  const challenge = randomUUID();
  const supervisor = withCoordinatorLog(
    control.runDir,
    (stderr) =>
      spawn(process.execPath, [join(root, 'bridge', 'coral-sentinel.cjs'), join(root, 'bridge', 'coral-backend.cjs')], {
        cwd: control.runDir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'ignore', stderr, 'ipc'],
        env: {
          ...control.env,
          CORAL_RECOVERY_SOURCE_PID: String(process.pid),
          CORAL_RECOVERY_SOURCE_INCARNATION: sourceIncarnation,
          CORAL_RECOVERY_CHALLENGE: challenge,
        },
      }),
    control.logPorts,
  );
  const launchedIncarnation = supervisor.pid === undefined ? null : probeProcessIncarnation(supervisor.pid);
  const attempt: ReplacementSupervisorAttempt = {
    control,
    root,
    sourceIncarnation,
    challenge,
    supervisor,
    settled: false,
    accepted: false,
    bridge: 'waiting',
    repairStarted: false,
    lastAnswer: performance.now(),
    lastWake: performance.now(),
    sequence: 0,
    outstanding: null,
    launchedIncarnation,
    holdId: `replacement:${supervisor.pid ?? 'unavailable'}:${launchedIncarnation ?? challenge}`,
    holdObservation: null,
    nextHoldProbeAt: 0,
    disconnectRequested: false,
    retirementAt: null,
    termDeliveredAt: null,
    killSent: false,
    retirementPoll: null as unknown as ReturnType<typeof setInterval>,
    deadline: null as unknown as ReturnType<typeof setTimeout>,
  };
  attempt.retirementPoll = setInterval(() => pollReplacementRetirement(attempt), SENTINEL_TIMING.challengeMs);
  attempt.retirementPoll.unref();
  attempt.deadline = setTimeout(() => {
    attempt.retirementAt = performance.now();
  }, ACCEPTANCE_DEADLINE_MS);
  attempt.deadline.unref();
  supervisor.once('spawn', () => {
    attempt.launchedIncarnation ??= supervisor.pid === undefined ? null : probeProcessIncarnation(supervisor.pid);
  });
  supervisor.once('error', (error) => {
    if (supervisor.pid === undefined) finishReplacementAttempt(attempt, error);
    else {
      control.onError(error);
      replacementHold(attempt, true);
    }
  });
  supervisor.on('message', (message: unknown, handle: unknown) => {
    if (
      typeof message === 'object' &&
      message !== null &&
      'kind' in message &&
      (String(message.kind).startsWith('coral-recovery-') ||
        message.kind === 'coral-repair-bridge-ready' ||
        message.kind === 'coral-launch-status')
    )
      closeHandle(handle);
    receiveReplacementMessage(attempt, message);
  });
  supervisor.once('exit', (code, signal) => {
    replacementHold(attempt, false);
    // An inherited Windows launch stays under observation after acceptance.
    // Settlement and acceptance are separate events.
    const phase = attempt.accepted ? 'after' : 'before';
    const error = new Error(`Replacement supervisor exited ${phase} accepting ownership (${code ?? signal})`);
    if (!attempt.settled) finishReplacementAttempt(attempt, error);
    else if (servingSourceDisposition(control, sourceIncarnation) !== 'superseded')
      retryReplacementSupervisor(control, error);
  });
}

/** Acceptance cannot end monitoring before custody-preserving normalization. */
export function startReplacementSupervisor(
  pluginRoot: string,
  runDir: string,
  manifest: StrictBundleManifest,
  onError: (error: Error) => void,
  onAccepted: (pluginRoot: string) => Promise<void>,
  logPorts: CoordinatorLogPorts,
): void {
  const env: NodeJS.ProcessEnv = { ...process.env, CORAL_SENTINEL_RUN_DIR: runDir };
  delete env.CORAL_LAUNCH_ADMISSION;
  delete env.CORAL_LAUNCH_ID;
  delete env.CORAL_LAUNCH_PURPOSE;
  delete env.CORAL_SENTINEL_ID;
  delete env.CORAL_STARTUP_ATTEMPT_ID;
  delete env.CORAL_SUCCESSION_ATTEMPT_ID;
  launchReplacementSupervisor({ pluginRoot, runDir, manifest, onError, onAccepted, env, failing: false, logPorts });
}

export async function resumeLegacyUpgradeObservation(
  runDir: string,
  installedRoot: string,
  manifest: StrictBundleManifest | null,
  budgetMs: number,
): Promise<void> {
  const deadline = performance.now() + budgetMs;
  const observed = readUpgradeIntent(runDir);
  if (
    observed.kind !== 'readable' ||
    observed.intent.legacyRetirement !== true ||
    observed.intent.disposition === 'closed' ||
    observed.intent.disposition === 'completed'
  )
    return;
  const report = (observation: string | null): void => {
    try {
      updateLaunchStatus(runDir, (status) => ({
        ...status,
        hold:
          observation === null
            ? status.hold?.kind === 'observation-unavailable'
              ? undefined
              : status.hold
            : {
                kind: 'observation-unavailable',
                requestId: observed.intent.requestId,
                observation,
                retry: 'next-trigger',
              },
      }));
    } catch (error: unknown) {
      process.stderr.write(`Legacy upgrade observation status is unavailable: ${String(error)}\n`);
    }
  };
  try {
    const path = supervisorLockPath(runDir);
    if (existsSync(path)) {
      const lock = attemptExclusiveFileLockSync(path);
      if (lock.kind === 'contended') return;
      if (lock.kind === 'acquired') lock.lease();
    }
    const root =
      (manifest === null ? null : validatedRunningBuildRoot(installedRoot, manifest)) ??
      validatedRunningBuildRoot(observed.intent.target.pluginRootLabel, observed.intent.target.build);
    if (root === null) return report('no-validated-observer-build');
    if (performance.now() >= deadline) return report('acknowledgement-budget-exhausted');
    const bundleDir = join(root, 'bridge');
    const challenge = randomUUID();
    const child = withCoordinatorLog(runDir, (stderr) =>
      spawn(process.execPath, [join(bundleDir, 'coral-sentinel.cjs'), join(bundleDir, 'coral-backend.cjs')], {
        cwd: runDir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'ignore', stderr, 'ipc'],
        env: { ...process.env, CORAL_SENTINEL_RUN_DIR: runDir, CORAL_OBSERVATION_CHALLENGE: challenge },
      }),
    );
    try {
      const failure = await new Promise<string | null>((resolve) => {
        const finish = (reason: string | null): void => {
          clearTimeout(timeout);
          child.off('exit', exited);
          child.off('disconnect', disconnected);
          child.off('message', acknowledged);
          resolve(reason);
        };
        const exited = (): void => finish('observer-exited-before-acknowledgement');
        const disconnected = (): void => finish('observer-disconnected-before-acknowledgement');
        const acknowledged = (message: unknown, handle: unknown): void => {
          closeHandle(handle);
          if (
            typeof message === 'object' &&
            message !== null &&
            'kind' in message &&
            message.kind === 'coral-observation-owned' &&
            'challenge' in message &&
            message.challenge === challenge
          )
            finish(null);
        };
        const timeout = setTimeout(
          () => finish('observer-acknowledgement-timed-out'),
          Math.max(0, deadline - performance.now()),
        );
        child.once('error', (error) => finish(String(error)));
        child.once('exit', exited);
        child.once('disconnect', disconnected);
        child.on('message', acknowledged);
      });
      report(failure);
    } finally {
      if (child.connected) child.disconnect();
      child.unref();
    }
  } catch (error: unknown) {
    report(String(error));
  }
}
