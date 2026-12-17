import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from '@lydell/node-pty';
import { windowsPtyLifetime } from '../../src/providers/claude/appserver/windows-pty.ts';

// Exercise ConPTY under the same filesystem guard as the broker. The caller
// also checks that this process can drain without an explicit process.exit().
const resources = () =>
  process
    .getActiveResourcesInfo()
    .filter((kind) => kind === 'MessagePort' || kind === 'PipeWrap')
    .sort();
// Worker creation lazily opens the parent's stdio. Include both streams in the baseline.
process.stdout.write('');
process.stderr.write('');
const baseline = resources();
for (const stop of [false, true]) {
  const script = stop ? 'console.log("ready");setTimeout(()=>{},15000)' : 'console.log("ready")';
  const terminal = spawn(process.execPath, ['-e', script], { env: process.env, cols: 120, rows: 30 });
  const lifetime = windowsPtyLifetime(terminal);
  let text = '';
  const exit = new Promise((resolve) => terminal.onExit(resolve));
  terminal.onData((chunk) => {
    text += chunk;
    if (stop && text.includes('ready')) {
      lifetime.kill();
      lifetime.kill();
    }
  });
  const event = await exit;
  lifetime.closed();
  assert.ok(text.includes('ready'));
  if (!stop) assert.equal(event.exitCode, 0);
  for (let i = 0; i < 60 && resources().length > baseline.length; i++) await sleep(50);
  assert.deepEqual(resources(), baseline);
}
console.log('PTY drained');
