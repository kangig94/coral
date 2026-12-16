import { z } from 'zod';
import { raceTimeout } from '../../../infra/async.js';
import { errorMessage } from '../../../infra/error-format.js';
import { hashSortedEnv, sameBootstrapSignature, type ClaudeBootstrapSignature } from '../request-prep.js';
import { extractClaudeProgressMessage, formatToolProgress } from '../progress.js';
import { buildClaudeChildEnv } from './child-env.js';
import {
  ClaudeControllerCleanupHeldError,
  combineChildShutdownDispositions,
  heldChildShutdown,
  joinChildShutdownAttempt,
  observedChildShutdown,
} from './child-shutdown.js';
import {
  claudeControlRequestSubtypes,
  ndjsonSafeStringify,
  parseClaudePrintStdoutLine,
  type SDKAssistantMessage,
  type SDKControlInitializeRequest,
  type SDKControlInterruptRequest,
  type SDKControlResponse,
  type SDKControlSetMaxThinkingTokensRequest,
  type SDKControlSetModelRequest,
  type SDKPermissionRequestMessage,
  type SDKResultMessage,
  type SDKReplayUserMessage,
  type SDKSystemMessage,
} from './print-control-protocol.js';
import {
  CLAUDE_BROKER_BOOTSTRAP_MISMATCH_RPC_CODE,
  CLAUDE_BROKER_BUSY_RPC_CODE,
  CLAUDE_BROKER_CHILD_EXIT_RPC_CODE,
  CLAUDE_BROKER_STATE_RPC_CODE,
  ClaudeBrokerRpcError,
  ClaudeBrokerSendUnansweredError,
  isAutoAllowPermissionMode,
  readSessionId,
  systemProgressMessage,
  toBootstrapSignature,
  type TurnFailureDiagnostic,
  type TurnFailureDiagnosticReason,
  type SessionEnsureParams,
  type SessionEnsureResult,
  type SessionProbeParams,
  type SessionProbeResult,
  type TurnInterruptParams,
  type TurnInterruptResult,
  type TurnStartParams,
  type TurnStartResult,
  type TurnSendParams,
  type TurnSendResult,
} from './protocol.js';
import type {
  BrokerSessionController,
  ChildExit,
  ClaudeChildShutdownSubject,
  ControllerNotification,
  ControllerNotificationMap,
  ControllerShutdownDisposition,
  ControllerShutdownHold,
  PrintSessionControllerOptions,
} from './session-contract.js';

const DEFAULT_STDERR_RING_LIMIT = 16_384;
const CHILD_SHUTDOWN_GRACE_MS = 1_000;
const CHILD_SHUTDOWN_TIMEOUT_MS = 2_500;
const DEFAULT_CONTROL_REQUEST_TIMEOUT_MS = 60_000;
const FOLLOW_ON_START_TIMEOUT_MS = 30_000;
const FOLLOW_ON_SEPARATOR = '\n\n--- Message sent while the agent was finishing (jobs send) ---\n';
const aggregateUsageSchema = z.object({
  input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
  cache_read_input_tokens: z.number().int().nonnegative().optional(),
  cache_creation_input_tokens: z.number().int().nonnegative().optional(),
});
const assistantActivitySchema = z.object({
  message: z.object({
    content: z
      .array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string().min(1) }),
          z.object({ type: z.literal('thinking'), thinking: z.string().min(1) }),
          z.object({ type: z.literal('tool_use'), name: z.string().min(1), input: z.record(z.string(), z.unknown()) }),
        ]),
      )
      .min(1),
  }),
});
const followOnInitSchema = z.object({
  type: z.literal('system'),
  subtype: z.literal('init'),
  session_id: z.string().min(1),
  model: z.string().min(1),
});
type ResultSegment = ControllerNotificationMap['turn/completed'];

type ControlRequestPayload =
  | SDKControlInitializeRequest
  | SDKControlInterruptRequest
  | SDKControlSetModelRequest
  | SDKControlSetMaxThinkingTokensRequest;

type PendingControlRequest = {
  subtype: ControlRequestPayload['subtype'];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cancel: () => void;
};

type ActiveTurnState = {
  brokerTurnId: string;
  prompt: string;
  startedAt: number;
  userMessageSent: boolean;
  interruptRequested: boolean;
  interruptSent: boolean;
  model: string | null;
  initialPromptId: string;
  initialPromptObserved: boolean;
  pendingSends: Map<string, { text: string; state: 'pending' | 'cancellation-pending' | 'consumed' }>;
  phase: 'active' | 'awaiting-follow-on' | 'stopping';
  segments: ResultSegment[];
  followOnTimer: unknown | null;
  cleanupReason: 'cancelled' | 'follow-on-expired' | null;
};

type ControllerSessionEnsureResult = Omit<SessionEnsureResult, 'brokerSessionKey'>;
type ControllerSessionProbeResult = Omit<SessionProbeResult, 'brokerSessionKey'>;
type ControllerTurnStartResult = Omit<TurnStartResult, 'brokerSessionKey'>;
type ControllerSessionProbeParams = Omit<SessionProbeParams, 'brokerSessionKey'>;
type ControllerTurnStartParams = Omit<TurnStartParams, 'brokerSessionKey'>;
type ControllerTurnInterruptParams = Omit<TurnInterruptParams, 'brokerSessionKey'>;

