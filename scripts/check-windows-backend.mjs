import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

assert.equal(process.platform, 'win32');
const home = mkdtempSync(join(tmpdir(), 'coral 기동 '));
const build = fileURLToPath(new URL('../clients/build/', import.meta.url));
const bridge = join(home, 'plugin', 'bridge');
const testLoss = process.argv.includes('--supervisor-loss');
if (testLoss) cpSync(build, bridge, { recursive: true });
const cli = join(testLoss ? bridge : build, 'coral-cli');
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

async function replaceSupervisor(first) {
  const { supervision, incarnation } = JSON.parse(readFileSync(record, 'utf8'));
  assert.equal(supervision.parent.pid, first.parent);
  // Only interrupt this test's isolated plugin. Pin the process handle before
  // checking both the creation time and the staged sentinel command line.
  const interrupt = `
    $ErrorActionPreference = 'Stop'
    $p = [Diagnostics.Process]::GetProcessById([int]$env:TEST_SUPERVISOR)
    try {
      $null = $p.Handle
      if (('win32:' + $p.StartTime.ToFileTimeUtc()) -ne $env:TEST_IDENTITY) { throw 'Wrong supervisor incarnation' }
      $cmd = (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $p.Id)).CommandLine
      if (!$cmd.Contains($env:TEST_SENTINEL)) { throw 'Wrong supervisor bundle' }
      $p.Kill()
      if (!$p.WaitForExit(5000)) { throw 'Supervisor still running' }
    } finally { $p.Dispose() }
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', interrupt], {
    windowsHide: true,
    timeout: 15000,
    env: {
      ...env,
      TEST_SUPERVISOR: String(first.parent),
      TEST_IDENTITY: supervision.parent.incarnation,
      TEST_SENTINEL: join(bridge, 'coral-sentinel.cjs'),
    },
  });
  const status = join(home, '.coral', 'gen2', 'run', 'launch-status.v1.json');
  for (let i = 0; i < 300; i++) {
    assert.equal(exited(first.pid), false, 'Coordinator exited with its supervisor');
    if (existsSync(status)) {
      const evidence = JSON.parse(readFileSync(status, 'utf8')).inheritedHealth?.find(
        (entry) =>
          entry.launchId === supervision.launchId &&
          entry.child.pid === first.pid &&
          entry.child.incarnation === incarnation &&
          entry.supervisor.pid !== first.parent,
      );
      if (evidence && !exited(evidence.supervisor.pid)) {
        checkStatus();
        return evidence.supervisor.pid;
      }
    }
    await delay(100);
  }
  throw new Error('No replacement supervisor observed the original coordinator');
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
  const parent = testLoss ? await replaceSupervisor(first) : first.parent;
  await shutdown({ ...first, parent });
  if (testLoss) {
    assert.equal(
      existsSync(join(home, '.coral', 'gen2', 'run', 'upgrade.v1.json')),
      false,
      'Replacing a supervisor on the same Windows build must not queue a coordinator upgrade',
    );
  }
  const next = await start();
  assert.notEqual(next.instance, first.instance);
  assert.equal(next.pipe, first.pipe);
  checkStatus();
  await shutdown(next);
  console.log('Verified concurrent Windows backend startup, reuse, shutdown and same-home restart.');
  if (testLoss) console.log('Verified supervisor replacement and inherited coordinator health.');
} finally {
  if (existsSync(record)) {
    const info = JSON.parse(readFileSync(record, 'utf8'));
    await shutdown({ pid: info.pid, parent: info.supervision.parent.pid });
  }
}
rmSync(home, { recursive: true, force: true, maxRetries: 5 });
