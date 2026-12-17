import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { probeProcessIncarnation, type ProcessIncarnation } from '#src/infra/node-process.js';
import { listenForWindowsRetirement, signalWindowsCoordinator } from '#src/infra/windows-coordinator-retirement.js';
import { coordinatorPaths } from '#src/infra/path/coordinator.js';
import { windowsCoordinatorPipe } from '#src/infra/windows-coordinator-pipe.js';
import { bindPublishedSocket, bindSocket } from '#src/transport/ipc/server.js';

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

describe.runIf(process.platform === 'win32')('local Windows named pipe binding', () => {
  it('queues a graceful request only for the named admission and delivers it once', async () => {
    const id = randomUUID();
    const incarnation = probeProcessIncarnation(process.pid);
    if (!incarnation) throw new Error('Missing own incarnation');
    const self = { pid: process.pid, incarnation };
    const retire = vi.fn();
    const server = await listenForWindowsRetirement(id, incarnation, retire);
    try {
      expect(signalWindowsCoordinator(randomUUID(), self, 'SIGTERM')).toBe(false);
      expect(signalWindowsCoordinator(id, self, 'SIGTERM')).toBe(true);
      await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce());
      expect(signalWindowsCoordinator(id, self, 'SIGTERM')).toBe(true);
    } finally {
      await close(server);
    }
    expect(retire).toHaveBeenCalledOnce();
    expect(signalWindowsCoordinator(id, self, 'SIGTERM')).toBe(false);
  });

  it('refuses a reused PID and terminates only the process with the matching FILETIME', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const exited = once(child, 'close');
    try {
      const pid = child.pid;
      if (!pid) throw new Error('No test child');
      const incarnation = probeProcessIncarnation(pid);
      if (!incarnation) throw new Error('Missing test child incarnation');
      const wrong = ('win32:' + (BigInt(incarnation.slice(6)) + 1n)) as ProcessIncarnation;
      const id = randomUUID();
      expect(signalWindowsCoordinator(id, { pid, incarnation: wrong }, 'SIGKILL')).toBe(false);
      expect(probeProcessIncarnation(pid)).toBe(incarnation);
      expect(signalWindowsCoordinator(id, { pid, incarnation }, 'SIGKILL')).toBe(true);
      await exited;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  });

  it('keeps a stable private name per run directory and flavor, independent of temp socket limits', () => {
    const baseDir = join(tmpdir(), '한글 경로', 'long'.repeat(40), randomUUID());
    const { runDir, socketPath, legacySocketPath } = coordinatorPaths('prod', { baseDir });
    expect(socketPath).toMatch(/^\\\\\.\\pipe\\coral-coordinator-[a-f0-9]{64}$/u);
    expect(windowsCoordinatorPipe(runDir.toUpperCase().replaceAll('\\', '/') + '/', 'prod')).toBe(socketPath);
    expect(windowsCoordinatorPipe(runDir, 'dev')).not.toBe(socketPath);
    expect(windowsCoordinatorPipe(runDir + 'x', 'prod')).not.toBe(socketPath);
    expect(legacySocketPath).not.toBe(socketPath);
  });

  it('restricts the bound coordinator pipe to its local owner before returning', async () => {
    const pipe = windowsCoordinatorPipe(join(tmpdir(), randomUUID()), 'prod');
    const server = createServer((socket) => socket.resume());
    try {
      await expect(bindSocket(server, pipe)).resolves.toEqual({ kind: 'bound' });
      const check = `
        $ErrorActionPreference = 'Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $stream = [IO.Pipes.NamedPipeClientStream]::new('.', $env:CORAL_TEST_PIPE)
        try {
          $stream.Connect(1000)
          $acl = $stream.GetAccessControl()
          if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { throw 'Wrong owner' }
          if ($acl.GetSecurityDescriptorSddlForm('Access') -ne ('D:P(D;;FA;;;NU)(A;;FA;;;' + $sid.Value + ')')) {
            throw 'Wrong pipe access'
          }
        } finally { $stream.Dispose() }
      `;
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], {
        windowsHide: true,
        timeout: 5000,
        env: { ...process.env, CORAL_TEST_PIPE: basename(pipe) },
      });
    } finally {
      await close(server);
    }
  });

  it('elects one listener, preserves its connections and allows rebinding after close', async () => {
    const pipe = `\\\\.\\pipe\\coral-test-${randomUUID()}`;
    const servers = [createServer(), createServer()];
    for (const server of servers) server.on('connection', (socket) => socket.pipe(socket));
    try {
      const results = await Promise.all(servers.map((server) => bindSocket(server, pipe)));
      expect(results).toContainEqual({ kind: 'bound' });
      expect(results).toContainEqual({ kind: 'incumbent', reason: 'live-listener' });
      const winner = results.findIndex((result) => result.kind === 'bound');
      const successor = servers[1 - winner];
      expect(successor.listening).toBe(false);
      const client = createConnection(pipe);
      try {
        const reply = once(client, 'data');
        client.write('coral');
        const [data] = await reply;
        expect(data.toString()).toBe('coral');
      } finally {
        client.destroy();
      }
      await close(servers[winner]);
      await expect(bindSocket(successor, pipe)).resolves.toEqual({ kind: 'bound' });
    } finally {
      await Promise.all(servers.map(close));
    }
  });

  it('reclaims the name after the listener process dies without closing the pipe', async () => {
    const pipe = `\\\\.\\pipe\\coral-test-${randomUUID()}`;
    const program = `
      setTimeout(() => process.exit(2), 10000).unref();
      require('node:net').createServer().listen(process.argv[1], () => process.stdout.write('ready'));
    `;
    const child = spawn(process.execPath, ['-e', program, pipe], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = once(child, 'close');
    const server = createServer();
    try {
      const [ready] = await Promise.race([once(child.stdout, 'data'), exited]);
      expect(String(ready)).toBe('ready');
      await expect(bindSocket(server, pipe)).resolves.toEqual({ kind: 'incumbent', reason: 'live-listener' });
      expect(child.kill('SIGKILL')).toBe(true);
      await exited;
      await expect(bindSocket(server, pipe)).resolves.toEqual({ kind: 'bound' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      await close(server);
    }
  });

  it('refuses to use a published filename as proof of pipe ownership', async () => {
    const ownedSocketName = `coral-test-${randomUUID()}`;
    const socketPath = `\\\\.\\pipe\\${ownedSocketName}`;
    const server = createServer();
    try {
      await expect(bindPublishedSocket(server, { socketPath, ownedSocketName })).rejects.toThrow(/named pipe/);
      expect(server.listening).toBe(false);
    } finally {
      await close(server);
    }
  });
});
