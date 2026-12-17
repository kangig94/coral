import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import {
  buildClaudeChildArgs,
  buildClaudePrintChildArgs,
  createClaudeBrokerServer,
  createNodeClaudeChildFactory,
} from '#src/providers/claude/appserver/server.js';
import { ClaudeBrokerSendUnansweredError } from '#src/providers/claude/appserver/protocol.js';
import type {
  BrokerShutdownDisposition,
  ClaudeBrokerSession,
  SpawnClaudeChildOptions,
  SpawnClaudePrintChildOptions,
} from '#src/providers/claude/appserver/session-contract.js';

const TEST_SESSION_ID = '00000000-0000-4000-8000-000000000001';

async function waitForOutput(lines: string[], length: number): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (lines.length >= length) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for Claude broker output.');
}

function spawnOptions(overrides: Partial<SpawnClaudeChildOptions> = {}): SpawnClaudeChildOptions {
  return {
    cwd: '/workspace',
    conversationRef: TEST_SESSION_ID,
    resume: false,
    permissionMode: 'default',
    ...overrides,
  };
}

function printSpawnOptions(overrides: Partial<SpawnClaudePrintChildOptions> = {}): SpawnClaudePrintChildOptions {
  return {
    cwd: '/workspace',
    resume: false,
    permissionMode: 'default',
    ...overrides,
  };
}

describe('claude appserver PTY child args', () => {
  it.runIf(process.platform === 'win32')(
    'releases ConPTY after both natural exit and termination',
    () => {
      const probe = join(process.cwd(), 'tests', 'fixtures', 'windows-claude-pty.mjs');
      expect(
        execFileSync(process.execPath, [probe], { encoding: 'utf8', windowsHide: true, timeout: 15_000 }),
      ).toContain('PTY drained');
    },
    20_000,
  );

  it('resumes existing sessions and carries bootstrap options at process start', () => {
    expect(
      buildClaudeChildArgs(
        spawnOptions({
          conversationRef: 'session-existing',
          resume: true,
          systemPrompt: 'Stay concise.',
          model: 'claude-sonnet-4-6',
          effort: 'high',
          permissionMode: 'acceptEdits',
        }),
      ),
    ).toEqual([
      '--resume',
      'session-existing',
      '--append-system-prompt',
      'Stay concise.',
      '--model',
      'claude-sonnet-4-6',
      '--effort',
      'high',
      '--permission-mode',
      'acceptEdits',
    ]);
  });
});

describe('claude appserver PTY load failure', () => {
  const spawnWith = (failure: Error) =>
    createNodeClaudeChildFactory(new PassThrough(), () => Promise.reject(failure))(spawnOptions());

  it('names the package that is not installed, and no platform or other provider', async () => {
    const missing = Object.assign(
      new Error("Cannot find package '@lydell/node-pty' imported from /plugin/bridge/coral-claude-appserver.cjs"),
      { code: 'ERR_MODULE_NOT_FOUND' },
    );
    const message = await spawnWith(missing).catch((error: Error) => error.message);
    expect(message).toContain('@lydell/node-pty is not installed');
    expect(message).toContain(missing.message);
    expect(message).not.toContain(`${process.platform}/${process.arch}`);
    expect(message).not.toMatch(/platform|prebuilt|codex/i);
  });

  it('names the platform when the installed package has no loadable binary for it', async () => {
    const unsupported = new Error('The @lydell/node-pty package currently does not support your platform', {
      cause: Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' }),
    });
    const message = await spawnWith(unsupported).catch((error: Error) => error.message);
    expect(message).toContain(`did not load on ${process.platform}/${process.arch}`);
    expect(message).toContain(unsupported.message);
    expect(message).not.toMatch(/not installed|codex/i);
  });
});

describe('claude appserver print child args', () => {
  it('resumes existing print-mode sessions and carries bootstrap options', () => {
    expect(
      buildClaudePrintChildArgs(
        printSpawnOptions({
          conversationRef: 'session-existing',
          resume: true,
          systemPrompt: 'Stay concise.',
          model: 'claude-sonnet-4-6',
          effort: 'high',
          permissionMode: 'acceptEdits',
        }),
      ),
    ).toEqual([
      '-p',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--replay-user-messages',
      '--resume',
      'session-existing',
      '--append-system-prompt',
      'Stay concise.',
      '--model',
      'claude-sonnet-4-6',
      '--effort',
      'high',
      '--permission-mode',
      'acceptEdits',
    ]);
  });
});

