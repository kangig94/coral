// One stream-json child per execution. A gated turn waits for steering or interruption.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('2.1.351 (Claude Code)');
} else if (args[0] === 'auth') {
  assert.deepEqual(args, ['auth', 'status', '--json']);
  console.log(JSON.stringify({ loggedIn: true }));
} else {
  runPrint();
}

function runPrint() {
  const state = path.join(process.env.HOME, '.fake-claude-state');
  const option = (flag) => {
    assert.ok(args.includes(flag), 'Missing ' + flag);
    return args[args.indexOf(flag) + 1];
  };
  assert.equal(args[0], '-p');
  assert.equal(option('--input-format'), 'stream-json');
  assert.equal(option('--output-format'), 'stream-json');
  assert.ok(args.includes('--replay-user-messages'));
  const resuming = args.includes('--resume');
  const session = option(resuming ? '--resume' : '--session-id');
  assert.match(session, /^[0-9a-f-]{36}$/u);
  const project = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'fixture');
  const transcript = path.join(project, session + '.jsonl');
  fs.mkdirSync(project, { recursive: true });
  assert.equal(fs.existsSync(transcript), resuming);
  const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
  const input = readline.createInterface({ input: process.stdin });
  const markActive = () => {
    fs.writeFileSync(path.join(state, 'pid'), String(process.pid));
    fs.renameSync(path.join(state, 'pid'), path.join(state, 'active'));
  };
  const finish = (result) => {
    send({ type: 'result', subtype: 'success', session_id: session, result, is_error: false, num_turns: 1 });
    input.close();
  };
  input.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
      const action = message.request.subtype;
      if (action === 'initialize') {
        send({ type: 'system', subtype: 'init', session_id: session, model: 'haiku' });
      }
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
      if (action === 'interrupt') {
        fs.writeFileSync(path.join(state, 'interrupted'), session);
        finish('interrupted');
      }
      return;
    }
    assert.equal(message.type, 'user');
    fs.appendFileSync(transcript, JSON.stringify(message) + '\n');
    send({ ...message, session_id: session, isReplay: true });
    if (fs.existsSync(path.join(state, 'transfer'))) {
      assert.equal(resuming, false);
      if (!fs.existsSync(path.join(state, 'active'))) {
        fs.writeFileSync(path.join(state, 'session'), session);
        markActive();
        send({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'before-transfer' } }] },
        });
      } else {
        finish(`steered ${session} ${process.pid} ${message.message.content}`);
      }
    } else if (!resuming) {
      fs.writeFileSync(path.join(state, 'session'), session);
      finish('created ' + session);
    } else if (!fs.existsSync(path.join(state, 'interrupted'))) {
      markActive();
    } else {
      finish('resumed ' + session);
    }
  });
}
