import { execFileSync } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { win32 } from 'node:path';
import type { ProcessIncarnation } from './node-process.js';
import { secureWindowsCoordinatorPipe, windowsRetirementPipe } from './windows-coordinator-pipe.js';

type ChildIdentity = Readonly<{ pid: number; incarnation: ProcessIncarnation }>;

// A replacement supervisor has no ChildProcess handle for the original launch.
// Keep this control channel independent of discovery, store ownership and health.
export async function listenForWindowsRetirement(
  launchId: string,
  incarnation: ProcessIncarnation,
  retire: () => void,
): Promise<Server> {
  const pipe = windowsRetirementPipe(launchId, process.pid, incarnation);
  let requested = false;
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    socket.once('data', (data: Buffer) => {
      socket.destroy();
      if (requested || data.length !== 1 || data[0] !== 1) return;
      requested = true;
      retire();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    secureWindowsCoordinatorPipe(pipe);
    return server.unref();
  } catch (error) {
    server.close();
    throw error;
  }
}

// Pin the Windows process handle before reading its creation FILETIME. Keep
// that same Process object open through Kill; never signal a re-looked-up PID.
const terminate = `
$ErrorActionPreference = 'Stop'
$p = [Diagnostics.Process]::GetProcessById([int]$env:CORAL_RETIRE_PID)
try {
  $null = $p.Handle
  if (('win32:' + $p.StartTime.ToFileTimeUtc()) -ne $env:CORAL_RETIRE_IDENTITY) { exit 1 }
  $p.Kill()
  'sent'
} finally { $p.Dispose() }
`;

function isWindowsIdentity({ pid, incarnation }: ChildIdentity): boolean {
  return (
    process.platform === 'win32' &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    pid <= 0x7fffffff &&
    /^win32:[1-9]\d{17}$/u.test(incarnation)
  );
}

export function signalWindowsCoordinator(
  launchId: string,
  child: ChildIdentity,
  signal: 'SIGTERM' | 'SIGKILL',
): boolean {
  const { pid, incarnation } = child;
  if (!launchId || !isWindowsIdentity(child)) return false;
  try {
    if (signal === 'SIGTERM') {
      // Queue the request even if the target event loop is blocked. Only a
      // completed write starts the supervisor's monotonic grace interval.
      const fd = openSync(windowsRetirementPipe(launchId, pid, incarnation), 'r+');
      try {
        return writeSync(fd, Buffer.from([1])) === 1;
      } finally {
        closeSync(fd);
      }
    }
    return terminateWindowsProcess(child);
  } catch {
    return false;
  }
}

export function terminateWindowsProcess(child: ChildIdentity): boolean {
  if (!isWindowsIdentity(child)) return false;
  const { pid, incarnation } = child;
  try {
    const root = process.env.SystemRoot;
    if (pid === process.pid || !root || !/^[a-z]:[\\/]/iu.test(root)) return false;
    const output = execFileSync(
      win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', terminate],
      {
        env: { ...process.env, CORAL_RETIRE_PID: String(pid), CORAL_RETIRE_IDENTITY: incarnation },
        windowsHide: true,
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return output.trim() === 'sent';
  } catch {
    return false;
  }
}