type ChildBinding = {
  subject: ClaudeChildShutdownSubject;
  child: Awaited<ReturnType<PrintSessionControllerOptions['spawnChild']>>;
  closed: Promise<ChildExit>;
  closedObserved: boolean;
  shutdownAttempt: Promise<ControllerShutdownDisposition> | null;
  expectedExit: boolean;
  stopOutput: () => void;
  dispose: () => void;
};

export class PrintSessionController implements BrokerSessionController {
  private readonly spawnChild: PrintSessionControllerOptions['spawnChild'];
  private readonly onTurnStarted: PrintSessionControllerOptions['onTurnStarted'];
  private readonly stderrLimit: number;
  private readonly ids: PrintSessionControllerOptions['ids'];
  private readonly now: PrintSessionControllerOptions['now'];
  private readonly controlRequestTimer: PrintSessionControllerOptions['controlRequestTimer'];
  private readonly controlRequestTimeoutMs: number;
  private readonly onUnexpectedExit: (() => void) | undefined;
  private readonly onShutdownHeld: PrintSessionControllerOptions['onShutdownHeld'];
  private readonly notificationHandlers = new Set<(notification: ControllerNotification) => void>();
  private readonly pendingControlRequests = new Map<string, PendingControlRequest>();

  private childBinding: ChildBinding | null = null;
  private readonly unsettledChildBindings = new Set<ChildBinding>();
  private bootstrapSignature: ClaudeBootstrapSignature | null = null;
  private bootstrapConfig: Omit<SessionEnsureParams, 'brokerSessionKey'> | null = null;
  private controllerEnvHash: string | null = null;
  private ensurePromise: Promise<ControllerSessionEnsureResult> | null = null;
  private initialized = false;
  private bootstrapEstablished = false;
  private latestSessionId: string | null = null;
  private activeTurn: ActiveTurnState | null = null;
  private stderrRing = '';
  private shuttingDown = false;
  private defaultModel: string | null = null;
  private childGeneration = 0;
  private failedBootstrapCleanup: ControllerShutdownHold | null = null;

  constructor(options: PrintSessionControllerOptions) {
    this.spawnChild = options.spawnChild;
    this.onTurnStarted = options.onTurnStarted;
    this.stderrLimit = options.stderrLimit ?? DEFAULT_STDERR_RING_LIMIT;
    this.ids = options.ids;
    this.now = options.now;
    this.controlRequestTimer = options.controlRequestTimer;
    this.controlRequestTimeoutMs = options.controlRequestTimeoutMs ?? DEFAULT_CONTROL_REQUEST_TIMEOUT_MS;
    this.onUnexpectedExit = options.onUnexpectedExit;
    this.onShutdownHeld = options.onShutdownHeld;
  }

