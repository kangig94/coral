import type * as ChildProcessModule from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';

import { createClaudeBrokerServer } from '#src/providers/claude/appserver/server.js';
import type { AppServerTransport, ProviderServerSpec } from '#src/providers/contract.js';
import { hostFingerprintFromSpec } from '#src/providers/host-identity.js';
import type { AppServerHostAuthority } from '#src/providers/internal/app-server-host.js';
import { conversationIdentityFixture } from '#tests/integration/jobs/conversation-identity-fixture.js';
import { TEST_CLAUDE_ACCESS } from '#tests/helpers/provider-credentials.js';
import { MockChildProcess, type MockStdin } from '#tools/simulation/core/mock-process.js';

type Fixture = ReturnType<typeof conversationIdentityFixture>;

const { spawnClaude } = vi.hoisted(() => ({
  spawnClaude: vi.fn<(command: string, args: string[]) => MockChildProcess>(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcessModule>()),
  spawn: spawnClaude,
}));
// Loading the PTY package must fail here; a continuation may not need it.
vi.mock('@lydell/node-pty', () => {
  throw new Error("Cannot find package '@lydell/node-pty'");
});

const RUN_COST_USD = 0.25;

/** Claude Code at its process boundary: a resumed run needs the saved conversation and reports its whole cost. */
function fakeClaudeCli(storage: Fixture['runtime']['storage']) {
  let conversationCostUsd = 0;
  return (_command: string, args: string[]): MockChildProcess => {
    const resumed = args.includes('--resume');
    const sessionId = args[args.indexOf(resumed ? '--resume' : '--session-id') + 1] ?? '';
    const transcript = `${TEST_CLAUDE_ACCESS.projectsRoot}/workspace/${sessionId}.jsonl`;
    const child = new MockChildProcess(4_000, (_pid, signal) => {
      child.emitClose(null, signal ?? null);
      return true;
    });
    if (resumed && !storage.existsSync(transcript)) {
      setImmediate(() => child.emitClose(1, null));
      return child;
    }
    const emit = (frame: Record<string, unknown>): void =>
      child.pushStdout(`${JSON.stringify({ ...frame, session_id: sessionId })}\n`);
    (child.stdin as MockStdin).on('write', (line: string) => {
      const message = JSON.parse(line) as {
        type: string;
        request_id?: string;
        uuid?: string;
        message?: { content: string };
      };
      if (message.type === 'control_request') {
        emit({
          type: 'control_response',
          response: { subtype: 'success', request_id: message.request_id, response: {} },
        });
        return;
      }
      const prompt = message.message?.content ?? '';
      const previous = resumed ? storage.readFileSync(transcript, 'utf-8') : '';
      storage.mkdirSync(`${TEST_CLAUDE_ACCESS.projectsRoot}/workspace`, { recursive: true });
      storage.writeFileSync(transcript, `${previous}${prompt}\n`);
      conversationCostUsd += RUN_COST_USD;
      emit({ ...message, parent_tool_use_id: null, isReplay: true });
      emit({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: storage.readFileSync(transcript, 'utf-8'),
        duration_ms: 5,
        num_turns: 1,
        total_cost_usd: conversationCostUsd,
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    });
    return child;
  };
}

function startBroker(spec: ProviderServerSpec): AppServerTransport {
  const input = new PassThrough();
  const output = new PassThrough();
  const pending = new Map<number, (reply: { result?: unknown; error?: { message: string } }) => void>();
  const subscribers = new Set<(message: { method: string; params?: Record<string, unknown> }) => void>();
  let nextId = 0;
  createInterface({ input: output }).on('line', (line) => {
    const message = JSON.parse(line) as { id?: number; method: string };
    if (message.id === undefined) for (const notify of subscribers) notify(message);
    else pending.get(message.id)?.(message as { result?: unknown });
  });
  createClaudeBrokerServer({ env: spec.env, input, output, errorOutput: new PassThrough() }).start();
  return {
    rpc: <R>(method: string, params: Record<string, unknown>) =>
      new Promise<R>((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, ({ result, error }) => (error ? reject(new Error(error.message)) : resolve(result as R)));
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      }),
    subscribe: (handler) => {
      subscribers.add(handler);
      return () => subscribers.delete(handler);
    },
    closed: new Promise(() => {}),
  };
}

function claudeBrokerHost() {
  const brokers = new Map<string, AppServerTransport>();
  const authority: AppServerHostAuthority = {
    openSession: async (spec) => {
      const fingerprint = hostFingerprintFromSpec(spec);
      const session = brokers.get(fingerprint) ?? startBroker(spec);
      brokers.set(fingerprint, session);
      return {
        session,
        hostRef: { provider: spec.provider, fingerprint, instanceId: 'local', leaseMode: 'shared' },
        close: () => {},
      };
    },
    attachSession: async () => null,
  };
  return { authority, brokers };
}

/** The broker runs on real event-loop turns while the job layer runs on virtual time, so both must advance. */
async function settle<T>(f: Fixture, work: Promise<T>): Promise<T> {
  let settled = false;
  const observed = work.finally(() => {
    settled = true;
  });
  void observed.catch(() => undefined);
  for (let turn = 0; turn < 1_000 && !settled; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    f.runtime.time.tick(10);
  }
  expect(settled, 'the Claude job must settle within ten seconds of virtual time').toBe(true);
  return observed;
}

it('continues an ended Claude job to completion with no PTY package and no transport selection', async () => {
  const host = claudeBrokerHost();
  const f = conversationIdentityFixture({ claudeAppServerHost: host.authority });
  spawnClaude.mockImplementation(fakeClaudeCli(f.runtime.storage));
  try {
    const initial = await settle(
      f,
      f.service.start('claude', { prompt: 'first', retention: 'discard_provider_artifacts_on_terminal' }, f.ctx),
    );
    if (initial.status !== 'running' && initial.status !== 'queued') throw new Error(initial.message);
    await settle(f, f.service.waitForJobTerminal(initial.jobId, 10_000));

    const continued = await settle(
      f,
      f.service.send(
        {
          projectRoot: f.ctx.projectRoot,
          jobId: initial.jobId,
          input: 'second',
          clientMessageId: '33333333-3333-4333-8333-333333333333',
          target: {
            mode: 'continue',
            execution: 1,
            requestedSeq: initial.requestedSeq,
            sourceEpoch: initial.epochKey,
          },
        },
        f.ctx,
      ),
    );
    expect(continued).toMatchObject({ state: 'launched', launch: { jobId: initial.jobId, execution: 2 } });
    await settle(f, f.service.waitForJobTerminal(initial.jobId, 10_000));

    const commands = spawnClaude.mock.calls.map(([command, args]) => [command, ...args]);
    expect(commands).toEqual([
      expect.arrayContaining(['claude', '-p', '--session-id', initial.jobId]),
      expect.arrayContaining(['claude', '-p', '--resume', initial.jobId]),
    ]);
    expect(host.brokers.size).toBe(1);

    const outcomes = f
      .events(initial.jobId)
      .filter((event) => event.type === 'job.execution.outcome.accepted')
      .map((event) => event.body);
    expect(outcomes).toEqual([
      expect.objectContaining({
        execution: 1,
        terminal: expect.objectContaining({ content: 'first\n', outcome: { kind: 'completed' } }),
        diagnostics: { usage: { inputTokens: 10, outputTokens: 2, costUsd: RUN_COST_USD } },
      }),
      expect.objectContaining({
        execution: 2,
        terminal: expect.objectContaining({ content: 'first\nsecond\n', outcome: { kind: 'completed' } }),
        diagnostics: { usage: { inputTokens: 10, outputTokens: 2 } },
      }),
    ]);
  } finally {
    await f.dispose();
  }
});
