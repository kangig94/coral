import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { probeProcessIncarnation, type ProcessIncarnation } from '#src/infra/node-process.js';
import { signalOwnedChild } from '#src/coordinator-launch/child-process.js';
import { listenForWindowsRetirement, signalWindowsCoordinator } from '#src/infra/windows-coordinator-retirement.js';
import { coordinatorPaths } from '#src/infra/path/coordinator.js';
import { windowsCoordinatorPipe } from '#src/infra/windows-coordinator-pipe.js';
import { bindPublishedSocket, bindSocket } from '#src/transport/ipc/server.js';
import { startWindowsRelay, joinWindowsRelay, acceptRelayConnections } from '#src/transport/ipc/windows-relay.js';

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

describe.runIf(process.platform === 'win32')('local Windows named pipe binding', () => {
  it('closes half-authenticated loopback clients without waiting for their timeout', async () => {
    const server = createServer({ pauseOnConnect: true });
    const admission = new AbortController();
    const accept = vi.fn((socket: Socket) => socket.destroy());
    const waitForAdmissions = acceptRelayConnections(server, randomUUID(), accept, admission.signal);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing private listener');
    const socket = createConnection(address.port, address.address);
    try {
      await once(socket, 'data');
      const closed = new Promise<void>((resolve) => socket.once('close', resolve));
      socket.on('error', () => socket.destroy());
      let drained = false;
      const drain = waitForAdmissions().then(() => {
        drained = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(drained).toBe(false);
      admission.abort();
      await Promise.all([closed, close(server), drain]);
      expect(drained).toBe(true);
      expect(accept).not.toHaveBeenCalled();
    } finally {
      socket.destroy();
      await close(server);
    }
  }, 2000);

  it('does not deliver unauthenticated loopback connections to Coral', async () => {
    const accept = vi.fn((socket: Socket) => socket.destroy());
    const server = createServer({ pauseOnConnect: true });
    acceptRelayConnections(server, randomUUID(), accept);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing private listener');
      expect(address.address).toBe('127.0.0.1');
      const client = createConnection(address.port, address.address);
      client.on('error', () => client.destroy());
      const closed = new Promise<void>((resolve) => client.once('close', resolve));
      client.resume();
      client.write(Buffer.alloc(32));
      await closed;
      expect(accept).not.toHaveBeenCalled();
    } finally {
      await close(server);
    }
  });

  it('closes the public pipe when the private listener ends before proving its identity', async () => {
    const path = windowsCoordinatorPipe(join(tmpdir(), randomUUID()), 'prod');
    const server = createServer({ pauseOnConnect: true });
    const relay = await startWindowsRelay(
      [{ path, server, accept: vi.fn() }],
      join(process.cwd(), 'clients/build/coral-backend.cjs'),
    );
    if ('kind' in relay) throw new Error('Unexpected existing relay');
    server.removeAllListeners('connection');
    server.on('connection', (socket) => socket.resume().end());
    const client = createConnection(path);
    try {
      client.resume();
      await vi.waitFor(() => expect(client.closed).toBe(true), { timeout: 2000 });
    } finally {
      client.destroy();
      relay.close();
      await close(server);
    }
  });

  it('switches and rolls back both public names without exposing the private endpoints', async () => {
    const paths = ['primary', 'legacy'].map((name) =>
      windowsCoordinatorPipe(join(tmpdir(), randomUUID(), name), 'prod'),
    );
    const routes = (owner: string) =>
      paths.map((path) => ({
        server: createServer({ pauseOnConnect: true }),
        path,
        accept: (socket: Socket) => {
          socket.on('error', () => socket.destroy());
          socket.once('data', () => socket.end(owner));
          socket.resume();
        },
      }));
    const original = routes('original');
    const next = routes('next');
    const executable = join(process.cwd(), 'clients/build/coral-backend.cjs');
    const relay = await startWindowsRelay(original, executable);
    if ('kind' in relay) throw new Error('Unexpected existing relay');
    const check = async (owner: string) => {
      for (const path of paths) {
        const socket = createConnection(path);
        try {
          const response = once(socket, 'data');
          socket.write('test');
          expect((await response)[0].toString()).toBe(owner);
        } finally {
          socket.destroy();
        }
      }
    };
    try {
      await expect(joinWindowsRelay({ ...relay.ticket, secret: '0'.repeat(64) }, [], vi.fn())).rejects.toThrow();
      const successor = await startWindowsRelay(next, executable, relay.ticket);
      if ('kind' in successor) throw new Error('Unexpected existing relay');
      try {
        await check('original');
        // Hold a legacy connection between the relay's connect() and the
        // incumbent's admission callback. Its local pending map is still empty.
        const legacy = original[1].server;
        const authenticate = legacy.listeners('connection')[0] as (socket: Socket) => void;
        legacy.off('connection', authenticate);
        const incoming = once(legacy, 'connection');
        const client = createConnection(paths[1]);
        const reply = once(client, 'data');
        client.write('in flight');
        const [pending] = (await incoming) as [Socket];
        legacy.on('connection', authenticate);
        try {
          const retired = vi.fn();
          const draining = relay.waitForAdmissions().then(retired);
          await check('original');
          expect(retired).not.toHaveBeenCalled();
          successor.activate();
          await check('next');
          expect(retired).not.toHaveBeenCalled();
          authenticate(pending);
          await draining;
          expect(retired).toHaveBeenCalledOnce();
          expect((await reply)[0].toString()).toBe('original');
        } finally {
          pending.destroy();
          client.destroy();
        }
        relay.activate();
        await successor.waitForAdmissions();
        const retiredAgain = vi.fn();
        const finalDrain = relay.waitForAdmissions().then(retiredAgain);
        await check('original');
        expect(retiredAgain).not.toHaveBeenCalled();
        successor.activate();
        await finalDrain;
        expect(retiredAgain).toHaveBeenCalledOnce();
        relay.close();
        await check('next');
      } finally {
        successor.close();
      }
    } finally {
      relay.close();
      await Promise.all([...original, ...next].map((route) => close(route.server)));
    }
  });

  it('bounds missing retirement notices and skips the wait for inherited legacy tickets', async () => {
    const path = windowsCoordinatorPipe(join(tmpdir(), randomUUID()), 'prod');
    const route = () => ({
      server: createServer({ pauseOnConnect: true }),
      path,
      accept: (socket: Socket) => socket.destroy(),
    });
    const original = route();
    const next = route();
    const executable = join(process.cwd(), 'clients/build/coral-backend.cjs');
    const relay = await startWindowsRelay([original], executable);
    if ('kind' in relay) throw new Error('Unexpected existing relay');
    try {
      const { lease, secret } = relay.ticket;
      const legacy = await startWindowsRelay([next], executable, { lease, secret });
      if ('kind' in legacy) throw new Error('Unexpected existing relay');
      const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const drained = vi.fn();
        const waiting = relay.waitForAdmissions().then(drained);
        await vi.advanceTimersByTimeAsync(4999);
        expect(drained).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await waiting;
        expect(warning).toHaveBeenCalledExactlyOnceWith('Windows relay route retirement timed out');

        legacy.activate();
        await relay.waitForAdmissions();
        await legacy.waitForAdmissions();
        expect(vi.getTimerCount()).toBe(0);
        expect(warning).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
        warning.mockRestore();
        legacy.close();
      }
    } finally {
      relay.close();
      await Promise.all([close(original.server), close(next.server)]);
    }
  });

  it('can retire an admitted coordinator before its supervisor acknowledges startup', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'coral-unacknowledged-'));
    const launchId = randomUUID();
    const child = spawn(process.execPath, [join(process.cwd(), 'clients/build/coral-backend.cjs')], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...process.env, CORAL_LAUNCH_ADMISSION: '1' },
    });
    const exited = once(child, 'close');
    try {
      const pid = child.pid;
      if (!pid) throw new Error('No coordinator child');
      const admitted = once(child, 'message', { signal: AbortSignal.timeout(7000) });
      child.send({
        kind: 'coral-launch-admit',
        runDir,
        launchId,
        parent: { pid: process.pid, incarnation: probeProcessIncarnation(process.pid) },
        purpose: 'startup',
        build: { version: '0.10.14', buildSetId: 'test', bundleHash: 'test', flavor: 'prod' },
      });
      expect((await admitted)[0]).toMatchObject({ kind: 'coral-launch-admitted', launchId, pid });
      const incarnation = probeProcessIncarnation(pid);
      if (!incarnation) throw new Error('Missing coordinator child identity');
      expect(signalWindowsCoordinator(launchId, { pid, incarnation }, 'SIGTERM')).toBe(true);
      await vi.waitFor(() => expect(child.exitCode).toBe(1), { timeout: 3000 });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it('queues a graceful request only for the named admission and delivers it once', async () => {
    const id = randomUUID();
    const incarnation = probeProcessIncarnation(process.pid);
    if (!incarnation) throw new Error('Missing own incarnation');
    const self = { pid: process.pid, incarnation };
    const retire = vi.fn();
    const server = await listenForWindowsRetirement(id, incarnation, retire);
    try {
      expect(signalWindowsCoordinator(randomUUID(), self, 'SIGTERM')).toBe(false);
      const owned = { pid: self.pid, exitCode: null, signalCode: null, kill: vi.fn() };
      expect(signalOwnedChild(owned as unknown as ChildProcess, id, self, 'SIGTERM', 100)).toBe('SIGTERM');
      expect(owned.kill).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce());
      expect(signalWindowsCoordinator(id, self, 'SIGTERM')).toBe(true);
    } finally {
      await close(server);
    }
    expect(retire).toHaveBeenCalledOnce();
    expect(signalWindowsCoordinator(id, self, 'SIGTERM')).toBe(false);
  });

  it('allows an owned child time to initialize the retirement pipe before forced termination', () => {
    const incarnation = probeProcessIncarnation(process.pid);
    if (!incarnation) throw new Error('Missing own incarnation');
    const identity = { pid: process.pid, incarnation };
    const kill = vi.fn(() => true);
    const owned = { pid: process.pid, exitCode: null, signalCode: null, kill } as unknown as ChildProcess;
    const id = randomUUID();
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      expect(signalOwnedChild(owned, id, identity, 'SIGTERM', 1000)).toBeNull();
      vi.advanceTimersByTime(999);
      expect(signalOwnedChild(owned, id, identity, 'SIGTERM', 1000)).toBeNull();
      expect(kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(signalOwnedChild(owned, id, identity, 'SIGTERM', 1000)).toBe('SIGKILL');
      expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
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
          # Windows can render a well-known SID as a short SDDL alias. Compare
          # the protected flag and both ordered ACEs, including masks and SIDs.
          $actual = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
          $expected = [Security.AccessControl.RawSecurityDescriptor]::new('D:P(D;;FA;;;NU)(A;;FA;;;' + $sid.Value + ')')
          function Get-AclBytes($dacl) {
            $bytes = [byte[]]::new($dacl.BinaryLength)
            $dacl.GetBinaryForm($bytes, 0)
            [Convert]::ToBase64String($bytes)
          }
          if (!$acl.AreAccessRulesProtected -or
              (Get-AclBytes $actual.DiscretionaryAcl) -cne (Get-AclBytes $expected.DiscretionaryAcl)) {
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