  subscribeNotifications(handler: (notification: ControllerNotification) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  async sessionEnsure(params: Omit<SessionEnsureParams, 'brokerSessionKey'>): Promise<ControllerSessionEnsureResult> {
    const signature = toBootstrapSignature(params);
    const controllerEnvHash = hashSortedEnv(buildClaudeChildEnv(params.controllerEnv));
    this.assertCompatibility(signature, controllerEnvHash);

    if (this.ensurePromise) {
      return this.ensurePromise;
    }

    if (this.childBinding && this.initialized) {
      return this.snapshot();
    }

    const ensurePromise = this.ensureInitializedSession(params, signature, controllerEnvHash);
    this.ensurePromise = ensurePromise;

    try {
      return await ensurePromise;
    } finally {
      if (this.ensurePromise === ensurePromise) {
        this.ensurePromise = null;
      }
    }
  }

  async sessionProbe(params: ControllerSessionProbeParams = {}): Promise<ControllerSessionProbeResult> {
    const conversationRef = this.currentConversationRef();
    if (this.bootstrapSignature === null) {
      return {
        status: 'missing',
        bootstrapSignature: null,
        sessionId: null,
        conversationRef: null,
        activeTurnId: null,
      };
    }

    if (params.conversationRef !== undefined && params.conversationRef !== conversationRef) {
      return {
        status: 'missing',
        bootstrapSignature: this.bootstrapSignature,
        sessionId: this.latestSessionId,
        conversationRef,
        activeTurnId: this.activeTurn?.brokerTurnId ?? null,
      };
    }

    return {
      status: this.childBinding ? 'available' : 'unavailable',
      bootstrapSignature: this.bootstrapSignature,
      sessionId: this.latestSessionId,
      conversationRef,
      activeTurnId: this.activeTurn?.brokerTurnId ?? null,
    };
  }

  async turnStart(params: ControllerTurnStartParams): Promise<ControllerTurnStartResult> {
    if (!this.childBinding || !this.initialized || this.bootstrapSignature === null) {
      throw new ClaudeBrokerRpcError(
        CLAUDE_BROKER_STATE_RPC_CODE,
        'Claude broker session is not initialized. Call session/ensure first.',
        this.errorData(),
      );
    }

    if (this.activeTurn !== null) {
      throw new ClaudeBrokerRpcError(CLAUDE_BROKER_BUSY_RPC_CODE, 'Claude broker is busy.', this.errorData());
    }

    const turn: ActiveTurnState = {
      brokerTurnId: params.brokerTurnId,
      prompt: params.prompt,
      startedAt: this.now(),
      userMessageSent: false,
      interruptRequested: false,
      interruptSent: false,
      model: this.defaultModel,
      initialPromptId: this.ids.uuid(),
      initialPromptObserved: false,
      pendingSends: new Map(),
      phase: 'active',
      segments: [],
      followOnTimer: null,
      cleanupReason: null,
    };
    this.activeTurn = turn;

    try {
      this.writeChild({
        type: 'user',
        uuid: turn.initialPromptId,
        message: {
          role: 'user',
          content: params.prompt,
        },
        parent_tool_use_id: null,
        session_id: this.latestSessionId ?? undefined,
      });
      turn.userMessageSent = true;

      if (turn.interruptRequested) {
        await this.issueInterrupt(turn);
      }

      await this.onTurnStarted?.({ brokerTurnId: turn.brokerTurnId });

      return {
        brokerTurnId: params.brokerTurnId,
        sessionId: this.latestSessionId,
        conversationRef: this.currentConversationRef(),
      };
    } catch (error) {
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
      throw this.asRpcError(error, 'Failed to start Claude turn.');
    }
  }

  async turnSend(params: Omit<TurnSendParams, 'brokerSessionKey'>): Promise<TurnSendResult> {
    const turn = this.activeTurn;
    if (
      turn === null ||
      turn.brokerTurnId !== params.brokerTurnId ||
      turn.interruptRequested ||
      turn.phase !== 'active' ||
      this.shuttingDown
    ) {
      return { state: 'refused', code: 'turn_ended', reason: 'The Claude print turn is not active.' };
    }
    if (!turn.userMessageSent || this.childBinding === null) {
      return { state: 'refused', code: 'turn_not_started', reason: 'The Claude print turn has not started.' };
    }
    if (params.clientMessageId === turn.initialPromptId) {
      return { state: 'refused', code: 'provider_rejected', reason: 'The message id belongs to the initial prompt.' };
    }
    turn.pendingSends.set(params.clientMessageId, { text: params.text, state: 'pending' });
    try {
      this.writeChild({
        type: 'user',
        uuid: params.clientMessageId,
        message: { role: 'user', content: params.text },
      });
    } catch (error) {
      throw new ClaudeBrokerSendUnansweredError(error);
    }
    return { state: 'delivered' };
  }

  async turnInterrupt(params: ControllerTurnInterruptParams): Promise<TurnInterruptResult> {
    const turn = this.activeTurn;
    if (turn === null) {
      return {
        brokerTurnId: params.brokerTurnId,
        interrupted: false,
      };
    }

    if (params.brokerTurnId !== turn.brokerTurnId) {
      return {
        brokerTurnId: turn.brokerTurnId,
        interrupted: false,
      };
    }

    turn.interruptRequested = true;
    turn.phase = 'stopping';
    this.clearFollowOnDeadline(turn);
    if (!turn.initialPromptObserved || this.unreadSendIds(turn).length > 0 || turn.cleanupReason !== null) {
      this.stopAggregate(turn, 'cancelled');
    } else if (turn.userMessageSent) {
      await this.issueInterrupt(turn);
    }

    return {
      brokerTurnId: turn.brokerTurnId,
      interrupted: true,
    };
  }

  hasActiveTurn(): boolean {
    return this.activeTurn !== null;
  }

  hasLiveController(): boolean {
    return this.childBinding !== null;
  }

  canEvictReachableIdleController(): boolean {
    return this.activeTurn === null && this.currentConversationRef() !== null;
  }

  async shutdown(): Promise<ControllerShutdownDisposition> {
    this.shuttingDown = true;
    if (this.activeTurn !== null) this.clearFollowOnDeadline(this.activeTurn);
    const childBindings = [...this.unsettledChildBindings];
    if (childBindings.length === 0) {
      return observedChildShutdown([]);
    }

    this.initialized = false;
    this.rejectPendingControlRequests(
      new ClaudeBrokerRpcError(CLAUDE_BROKER_STATE_RPC_CODE, 'Claude broker is shutting down.', this.errorData()),
    );
    const dispositions = await Promise.all(childBindings.map((binding) => this.terminateChildBinding(binding)));
    return combineChildShutdownDispositions(dispositions, () => this.shutdown());
  }

  private async ensureInitializedSession(
    params: Omit<SessionEnsureParams, 'brokerSessionKey'>,
    signature: ClaudeBootstrapSignature,
    controllerEnvHash: string,
  ): Promise<ControllerSessionEnsureResult> {
    if (this.failedBootstrapCleanup !== null) {
      const cleanup = await this.failedBootstrapCleanup.retry();
      if (cleanup.kind !== 'observed-absent') {
        this.failedBootstrapCleanup = cleanup;
        throw new ClaudeBrokerRpcError(
          CLAUDE_BROKER_STATE_RPC_CODE,
          'Claude session bootstrap cleanup is held until the prior child is observed absent.',
          this.errorData({
            cleanupDisposition: cleanup.kind,
            observation: cleanup.observation,
            operatorExit: { kind: 'retry-session-ensure' },
          }),
        );
      }
      this.failedBootstrapCleanup = null;
    }

    if (!this.childBinding) {
      this.latestSessionId = params.conversationRef ?? this.latestSessionId;
      this.bootstrapSignature = signature;
      this.controllerEnvHash = controllerEnvHash;
      this.defaultModel = params.model ?? this.defaultModel;
      this.bootstrapConfig = {
        ...params,
      };
      await this.attachNewChild(params, signature);
    }

    if (!this.initialized) {
      try {
        await this.sendControlRequest({
          subtype: claudeControlRequestSubtypes.initialize,
        });
        this.initialized = true;
        this.bootstrapEstablished = true;
      } catch (error) {
        const cleanup = await this.resetFailedBootstrap();
        const rpcError = this.asRpcError(error, 'Claude session bootstrap failed.');
        if (cleanup.kind !== 'observed-absent') {
          this.failedBootstrapCleanup = cleanup;
          throw new ClaudeControllerCleanupHeldError(rpcError, cleanup);
        }
        throw rpcError;
      }
    }

    return this.snapshot();
  }

  private async attachNewChild(
    params: Omit<SessionEnsureParams, 'brokerSessionKey'>,
    signature: ClaudeBootstrapSignature,
  ): Promise<void> {
    const conversationRef =
      this.bootstrapConfig?.conversationRef ?? params.conversationRef ?? this.latestSessionId ?? undefined;
    const child = await this.spawnChild({
      cwd: signature.cwd,
      ...(conversationRef === undefined ? {} : { conversationRef }),
      resume: params.resumeExisting === true,
      systemPrompt: params.systemPrompt,
      permissionMode: params.permissionMode,
      model: params.model,
      effort: params.effort,
      env: buildClaudeChildEnv(this.bootstrapConfig?.controllerEnv ?? params.controllerEnv),
    });

    const offStdout = child.onStdoutLine((line) => {
      this.handleChildLine(line);
    });
    let resolveClosed!: (event: ChildExit) => void;
    const closed = new Promise<ChildExit>((resolve) => {
      resolveClosed = resolve;
    });
    const generation = ++this.childGeneration;
    // eslint-disable-next-line prefer-const
    let binding!: ChildBinding;
    const offExit = child.onExit((event) => {
      resolveClosed(event);
      this.handleChildExit(binding, event);
    });
    const offStderr = child.onStderrChunk?.((chunk) => {
      this.captureStderr(chunk);
    });

    binding = {
      subject: { kind: 'claude-child', controller: 'print', generation },
      child,
      closed,
      closedObserved: false,
      shutdownAttempt: null,
      expectedExit: false,
      stopOutput: () => {
        offStdout();
        offStderr?.();
      },
      dispose: () => {
        offStdout();
        offExit();
        offStderr?.();
      },
    };
    this.unsettledChildBindings.add(binding);
    this.childBinding = binding;
    this.initialized = false;
  }

  private waitForChildExit(closed: Promise<ChildExit>, timeoutMs: number): Promise<boolean> {
    return raceTimeout(closed, timeoutMs);
  }

  private handleChildLine(line: string): void {
    const message = parseClaudePrintStdoutLine(line);
    if (message === null) {
      return;
    }

    if (message.type === 'result' && this.activeTurn?.initialPromptObserved) {
      this.clearFollowOnDeadline(this.activeTurn);
      if (this.activeTurn.phase !== 'stopping') this.activeTurn.phase = 'awaiting-follow-on';
    }
    this.maybeUpdateSessionId(readSessionId(message));

    switch (message.type) {
      case 'keep_alive':
        return;
      case 'control_response':
        this.handleControlResponse(message);
        return;
      case 'control_request':
        this.handlePermissionRequest(message);
        return;
      case 'assistant':
        this.handleAssistantMessage(message);
        return;
      case 'user':
        this.handleReplayUserMessage(message);
        return;
      case 'system':
        this.handleSystemMessage(message);
        return;
      case 'result':
        this.handleResultMessage(message);
        return;
    }
  }

  private handleControlResponse(message: SDKControlResponse): void {
    const pending = this.pendingControlRequests.get(message.response.request_id);
    if (!pending) {
      return;
    }

    this.pendingControlRequests.delete(message.response.request_id);
    if (message.response.subtype === 'error') {
      pending.reject(
        new ClaudeBrokerRpcError(
          CLAUDE_BROKER_STATE_RPC_CODE,
          message.response.error ?? 'Claude control request failed.',
          this.errorData({
            pendingSubtype: pending.subtype,
          }),
        ),
      );
      return;
    }

    pending.resolve(message.response.response ?? {});
  }

  private handlePermissionRequest(message: SDKPermissionRequestMessage): void {
    const turn = this.activeTurn;
    if (!this.bootstrapSignature) {
      try {
        this.writePermissionResponse(message, 'deny');
      } catch (error) {
        const rpcError = this.asRpcError(error, 'Failed to deny Claude tool request.');
        if (turn) {
          this.failActiveTurn(turn, rpcError.message, 'internal-error');
        }
      }
      return;
    }

    if (!isAutoAllowPermissionMode(this.bootstrapSignature.permissionMode)) {
      if (turn) {
        this.emitTurnProgress(
          turn.brokerTurnId,
          `Claude requested ${message.request.tool_name} permission; denied because print transport cannot prompt interactively in ${this.bootstrapSignature.permissionMode} mode.`,
        );
      }
      try {
        this.writePermissionResponse(message, 'deny');
      } catch (error) {
        const rpcError = this.asRpcError(error, 'Failed to deny Claude tool request.');
        if (turn) {
          this.failActiveTurn(turn, rpcError.message, 'internal-error');
        }
      }
      return;
    }

    if (turn) {
      this.emitTurnProgress(
        turn.brokerTurnId,
        formatToolProgress(message.request.tool_name, message.request.input, this.bootstrapSignature.cwd),
      );
    }

    try {
      this.writePermissionResponse(message, 'allow');
    } catch (error) {
      const rpcError = this.asRpcError(error, 'Failed to auto-allow Claude tool request.');
      if (turn) {
        this.failActiveTurn(turn, rpcError.message, 'internal-error');
      }
    }
  }

  private writePermissionResponse(message: SDKPermissionRequestMessage, behavior: 'allow' | 'deny'): void {
    this.writeChild({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: message.request_id,
        response: {
          behavior,
        },
      },
    });
  }

