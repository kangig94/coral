import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer, type Server } from 'node:net';
import { describe, expect, it } from 'vitest';
import { bindPublishedSocket, bindSocket } from '#src/transport/ipc/server.js';

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

describe.runIf(process.platform === 'win32')('local Windows named pipe binding', () => {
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
