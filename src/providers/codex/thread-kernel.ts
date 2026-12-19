import { observePromise, raceWithPromise, raceWithSignal } from '../../infra/promise-signal.js';
import { z } from 'zod';

import { errorMessage } from '../../infra/error-format.js';
import { readString } from '../../infra/json.js';
import type { TimePort } from '../../infra/port-types.js';
import type {
  Provider,
  ProviderEventBody,
  ProviderRequest,
  ProviderRuntime,
  AppServerSession,
  HostRef,
  ProviderTurnTerminalEvidence,
  ProviderTurnSettlement,
  ProviderSteeringPort,
} from '../contract.js';
import { buildProviderFailureMessage } from '../app-server.js';
import { providerHostUnserviceableTerminalWarning, ProviderHostUnserviceableResponseError } from '../host-admission.js';
import type { AppServerNotificationMessage } from '../protocol.js';
import { streamProviderEvents } from '../stream.js';
import { buildJobDiagnostics, buildJobTerminal } from '../terminal.js';
import { providerRequestFailed } from '../fault.js';
import { normalizeCodexUsage, type CodexTokenUsage } from './usage.js';
import {
  buildCodexContinuity,
  isCodexSessionUnavailable,
  classifyCodexResumeRejection,
  type CodexTransientResumeRejection,
  mapRecoveryContinuationTurnStartParams,
  mapThreadResumeParams,
  mapThreadStartParams,
  mapTurnStartParams,
  readCodexPersistedContinuity,
  resolveCodexSelection,
  type CodexModelSelection,
  resolveCodexServiceTier,
  type CodexServiceTier,
} from './request-mapping.js';
import type { AppServerMethod, AppServerRequestParams, AppServerResponse, Turn, TurnStartParams } from './protocol.js';
import { locateCodexRolloutArtifactFromRuntime } from './artifacts.js';
import { verifyCodexEffectiveTransport } from './transport-policy.js';
import {
  recoverableTurnFailure,
  recoverableTurnFailureFromInfo,
  readErrorNotificationEvidence,
  turnFailureMessage,
  type ErrorNotificationEvidence,
  type RecoverableTurnFailure,
} from './turn-recovery.js';
import type { CodexExecutionPlan } from './execution-plan.js';
import { readCodexModelCatalog, type CodexModelCatalog } from './model-catalog.js';
import { observeCodexTurnSettlement } from './turn-settlement.js';
import { observeCodexThreadRead } from './thread-read.js';
import {
  acquireCodexThread,
  confirmCodexThreadLoaded,
  handoffFailedCodexResume,
  releaseCodexThread,
  type CodexThreadOwnership,
} from './thread-release.js';

type CodexProviderRuntime = Extract<ProviderRuntime<CodexExecutionPlan>, { appServerSession: unknown }>;

const INFERRED_COMPLETION_DELAY_MS = 250;
const OPEN_ITEM_RECONCILIATION_MS = 30_000;
// An unread steer suspends inference; explicit turn completion must remain an exit.
export const PRE_TURN_MAILBOX_CAP = 64;

// Sentinel exit code surfaced when the Codex app-server reports a turn failure
// over RPC instead of the wrapper observing a process exit. Codex thread-kernel
// drives a long-running app-server lease, so no real OS exit code is available;
// the diagnostic message goes into `note`. See spec §7.1 `provider_exit`.
const CODEX_RPC_FAILURE_EXIT_CODE = 1;

// The interrupt request and provider completion notification can both wedge. After
// this deadline the kernel suspends with its recovery snapshot intact; elapsed time
// is not evidence that the provider turn ceased.
const ABORT_CONFIRMATION_DEADLINE_MS = 10_000;
const codexFinalTurnStatusSchema = z.enum(['interrupted', 'completed', 'failed']);

type PreTurnMailboxStatus = {
  pending: number;
  dropped: number;
};

type CodexKernelResult =
  | {
      kind: 'completed';
      turn: Turn;
      source: 'notification' | 'start_response' | 'thread_read' | 'inferred';
      attempt: TurnAttempt;
    }
  | {
      kind: 'failed';
      message: string;
      providerHostUnserviceable?: HostRef;
      preserveRecoverySnapshot?: boolean;
      attempt?: TurnAttempt;
    }
  | { kind: 'reconciliation-exhausted'; attempt: TurnAttempt }
  | { kind: 'suspended'; reason: 'interrupt_unconfirmed'; attempt: TurnAttempt }
  | { kind: 'aborted'; reason: 'signal_abort'; preserveRecoverySnapshot?: boolean; attempt?: TurnAttempt };

export type TurnAttempt = {
  sequence: number;
  lifecycle: 'starting' | 'active' | 'settled';
  turnId: string | null;
  turnStartRequested: boolean;
  startSettled: boolean;
  checkpointedTurnId: string | null;
  bufferedNotifications: AppServerNotificationMessage[];
  bufferedNotificationsDropped: number;
  completion: Promise<CodexKernelResult>;
  resolveCompletion: (result: CodexKernelResult) => void;
  idReady: Promise<string>;
  resolveIdReady: (turnId: string) => void;
  finalTurn: Turn | null;
  completed: boolean;
  terminalErrors: ErrorNotificationEvidence[];
  subagentThreadIds: Set<string>;
  interruptRequest: Promise<'accepted' | 'failed'> | null;
  finalAnswerSeen: boolean;
  unreadSteers: Set<string>;
  pendingCollaborations: Set<string>;
  openItems: Set<string>;
  openItemHoldExpired: boolean;
  activeSubagentTurns: Set<string>;
  completionTimer: ReturnType<TimePort['setTimeout']> | null;
  awaitingExplicitCompletion: boolean;
};

export type CodexTurnState = {
  startedAt: number;
  cwd: string;
  selection: CodexModelSelection | null;
  serviceTier: CodexServiceTier | undefined;
  jobId: string;
  persistedThreadId: string | null;
  mailboxThreadCandidates: Set<string>;
  threadId: string | null;
  threadOwnership: CodexThreadOwnership | null;
  threadIds: Set<string>;
  subagentTurnIds: Map<string, string>;
  retiredControllerTurnIds: Set<string>;
  activeAttempt: TurnAttempt;
  continuityBridge: CodexProviderRuntime['continuityBridge'];
  onProviderTurnTerminal: (evidence: ProviderTurnTerminalEvidence) => void;
  checkpointBarrier: Promise<void>;
  steeringSettled: Promise<void>;
  signal: AbortSignal;
  lease: AppServerSession | null;
  artifactHandleEmissionAttempted: boolean;
  artifactLocatorRuntime: Pick<CodexProviderRuntime, 'executionPlan' | 'storage'>;
  preTurnMailbox: {
    status(): PreTurnMailboxStatus;
  };
  lastAgentMessage: string;
  latestTokenCount: CodexTokenUsage | null;
  finalErrorMessage: string | undefined;
  finalized: boolean;
  time: Pick<TimePort, 'now' | 'setTimeout' | 'clearTimeout'>;
};

function createAttempt(sequence: number): TurnAttempt {
  let resolveCompletion!: (result: CodexKernelResult) => void;
  const completion = new Promise<CodexKernelResult>((resolve) => {
    resolveCompletion = resolve;
  });
  let resolveIdReady!: (turnId: string) => void;
  const idReady = new Promise<string>((resolve) => {
    resolveIdReady = resolve;
  });

  return {
    sequence,
    lifecycle: 'starting',
    turnId: null,
    turnStartRequested: false,
    startSettled: false,
    checkpointedTurnId: null,
    bufferedNotifications: [],
    bufferedNotificationsDropped: 0,
    completion,
    resolveCompletion,
    idReady,
    resolveIdReady,
    finalTurn: null,
    completed: false,
    terminalErrors: [],
    subagentThreadIds: new Set(),
    interruptRequest: null,
    finalAnswerSeen: false,
    unreadSteers: new Set(),
    pendingCollaborations: new Set(),
    openItems: new Set(),
    openItemHoldExpired: false,
    activeSubagentTurns: new Set(),
    completionTimer: null,
    awaitingExplicitCompletion: false,
  };
}