  private handleAssistantMessage(message: SDKAssistantMessage): void {
    if (message.message.model) {
      this.defaultModel = message.message.model;
      if (this.activeTurn) {
        this.activeTurn.model = message.message.model;
      }
    }

    if (this.activeTurn === null || !this.activeTurn.initialPromptObserved || !this.bootstrapSignature) {
      return;
    }

    const progressMessage = extractClaudeProgressMessage(message, this.bootstrapSignature.cwd);
    if (assistantActivitySchema.safeParse(message).success) this.observeFollowOnActivity(this.activeTurn);
    if (!progressMessage) {
      return;
    }

    this.emitTurnProgress(this.activeTurn.brokerTurnId, progressMessage);
  }

  private handleSystemMessage(message: SDKSystemMessage): void {
    if (this.activeTurn !== null && followOnInitSchema.safeParse(message).success) {
      this.observeFollowOnActivity(this.activeTurn);
    }
    if (message.subtype === 'init' && typeof message.model === 'string') {
      this.defaultModel = message.model;
      if (this.activeTurn) {
        this.activeTurn.model = message.model;
      }
    }

    if (this.activeTurn === null) {
      return;
    }

    const progressMessage = systemProgressMessage(message);
    if (!progressMessage) {
      return;
    }

    this.emitTurnProgress(this.activeTurn.brokerTurnId, progressMessage);
  }

