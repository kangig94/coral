import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type * as NodeOs from 'node:os';
import { createRealRuntime } from '#src/runtime/real.js';
import { JobStore } from '#src/jobs/store.js';
import { TypedEventBus } from '#src/coordinator/event-bus.js';
import { createEventBodyCodec } from '#src/store/event-body-codec.js';
import { decodeStoredBody } from '#src/store/body-codec.js';
import type { EventsRow } from '#src/store/schema.js';
import { loadJobDetail, loadJobWaitDetail } from '#src/jobs/read-queries.js';
import { providerRequestFailed } from '#src/providers/fault.js';
import { composeReducers } from '#src/store/reducers.js';
import { jobsRegistry } from '#src/jobs/events.js';
import { discussRegistry } from '#src/discuss/event-registry.js';
import { workflowRegistry } from '#src/workflow/events.js';
import { permissiveProviderLookupPort } from '#tests/helpers/append-context.js';
import { openTestStoreDb } from '#tests/helpers/store-db.js';
import { seedTestSessionProjection } from '#tests/helpers/session.js';
import { ExecutionFinisher, readExecutionFinishingState } from '#src/jobs/finishing.js';
import { ConversationManager } from '#src/jobs/conversation/shell.js';
import type { JobConversation } from '#src/jobs/conversation/entry.js';
import type { ProviderBindingCatalog } from '#src/providers/catalog.js';
import type { BoundProvider } from '#src/providers/bound-provider-contract.js';
import type { ProviderOperationEventIdentity } from '#src/jobs/provider-event.js';
import { providerOperationRecord } from '#tests/unit/store/provider-operation-fixtures.js';
import {
  compareAndSwapProviderOperation,
  insertProviderOperation,
  deleteProviderOperation,
  readProviderOperationForJob,
  readProviderOperation,
} from '#src/store/provider-operation-journal.js';
import { providerOperationRecordSchema } from '#src/store/provider-operation-record.js';
import {
  createProviderEventHandler,
  createStoreProviderEventEffectPort,
  type ProviderEventApplicationDeps,
} from '#src/coordinator/services/provider-event-application.js';

const PROJECT_ROOT = resolve('/project');

const mockState = vi.hoisted(() => ({
  tmpHome: '',
  tmpRoot: `${process.env.TMPDIR ?? '/tmp'}/coral-provider-event-application-test-tmp-${process.pid}`,
}));

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof NodeOs>('node:os');
  return { ...actual, homedir: () => mockState.tmpHome, tmpdir: () => mockState.tmpRoot };
});

const BUILD_SET_ID = randomUUID();
const PROXY_INSTANCE_ID = randomUUID();
const OPERATION_ID = randomUUID();
const BACKEND_NAMESPACE = 'test-ns';

let runtime: ReturnType<typeof createRealRuntime>;
let progressStore: JobStore;
let conversationManager: ConversationManager;
let executionFinisher: ExecutionFinisher;

function testAppendContext() {
  return {
    now: () => new Date(runtime.time.now()),
    reducers: composeReducers(jobsRegistry, discussRegistry, workflowRegistry),
    bodyCodec: progressStore.bodyCodec,
    providers: permissiveProviderLookupPort,
  };
}

/** A fake catalog whose `rehydrateBinding` always answers a `BoundProvider` whose `decodeContinuity` accepts
 *  any JSON-record value unchanged. Real provider-specific decoding is `providers/`' concern, not this
 *  port's; this fake exists only so `appendSessionEvent`'s `continuity` branch has something to call. */
