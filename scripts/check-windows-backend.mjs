import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

assert.equal(process.platform, 'win32');
const home = mkdtempSync(join(tmpdir(), 'coral 기동 '));
const build = fileURLToPath(new URL('../clients/build/', import.meta.url));
const bridge = join(home, 'plugin', 'bridge');
const testHang = process.argv.includes('--supervisor-hang');
const testLoss = testHang || process.argv.includes('--supervisor-loss');
const testRelay = process.argv.includes('--relay-loss');
if (testLoss || testRelay) cpSync(build, bridge, { recursive: true });
const cli = join(testLoss || testRelay ? bridge : build, 'coral-cli');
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

// Exercise a real IPC failure in the isolated replacement only. Keep
// the staged bundles and their integrity checks intact.
const disconnect = join(home, 'disconnect');
const released = join(home, 'released');
const stalled = join(home, 'stalled');
if (testLoss) {
  const preload = join(home, 'disconnect.cjs');
  writeFileSync(
    preload,
    `
    const fs = require('node:fs');
    if (process.env.CORAL_RECOVERY_CHALLENGE && process.argv[1] === ${JSON.stringify(join(bridge, 'coral-sentinel.cjs'))}) {
      const trigger = ${JSON.stringify(disconnect)};
      const poll = setInterval(() => {
        if (!fs.existsSync(trigger) || fs.readFileSync(trigger, 'utf8') !== String(process.pid)) return;
        clearInterval(poll);
        fs.unlinkSync(trigger);
        if (${testHang}) {
          if (!process.connected) throw new Error('Expected a connected recovery channel');
          fs.writeFileSync(${JSON.stringify(stalled)}, String(process.pid));
          // Leave IPC open and block the event loop. Bound the fault even
          // when running against a build without silent-supervisor recovery.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12 * 60_000);
          return;
        }
        process.once('disconnect', () => {
          process.once('exit', (code) => fs.writeFileSync(${JSON.stringify(released)}, String(code)));
        });
        process.disconnect();
      }, 100);
      poll.unref();
    }
  `,
  );
  env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
}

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