  private handleReplayUserMessage(message: SDKReplayUserMessage): void {
    const turn = this.activeTurn;
    if (turn === null) return;
    if (message.uuid === turn.initialPromptId) {
      turn.initialPromptObserved = true;
      return;
    }
    const sent = turn.pendingSends.get(message.uuid);
    if (sent === undefined || sent.state === 'consumed') return;
    sent.state = 'consumed';
    this.observeFollowOnActivity(turn);
    this.emitTurnProgress(turn.brokerTurnId, `Sent message ${message.uuid} read by the agent`);
  }

  private handleResultMessage(message: SDKResultMessage): void {
    const turn = this.activeTurn;
    if (turn === null || !turn.initialPromptObserved) {
      return;
    }

    const completed: ResultSegment = {
      brokerTurnId: turn.brokerTurnId,
      sessionId: this.latestSessionId,
      conversationRef: this.currentConversationRef(),
      result: typeof message.result === 'string' ? message.result : '',
      model: typeof message.model === 'string' ? message.model : turn.model,
      durationMs: message.duration_ms ?? null,
      numTurns: message.num_turns ?? null,
      costUsd: this.executionCostUsd(message),
      usage: message.usage,
      isError: message.is_error === true,
      subtype: typeof message.subtype === 'string' ? message.subtype : null,
      errors: Array.isArray(message.errors)
        ? message.errors.filter((value): value is string => typeof value === 'string')
        : undefined,
    };

    turn.segments.push(completed);
    if (turn.phase === 'stopping' && turn.cleanupReason !== null) return;
    if (this.unreadSendIds(turn).length > 0) {
      this.finishResultWithUnconsumedSends(turn);
      return;
    }
    this.completeTurnResult(turn, this.aggregateResult(turn));
  }

  /**
   * A resumed `claude -p` reports the conversation's cumulative `total_cost_usd`, while its `usage` tokens are
   * per run (measured on Claude Code 2.1.345: three runs of one session reported 0.00427, 0.00854, 0.00890 and
   * output tokens 5, 4, 5). The result does not say whether a total was restored
   * (https://code.claude.com/docs/en/agent-sdk/cost-tracking), so a resumed run's cost may not be recorded as
   * this execution's cost.
   */
  private executionCostUsd(message: SDKResultMessage): number | null {
    if (this.bootstrapConfig?.resumeExisting === true) return null;
    return typeof message.total_cost_usd === 'number' ? message.total_cost_usd : null;
  }

  private finishResultWithUnconsumedSends(turn: ActiveTurnState): void {
    turn.phase = 'awaiting-follow-on';
    this.emitTurnProgress(
      turn.brokerTurnId,
      'Message arrived while the agent was finishing; awaiting a follow-up turn',
    );
    turn.followOnTimer = this.controlRequestTimer.schedule(() => {
      turn.followOnTimer = null;
      if (this.activeTurn !== turn || turn.phase !== 'awaiting-follow-on') return;
      this.stopAggregate(turn, 'follow-on-expired');
    }, FOLLOW_ON_START_TIMEOUT_MS);
  }

  private observeFollowOnActivity(turn: ActiveTurnState): void {
    if (turn.phase !== 'awaiting-follow-on') return;
    this.clearFollowOnDeadline(turn);
    turn.phase = 'active';
  }

  private clearFollowOnDeadline(turn: ActiveTurnState): void {
    if (turn.followOnTimer === null) return;
    this.controlRequestTimer.cancel(turn.followOnTimer);
    turn.followOnTimer = null;
  }

  private unreadSendIds(turn: ActiveTurnState): string[] {
    return [...turn.pendingSends].filter(([, send]) => send.state !== 'consumed').map(([id]) => id);
  }