function fakeCatalog(options: { decodeFails?: boolean } = {}): ProviderBindingCatalog {
  const bound = {
    decodeContinuity: (raw: unknown) =>
      options.decodeFails === true
        ? { ok: false as const, failure: { provider: 'codex', reason: 'invalid-persisted-binding' } }
        : { ok: true as const, value: raw === null ? undefined : raw },
  } as unknown as BoundProvider;
  return {
    get: () => undefined,
    getAll: () => [],
    decodeScope: () => {
      throw new Error('not used by this port');
    },
    decodeCompleteScope: () => {
      throw new Error('not used by this port');
    },
    bindFromScope: async () => {
      throw new Error('not used by this port');
    },
    bindProfile: async () => {
      throw new Error('not used by this port');
    },
    rehydrateBinding: () => ({ ok: true, value: bound }),
    renderBindingFailure: () => 'binding failure',
  };
}

function testDeps(overrides: Partial<ProviderEventApplicationDeps> = {}): ProviderEventApplicationDeps {
  return {
    db: progressStore.getDb(),
    progressStore,
    appendContext: testAppendContext(),
    providerRegistry: fakeCatalog(),
    runtime,
    executionFinisher,
    recordedStopCauseFor: () => null,
    observeCommitted: () => {},
    ...overrides,
  };
}

/** Allocates a claimed job and its executing saga. */
function seedOperation(): { jobId: string; sessionId: string; identity: ProviderOperationEventIdentity } {
  const jobId = randomUUID();
  seedTestSessionProjection(progressStore.getDb(), {
    jobId,
    provider: 'codex',
    projectRoot: PROJECT_ROOT,
    backendNamespace: BACKEND_NAMESPACE,
  });
  progressStore.appendLaunchRequested(jobId, {
    jobId,
    execution: 1,
    owner: { kind: 'provider-session', id: jobId },
    provider: 'codex',
    projectRoot: PROJECT_ROOT,
    backendNamespace: BACKEND_NAMESPACE,
    jobKind: 'provider',
    pool: 'default',
    enqueueSequence: 1,
    providerAction: 'exec',
    request: { prompt: 'test', cwd: PROJECT_ROOT, bypassPermissions: false, coralEnv: {} },
    createdAt: new Date(runtime.time.now()).toISOString(),
  });

  const identity: ProviderOperationEventIdentity = {
    jobId,
    operationId: OPERATION_ID,
    proxyInstanceId: PROXY_INSTANCE_ID,
    buildSetId: BUILD_SET_ID,
  };
  const requested = progressStore
    .getDb()
    .prepare<
      [string],
      { seq: number }
    >("SELECT seq FROM events WHERE stream_id = ? AND type = 'job.execution.requested'")
    .get(jobId);
  if (requested === undefined) throw new Error('Expected execution request');
  insertProviderOperation(progressStore.getDb(), {
    ...providerOperationRecord('executing', { operation: identity }),
    jobLaunchEventSeq: requested.seq,
  });

  return { jobId, sessionId: jobId, identity };
}

async function settleOperation(identity: ProviderOperationEventIdentity): Promise<void> {
  const record = readProviderOperation(progressStore.getDb(), identity);
  if (record?.phase !== 'settlement-pending') throw new Error('Expected a pending settlement');
  deleteProviderOperation(progressStore.getDb(), record);
  await executionFinisher.finish({ jobId: identity.jobId, execution: 1 });
}

function readSession(sessionId: string): JobConversation | null {
  return conversationManager.get('codex', sessionId);
}

function rawEventsByType(streamId: string, type: string): { body: unknown }[] {
  return (
    progressStore
      .getDb()
      .prepare('SELECT body FROM events WHERE stream_id = ? AND type = ? ORDER BY seq ASC')
      .all(streamId, type) as { body: Uint8Array }[]
  ).map((row) => ({ body: JSON.parse(Buffer.from(row.body).toString('utf8')) as unknown }));
}