function createState(request: ProviderRequest, runtime: CodexProviderRuntime): CodexTurnState {
  const persistedContinuity = readCodexPersistedContinuity(runtime.persistedContinuity);
  const mailboxThreadCandidates = new Set<string>();
  const persistedThreadId = persistedContinuity.threadId ?? null;
  const requestConversationRef = readString(request.conversationRef);
  if (persistedThreadId !== null) {
    mailboxThreadCandidates.add(persistedThreadId);
  }
  if (requestConversationRef !== undefined) {
    mailboxThreadCandidates.add(requestConversationRef);
  }

  const state = {
    startedAt: runtime.time.now(),
    cwd: persistedContinuity.cwd ?? request.cwd,
    selection: null,
    serviceTier: resolveCodexServiceTier(request, runtime),
    jobId: request.jobId,
    persistedThreadId,
    mailboxThreadCandidates,
    threadId: null,
    threadOwnership: null,
    threadIds: new Set(),
    subagentTurnIds: new Map(),
    retiredControllerTurnIds: new Set(),
    activeAttempt: createAttempt(0),
    continuityBridge: runtime.continuityBridge,
    onProviderTurnTerminal: runtime.onProviderTurnTerminal,
    checkpointBarrier: Promise.resolve(),
    steeringSettled: Promise.resolve(),
    signal: runtime.signal,
    lease: null,
    artifactHandleEmissionAttempted: false,
    artifactLocatorRuntime: {
      executionPlan: runtime.executionPlan,
      storage: runtime.storage,
    },
    preTurnMailbox: {
      status: () => ({
        pending: 0,
        dropped: 0,
      }),
    },
    lastAgentMessage: '',
    latestTokenCount: null,
    finalErrorMessage: undefined,
    finalized: false,
    time: runtime.time,
  } satisfies CodexTurnState;

  state.preTurnMailbox = {
    status: () => ({
      pending: state.activeAttempt.bufferedNotifications.length,
      dropped: state.activeAttempt.bufferedNotificationsDropped,
    }),
  };

  return state;
}

function requireResumeConversationRef(request: ProviderRequest): string {
  const conversationRef = readString(request.conversationRef);
  if (conversationRef === undefined) {
    throw new Error('resume requires conversationRef');
  }
  return conversationRef;
}

function emitProgress(emit: (event: ProviderEventBody) => void, message: string | null | undefined): void {
  if (!message) {
    return;
  }

  emit({
    kind: 'progress',
    message,
  });
}