  private aggregateResult(turn: ActiveTurnState): ResultSegment {
    const last = turn.segments.at(-1);
    if (last === undefined) {
      return {
        brokerTurnId: turn.brokerTurnId,
        sessionId: this.latestSessionId,
        conversationRef: this.currentConversationRef(),
        result: '',
        model: turn.model,
        durationMs: null,
        numTurns: null,
        costUsd: null,
        usage: undefined,
        isError: false,
        subtype: null,
      };
    }
    if (turn.pendingSends.size === 0) return last;
    const usage: Record<string, number> = {};
    const segmentUsage = turn.segments.map((segment) => aggregateUsageSchema.safeParse(segment.usage));
    for (const field of [
      'input_tokens',
      'output_tokens',
      'cache_read_input_tokens',
      'cache_creation_input_tokens',
    ] as const) {
      const total = sumAvailable(segmentUsage.map((parsed) => (parsed.success ? parsed.data[field] : undefined)));
      if (total !== null) usage[field] = total;
    }
    // Claude Code 2.1.302: tokens/turns/wall duration are per result; cost is cumulative.
    // Evidence: tests/unit/providers/claude/appserver/fixtures/haiku-follow-on-2.1.302.jsonl.
    return {
      ...last,
      result: turn.segments.map((segment) => segment.result).join(FOLLOW_ON_SEPARATOR),
      usage,
      costUsd: turn.segments.every((segment) => availableCounter(segment.costUsd)) ? last.costUsd : null,
      numTurns: sumAvailable(turn.segments.map((segment) => segment.numTurns)),
      durationMs: sumAvailable(turn.segments.map((segment) => segment.durationMs)),
    };
  }

  private emitAggregateAccounting(turn: ActiveTurnState, completed: ResultSegment): void {
    if (turn.segments.length <= 1) return;
    this.emitTurnProgress(
      turn.brokerTurnId,
      `Claude follow-on aggregate: ${turn.segments.length} result segments; turns=${completed.numTurns ?? 'unavailable'}`,
    );
  }

  private stopAggregate(turn: ActiveTurnState, reason: 'cancelled' | 'follow-on-expired'): void {
    turn.phase = 'stopping';
    this.clearFollowOnDeadline(turn);
    if (turn.cleanupReason !== null) return;
    turn.cleanupReason = reason;
    for (const send of turn.pendingSends.values()) {
      if (send.state === 'pending') send.state = 'cancellation-pending';
    }
    const binding = this.childBinding;
    void this.settleAggregateShutdown(turn, binding);
  }

  private async settleAggregateShutdown(turn: ActiveTurnState, binding: ChildBinding | null): Promise<void> {
    if (binding !== null) {
      const disposition = await this.terminateChildBinding(binding);
      if (disposition.kind !== 'observed-absent') {
        let accepted = false;
        try {
          const acceptance = this.onShutdownHeld?.(disposition);
          accepted = acceptance?.kind === 'accepted' && acceptance.owner === 'broker-session-pool';
        } catch (error) {
          this.emitTurnProgress(
            turn.brokerTurnId,
            `Claude child cleanup remains owned until absence: ${errorMessage(error)}`,
          );
        }
        if (!accepted) await disposition.settled;
        binding.stopOutput();
      }
    }
    if (this.activeTurn !== turn) return;
    for (const id of this.unreadSendIds(turn)) {
      this.emitTurnProgress(
        turn.brokerTurnId,
        turn.cleanupReason === 'cancelled' || turn.interruptRequested
          ? `Sent message ${id} was not read before cancellation`
          : `Sent message ${id} was not read: the follow-up turn did not start`,
      );
    }
    const completed = this.aggregateResult(turn);
    this.completeTurnResult(
      turn,
      turn.cleanupReason === 'cancelled' || turn.interruptRequested ? { ...completed, cancelled: true } : completed,
    );
  }

  private completeTurnResult(turn: ActiveTurnState, completed: ResultSegment): void {
    if (this.activeTurn !== turn) return;
    this.clearFollowOnDeadline(turn);
    this.emitAggregateAccounting(turn, completed);
    if (turn.pendingSends.size === 0) this.activeTurn = null;
    this.emitNotification({ method: 'turn/completed', params: completed });
    if (this.activeTurn === turn) this.activeTurn = null;
  }

  private handleChildExit(binding: ChildBinding, event: ChildExit): void {
    binding.closedObserved = true;
    this.unsettledChildBindings.delete(binding);
    binding.dispose();
    if (this.childBinding === binding) {
      this.childBinding = null;
      this.initialized = false;
    }

    if (this.shuttingDown || binding.expectedExit) {
      this.clearPendingControlRequests();
      return;
    }

    const exitError = this.childExitError(event);
    this.rejectPendingControlRequests(exitError);

    const turn = this.activeTurn;
    if (turn) {
      this.clearFollowOnDeadline(turn);
      for (const id of this.unreadSendIds(turn)) {
        this.emitTurnProgress(turn.brokerTurnId, `Sent message ${id} was not read before the child exited`);
      }
      this.emitAggregateAccounting(turn, this.aggregateResult(turn));
      this.emitTurnFailure(turn, exitError.message, 'child-exit');
      this.activeTurn = null;
    }

    this.onUnexpectedExit?.();
  }

