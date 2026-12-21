import { describe, expect, it } from 'vitest';

import {
  ClaudeBrokerRpcError,
  parseJsonRpcInboundLine,
  requireSessionEnsureParams,
  requireTurnSendParams,
} from '#src/providers/claude/appserver/protocol.js';

describe('claude appserver protocol helpers', () => {
  const send = {
    brokerSessionKey: 'broker-1',
    brokerTurnId: 'turn-1',
    text: 'Change direction',
    clientMessageId: '22222222-2222-4222-8222-222222222222',
  };

  it('validates the turn/send address, text and UUID before dispatch', () => {
    expect(requireTurnSendParams(send)).toEqual(send);
    for (const invalid of [
      { ...send, brokerSessionKey: '' },
      { ...send, brokerTurnId: '' },
      { ...send, text: '' },
      { ...send, clientMessageId: 'not-a-uuid' },
      { ...send, extra: true },
    ]) {
      expectRpcError(() => requireTurnSendParams(invalid), -32602, 'Invalid params for turn/send.');
    }
  });

  it('throws structured RPC errors for invalid wire input', () => {
    expectRpcError(() => parseJsonRpcInboundLine('{'), -32700, /Invalid JSON:/);
    expectRpcError(
      () =>
        parseJsonRpcInboundLine(
          JSON.stringify({
            id: 'req-1',
          }),
        ),
      -32600,
      'Invalid JSON-RPC request.',
    );
    expectRpcError(
      () =>
        requireSessionEnsureParams({
          cwd: '/workspace',
          permissionMode: 'bypassPermissions',
        }),
      -32602,
      'Invalid params for session/ensure.',
    );
  });
});

function expectRpcError(run: () => unknown, code: number, message: string | RegExp): void {
  const thrown = captureRpcError(run);

  expect(thrown.code).toBe(code);
  if (typeof message === 'string') {
    expect(thrown.message).toBe(message);
    return;
  }
  expect(thrown.message).toMatch(message);
}

function captureRpcError(run: () => unknown): ClaudeBrokerRpcError {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(ClaudeBrokerRpcError);
  return thrown as ClaudeBrokerRpcError;
}