beforeEach(() => {
  mockState.tmpHome = `${mockState.tmpRoot}/${randomUUID()}`;
  runtime = createRealRuntime('dev');
  const eventBus = new TypedEventBus();
  progressStore = new JobStore(BACKEND_NAMESPACE, runtime, createEventBodyCodec(), {
    db: openTestStoreDb(runtime, ':memory:'),
    eventBus,
    providers: permissiveProviderLookupPort,
    reducers: composeReducers(jobsRegistry, discussRegistry, workflowRegistry),
  });
  conversationManager = new ConversationManager(
    PROJECT_ROOT,
    runtime,
    (cb) => progressStore.commit(cb),
    progressStore.getDb(),
  );
  executionFinisher = new ExecutionFinisher({
    time: runtime.time,
    commit: (write) => progressStore.commit(write),
    read: (address) => readExecutionFinishingState(progressStore.getDb(), address, progressStore),
    quiesce: async (address) => readProviderOperationForJob(progressStore.getDb(), address.jobId) === null,
    retentionAction: async () => ({ attempt: 0, handles: [] }),
    settleRetention: async () => ({ kind: 'completed', outcome: 'skipped_no_handles' }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createStoreProviderEventEffectPort', () => {
  it('serializes across separate ports sharing one connection, not just within one port', async () => {
    // `buildProviderEventHandler` is called once per proxy set, and each call builds its own port — while
    // every one of them closes over the same store connection. Two sets is the ordinary case, since Claude
    // and Codex are distinct executable identities. A chain scoped to a port would leave each set serialized
    // against itself and against nothing else, so set B's `BEGIN IMMEDIATE` would land inside set A's open
    // transaction and SQLite would refuse it. The exclusivity belongs to the connection, so the chain must.
    const first = createStoreProviderEventEffectPort(testDeps());
    const second = createStoreProviderEventEffectPort(testDeps());
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstMayFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const a = first.runInTransaction(async () => {
      order.push('a:enter');
      await firstMayFinish;
      order.push('a:exit');
      return 'a';
    });
    const b = second.runInTransaction(async () => {
      order.push('b:enter');
      return 'b';
    });

    await Promise.resolve();
    expect(order).toEqual(['a:enter']);

    releaseFirst();
    expect(await a).toBe('a');
    expect(await b).toBe('b');
    expect(order).toEqual(['a:enter', 'a:exit', 'b:enter']);
  });

  it('rolls back the settlement tombstone together with terminal effects and the final watermark', async () => {
    const { identity } = seedOperation();
    const port = createStoreProviderEventEffectPort(testDeps());

    await expect(
      port.runInTransaction(async (tx) => {
        await port.acceptExecutionOutcome(tx, identity, 1, {
          kind: 'direct',
          body: {
            kind: 'terminal',
            terminal: { content: 'done', durationMs: 5, outcome: { kind: 'completed' } },
            diagnostics: {},
          },
        });
        await port.advanceWatermark(tx, identity, 1);
        await port.markSettlementPending(tx, identity, 1);
        throw new Error('boom after settlement intent');
      }),
    ).rejects.toThrow('boom after settlement intent');

    expect(progressStore.readTerminalProjection(identity.jobId)).toBeNull();
    expect(readProviderOperation(progressStore.getDb(), identity)).toMatchObject({
      phase: 'executing',
      committedThroughProviderSeq: 0,
    });
  });

  it('does not hand a rolled-back terminal to the post-commit observer', async () => {
    const { identity } = seedOperation();
    const observeCommitted = vi.fn();
    const port = createStoreProviderEventEffectPort(testDeps({ observeCommitted }));

    await expect(
      port.runInTransaction(async (tx) => {
        await port.acceptExecutionOutcome(tx, identity, 1, {
          kind: 'direct',
          body: {
            kind: 'terminal',
            terminal: { content: 'done', durationMs: 5, outcome: { kind: 'completed' } },
            diagnostics: {},
          },
        });
        throw new Error('boom before commit');
      }),
    ).rejects.toThrow('boom before commit');

    expect(observeCommitted).not.toHaveBeenCalled();
  });
});

describe('createProviderEventHandler', () => {
  it.each([false, true])(
    'keeps send accounting and final failure=%s readable by strict execution codecs, detail and wait',
    async (fails) => {
      const { identity } = seedOperation();
      const handler = createProviderEventHandler(testDeps());
      const clientMessageId = '33333333-3333-4333-8333-333333333333';
      const content = 'first segment\n\n--- Message sent while the agent was finishing (jobs send) ---\nlast segment';
      const usage = { inputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.03 };
      const messages = [
        `Sending message ${clientMessageId} (jobs send): Change direction. This line does not prove delivery.`,
        `Sent message ${clientMessageId} read by the agent`,
        'Claude aggregate: 2 result segments; turns=5',
      ];
      for (const [index, message] of messages.entries()) {
        expect(
          await handler({
            operation: identity,
            providerSeq: index + 1,
            event: { kind: 'progress', message },
          }),
        ).toEqual({ kind: 'ack', committedThroughProviderSeq: index + 1 });
      }
      expect(
        await handler({
          operation: identity,
          providerSeq: 4,
          event: {
            kind: 'terminal',
            terminal: { content, durationMs: 1200, usage, outcome: fails ? { kind: 'failed' } : { kind: 'completed' } },
            diagnostics: {},
            ...(fails
              ? { failureCause: providerRequestFailed({ provider: 'codex', message: 'final segment failed' }) }
              : {}),
          },
        }),
      ).toEqual({ kind: 'ack', committedThroughProviderSeq: 4 });
      expect(
        await handler({
          operation: identity,
          providerSeq: 1,
          event: { kind: 'progress', message: messages[0] },
        }),
      ).toEqual({ kind: 'ack', committedThroughProviderSeq: 4 });

      const rows = progressStore
        .getDb()
        .prepare("SELECT * FROM events WHERE stream_id = ? AND type = 'job.execution.progress' ORDER BY seq")
        .all(identity.jobId) as EventsRow[];
      expect(rows).toHaveLength(3);
      const executionMessageSchema = z
        .object({
          execution: z.literal(1),
          kind: z.literal('message'),
          message: z.string(),
          timing: z
            .object({
              origin: z.enum(['runtime', 'queued', 'launch']),
              originAt: z.string(),
              emittedAt: z.string(),
              elapsedMs: z.number().int().nonnegative(),
            })
            .strict(),
        })
        .strict();
      const executionReadContext = {
        schemas: new Map([['job.execution.progress', executionMessageSchema]]),
        streamKinds: new Map([['job.execution.progress', 'job' as const]]),
        bodyCodec: createEventBodyCodec(),
      };
      for (const [index, row] of rows.entries()) {
        expect(decodeStoredBody(row, executionReadContext)).toEqual({
          execution: 1,
          kind: 'message',
          message: messages[index],
          timing: expect.any(Object),
        });
      }
      expect(readProviderOperation(progressStore.getDb(), identity)).toMatchObject({
        phase: 'settlement-pending',
        committedThroughProviderSeq: 4,
        terminalProviderSeq: 4,
      });
      expect(progressStore.readStatus(identity.jobId)?.finishing).toBe(true);
      await settleOperation(identity);
      const detail = loadJobDetail(progressStore.getDb(), identity.jobId, progressStore);
      expect(detail?.events.filter((event) => event.type === 'progress').map((event) => event.message)).toEqual(
        messages,
      );
      expect(detail?.events.at(-1)?.type).toBe('terminal');
      expect(detail?.events.at(-1)).toMatchObject({
        result: { content, durationMs: 1200, outcome: { kind: fails ? 'failed' : 'completed' } },
      });
      const waitDetail = loadJobWaitDetail(progressStore.getDb(), identity.jobId, progressStore);
      expect(waitDetail.exit).toMatchObject({
        content,
        durationMs: 1200,
        outcome: { kind: fails ? 'failed' : 'completed' },
      });
      const legacyUsageSchema = z
        .object({
          inputTokens: z.number().optional(),
          outputTokens: z.number().optional(),
          cacheReadTokens: z.number().optional(),
          cacheWriteTokens: z.number().optional(),
          costUsd: z.number().optional(),
        })
        .strict();
      expect(legacyUsageSchema.parse(waitDetail.exit?.diagnostics.usage)).toEqual(usage);
      expect(waitDetail.exit?.diagnostics.usage).not.toHaveProperty('numTurns');
      expect(
        progressStore.visitProgress((source) => source.after(identity.jobId, 0, 10).map((row) => row.message)),
      ).toEqual({
        kind: 'read',
        value: messages,
      });
      expect(readProviderOperation(progressStore.getDb(), identity)).toBeNull();
    },
  );

  it('acknowledges only after the durable commit, and effect-free acks a seq already applied', async () => {
    const { identity } = seedOperation();
    const handler = createProviderEventHandler(testDeps());

    const first = await handler({ operation: identity, providerSeq: 1, event: { kind: 'progress', message: 'a' } });
    expect(first).toEqual({ kind: 'ack', committedThroughProviderSeq: 1 });

    const replayed = await handler({ operation: identity, providerSeq: 1, event: { kind: 'progress', message: 'a' } });
    expect(replayed).toEqual({ kind: 'ack', committedThroughProviderSeq: 1 });
    // Effect-free: exactly one progress event exists, not two.
    expect(progressStore.readJobEvents(identity.jobId).filter((event) => event.type === 'progress')).toHaveLength(1);
  });

  it('replays a terminal whose ACK was lost while retaining its settlement tombstone', async () => {
    const { identity } = seedOperation();
    const handler = createProviderEventHandler(testDeps());
    const request = {
      operation: identity,
      providerSeq: 1,
      event: {
        kind: 'terminal' as const,
        terminal: { content: 'done', durationMs: 5, outcome: { kind: 'completed' as const } },
        diagnostics: {},
      },
    };

    expect(await handler(request)).toEqual({ kind: 'ack', committedThroughProviderSeq: 1 });
    expect(await handler(request)).toEqual({ kind: 'ack', committedThroughProviderSeq: 1 });

    expect(rawEventsByType(identity.jobId, 'job.execution.outcome.accepted')).toHaveLength(1);
    expect(progressStore.readTerminalProjection(identity.jobId)).toBeNull();
    expect(readProviderOperation(progressStore.getDb(), identity)).toMatchObject({
      phase: 'settlement-pending',
      terminalProviderSeq: 1,
    });
    await settleOperation(identity);
    expect(progressStore.readJobEvents(identity.jobId).filter((event) => event.type === 'terminal')).toHaveLength(1);
  });

  it('refuses a diagnostic progress frame after terminal acceptance without changing its settlement watermark', async () => {
    const { identity } = seedOperation();
    const handler = createProviderEventHandler(testDeps());
    await handler({
      operation: identity,
      providerSeq: 1,
      event: {
        kind: 'terminal',
        terminal: { content: 'done', durationMs: 5, outcome: { kind: 'completed' } },
        diagnostics: {},
      },
    });
    await expect(
      handler({
        operation: identity,
        providerSeq: 2,
        event: { kind: 'progress', message: 'Codex thread/unsubscribe refused.' },
      }),
    ).rejects.toThrow('only retention and ended may follow acceptance');
    expect(readProviderOperation(progressStore.getDb(), identity)).toMatchObject({
      phase: 'settlement-pending',
      committedThroughProviderSeq: 1,
      terminalProviderSeq: 1,
    });
    await settleOperation(identity);
    expect(progressStore.readJobEvents(identity.jobId).filter((event) => event.type === 'terminal')).toHaveLength(1);
  });

  it('requests replay from the current watermark on a sequence gap, writing nothing', async () => {
    const { identity } = seedOperation();
    const handler = createProviderEventHandler(testDeps());

    const result = await handler({ operation: identity, providerSeq: 5, event: { kind: 'progress', message: 'a' } });

    expect(result).toEqual({ kind: 'replay', replayFromProviderSeq: 1, reason: 'sequence_gap' });
    expect(progressStore.readJobEvents(identity.jobId).some((event) => event.type === 'progress')).toBe(false);
  });

  it('rejects an event naming a proxy instance this locator never committed', async () => {
    const { identity } = seedOperation();
    const handler = createProviderEventHandler(testDeps());

    await expect(
      handler({
        operation: { ...identity, proxyInstanceId: randomUUID() },
        providerSeq: 1,
        event: { kind: 'progress', message: 'a' },
      }),
    ).rejects.toThrow();
  });

  it('answers a suspended event with the coordinator-recorded stop cause, not a default', async () => {
    const { identity, sessionId } = seedOperation();
    const handler = createProviderEventHandler(testDeps({ recordedStopCauseFor: () => 'restart' }));

    const result = await handler({
      operation: identity,
      providerSeq: 1,
      event: { kind: 'suspended', reason: 'interrupt_unconfirmed' },
    });

    expect(result).toEqual({ kind: 'ack', committedThroughProviderSeq: 1 });
    const interrupted = rawEventsByType(sessionId, 'job.interrupted')[0];
    expect((interrupted?.body as { trigger?: string } | undefined)?.trigger).toBe('restart');
    expect(readSession(sessionId)?.finishing).toBe(true);
    expect(readProviderOperation(progressStore.getDb(), identity)?.phase).toBe('settlement-pending');
    await settleOperation(identity);
    expect(readSession(sessionId)?.open).toBe(false);
  });

  it('refuses a suspended event with no recorded operation.stop.v1 cause rather than guessing one', async () => {
    const { identity } = seedOperation();
    const handler = createProviderEventHandler(testDeps({ recordedStopCauseFor: () => null }));

    await expect(
      handler({ operation: identity, providerSeq: 1, event: { kind: 'suspended', reason: 'interrupt_unconfirmed' } }),
    ).rejects.toThrow(/no recorded operation\.stop\.v1 cause/u);
  });

  it.each([
    [
      'terminal',
      {
        kind: 'terminal' as const,
        terminal: { content: 'provider result', durationMs: 5, outcome: { kind: 'completed' as const } },
        diagnostics: {},
      },
    ],
    ['suspended', { kind: 'suspended' as const, reason: 'interrupt_unconfirmed' as const }],
  ])('converts a %s acknowledgement under re-key containment into a failed terminal', async (_label, event) => {
    const { identity, sessionId } = seedOperation();
    const executing = readProviderOperation(progressStore.getDb(), identity);
    if (executing?.phase !== 'executing') throw new Error('expected executing operation');
    const contained = providerOperationRecordSchema.parse({
      ...executing,
      controlIntent: {
        kind: 'rekey-refusal-containment',
        cause: 'coordinator_rekey_refused',
        reason: 'The receiver refused the prepared source reservation.',
        requestedAt: '2026-08-09T12:34:56.000Z',
      },
      revision: executing.revision + 1,
    });
    if (contained.phase !== 'executing') throw new Error('expected contained executing operation');
    expect(compareAndSwapProviderOperation(progressStore.getDb(), executing, contained).kind).toBe('updated');

    const handler = createProviderEventHandler(testDeps());
    await expect(handler({ operation: identity, providerSeq: 1, event })).resolves.toEqual({
      kind: 'ack',
      committedThroughProviderSeq: 1,
    });

    expect(rawEventsByType(identity.jobId, 'job.execution.outcome.accepted')).toHaveLength(1);
    expect(rawEventsByType(sessionId, 'job.interrupted')).toEqual([]);
    expect(readSession(sessionId)?.finishing).toBe(true);
    expect(readProviderOperation(progressStore.getDb(), identity)).toMatchObject({
      phase: 'settlement-pending',
      controlIntent: contained.controlIntent,
    });
    await settleOperation(identity);
    expect(progressStore.readTerminalProjection(identity.jobId)?.outcome.kind).toBe('failed');
    expect(readSession(sessionId)?.open).toBe(false);
  });
});