  private maybeUpdateSessionId(sessionId: string | null): void {
    if (sessionId === null || sessionId === this.latestSessionId) {
      return;
    }

    this.latestSessionId = sessionId;
    if (this.bootstrapConfig) {
      this.bootstrapConfig = {
        ...this.bootstrapConfig,
        conversationRef: sessionId,
      };
    }
    if (this.bootstrapSignature) {
      this.emitNotification({
        method: 'session/updated',
        params: {
          bootstrapSignature: this.bootstrapSignature,
          sessionId,
          conversationRef: sessionId,
        },
      });
    }
  }

  private async sendControlRequest(request: ControlRequestPayload): Promise<unknown> {
    if (!this.childBinding) {
      throw new ClaudeBrokerRpcError(CLAUDE_BROKER_STATE_RPC_CODE, 'Claude child is unavailable.', this.errorData());
    }

    const requestId = this.ids.uuid();
    let timeout: unknown | null = null;
    const cancelTimeout = (): void => {
      if (timeout !== null) {
        this.controlRequestTimer.cancel(timeout);
        timeout = null;
      }
    };
    const responsePromise = new Promise<unknown>((resolve, reject) => {
      this.pendingControlRequests.set(requestId, {
        subtype: request.subtype,
        resolve: (value) => {
          cancelTimeout();
          resolve(value);
        },
        reject: (error) => {
          cancelTimeout();
          reject(error);
        },
        cancel: cancelTimeout,
      });
      if (this.controlRequestTimeoutMs > 0) {
        timeout = this.controlRequestTimer.schedule(() => {
          const pending = this.pendingControlRequests.get(requestId);
          if (!pending) {
            return;
          }
          this.pendingControlRequests.delete(requestId);
          pending.reject(
            new ClaudeBrokerRpcError(
              CLAUDE_BROKER_STATE_RPC_CODE,
              `Claude control request ${request.subtype} timed out after ${this.controlRequestTimeoutMs}ms.`,
              this.errorData({
                pendingSubtype: request.subtype,
              }),
            ),
          );
        }, this.controlRequestTimeoutMs);
      }
    });

    try {
      this.writeChild({
        type: 'control_request',
        request_id: requestId,
        request,
      });
    } catch (error) {
      this.pendingControlRequests.delete(requestId);
      cancelTimeout();
      throw error;
    }

    return responsePromise;
  }

  private async issueInterrupt(turn: ActiveTurnState): Promise<void> {
    if (turn.interruptSent || !turn.userMessageSent) {
      return;
    }

    turn.interruptSent = true;
    try {
      await this.sendControlRequest({
        subtype: claudeControlRequestSubtypes.interrupt,
      });
    } catch (error) {
      turn.interruptSent = false;
      throw error;
    }
  }

  private writeChild(message: unknown): void {
    if (!this.childBinding) {
      throw new ClaudeBrokerRpcError(CLAUDE_BROKER_STATE_RPC_CODE, 'Claude child is unavailable.', this.errorData());
    }

    try {
      this.childBinding.child.writeLine(ndjsonSafeStringify(message));
    } catch (error) {
      throw this.asRpcError(error, 'Failed to write to Claude child.');
    }
  }

  private assertCompatibility(signature: ClaudeBootstrapSignature, controllerEnvHash: string): void {
    if (this.bootstrapSignature === null || this.controllerEnvHash === null) {
      return;
    }

    if (sameBootstrapSignature(this.bootstrapSignature, signature) && this.controllerEnvHash === controllerEnvHash) {
      return;
    }

    throw new ClaudeBrokerRpcError(
      CLAUDE_BROKER_BOOTSTRAP_MISMATCH_RPC_CODE,
      'Claude broker controller compatibility mismatch.',
      this.errorData({
        expected: {
          bootstrapSignature: this.bootstrapSignature,
          envHash: this.controllerEnvHash,
        },
        actual: {
          bootstrapSignature: signature,
          envHash: controllerEnvHash,
        },
      }),
    );
  }

  private snapshot(): ControllerSessionEnsureResult {
    if (this.bootstrapSignature === null) {
      throw new ClaudeBrokerRpcError(
        CLAUDE_BROKER_STATE_RPC_CODE,
        'Claude broker session has not been bootstrapped.',
        this.errorData(),
      );
    }

    return {
      bootstrapSignature: this.bootstrapSignature,
      sessionId: this.latestSessionId,
      conversationRef: this.currentConversationRef(),
      activeTurnId: this.activeTurn?.brokerTurnId ?? null,
      initialized: this.initialized,
    };
  }

  private currentConversationRef(): string | null {
    return this.latestSessionId ?? this.bootstrapConfig?.conversationRef ?? null;
  }

  private buildTurnProgress(brokerTurnId: string, message: string): ControllerNotificationMap['turn/progress'] {
    return {
      brokerTurnId,
      message,
      sessionId: this.latestSessionId,
      conversationRef: this.currentConversationRef(),
    };
  }

  private emitTurnProgress(brokerTurnId: string, message: string): void {
    this.emitNotification({
      method: 'turn/progress',
      params: this.buildTurnProgress(brokerTurnId, message),
    });
  }

  private emitTurnFailure(turn: ActiveTurnState, message: string, reason: TurnFailureDiagnosticReason): void {
    const completed = turn.pendingSends.size === 0 ? null : this.aggregateResult(turn);
    this.emitNotification({
      method: 'turn/failed',
      params: {
        brokerTurnId: turn.brokerTurnId,
        sessionId: this.latestSessionId,
        conversationRef: this.currentConversationRef(),
        diagnostic: this.buildTurnFailureDiagnostic(turn, reason),
        ...(completed === null
          ? {}
          : {
              result: completed.result,
              model: completed.model,
              durationMs: completed.durationMs,
              usage: completed.usage,
              costUsd: completed.costUsd,
            }),
        message,
      },
    });
  }