function emitCodexRolloutArtifactHandleOnce(state: CodexTurnState, emit: (event: ProviderEventBody) => void): void {
  if (state.artifactHandleEmissionAttempted || state.threadId === null) {
    return;
  }
  state.artifactHandleEmissionAttempted = true;

  const result = locateCodexRolloutArtifactFromRuntime(state.threadId, state.artifactLocatorRuntime);
  if (!result) {
    return;
  }
  if (result.kind === 'match') {
    emit({
      kind: 'artifact_handle',
      handle: result.artifact.handle,
      identity: result.artifact.identity,
    });
    return;
  }

  emitProgress(emit, result.diagnostic);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractThreadId(message: AppServerNotificationMessage): string | null {
  return readString((message as { params?: { threadId?: unknown } }).params?.threadId) ?? null;
}

function extractTurnId(message: AppServerNotificationMessage): string | null {
  const params = (message as { params?: { turnId?: unknown; turn?: { id?: unknown } } }).params;
  return readString(params?.turnId) ?? readString(params?.turn?.id) ?? null;
}

function readTurnId(turn: { id?: unknown } | null | undefined): string | null {
  return readString(turn?.id) ?? null;
}

function canonicalTurn(turn: Turn, fallbackId: string | null): Turn {
  const turnId = readTurnId(turn) ?? fallbackId ?? 'inferred-turn';
  return turn.id === turnId ? turn : { ...turn, id: turnId };
}

function claimControllerTurnId(state: CodexTurnState, attempt: TurnAttempt, turnId: string): boolean {
  if (state.finalized || state.activeAttempt !== attempt || attempt.completed) {
    return false;
  }
  if (attempt.turnId !== null) {
    if (attempt.turnId === turnId) {
      return true;
    }
    settleAttempt(state, attempt, {
      kind: 'failed',
      message: `Codex turn/start id mismatch: claimed ${attempt.turnId}, received ${turnId}.`,
      preserveRecoverySnapshot: true,
      attempt,
    });
    return false;
  }
  if (state.retiredControllerTurnIds.has(turnId)) {
    settleAttempt(state, attempt, {
      kind: 'failed',
      message: `Codex turn/start reused retired turn id ${turnId}.`,
      preserveRecoverySnapshot: true,
      attempt,
    });
    return false;
  }
  attempt.turnId = turnId;
  attempt.resolveIdReady(turnId);
  if (state.threadId !== null && attempt.checkpointedTurnId !== turnId) {
    void checkpoint(state, state.threadId, turnId);
    attempt.checkpointedTurnId = turnId;
  }
  if (state.signal.aborted && state.lease !== null) {
    void ensureInterrupt(state.lease, state, attempt).catch(() => undefined);
  }
  return true;
}

function registerThread(state: CodexTurnState, threadId: string | null): void {
  if (threadId === null) {
    return;
  }
  state.threadIds.add(threadId);
}

function registerMailboxThreadCandidate(state: CodexTurnState, threadId: string | null): void {
  if (threadId === null) {
    return;
  }
  state.mailboxThreadCandidates.add(threadId);
}

function canAdmitNotification(state: CodexTurnState, message: AppServerNotificationMessage): boolean {
  const threadId = extractThreadId(message);
  if (threadId === null) {
    return true;
  }
  return threadId === state.threadId || state.mailboxThreadCandidates.has(threadId);
}

function admitBufferedNotification(state: CodexTurnState, message: AppServerNotificationMessage): boolean {
  if (!canAdmitNotification(state, message)) {
    return false;
  }
  const attempt = state.activeAttempt;
  if (attempt.bufferedNotifications.length >= PRE_TURN_MAILBOX_CAP) {
    attempt.bufferedNotifications.shift();
    attempt.bufferedNotificationsDropped += 1;
  }
  attempt.bufferedNotifications.push(message);
  return true;
}

function clearCompletionTimer(state: CodexTurnState, attempt = state.activeAttempt): void {
  if (!attempt.completionTimer) {
    return;
  }
  state.time.clearTimeout(attempt.completionTimer);
  attempt.completionTimer = null;
}

function settleAttempt(state: CodexTurnState, attempt: TurnAttempt, result: CodexKernelResult): void {
  if (state.finalized || state.activeAttempt !== attempt || attempt.completed) {
    return;
  }
  attempt.completed = true;
  clearCompletionTimer(state, attempt);
  attempt.lifecycle = 'settled';
  attempt.resolveCompletion(result);
}

function completeTurn(
  state: CodexTurnState,
  attempt: TurnAttempt,
  turn: Turn | null = null,
  source: 'notification' | 'start_response' | 'thread_read' | 'inferred' = turn === null ? 'inferred' : 'notification',
): void {
  if (state.finalized || state.activeAttempt !== attempt || attempt.completed) {
    return;
  }
  if (turn) {
    const turnId = readTurnId(turn);
    const finalStatus = codexFinalTurnStatusSchema.safeParse(turn.status);
    if (turnId !== null && finalStatus.success) {
      state.onProviderTurnTerminal({
        kind: 'provider-turn-terminal',
        providerTurnId: turnId,
        status: finalStatus.data,
      });
    }
    attempt.finalTurn = canonicalTurn(turn, attempt.turnId);
    if (turnId !== null && attempt.turnId === null) {
      attempt.turnId = turnId;
      attempt.resolveIdReady(turnId);
    }
  } else {
    attempt.finalTurn ??= {
      id: attempt.turnId ?? 'inferred-turn',
      status: 'completed',
    };
  }
  settleAttempt(state, attempt, {
    kind: 'completed',
    turn: attempt.finalTurn,
    source,
    attempt,
  });
}

function canInferCompletion(state: CodexTurnState, attempt: TurnAttempt): boolean {
  return (
    state.activeAttempt === attempt &&
    !state.finalized &&
    !attempt.completed &&
    attempt.finalTurn === null &&
    attempt.finalAnswerSeen &&
    !attempt.awaitingExplicitCompletion &&
    (attempt.openItems.size === 0 || attempt.openItemHoldExpired) &&
    attempt.pendingCollaborations.size === 0 &&
    attempt.activeSubagentTurns.size === 0 &&
    attempt.unreadSteers.size === 0
  );
}

function scheduleInferredCompletion(state: CodexTurnState, attempt = state.activeAttempt): void {
  if (!canInferCompletion(state, attempt)) return;
  clearCompletionTimer(state, attempt);
  attempt.completionTimer = state.time.setTimeout(() => {
    attempt.completionTimer = null;
    if (canInferCompletion(state, attempt)) completeTurn(state, attempt);
  }, INFERRED_COMPLETION_DELAY_MS);
  attempt.completionTimer.unref?.();
}

function belongsToTurn(state: CodexTurnState, message: AppServerNotificationMessage): boolean {
  const messageThreadId = extractThreadId(message);
  if (messageThreadId === null || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  const messageTurnId = extractTurnId(message);
  if (messageTurnId !== null && state.retiredControllerTurnIds.has(messageTurnId)) {
    return false;
  }
  const attempt = state.activeAttempt;
  if (messageThreadId === state.threadId) {
    return attempt.turnId === null || attempt.turnId === messageTurnId;
  }
  if (!attempt.subagentThreadIds.has(messageThreadId)) {
    return false;
  }
  const trackedTurnId = state.subagentTurnIds.get(messageThreadId) ?? null;
  return trackedTurnId === null || trackedTurnId === messageTurnId;
}

function stringifyValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (value === null || value === undefined) {
    return '';
  }
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function shorten(text: unknown, limit = 72): string {
  const normalized = stringifyValue(text).trim().replace(/\s+/g, ' ');
  if (!normalized) {
    return '';
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function createSteeringPort(state: CodexTurnState): ProviderSteeringPort {
  const pending = new Map<string, () => void>();
  return Object.freeze<ProviderSteeringPort>({
    admit(continuity, clientMessageId) {
      const attempt = state.activeAttempt;
      if (state.finalized || attempt.completed || attempt.finalAnswerSeen) {
        return { state: 'refused', code: 'turn_ended', reason: 'The Codex turn has ended.' };
      }
      const parsed = readCodexPersistedContinuity(continuity);
      if (attempt.turnId === null || parsed.turnId !== attempt.turnId || parsed.threadId !== state.threadId) {
        return { state: 'refused', code: 'turn_not_started', reason: 'The current Codex turn has not been claimed.' };
      }
      if (!pending.has(clientMessageId)) {
        const settled = new Promise<void>((resolve) => pending.set(clientMessageId, resolve));
        state.steeringSettled = Promise.all([state.steeringSettled, settled]).then(() => {});
      }
      attempt.unreadSteers.add(clientMessageId);
      clearCompletionTimer(state, attempt);
      return { state: 'admitted' };
    },
    reportOutcome(clientMessageId, outcome) {
      pending.get(clientMessageId)?.();
      pending.delete(clientMessageId);
      if (outcome.state !== 'refused') return;
      const attempt = state.activeAttempt;
      if (attempt.unreadSteers.delete(clientMessageId)) scheduleInferredCompletion(state, attempt);
    },
  });
}

function emitUnreadSteers(attempt: TurnAttempt, emit: (event: ProviderEventBody) => void): void {
  for (const clientMessageId of attempt.unreadSteers) {
    emitProgress(emit, `Sent message ${clientMessageId} was not read before the turn ended`);
  }
  attempt.unreadSteers.clear();
}

function describeStartedItem(item: Record<string, unknown>): string | null {
  switch (item.type) {
    case 'commandExecution':
      return `Running command: ${shorten(item.command, 96)}`;
    case 'fileChange':
      return `Applying ${Array.isArray(item.changes) ? item.changes.length : 0} file change(s).`;
    case 'mcpToolCall':
      return `Calling ${item.server}/${item.tool}.`;
    case 'dynamicToolCall':
      return `Running tool: ${item.tool}.`;
    case 'webSearch':
      return `Searching: ${shorten(item.query, 96)}`;
    default:
      return null;
  }
}

function describeCompletedItem(item: Record<string, unknown>): string | null {
  switch (item.type) {
    case 'commandExecution': {
      const exitCode = item.exitCode ?? '?';
      const status = item.status === 'completed' ? 'completed' : item.status;
      return `Command ${stringifyValue(status)}: ${shorten(item.command, 96)} (exit ${stringifyValue(exitCode)})`;
    }
    case 'fileChange':
      return `File changes ${item.status}.`;
    case 'mcpToolCall':
      return `Tool ${item.server}/${item.tool} ${item.status}.`;
    case 'dynamicToolCall':
      return `Tool ${item.tool} ${item.status}.`;
    default:
      return null;
  }
}

function recordItem(
  state: CodexTurnState,
  attempt: TurnAttempt,
  item: Record<string, unknown>,
  lifecycle: 'started' | 'completed',
  threadId: string | null,
  emit: (event: ProviderEventBody) => void,
): void {
  const itemId = readString(item.id);
  if (threadId === state.threadId && itemId !== undefined) {
    if (lifecycle === 'started') {
      attempt.openItems.add(itemId);
      if (!attempt.openItemHoldExpired) clearCompletionTimer(state, attempt);
    } else {
      attempt.openItems.delete(itemId);
      scheduleInferredCompletion(state, attempt);
    }
  }

  if (item.type === 'collabAgentToolCall') {
    const itemId = typeof item.id === 'string' ? item.id : null;
    if (threadId === state.threadId && itemId) {
      if (lifecycle === 'started' || item.status === 'inProgress') {
        attempt.pendingCollaborations.add(itemId);
      } else if (lifecycle === 'completed') {
        attempt.pendingCollaborations.delete(itemId);
        scheduleInferredCompletion(state, attempt);
      }
    }
    if (Array.isArray(item.receiverThreadIds)) {
      for (const receiverThreadId of item.receiverThreadIds) {
        const receiverId = readString(receiverThreadId) ?? null;
        registerThread(state, receiverId);
        if (receiverId !== null) {
          attempt.subagentThreadIds.add(receiverId);
        }
      }
    }
    return;
  }

  if (item.type === 'agentMessage') {
    if (threadId === null || threadId === state.threadId) {
      // Codex can mark an async question or update as final_answer while the same turn keeps running.
      if (item.delivery === 'async') {
        if (lifecycle === 'completed') emitProgress(emit, readString(item.text));
        return;
      }
      if (typeof item.text === 'string' && item.text.length > 0) {
        state.lastAgentMessage = item.text;
      }
      if (lifecycle === 'completed' && item.phase === 'final_answer') {
        attempt.finalAnswerSeen = true;
        scheduleInferredCompletion(state, attempt);
      }
    }
  }
}

function handleItemNotification(
  state: CodexTurnState,
  attempt: TurnAttempt,
  notification: { params?: Record<string, unknown> },
  lifecycle: 'started' | 'completed',
  describe: (item: Record<string, unknown>) => string | null,
  emit: (event: ProviderEventBody) => void,
): void {
  const params = notification.params as { item?: Record<string, unknown>; threadId?: unknown } | undefined;
  if (!params?.item) {
    return;
  }

  if (
    lifecycle === 'started' &&
    params.item.type === 'userMessage' &&
    params.threadId === state.threadId &&
    notification.params?.turnId === attempt.turnId &&
    typeof params.item.clientId === 'string' &&
    attempt.unreadSteers.delete(params.item.clientId)
  ) {
    attempt.finalAnswerSeen = false;
    clearCompletionTimer(state, attempt);
    emitProgress(emit, `Sent message ${params.item.clientId} read by the agent`);
  }

  recordItem(state, attempt, params.item, lifecycle, readString(params.threadId) ?? null, emit);
  emitProgress(emit, describe(params.item));
}

function applyNotificationCore(
  state: CodexTurnState,
  attempt: TurnAttempt,
  message: AppServerNotificationMessage,
  emit: (event: ProviderEventBody) => void,
): void {
  const notification = message as { method: string; params?: Record<string, unknown> };

  switch (notification.method) {
    case 'thread/started': {
      const thread = notification.params?.thread as { id?: unknown } | undefined;
      registerThread(state, readString(thread?.id) ?? null);
      return;
    }
    case 'thread/name/updated':
      registerThread(state, extractThreadId(message));
      return;
    case 'turn/started': {
      const threadId = extractThreadId(message);
      const turnId = extractTurnId(message);
      registerThread(state, threadId);
      if (threadId === state.threadId && turnId !== null) {
        claimControllerTurnId(state, attempt, turnId);
      } else if (threadId !== null && turnId !== null && attempt.subagentThreadIds.has(threadId)) {
        state.subagentTurnIds.set(threadId, turnId);
        attempt.activeSubagentTurns.add(threadId);
      }
      emitProgress(emit, `Turn started (${turnId ?? 'unknown'}).`);
      return;
    }
    case 'item/started':
      handleItemNotification(state, attempt, notification, 'started', describeStartedItem, emit);
      return;
    case 'item/completed':
      handleItemNotification(state, attempt, notification, 'completed', describeCompletedItem, emit);
      return;
    case 'thread/tokenUsage/updated': {
      if (extractThreadId(message) !== state.threadId || extractTurnId(message) !== attempt.turnId) {
        return;
      }
      const total = readThreadTokenUsageTotal(message);
      if (total !== null) {
        state.latestTokenCount = total;
      }
      return;
    }
    case 'error': {
      const evidence = readErrorNotificationEvidence(message);
      if (
        evidence === null ||
        evidence.threadId !== state.threadId ||
        evidence.turnId !== attempt.turnId ||
        state.activeAttempt !== attempt
      ) {
        return;
      }
      attempt.awaitingExplicitCompletion = true;
      clearCompletionTimer(state, attempt);
      if (!evidence.willRetry) {
        attempt.terminalErrors.push(evidence);
      }
      if (recoverableTurnFailureFromInfo(evidence.info) === null) {
        emitProgress(emit, `Codex error: ${evidence.message ?? 'unknown error'}`);
      }
      return;
    }
    case 'turn/completed': {
      const threadId = extractThreadId(message);
      const routedTurnId = extractTurnId(message);
      const turn = (notification.params as { turn?: Turn } | undefined)?.turn ?? null;
      const completedTurnId = readTurnId(turn);
      if (threadId !== null && threadId !== state.threadId) {
        attempt.activeSubagentTurns.delete(threadId);
        scheduleInferredCompletion(state, attempt);
        return;
      }
      if (
        threadId !== state.threadId ||
        routedTurnId !== attempt.turnId ||
        completedTurnId === null ||
        completedTurnId !== attempt.turnId ||
        turn === null
      ) {
        return;
      }
      const finalStatus = codexFinalTurnStatusSchema.safeParse(turn.status);
      if (!finalStatus.success) {
        settleAttempt(state, attempt, {
          kind: 'failed',
          message: `Codex turn/completed carried an invalid final status: ${turn.status ?? 'missing'}.`,
          preserveRecoverySnapshot: true,
          attempt,
        });
        return;
      }
      const validatedTurn = { ...turn, status: finalStatus.data };
      completeTurn(state, attempt, validatedTurn, 'notification');
      return;
    }
    default:
      return;
  }
}

function maybeDiscoverTurnId(state: CodexTurnState, message: AppServerNotificationMessage): void {
  if (message.method !== 'turn/started') {
    return;
  }
  const attempt = state.activeAttempt;
  const threadId = extractThreadId(message);
  const turnId = extractTurnId(message);
  if (threadId === null || turnId === null || state.threadId === null || threadId !== state.threadId) {
    return;
  }
  claimControllerTurnId(state, attempt, turnId);
}

// Codex v2 reports cumulative token usage via the native `thread/tokenUsage/updated`
// notification (params.tokenUsage.total, a camelCase TokenUsageBreakdown). This is a
// stable notification — it needs no experimentalRawEvents flag or experimentalApi
// capability. `total` is cumulative for the turn, so last-write-wins is correct.
function readThreadTokenUsageTotal(message: AppServerNotificationMessage): CodexTokenUsage | null {
  if (message.method !== 'thread/tokenUsage/updated') {
    return null;
  }
  const params = (message as { params?: { tokenUsage?: { total?: unknown } } }).params;
  const total = params?.tokenUsage?.total;
  return isRecord(total) ? total : null;
}

function deliverNotification(
  state: CodexTurnState,
  attempt: TurnAttempt,
  message: AppServerNotificationMessage,
  emit: (event: ProviderEventBody) => void,
): void {
  if (message.method === 'thread/started' || message.method === 'thread/name/updated') {
    applyNotificationCore(state, attempt, message, emit);
    return;
  }
  if (message.method === 'turn/started') {
    const threadId = extractThreadId(message);
    const turnId = extractTurnId(message);
    if (
      state.activeAttempt === attempt &&
      !attempt.completed &&
      turnId !== null &&
      (threadId === state.threadId || (threadId !== null && attempt.subagentThreadIds.has(threadId)))
    ) {
      applyNotificationCore(state, attempt, message, emit);
    }
    return;
  }
  if (state.activeAttempt !== attempt || attempt.completed || !belongsToTurn(state, message)) {
    return;
  }
  applyNotificationCore(state, attempt, message, emit);
}

function flushBufferedNotifications(
  state: CodexTurnState,
  attempt: TurnAttempt,
  emit: (event: ProviderEventBody) => void,
): void {
  if (
    state.activeAttempt !== attempt ||
    attempt.completed ||
    attempt.turnId === null ||
    !attempt.startSettled ||
    attempt.bufferedNotifications.length === 0
  ) {
    return;
  }
  const buffered = attempt.bufferedNotifications.splice(0, attempt.bufferedNotifications.length);
  for (const message of buffered) {
    deliverNotification(state, attempt, message, emit);
    if (attempt.completed) {
      break;
    }
  }
}

function checkpoint(state: CodexTurnState, threadId: string, turnId?: string): Promise<void> {
  const snapshot = {
    conversationRef: threadId,
    resumable: true as const,
    providerContinuity: buildCodexContinuity({
      cwd: state.cwd,
      threadId,
      turnId,
    }),
  };
  const barrier = state.checkpointBarrier.then(() => state.continuityBridge.checkpoint(snapshot));
  state.checkpointBarrier = barrier;
  void barrier.catch(() => undefined);
  return barrier;
}

async function rpc<M extends AppServerMethod>(
  lease: AppServerSession,
  method: M,
  params: AppServerRequestParams<M>,
): Promise<AppServerResponse<M>> {
  return lease.rpc<AppServerResponse<M>>(method, params as unknown as Record<string, unknown>);
}

async function ensureInterrupt(
  lease: AppServerSession,
  state: CodexTurnState,
  attempt: TurnAttempt,
): Promise<'accepted' | 'failed'> {
  if (state.threadId === null || attempt.turnId === null) {
    return 'failed';
  }
  await state.checkpointBarrier;
  if (state.finalized || state.activeAttempt !== attempt || attempt.completed) return 'failed';
  attempt.interruptRequest ??= lease.interrupt({ threadId: state.threadId, turnId: attempt.turnId }).then(
    (outcome) => (outcome.kind === 'accepted' ? ('accepted' as const) : ('failed' as const)),
    () => 'failed' as const,
  );
  return await attempt.interruptRequest;
}

function emitCatalogNotice(
  emit: (event: ProviderEventBody) => void,
  selection: CodexModelSelection,
  catalog: CodexModelCatalog,
): void {
  const findings: string[] = [];
  if (catalog.kind === 'unavailable') {
    findings.push(`unavailable (${catalog.reason})`);
  } else {
    if (selection.source.kind === 'built-in' && selection.source.cause === 'size-unlisted') {
      findings.push(`lists no ${selection.source.size} model`);
    }
    if (catalog.skippedEntries > 0) {
      findings.push(
        `skipped ${catalog.skippedEntries} malformed ${catalog.skippedEntries === 1 ? 'entry' : 'entries'}`,
      );
    }
  }
  if (findings.length === 0) return;
  const model = selection.source.kind === 'built-in' ? `built-in ${selection.model}` : selection.model;
  emitProgress(emit, `Codex model catalog ${findings.join('; ')}; continuing with ${model}.`);
}

const CODEX_RESUME_RETRY_DELAYS_MS = [250, 500, 1_000] as const;

class CodexThreadResumeRejectedError extends Error {
  constructor(threadId: string, reason: CodexTransientResumeRejection, attempts: number) {
    const observation =
      reason === 'active-writer' ? `an active writer for thread ${threadId}` : `thread ${threadId} is closing`;
    super(`Codex reported ${observation} on the final resume attempt (${attempts} attempts); no turn was submitted.`);
  }
}

async function resumeThreadWithRetry(
  lease: AppServerSession,
  state: CodexTurnState,
  runtime: CodexProviderRuntime,
  threadId: string,
  params: AppServerRequestParams<'thread/resume'>,
  emit: (event: ProviderEventBody) => void,
): Promise<AppServerResponse<'thread/resume'>> {
  for (let attempt = 0; ; attempt += 1) {
    runtime.signal.throwIfAborted();
    try {
      state.threadOwnership = acquireCodexThread(lease, threadId);
      return await rpc(lease, 'thread/resume', params);
    } catch (error: unknown) {
      if (state.threadOwnership !== null) {
        handoffFailedCodexResume(state.threadOwnership);
        state.threadOwnership = null;
      }
      const reason = classifyCodexResumeRejection(error);
      if (reason === null) throw error;
      const delay = CODEX_RESUME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) throw new CodexThreadResumeRejectedError(threadId, reason, attempt + 1);
      emitProgress(
        emit,
        `Codex thread ${threadId} resume rejected (${reason}); retrying in ${delay} ms (${attempt + 1}/${CODEX_RESUME_RETRY_DELAYS_MS.length}).`,
      );
      let timer: ReturnType<TimePort['setTimeout']> | undefined;
      try {
        await raceWithSignal(
          new Promise<void>((resolve) => {
            timer = runtime.time.setTimeout(resolve, delay);
          }),
          runtime.signal,
          () => {
            runtime.signal.throwIfAborted();
          },
        );
      } finally {
        if (timer !== undefined) runtime.time.clearTimeout(timer);
      }
    }
  }
}

async function initializeThread(
  request: ProviderRequest,
  runtime: CodexProviderRuntime,
  lease: AppServerSession,
  state: CodexTurnState,
  selection: CodexModelSelection,
  emit: (event: ProviderEventBody) => void,
): Promise<void> {
  let threadId: string;

  if (request.action === 'resume') {
    const conversationRef = requireResumeConversationRef(request);
    try {
      const params = mapThreadResumeParams(
        request,
        selection,
        conversationRef,
        runtime.executionPlan.turn.threadConfig,
        state.serviceTier,
      );
      const response = await resumeThreadWithRetry(lease, state, runtime, conversationRef, params, emit);
      threadId = requireRpcThreadId(response, 'thread/resume');
      state.threadId = threadId;
      if (threadId !== conversationRef) {
        if (state.threadOwnership !== null) handoffFailedCodexResume(state.threadOwnership);
        state.threadOwnership = acquireCodexThread(lease, threadId);
        confirmCodexThreadLoaded(state.threadOwnership);
        throw new Error('Codex thread/resume did not return the exact requested thread id.');
      }
    } catch (error) {
      if (isCodexSessionUnavailable(error)) {
        throw new Error(
          `Conversation ${conversationRef} is no longer resumable because the saved thread is missing or invalid.`,
          { cause: error },
        );
      }
      throw error;
    }
  } else {
    const response = await rpc(
      lease,
      'thread/start',
      mapThreadStartParams(request, selection, runtime.executionPlan.turn.threadConfig, state.serviceTier),
    );
    threadId = requireRpcThreadId(response, 'thread/start');
    state.threadOwnership = acquireCodexThread(lease, threadId);
  }

  if (state.threadOwnership !== null) confirmCodexThreadLoaded(state.threadOwnership);
  state.threadId = threadId;
  registerMailboxThreadCandidate(state, threadId);
  registerThread(state, threadId);
  await checkpoint(state, threadId);
  emitProgress(emit, `Thread ready (${threadId}).`);
}

function requireRpcThreadId(response: { thread?: { id?: unknown } }, method: 'thread/resume' | 'thread/start'): string {
  const threadId = readString(response.thread?.id);
  if (threadId === undefined) {
    throw new Error(`Codex ${method} response did not include a non-empty thread id.`);
  }
  return threadId;
}

function observeTurnCessation(lease: AppServerSession, threadId: string, attempt: TurnAttempt) {
  const transportClosed = observePromise(lease.closed).signal;
  let turnId: string | null = null;
  let finished = false;
  let resolveCeased!: (ceased: boolean) => void;
  const ceased = new Promise<boolean>((resolve) => {
    resolveCeased = resolve;
  });
  const terminalIds = new Set<string>();
  const finish = (confirmed: boolean): void => {
    if (finished) return;
    finished = true;
    unsubscribe();
    transportClosed.removeEventListener('abort', close);
    terminalIds.clear();
    resolveCeased(confirmed);
  };
  const unsubscribe = lease.subscribe((message) => {
    if (message.method !== 'turn/completed' || extractThreadId(message) !== threadId) return;
    const params = message.params as { turnId?: unknown; turn?: Turn };
    const completedId = readTurnId(params.turn);
    if (
      completedId === null ||
      (params.turnId !== undefined && params.turnId !== completedId) ||
      !codexFinalTurnStatusSchema.safeParse(params.turn?.status).success
    ) {
      return;
    }
    const controllerId = turnId ?? attempt.turnId;
    if (controllerId !== null) {
      if (completedId === controllerId) finish(true);
    } else if (terminalIds.size < PRE_TURN_MAILBOX_CAP) {
      terminalIds.add(completedId);
    }
  });
  const close = () => finish(false);
  if (transportClosed.aborted) close();
  else transportClosed.addEventListener('abort', close, { once: true });
  return {
    ceased,
    recordStartResponse: (turn: Turn | undefined): void => {
      if (finished) return;
      const responseId = readTurnId(turn);
      turnId = attempt.turnId ?? responseId;
      if (
        turnId !== null &&
        (terminalIds.has(turnId) ||
          (responseId === turnId && codexFinalTurnStatusSchema.safeParse(turn?.status).success))
      ) {
        finish(true);
      }
    },
    confirm: () => finish(true),
    close: () => finish(false),
  };
}

async function startTurn(
  runtime: CodexProviderRuntime,
  lease: AppServerSession,
  state: CodexTurnState,
  attempt: TurnAttempt,
  params: TurnStartParams,
  emit: (event: ProviderEventBody) => void,
  recordStartResponse: (turn: Turn | undefined) => void,
): Promise<CodexKernelResult | null> {
  if (runtime.signal.aborted) {
    return { kind: 'aborted', reason: 'signal_abort', attempt };
  }
  if (state.threadId === null) {
    throw new Error('Codex thread id missing before turn/start.');
  }

  attempt.turnStartRequested = true;
  runtime.onProviderTurnStart?.();
  const aborted = abortResultPromise(lease, runtime, state, attempt);
  const startOutcome = rpc(lease, 'turn/start', params).then(
    (response) => {
      recordStartResponse(response.turn);
      return { kind: 'response' as const, response };
    },
    (error: unknown) => ({ kind: 'rpc_error' as const, error }),
  );
  const attemptOutcome = attempt.completion.then((result) => ({
    kind: 'attempt' as const,
    result,
  }));

  let startResult:
    | Awaited<typeof startOutcome>
    | { kind: 'closed'; closed: Awaited<AppServerSession['closed']> }
    | Awaited<typeof attemptOutcome>
    | { kind: 'aborted'; result: CodexKernelResult };
  try {
    startResult = await raceWithPromise(
      Promise.race([
        startOutcome,
        attemptOutcome,
        aborted.promise.then((result) => ({ kind: 'aborted' as const, result })),
      ]),
      lease.closed,
      (closed) => ({ kind: 'closed' as const, closed }),
    );
  } finally {
    aborted.cleanup();
  }

  if (startResult.kind === 'attempt' || startResult.kind === 'aborted') {
    return startResult.result;
  }
  if (startResult.kind === 'closed') {
    return transportClosedResult(runtime, attempt, startResult.closed);
  }
  if (startResult.kind === 'rpc_error') {
    if (attempt.completed) {
      return attempt.completion;
    }
    const error = startResult.error;
    if (runtime.signal.aborted) {
      if (attempt.turnId !== null) {
        return await finishAbortedStart(lease, state, attempt);
      }
      return { kind: 'suspended', reason: 'interrupt_unconfirmed', attempt };
    }
    return {
      kind: 'failed',
      message: errorMessage(error),
      preserveRecoverySnapshot: attempt.turnId !== null,
      attempt,
    };
  }
  const response: AppServerResponse<'turn/start'> = startResult.response;
  attempt.startSettled = true;
  const responseTurnId = readTurnId(response.turn);
  if (responseTurnId !== null && !claimControllerTurnId(state, attempt, responseTurnId)) {
    return attempt.completion;
  }

  flushBufferedNotifications(state, attempt, emit);
  if (attempt.completed) {
    return attempt.completion;
  }

  if (runtime.signal.aborted) {
    if (attempt.turnId === null) {
      return { kind: 'suspended', reason: 'interrupt_unconfirmed', attempt };
    }
    return await finishAbortedStart(lease, state, attempt);
  }

  if (response.turn?.status && response.turn.status !== 'inProgress') {
    const finalStatus = codexFinalTurnStatusSchema.safeParse(response.turn.status);
    if (!finalStatus.success) {
      return {
        kind: 'failed',
        message: `Codex turn/start carried an invalid final status: ${response.turn.status}.`,
        preserveRecoverySnapshot: true,
        attempt,
      };
    }
    completeTurn(state, attempt, { ...response.turn, status: finalStatus.data }, 'start_response');
    return attempt.completion;
  }

  attempt.lifecycle = 'active';
  return null;
}

function applyNotification(
  state: CodexTurnState,
  message: AppServerNotificationMessage,
  emit: (event: ProviderEventBody) => void,
): void {
  if (state.finalized) {
    return;
  }
  const attempt = state.activeAttempt;
  if (message.method === 'thread/started' || message.method === 'thread/name/updated') {
    deliverNotification(state, attempt, message, emit);
    return;
  }
  const messageTurnId = extractTurnId(message);
  if (messageTurnId !== null && state.retiredControllerTurnIds.has(messageTurnId)) {
    return;
  }
  if (!attempt.startSettled || attempt.turnId === null) {
    if (admitBufferedNotification(state, message)) {
      maybeDiscoverTurnId(state, message);
      if (attempt.startSettled && attempt.turnId !== null) {
        flushBufferedNotifications(state, attempt, emit);
      }
    }
    return;
  }
  deliverNotification(state, attempt, message, emit);
}

function abortResultPromise(
  lease: AppServerSession,
  runtime: CodexProviderRuntime,
  state: CodexTurnState,
  attempt: TurnAttempt,
): { promise: Promise<CodexKernelResult>; cleanup(): void } {
  let cleanup = () => {};
  const promise = new Promise<void>((resolve) => {
    if (runtime.signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => resolve();
    runtime.signal.addEventListener('abort', onAbort, { once: true });
    cleanup = () => runtime.signal.removeEventListener('abort', onAbort);
  }).then(async (): Promise<CodexKernelResult> => {
    if (attempt.turnId === null) {
      return { kind: 'suspended', reason: 'interrupt_unconfirmed', attempt };
    }
    return await finishAbortedStart(lease, state, attempt);
  });
  return { promise, cleanup: () => cleanup() };
}

function transportClosedResult(
  runtime: Pick<CodexProviderRuntime, 'signal'>,
  attempt: TurnAttempt,
  closed: Error | void,
): CodexKernelResult {
  if (runtime.signal.aborted) {
    return {
      kind: 'aborted',
      reason: 'signal_abort',
      preserveRecoverySnapshot: attempt.turnId !== null,
      attempt,
    };
  }
  return {
    kind: 'failed',
    message: closed instanceof Error ? closed.message : 'Codex app-server transport closed before the turn completed.',
    preserveRecoverySnapshot: true,
    attempt,
  };
}

async function finishAbortedStart(
  lease: AppServerSession,
  state: CodexTurnState,
  attempt: TurnAttempt,
): Promise<CodexKernelResult> {
  let deadlineTimer: ReturnType<TimePort['setTimeout']> | undefined;
  const deadline = new Promise<{ kind: 'deadline' }>((resolve) => {
    deadlineTimer = state.time.setTimeout(() => resolve({ kind: 'deadline' }), ABORT_CONFIRMATION_DEADLINE_MS);
  });
  try {
    const outcome = await raceWithPromise(
      Promise.race([
        ensureInterrupt(lease, state, attempt).then((request) => ({ kind: 'interrupt' as const, request })),
        attempt.completion.then((result) => ({ kind: 'completion' as const, result })),
        deadline,
      ]),
      lease.closed,
      () => ({ kind: 'closed' as const }),
    );
    if (outcome.kind === 'deadline') {
      return { kind: 'suspended', reason: 'interrupt_unconfirmed', attempt };
    }
    if (outcome.kind === 'closed') {
      return transportClosedResult(state, attempt, undefined);
    }
    if (outcome.kind === 'completion') {
      return outcome.result;
    }
    if (outcome.request === 'failed') {
      return { kind: 'suspended', reason: 'interrupt_unconfirmed', attempt };
    }
    const terminal = await raceWithPromise(
      Promise.race([attempt.completion.then((result) => ({ kind: 'completion' as const, result })), deadline]),
      lease.closed,
      () => ({ kind: 'closed' as const }),
    );
    if (terminal.kind === 'completion') {
      return terminal.result;
    }
    if (terminal.kind === 'closed') {
      return transportClosedResult(state, attempt, undefined);
    }
    return { kind: 'suspended', reason: 'interrupt_unconfirmed', attempt };
  } finally {
    if (deadlineTimer !== undefined) {
      state.time.clearTimeout(deadlineTimer);
    }
  }
}

function reconcileOpenItems(
  lease: AppServerSession,
  state: CodexTurnState,
  attempt: TurnAttempt,
  hasSettlementOwner: boolean,
): () => void {
  const responseSchema = z.object({
    thread: z.object({
      id: z.string(),
      turns: z.array(z.object({ id: z.string(), status: z.string() }).passthrough()),
    }),
  });
  let stopped = false;
  let stopRead: (() => void) | null = null;
  let expired = false;
  let deadline: ReturnType<TimePort['setTimeout']> | undefined;
  let poll: ReturnType<TimePort['setTimeout']> | undefined;
  const check = (): void => {
    const threadId = state.threadId;
    if (threadId === null || stopped || attempt.completed || !attempt.finalAnswerSeen || attempt.openItems.size === 0)
      return;
    if (poll !== undefined) {
      state.time.clearTimeout(poll);
      poll = undefined;
    }
    if (expired) {
      if (hasSettlementOwner) settleAttempt(state, attempt, { kind: 'reconciliation-exhausted', attempt });
      else {
        attempt.openItemHoldExpired = true;
        if (canInferCompletion(state, attempt)) completeTurn(state, attempt);
      }
      return;
    }
    deadline ??= state.time.setTimeout(() => {
      expired = true;
      check();
    }, OPEN_ITEM_RECONCILIATION_MS);
    if (stopRead !== null) return;
    stopRead = observeCodexThreadRead(lease, threadId, (response) => {
      stopRead = null;
      if (stopped) return;
      const parsed = responseSchema.safeParse(response);
      if (parsed.success && parsed.data.thread.id === threadId) {
        const turn = parsed.data.thread.turns.find((candidate) => candidate.id === attempt.turnId);
        if (turn !== undefined && codexFinalTurnStatusSchema.safeParse(turn.status).success) {
          completeTurn(state, attempt, turn, 'thread_read');
        }
      }
      if (!attempt.completed) {
        poll = state.time.setTimeout(() => {
          poll = undefined;
          check();
        }, INFERRED_COMPLETION_DELAY_MS);
      }
    });
  };
  const unsubscribe = lease.subscribe(() => {
    if (poll === undefined) check();
  });
  check();
  return () => {
    stopped = true;
    unsubscribe();
    stopRead?.();
    stopRead = null;
    if (deadline !== undefined) state.time.clearTimeout(deadline);
    if (poll !== undefined) state.time.clearTimeout(poll);
  };
}

async function waitForTurnResult(
  lease: AppServerSession,
  runtime: CodexProviderRuntime,
  state: CodexTurnState,
): Promise<CodexKernelResult> {
  const attempt = state.activeAttempt;
  const aborted = abortResultPromise(lease, runtime, state, attempt);
  const stopReconciliation = reconcileOpenItems(lease, state, attempt, runtime.onProviderTurnSettlement !== undefined);
  try {
    return await raceWithPromise(Promise.race([attempt.completion, aborted.promise]), lease.closed, (closed) =>
      transportClosedResult(runtime, attempt, closed),
    );
  } finally {
    stopReconciliation();
    aborted.cleanup();
  }
}

function isSuccessfulTurn(status: string | undefined): boolean {
  return status === undefined || status === 'completed';
}

function isAbortedTurn(status: string | undefined): boolean {
  return status === 'aborted' || status === 'cancelled' || status === 'canceled' || status === 'interrupted';
}

function terminalModel(state: CodexTurnState): { model?: string } {
  return state.selection === null ? {} : { model: state.selection.model };
}

function buildAbortedTerminal(state: CodexTurnState): Extract<ProviderEventBody, { kind: 'terminal' }> {
  const usage = normalizeCodexUsage(state.latestTokenCount);
  return {
    kind: 'terminal',
    terminal: buildJobTerminal({
      content: '',
      ...terminalModel(state),
      durationMs: state.time.now() - state.startedAt,
      outcome: { kind: 'aborted', reason: 'signal_abort' },
      usage,
    }),
    diagnostics: buildJobDiagnostics({}),
  };
}

function buildFailedTerminal(
  state: CodexTurnState,
  message: string,
  providerHostUnserviceable?: HostRef,
): Extract<ProviderEventBody, { kind: 'terminal' }> {
  const usage = normalizeCodexUsage(state.latestTokenCount);
  return {
    kind: 'terminal',
    terminal: buildJobTerminal({
      content: '',
      ...terminalModel(state),
      durationMs: state.time.now() - state.startedAt,
      outcome: {
        kind: 'provider_exit',
        code: CODEX_RPC_FAILURE_EXIT_CODE,
        note: buildProviderFailureMessage('Codex', message),
      },
      usage,
    }),
    diagnostics: buildJobDiagnostics({
      ...(providerHostUnserviceable === undefined
        ? {}
        : { warnings: [providerHostUnserviceableTerminalWarning(providerHostUnserviceable)] }),
    }),
  };
}

function buildCompletedTerminal(state: CodexTurnState, turn: Turn): Extract<ProviderEventBody, { kind: 'terminal' }> {
  const turnStatus = turn?.status;
  const turnFailed = !isSuccessfulTurn(turnStatus);
  const turnAborted = isAbortedTurn(turnStatus);
  const usage = normalizeCodexUsage(state.latestTokenCount);
  const errorMessage = state.finalErrorMessage ?? turnFailureMessage(turn, state.activeAttempt.terminalErrors);
  const failureNote = turnFailed
    ? (buildProviderFailureMessage('Codex', errorMessage, turnStatus) ?? 'Codex session driver reported a failed turn.')
    : undefined;

  return {
    kind: 'terminal',
    terminal: buildJobTerminal({
      content: state.lastAgentMessage,
      ...terminalModel(state),
      durationMs: state.time.now() - state.startedAt,
      outcome: codexTurnOutcome(turnAborted, turnFailed, failureNote),
      usage,
    }),
    diagnostics: buildJobDiagnostics({}),
  };
}

function codexTurnOutcome(turnAborted: boolean, turnFailed: boolean, failureNote: string | undefined) {
  if (turnAborted) {
    return { kind: 'aborted', reason: 'signal_abort' } as const;
  }

  if (turnFailed) {
    return { kind: 'provider_exit', code: CODEX_RPC_FAILURE_EXIT_CODE, note: failureNote ?? '' } as const;
  }

  return { kind: 'completed' } as const;
}

async function finishInvocation(
  state: CodexTurnState,
  result: CodexKernelResult,
  emit: (event: ProviderEventBody) => void,
): Promise<Extract<ProviderEventBody, { kind: 'terminal' | 'suspended' }> | null> {
  if (state.finalized) {
    return null;
  }
  state.finalized = true;
  if (result.kind !== 'suspended') emitUnreadSteers(state.activeAttempt, emit);

  if (result.kind === 'completed') {
    state.finalErrorMessage = turnFailureMessage(result.turn, result.attempt.terminalErrors);
    if (result.source === 'notification' || result.source === 'thread_read') {
      emitCodexRolloutArtifactHandleOnce(state, emit);
    }
    if (state.threadId !== null) {
      await checkpoint(state, state.threadId);
    }
    return buildCompletedTerminal(state, result.turn);
  }

  if (result.kind === 'suspended') {
    return { kind: 'suspended', reason: result.reason };
  }

  if (result.kind === 'reconciliation-exhausted') {
    return buildFailedTerminal(state, 'Open-item reconciliation exhausted; provider turn settlement owns cessation.');
  }

  if (result.kind === 'aborted') {
    if (!result.preserveRecoverySnapshot && state.threadId !== null) {
      await checkpoint(state, state.threadId);
    }
    return buildAbortedTerminal(state);
  }

  if (!result.preserveRecoverySnapshot && state.threadId !== null) {
    await checkpoint(state, state.threadId);
  }
  return buildFailedTerminal(state, result.message, result.providerHostUnserviceable);
}

async function retireAttempt(state: CodexTurnState, attempt: TurnAttempt): Promise<void> {
  clearCompletionTimer(state, attempt);
  attempt.lifecycle = 'settled';
  if (attempt.turnId !== null) {
    state.retiredControllerTurnIds.add(attempt.turnId);
  }
  attempt.bufferedNotifications.length = 0;
  if (state.threadId !== null) {
    await checkpoint(state, state.threadId);
  }
}

function emitFinalTurnProgress(result: CodexKernelResult, emit: (event: ProviderEventBody) => void): void {
  if (result.kind !== 'completed') {
    return;
  }
  if (recoverableTurnFailure(result.turn, result.attempt.terminalErrors) !== null) {
    return;
  }
  emitProgress(emit, `Turn ${result.turn.status ?? 'finished'}.`);
}

export const codexTurnKernel: Provider<
  CodexExecutionPlan,
  Extract<ProviderRuntime<CodexExecutionPlan>, { appServerSession: unknown }>
> = (request, runtime) =>
  streamProviderEvents<ProviderEventBody>(async (emitEvent) => {
    const lease = runtime.appServerSession;
    const state = createState(request, runtime);
    const emit = (event: ProviderEventBody): void => {
      if (event.kind === 'terminal' && state.threadId !== null) {
        emitEvent({
          ...event,
          diagnostics: {
            ...event.diagnostics,
            warnings: [
              ...(event.diagnostics.warnings ?? []),
              `Codex thread ${state.threadId} release is not yet confirmed; unsubscribe follows settlement observer close. The writer lock may remain until its host closes.`,
            ],
          },
        });
      } else {
        emitEvent(event);
      }
    };
    state.lease = lease;
    runtime.onProviderSteering?.(createSteeringPort(state));
    const clearNotificationBinding = lease.subscribe((message) => {
      applyNotification(state, message, emit);
    });
    let turnSettlement: ProviderTurnSettlement | null = null;
    let settlementTransferred = false;
    let cessation: ReturnType<typeof observeTurnCessation> | null = null;
    let cessationOwnsRelease = false;
    let releaseRequested = false;
    const releaseThread = (): void => {
      if (releaseRequested || state.threadId === null || state.threadOwnership === null) return;
      releaseRequested = true;
      void releaseCodexThread(
        lease,
        runtime.time,
        state.threadOwnership,
        Promise.all([state.steeringSettled, state.activeAttempt.interruptRequest]),
        runtime.onProviderDiagnostic ?? ((message) => emitProgress(emit, message)),
      );
    };

    try {
      await verifyCodexEffectiveTransport(lease, request.cwd);
      const catalog = await readCodexModelCatalog(lease);
      const selection = resolveCodexSelection(request, catalog);
      state.selection = selection;
      emitCatalogNotice(emit, selection, catalog);
      await initializeThread(request, runtime, lease, state, selection, emit);

      if (runtime.signal.aborted) {
        const terminal = await finishInvocation(state, { kind: 'aborted', reason: 'signal_abort' }, emit);
        if (terminal) emit(terminal);
        return;
      }

      if (state.threadId === null) {
        throw new Error('Codex thread id missing after initialization.');
      }
      const originalParams = mapTurnStartParams(request, selection, state.threadId, state.serviceTier);
      let params = originalParams;
      let continuationCount = 0;
      const recoveredFailures = new Set<RecoverableTurnFailure>();

      for (;;) {
        const attempt = state.activeAttempt;
        cessation = observeTurnCessation(lease, state.threadId, attempt);
        const started = await startTurn(runtime, lease, state, attempt, params, emit, cessation.recordStartResponse);
        if (runtime.onProviderTurnSettlement !== undefined && attempt.turnId !== null) {
          turnSettlement = observeCodexTurnSettlement(lease, runtime.time, state.threadId, attempt.turnId);
        }
        const result = started ?? (await waitForTurnResult(lease, runtime, state));

        const recoveryReason =
          result.kind === 'completed' ? recoverableTurnFailure(result.turn, result.attempt.terminalErrors) : null;
        if (
          result.kind === 'completed' &&
          result.attempt.turnId !== null &&
          recoveryReason !== null &&
          !recoveredFailures.has(recoveryReason)
        ) {
          turnSettlement?.close();
          turnSettlement = null;
          cessation.close();
          cessation = null;
          emitUnreadSteers(attempt, emit);
          await retireAttempt(state, attempt);
          emitProgress(
            emit,
            recoveryReason === 'serverOverloaded'
              ? 'Codex capacity reached; retrying the same thread (1/1).'
              : 'Codex policy check stopped the turn; retrying the same thread (1/1).',
          );
          if (runtime.signal.aborted) {
            const terminal = await finishInvocation(state, { kind: 'aborted', reason: 'signal_abort', attempt }, emit);
            if (terminal) emit(terminal);
            return;
          }
          recoveredFailures.add(recoveryReason);
          continuationCount += 1;
          state.activeAttempt = createAttempt(continuationCount);
          params = mapRecoveryContinuationTurnStartParams(originalParams, recoveryReason);
          continue;
        }

        emitFinalTurnProgress(result, emit);
        if (
          ((result.kind === 'completed' && result.source === 'inferred') ||
            result.kind === 'reconciliation-exhausted') &&
          turnSettlement !== null &&
          runtime.onProviderTurnSettlement !== undefined
        ) {
          const observer = turnSettlement;
          runtime.onProviderTurnSettlement({
            providerTurnId: observer.providerTurnId,
            settle: () => observer.settle(),
            close: () => {
              observer.close();
              releaseThread();
            },
          });
          settlementTransferred = true;
        }
        if (result.kind === 'suspended') {
          cessationOwnsRelease = true;
          const watch = cessation;
          const observer = turnSettlement;
          turnSettlement = null;
          const message = `Codex thread ${state.threadId} retained: turn cessation unconfirmed; its host or transport closing releases the writer lock.`;
          emitProgress(emit, message);
          try {
            runtime.onProviderDiagnostic?.(message);
          } catch {
            // Diagnostic delivery cannot hold execution ownership.
          }
          const observation = observer?.settle().then(
            (evidence) => {
              if (evidence !== null) watch.confirm();
              observer.close();
            },
            () => observer.close(),
          );
          void watch.ceased.then(async (confirmed) => {
            await observation;
            observer?.close();
            if (confirmed) releaseThread();
          });
        }
        const terminal = await finishInvocation(state, result, emit);
        if (terminal) emit(terminal);
        return;
      }
    } catch (error) {
      if (isCodexSessionUnavailable(error)) {
        throw error;
      }

      if (runtime.signal.aborted) {
        const terminal = await finishInvocation(
          state,
          { kind: 'aborted', reason: 'signal_abort', attempt: state.activeAttempt },
          emit,
        );
        if (terminal) emit(terminal);
        return;
      }

      if (error instanceof CodexThreadResumeRejectedError) {
        state.finalized = true;
        emit({
          kind: 'terminal',
          terminal: buildJobTerminal({
            content: '',
            ...terminalModel(state),
            durationMs: state.time.now() - state.startedAt,
            outcome: { kind: 'failed' },
          }),
          diagnostics: buildJobDiagnostics({}),
          failureCause: providerRequestFailed({ provider: 'codex', message: error.message }),
        });
        return;
      }

      const providerError = error instanceof ProviderHostUnserviceableResponseError ? error.providerCause : error;
      const terminal = await finishInvocation(
        state,
        {
          kind: 'failed',
          message: errorMessage(providerError),
          ...(error instanceof ProviderHostUnserviceableResponseError
            ? { providerHostUnserviceable: error.hostRef }
            : {}),
          attempt: state.activeAttempt,
        },
        emit,
      );
      if (terminal) emit(terminal);
    } finally {
      if (state.threadId === null && state.threadOwnership !== null) handoffFailedCodexResume(state.threadOwnership);
      if (state.activeAttempt.sequence === 0 && !state.activeAttempt.turnStartRequested)
        runtime.onProviderTurnNotSubmitted?.();
      clearCompletionTimer(state, state.activeAttempt);
      clearNotificationBinding();
      state.finalized = true;
      if (!cessationOwnsRelease) cessation?.close();
      if (!settlementTransferred && !cessationOwnsRelease) {
        turnSettlement?.close();
        releaseThread();
      }
    }
  });
