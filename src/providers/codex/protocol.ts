import { z } from 'zod';

export interface UserInput {
  type: string;
  text: string;
  text_elements: unknown[];
}

export type NonSteerableTurnKind = 'review' | 'compact';

export type CodexErrorInfo =
  | 'contextWindowExceeded'
  | 'sessionBudgetExceeded'
  | 'usageLimitExceeded'
  | 'serverOverloaded'
  | 'cyberPolicy'
  | 'internalServerError'
  | 'unauthorized'
  | 'badRequest'
  | 'threadRollbackFailed'
  | 'sandboxError'
  | 'other'
  | { httpConnectionFailed: { httpStatusCode: number | null } }
  | { responseStreamConnectionFailed: { httpStatusCode: number | null } }
  | { responseStreamDisconnected: { httpStatusCode: number | null } }
  | { responseTooManyFailedAttempts: { httpStatusCode: number | null } }
  | { activeTurnNotSteerable: { turnKind: NonSteerableTurnKind } };

export interface TurnError {
  message?: string;
  codexErrorInfo?: CodexErrorInfo | null;
  additionalDetails?: string | null;
}

export interface Turn {
  id: string;
  status?: string;
  error?: TurnError | null;
}

interface ThreadInfo {
  id: string;
  name?: string;
  agentNickname?: string;
  agentRole?: string;
}

export interface ThreadStartParams {
  cwd: string;
  model: string | null;
  modelProvider: 'openai';
  approvalPolicy: string;
  sandbox: string;
  serviceTier?: 'default' | 'fast' | 'flex';
  serviceName?: string;
  ephemeral?: boolean;
  config: Readonly<Record<string, unknown>>;
}

export interface ThreadStartResponse {
  thread: ThreadInfo;
  turn?: Turn;
}

export interface ThreadResumeParams {
  threadId: string;
  cwd: string;
  model: string | null;
  modelProvider: 'openai';
  approvalPolicy: string;
  sandbox?: string;
  serviceTier?: 'default' | 'fast' | 'flex';
  config: Readonly<Record<string, unknown>>;
  /** @wire openai:codex — otherwise the response carries every past turn, images and command output included. */
  excludeTurns: true;
}

interface ThreadResumeResponse {
  thread: ThreadInfo;
}

/** @wire openai:codex — turn/start request body. */
export interface TurnStartParams {
  threadId: string;
  input: UserInput[];
  /** @wire openai:codex — `null` requests the API default model. */
  model?: string | null;
  /** @wire openai:codex — `null` requests the API default effort. */
  effort?: string | null;
  serviceTier?: 'default' | 'fast' | 'flex';
  outputSchema?: unknown;
}

export interface TurnStartResponse {
  turn: Turn;
}

export const turnSteerParamsSchema = z
  .object({
    threadId: z.string().min(1),
    clientUserMessageId: z.string().nullable().optional(),
    input: z.array(z.object({ type: z.string(), text: z.string(), text_elements: z.array(z.unknown()) })),
    expectedTurnId: z.string().min(1),
  })
  .strict();
export type TurnSteerParams = z.infer<typeof turnSteerParamsSchema>;

export const turnSteerResponseSchema = z.object({ turnId: z.string().min(1) }).strict();
export type TurnSteerResponse = z.infer<typeof turnSteerResponseSchema>;

interface TurnInterruptParams {
  threadId: string;
  turnId: string;
}

export const turnInterruptResponseSchema = z.object({}).strict();
type TurnInterruptResponse = z.infer<typeof turnInterruptResponseSchema>;

export const modelListEntrySchema = z.object({
  model: z.string().min(1),
  hidden: z.boolean(),
  upgrade: z.string().nullable(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
});
export type ModelListEntry = z.infer<typeof modelListEntrySchema>;

export const modelListResponseSchema = z.object({
  data: z.array(z.unknown()),
  nextCursor: z.string().min(1).nullable(),
});
export type ModelListResponse = z.infer<typeof modelListResponseSchema>;

interface AppServerMethodMap {
  'thread/read': {
    params: { threadId: string; includeTurns: true };
    result: { thread: { id: string; turns: Turn[] } };
  };
  'model/list': {
    params: { cursor?: string | null; limit?: number | null; includeHidden?: boolean | null };
    result: ModelListResponse;
  };
  'config/read': {
    params: { includeLayers: false; cwd: string };
    result: { config: Record<string, unknown> };
  };
  'thread/start': { params: ThreadStartParams; result: ThreadStartResponse };
  'thread/resume': { params: ThreadResumeParams; result: ThreadResumeResponse };
  'thread/unsubscribe': {
    params: { threadId: string };
    result: { status: 'unsubscribed' | 'notLoaded' | 'notSubscribed' };
  };
  'turn/start': { params: TurnStartParams; result: TurnStartResponse };
  'turn/steer': { params: TurnSteerParams; result: TurnSteerResponse };
  'turn/interrupt': { params: TurnInterruptParams; result: TurnInterruptResponse };
}

export type AppServerMethod = keyof AppServerMethodMap;
export type AppServerRequestParams<M extends AppServerMethod> = AppServerMethodMap[M]['params'];
export type AppServerResponse<M extends AppServerMethod> = AppServerMethodMap[M]['result'];