  private failActiveTurn(turn: ActiveTurnState, message: string, reason: TurnFailureDiagnosticReason): void {
    if (this.activeTurn !== turn) {
      return;
    }
    this.clearFollowOnDeadline(turn);
    this.activeTurn = null;
    this.emitTurnFailure(turn, message, reason);
  }

  private buildTurnFailureDiagnostic(
    turn: ActiveTurnState,
    reason: TurnFailureDiagnosticReason,
  ): TurnFailureDiagnostic {
    return {
      reason,
      phase: 'terminal',
      idleMs: Math.max(0, this.now() - turn.startedAt),
      attempts: 1,
      childOutputTail: this.stderrRing,
      transcriptTail: '',
      sessionId: nonEmptyOrNull(this.latestSessionId),
      conversationRef: nonEmptyOrNull(this.currentConversationRef()),
    };
  }

  private captureStderr(chunk: string): void {
    this.stderrRing = appendRingBuffer(this.stderrRing, chunk, this.stderrLimit);
  }

  private rejectPendingControlRequests(error: Error): void {
    for (const pending of this.pendingControlRequests.values()) {
      pending.reject(error);
    }
    this.pendingControlRequests.clear();
  }

  private clearPendingControlRequests(): void {
    for (const pending of this.pendingControlRequests.values()) {
      pending.cancel();
    }
    this.pendingControlRequests.clear();
  }

  private childExitError(event: ChildExit): Error {
    if (event.error) {
      return this.asRpcError(event.error, `Claude child failed: ${event.error.message}`);
    }

    const detail =
      event.signal !== null
        ? `Claude child exited unexpectedly (signal ${event.signal}).`
        : `Claude child exited unexpectedly (exit ${event.code ?? 'unknown'}).`;
    return new ClaudeBrokerRpcError(CLAUDE_BROKER_CHILD_EXIT_RPC_CODE, detail, this.errorData());
  }

  private async resetFailedBootstrap(): Promise<ControllerShutdownDisposition> {
    let cleanup: ControllerShutdownDisposition = observedChildShutdown([]);
    if (this.childBinding) {
      const binding = this.childBinding;
      cleanup = await this.terminateChildBinding(binding);
    }

    this.initialized = false;
    this.clearPendingControlRequests();

    if (this.bootstrapEstablished) {
      return cleanup;
    }

    this.bootstrapSignature = null;
    this.bootstrapConfig = null;
    this.controllerEnvHash = null;
    this.latestSessionId = null;
    this.defaultModel = null;
    return cleanup;
  }

  private terminateChildBinding(binding: ChildBinding): Promise<ControllerShutdownDisposition> {
    return joinChildShutdownAttempt(binding, () => this.attemptChildTermination(binding));
  }

  private async attemptChildTermination(binding: ChildBinding): Promise<ControllerShutdownDisposition> {
    if (binding.closedObserved) return observedChildShutdown([binding.subject]);
    binding.expectedExit = true;
    try {
      binding.child.kill('SIGTERM');
    } catch {
      // Only the close observation authorizes settlement.
    }
    if (await this.waitForChildExit(binding.closed, CHILD_SHUTDOWN_GRACE_MS)) {
      return observedChildShutdown([binding.subject]);
    }
    try {
      binding.child.kill('SIGKILL');
    } catch {
      // Only the close observation authorizes settlement.
    }
    if (await this.waitForChildExit(binding.closed, CHILD_SHUTDOWN_TIMEOUT_MS - CHILD_SHUTDOWN_GRACE_MS)) {
      return observedChildShutdown([binding.subject]);
    }
    return heldChildShutdown({
      kind: 'held-unobservable',
      subjects: [binding.subject],
      settled: binding.closed.then(() => observedChildShutdown([binding.subject])),
      retry: () => this.terminateChildBinding(binding),
    });
  }

  private asRpcError(error: unknown, fallbackMessage: string): ClaudeBrokerRpcError {
    if (error instanceof ClaudeBrokerRpcError) {
      return error;
    }

    return new ClaudeBrokerRpcError(CLAUDE_BROKER_STATE_RPC_CODE, errorMessage(error) || fallbackMessage, {
      ...this.errorData(),
      cause: errorMessage(error),
    });
  }

  private errorData(extra?: Record<string, unknown>): Record<string, unknown> {
    return {
      bootstrapSignature: this.bootstrapSignature,
      initialized: this.initialized,
      sessionId: this.latestSessionId,
      conversationRef: this.currentConversationRef(),
      activeTurnId: this.activeTurn?.brokerTurnId ?? null,
      stderrTail: this.stderrRing,
      ...(extra ?? {}),
    };
  }

  private emitNotification(notification: ControllerNotification): void {
    for (const handler of this.notificationHandlers) {
      handler(notification);
    }
  }
}

function appendRingBuffer(current: string, chunk: string, limit: number): string {
  const next = current + chunk;
  return next.length > limit ? next.slice(next.length - limit) : next;
}

function nonEmptyOrNull(value: string | null): string | null {
  return value && value.length > 0 ? value : null;
}

function availableCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function sumAvailable(values: readonly (number | null | undefined)[]): number | null {
  if (!values.every(availableCounter)) return null;
  return values.reduce((sum, value) => sum + value, 0);
}
