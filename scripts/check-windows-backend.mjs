import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

assert.equal(process.platform, 'win32');
const cli = fileURLToPath(new URL('../clients/build/coral-cli', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'coral 기동 '));
const record = join(home, '.coral', 'gen2', 'run', 'coordinator.json');
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(CORAL_|HOME$|USERPROFILE$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/i.test(key),
  ),
);
Object.assign(env, {
  USERPROFILE: home,
  HOME: home,
  CODEX_HOME: join(home, '.codex'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
});

function backend(command) {
  return execFileSync(process.execPath, [cli, 'backend', command], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
  });
}

function current() {
  const info = JSON.parse(readFileSync(record, 'utf8'));
  assert.match(info.socketPath, /^\\\\\.\\pipe\\coral-coordinator-[a-f0-9]{64}$/u);
  assert.ok(info.instanceId && info.pid > 0 && info.supervision.parent.pid > 0);
  return { pid: info.pid, parent: info.supervision.parent.pid, instance: info.instanceId, pipe: info.socketPath };
}

async function start() {
  await promisify(execFile)(process.execPath, [cli, 'backend', 'start'], { env, windowsHide: true, timeout: 90000 });
  return current();
}

function checkStatus() {
  const status = backend('status');
  assert.match(status, /Backend ok/);
  assert.match(status, /Kernel: running/);
  assert.match(status, /recovery: online/);
  assert.match(status, /kb: online/);
}

function exited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return true;
  }
}

async function shutdown({ pid, parent }) {
  backend('shutdown');
  for (let i = 0; i < 300; i++) {
    if (!existsSync(record) && exited(pid) && exited(parent)) return;
    await delay(100);
  }
  throw new Error('Coordinator or supervisor did not finish shutdown');
}

try {
  // Wait for both CLIs even on failure so cleanup cannot race the other start.
  const starts = await Promise.allSettled([start(), start()]);
  for (const result of starts) {
    if (result.status === 'rejected') throw result.reason;
  }
  const first = current();
  for (const result of starts) assert.deepEqual(result.value, first);
  checkStatus();
  assert.deepEqual(await start(), first);
  await shutdown(first);
  const next = await start();
  assert.notEqual(next.instance, first.instance);
  assert.equal(next.pipe, first.pipe);
  checkStatus();
  await shutdown(next);
  console.log('Verified concurrent Windows backend startup, reuse, shutdown and same-home restart.');
} finally {
  if (existsSync(record)) {
    const info = JSON.parse(readFileSync(record, 'utf8'));
    await shutdown({ pid: info.pid, parent: info.supervision.parent.pid });
  }
}
rmSync(home, { recursive: true, force: true, maxRetries: 5 });