async function checkStatus() {
  // The two startup CLIs may exit before the coordinator's next reconciliation
  // tick. Only wait for that explicit, temporary hold on a healthy backend.
  let status;
  for (let attempt = 0; ; attempt++) {
    try {
      status = backend('status');
      break;
    } catch (error) {
      if (
        attempt >= 3 ||
        error.status !== 75 ||
        !error.stdout?.startsWith('Backend ok') ||
        !error.stdout.includes('Coordinator reconciliation will retire this selection within 1s')
      ) throw error;
      console.log('Waiting for the coordinator to retire an absent startup owner.');
      await delay(1000);
    }
  }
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

function relayPid(first, interrupt) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $filter = "Name='node.exe' AND ParentProcessId=" + [int]$env:TEST_COORDINATOR
    $relays = @(Get-CimInstance Win32_Process -Filter $filter | Where-Object {
      $_.CommandLine.Contains($env:TEST_BACKEND) -and $_.CommandLine.EndsWith(' --windows-pipe-relay')
    })
    if ($relays.Count -ne 1) { throw 'Expected exactly one isolated relay' }
    $p = [Diagnostics.Process]::GetProcessById($relays[0].ProcessId)
    try {
      $null = $p.Handle
      $check = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $p.Id)
      if ($check.CreationDate -ne $relays[0].CreationDate -or $check.CommandLine -ne $relays[0].CommandLine -or
          $check.ParentProcessId -ne [int]$env:TEST_COORDINATOR) { throw 'Relay changed' }
      if ($env:TEST_INTERRUPT -eq '1') {
        $p.Kill()
        if (!$p.WaitForExit(5000)) { throw 'Relay still running' }
      }
      $p.Id
    } finally { $p.Dispose() }
  `;
  return Number(
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 15000,
      env: {
        ...env,
        TEST_BACKEND: join(bridge, 'coral-backend.cjs'),
        TEST_COORDINATOR: String(first.pid),
        TEST_INTERRUPT: interrupt ? '1' : '0',
      },
    }),
  );
}

async function replaceRelay(first) {
  const original = relayPid(first, true);
  for (let i = 0; i < 100; i++) {
    assert.equal(exited(first.pid), false, 'Coordinator exited with its relay');
    assert.deepEqual(current(), first);
    // A CLI command can itself start a backend. Wait for the pipe independently.
    if (existsSync(first.pipe)) {
      const replacement = relayPid(first, false);
      assert.notEqual(replacement, original);
      await checkStatus();
      assert.deepEqual(current(), first);
      return replacement;
    }
    await delay(150);
  }
  throw new Error('No replacement relay published the original pipe');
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
  const replacement = await waitForSupervisor(first, supervision, incarnation, first.parent);
  writeFileSync(disconnect, String(replacement));
  if (testHang) {
    const startedAt = performance.now();
    for (let i = 0; i < 50 && !existsSync(stalled); i++) await delay(100);
    assert.equal(readFileSync(stalled, 'utf8'), String(replacement));
    while (!exited(replacement) && performance.now() - startedAt < 700_000) {
      assert.deepEqual(current(), first);
      await delay(1000);
    }
    const elapsed = performance.now() - startedAt;
    assert.ok(exited(replacement), 'Unresponsive replacement kept the supervisor lock');
    assert.ok(elapsed >= 650_000, 'Supervisor exited before the lapse and both grace periods');
    console.log(`Stalled replacement exited after ${Math.round(elapsed / 1000)} seconds.`);
    return waitForSupervisor(first, supervision, incarnation, replacement);
  }
  for (let i = 0; i < 150 && !exited(replacement); i++) {
    assert.deepEqual(current(), first);
    await delay(100);
  }
  assert.ok(!existsSync(disconnect), 'Replacement did not receive the disconnect trigger');
  assert.ok(exited(replacement), 'Disconnected replacement kept the supervisor lock');
  assert.equal(readFileSync(released, 'utf8'), '0', 'Disconnected replacement did not exit cleanly');
  return waitForSupervisor(first, supervision, incarnation, replacement);
}

async function waitForSupervisor(first, supervision, incarnation, previous) {
  const status = join(home, '.coral', 'gen2', 'run', 'launch-status.v1.json');
  for (let i = 0; i < 300; i++) {
    assert.equal(exited(first.pid), false, 'Coordinator exited with its supervisor');
    if (existsSync(status)) {
      const evidence = JSON.parse(readFileSync(status, 'utf8')).inheritedHealth?.find(
        (entry) =>
          entry.launchId === supervision.launchId &&
          entry.child.pid === first.pid &&
          entry.child.incarnation === incarnation &&
          entry.supervisor.pid !== previous,
      );
      if (evidence && !exited(evidence.supervisor.pid)) {
        await checkStatus();
        assert.deepEqual(current(), first);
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
  await checkStatus();
  assert.deepEqual(await start(), first);
  const replacement = testRelay ? await replaceRelay(first) : null;
  const parent = testLoss ? await replaceSupervisor(first) : first.parent;
  await shutdown({ ...first, parent });
  if (replacement !== null) {
    for (let i = 0; i < 50 && !exited(replacement); i++) await delay(100);
    assert.ok(exited(replacement), 'Relay survived normal shutdown');
  }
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
  await checkStatus();
  await shutdown(next);
  console.log('Verified concurrent Windows backend startup, reuse, shutdown and same-home restart.');
  if (testHang)
    console.log('Verified replacement after a connected supervisor stalled without restarting the coordinator.');
  else if (testLoss)
    console.log('Verified supervisor replacement after process loss and IPC disconnect without a coordinator restart.');
  if (testRelay) console.log('Verified relay replacement without restarting the coordinator or supervisor.');
} catch (error) {
  // Surface the coordinator's own failure when the CLI only sees recovery.
  // Never print discovery records, credentials or the complete diagnostic.
  const diagnostic = join(home, '.coral', 'gen2', 'run', 'startup-diagnostic.json');
  if (existsSync(diagnostic)) {
    try {
      const { phase, error: cause } = JSON.parse(readFileSync(diagnostic, 'utf8'));
      console.error('Coordinator startup diagnostic', phase, cause?.code, cause?.message);
    } catch {
      console.error('Unreadable coordinator startup diagnostic');
    }
  }
  throw error;
} finally {
  if (existsSync(record)) {
    const info = JSON.parse(readFileSync(record, 'utf8'));
    await shutdown({ pid: info.pid, parent: info.supervision.parent.pid });
  }
}
rmSync(home, { recursive: true, force: true, maxRetries: 5 });
