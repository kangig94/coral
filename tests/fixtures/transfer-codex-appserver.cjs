#!/usr/bin/env node
// Each gated turn stays live until its own release or a matching interrupt.
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

if (process.argv[2] === 'app-server' && process.argv[3] === '--help') {
  process.stdout.write('fake codex app-server\n');
  process.exit(0);
}
if (process.argv[2] !== 'app-server') process.exit(1);

const state = path.join(process.env.HOME, '.fake-codex-state');
const activeTurns = new Map();

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const progress = ({ threadId, turnId }, tool) =>
  send({
    method: 'item/started',
    params: { threadId, turnId, item: { type: 'dynamicToolCall', id: `item-${tool}`, tool, status: 'inProgress' } },
  });
const finish = ({ threadId, turnId }, status) => {
  activeTurns.delete(turnId);
  if (status === 'completed') {
    send({
      method: 'item/completed',
      params: { threadId, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: `done ${turnId}` } },
    });
  }
  fs.writeFileSync(path.join(state, `terminal-${turnId}`), status);
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
};
const poll = (turn) => {
  if (!activeTurns.has(turn.turnId)) return;
  if (!turn.emitted && fs.existsSync(path.join(state, `emit-${turn.turnId}`))) {
    turn.emitted = true;
    progress(turn, 'after-transfer');
  }
  if (fs.existsSync(path.join(state, `release-${turn.turnId}`))) {
    finish(turn, 'completed');
    return;
  }
  setTimeout(() => poll(turn), 20);
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  switch (message.method) {
    case 'initialize':
      send({ id: message.id, result: {} });
      break;
    case 'config/read':
      send({ id: message.id, result: { config: {} } });
      break;
    case 'thread/start': {
      const threadId = randomUUID();
      // A continuation requires the original rollout in the selected profile.
      const sessions = path.join(process.env.HOME, '.codex', 'sessions');
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(
        path.join(sessions, `rollout-test-${threadId}.jsonl`),
        JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n',
      );
      send({ method: 'thread/started', params: { thread: { id: threadId } } });
      send({ id: message.id, result: { thread: { id: threadId } } });
      break;
    }
    case 'thread/unsubscribe':
      send({ id: message.id, result: { status: 'unsubscribed' } });
      break;
    case 'thread/resume': {
      const { threadId } = message.params;
      fs.writeFileSync(path.join(state, 'resumed-thread'), threadId);
      send({ id: message.id, result: { thread: { id: threadId } } });
      break;
    }
    case 'turn/start': {
      const { threadId } = message.params;
      const turnId = randomUUID();
      const turn = { threadId, turnId, pid: process.pid };
      activeTurns.set(turnId, turn);
      fs.appendFileSync(path.join(state, 'turns.jsonl'), JSON.stringify(turn) + '\n');
      send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
      send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress' } } });
      // The continuation test releases its next turn immediately.
      if (fs.existsSync(path.join(state, 'complete-next'))) {
        fs.unlinkSync(path.join(state, 'complete-next'));
        finish(turn, 'completed');
        break;
      }
      progress(turn, 'before-transfer');
      poll(turn);
      break;
    }
    case 'turn/interrupt': {
      const turn = activeTurns.get(message.params.turnId);
      if (!turn || turn.threadId !== message.params.threadId) {
        send({ id: message.id, error: { code: -32602, message: 'unknown thread or turn' } });
        break;
      }
      send({ id: message.id, result: {} });
      finish(turn, 'interrupted');
      break;
    }
    default:
      send({ id: message.id, error: { code: -32601, message: 'unsupported method' } });
  }
});
