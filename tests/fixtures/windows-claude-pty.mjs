import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';

// This fixture runs under plain Node in a fresh process. Resolve the .js
// specifiers within Coral's TypeScript source tree without requiring dist/.
const src = new URL('../../src/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(src) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      specifier = specifier.slice(0, -3) + '.ts';
    }
    return next(specifier, context);
  },
});
const { runWindowsPtyOwner, spawnWindowsPty, WINDOWS_PTY_MODE } =
  await import('../../src/providers/claude/appserver/windows-pty.ts');

const entry = fileURLToPath(import.meta.url);
const options = { env: process.env, cols: 120, rows: 30 };
const resources = () =>
  process
    .getActiveResourcesInfo()
    .filter((kind) => ['MessagePort', 'PipeWrap', 'ProcessWrap'].includes(kind))
    .sort();

function handleCount() {
  const count = Number(
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${process.pid}).HandleCount`],
      { encoding: 'utf8', windowsHide: true },
    ),
  );
  assert.ok(count > 0);
  return count;
}

async function run(stop) {
  const script = stop
    ? 'process.stdin.setRawMode(true);process.stdin.once("data",b=>console.log("ack="+b));console.log("ready");setTimeout(()=>{},20000)'
    : 'console.log("ready");process.exitCode=17';
  const terminal = await spawnWindowsPty(entry, { command: process.execPath, args: ['-e', script], options });
  let text = '';
  let sent = false;
  const exit = new Promise((resolve) => terminal.onExit(resolve));
  terminal.onData((chunk) => {
    text += chunk;
    if (stop && !sent && text.includes('ready')) {
      sent = true;
      terminal.write('x');
    }
    if (stop && text.includes('ack=x')) {
      terminal.kill('SIGTERM');
      terminal.kill('SIGKILL');
    }
  });
  const event = await exit;
  assert.ifError(event.error);
  assert.ok(text.includes('ready'));
  if (stop) assert.ok(text.includes('ack=x'));
  else assert.equal(event.code, 17);
  await sleep(50);
}

if (process.argv[2] === WINDOWS_PTY_MODE) {
  if (process.env.CORAL_TEST_STALL) {
    process.on('message', () => {});
    if (process.env.CORAL_TEST_STALL === 'stop') process.send({ ready: true });
    setTimeout(() => process.exit(2), 15000);
  } else runWindowsPtyOwner();
} else {
  // Warm up Node's lazy process and stdio handles before comparing counts.
  await run(false);
  handleCount();
  const baseline = resources();
  const before = handleCount();
  await assert.rejects(
    spawnWindowsPty(entry, { command: join(entry, 'missing.exe'), args: [], options }),
    /File not found|does not exist/i,
  );
  for (const stop of [false, true, false, false]) {
    await run(stop);
    assert.deepEqual(resources(), baseline);
  }
  const stall = (stage) =>
    spawnWindowsPty(entry, {
      command: process.execPath,
      args: [],
      options: { ...options, env: { ...process.env, CORAL_TEST_STALL: stage } },
    });
  const hung = await stall('stop');
  const closed = new Promise((resolve) => hung.onExit(resolve));
  hung.kill('SIGTERM');
  hung.kill('SIGKILL');
  assert.equal((await closed).signal, 'SIGKILL');
  await assert.rejects(stall('startup'), /startup timed out/);
  await sleep(50);
  assert.deepEqual(resources(), baseline);
  const after = handleCount();
  assert.ok(after <= before, `PTY handles increased from ${before} to ${after}`);
  console.log('PTY drained', before, after);
}