describe('Claude broker turn/send dispatch', () => {
  it('dispatches validated input and leaves an ambiguous write unanswered', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const replies: Array<{ id: number; result?: unknown; error?: { code: number } }> = [];
    output.setEncoding('utf8');
    let pending = '';
    output.on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      replies.push(...lines.map((line) => JSON.parse(line)));
    });
    const turnSend = vi
      .fn()
      .mockResolvedValueOnce({ state: 'delivered' })
      .mockRejectedValueOnce(new ClaudeBrokerSendUnansweredError(new Error('stdin write failed')))
      .mockResolvedValueOnce({ state: 'refused', code: 'transport_unsupported', reason: 'TUI send is unsupported.' });
    const session = {
      closed: new Promise(() => {}),
      turnSend,
      subscribeNotifications: () => () => {},
    } as unknown as ClaudeBrokerSession;
    createClaudeBrokerServer({ input, output, session, exit: vi.fn() }).start();
    const params = {
      brokerSessionKey: 'broker-1',
      brokerTurnId: 'turn-1',
      text: 'Change direction',
      clientMessageId: '22222222-2222-4222-8222-222222222222',
    };
    try {
      input.write(`${JSON.stringify({ id: 1, method: 'turn/send', params })}\n`);
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      expect(replies[0]).toEqual({ id: 1, result: { state: 'delivered' } });
      expect(turnSend).toHaveBeenNthCalledWith(1, params);
      input.write(
        `${JSON.stringify({ id: 2, method: 'turn/send', params: { ...params, clientMessageId: 'invalid' } })}\n`,
      );
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      expect(replies[1]).toMatchObject({ id: 2, error: { code: -32602 } });
      expect(turnSend).toHaveBeenCalledTimes(1);
      input.write(`${JSON.stringify({ id: 3, method: 'turn/send', params })}\n`);
      input.write(`${JSON.stringify({ id: 4, method: 'turn/send', params })}\n`);
      await vi.waitFor(() => expect(replies).toHaveLength(3));
      expect(replies.map((reply) => reply.id)).toEqual([1, 2, 4]);
      expect(replies[2]).toEqual({
        id: 4,
        result: { state: 'refused', code: 'transport_unsupported', reason: 'TUI send is unsupported.' },
      });
      expect(turnSend).toHaveBeenCalledTimes(3);
    } finally {
      input.end();
      output.end();
    }
  });
});

describe('Claude broker shutdown disposition', () => {
  it('returns a reachable hold response and exits only after observed child absence', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    let pendingOutput = '';
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      pendingOutput += chunk;
      const complete = pendingOutput.split('\n');
      pendingOutput = complete.pop() ?? '';
      lines.push(...complete);
    });
    const observedAbsent = { kind: 'observed-absent', observation: 'absent' } as const;
    const held: BrokerShutdownDisposition = {
      kind: 'held-unobservable',
      observation: 'unobservable',
      subjects: [{ kind: 'claude-child', controller: 'print', generation: 1 }],
      successor: { kind: 'accepted', owner: 'broker-session-pool' },
      settled: new Promise(() => {}),
      retry: async () => observedAbsent,
      operatorExit: { kind: 'retry-broker-shutdown' },
    };
    const shutdown = vi
      .fn<() => Promise<BrokerShutdownDisposition>>()
      .mockResolvedValueOnce(held)
      .mockResolvedValueOnce(observedAbsent);
    const session = {
      closed: new Promise<Error | void>(() => {}),
      shutdown,
      subscribeNotifications: () => () => {},
    } as unknown as ClaudeBrokerSession;
    const exit = vi.fn<(code: number) => void>();
    const server = createClaudeBrokerServer({ input, output, session, exit });
    server.start();

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'broker/shutdown' })}\n`);
    await waitForOutput(lines, 1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      result: {
        ok: false,
        disposition: 'held-unobservable',
        subjects: [{ kind: 'claude-child', controller: 'print', generation: 1 }],
        successor: { kind: 'accepted', owner: 'broker-session-pool' },
        operatorExit: { kind: 'retry-broker-shutdown' },
      },
    });
    expect(exit).not.toHaveBeenCalled();

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'broker/shutdown' })}\n`);
    await waitForOutput(lines, 2);
    expect(JSON.parse(lines[1] ?? '{}')).toMatchObject({
      result: { ok: true, disposition: 'observed-absent' },
    });
    expect(exit).toHaveBeenCalledWith(0);
  });
});
