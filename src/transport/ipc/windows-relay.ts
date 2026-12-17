import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { isWindowsCoordinatorPipe, secureWindowsCoordinatorPipe } from '../../infra/windows-coordinator-pipe.js';

// The public pipe never changes owners during a succession. Only the
// authenticated connections with a pending frame cross Node's IPC.
export type RelayTicket = { lease: string; secret: string; retirementNotice?: true };
type Route = { path: string; port: number };
type Offer = { ticket: RelayTicket; routes: Route[] };
type Result = { kind: 'bound' } | { kind: 'incumbent'; socketPath: string };

const host = '127.0.0.1';
const deadline = 5000;
const maxPending = 128;
const retirementNotice = 'R';

function proof(secret: string, direction: string, nonce: Buffer, client: number, server: number): Buffer {
  return createHmac('sha256', secret)
    .update(JSON.stringify([direction, client, server]))
    .update(nonce)
    .digest();
}

// Read just the authentication bytes; a coalesced first RPC frame must remain
// in the socket buffer for the normal framing and handover machinery.
function readProof(socket: Socket, receive: (bytes: Buffer) => void): void {
  const read = () => {
    const bytes = socket.read(32) as Buffer | null;
    if (bytes === null) return;
    socket.off('readable', read);
    if (bytes.length !== 32) socket.destroy();
    else receive(bytes);
  };
  socket.on('readable', read);
  read();
}

export function acceptRelayConnections(
  server: Server,
  secret: string,
  accept: (socket: Socket) => void,
  signal?: AbortSignal,
): () => Promise<void> {
  const pending = new Map<Socket, Promise<void>>();
  signal?.addEventListener(
    'abort',
    () => {
      for (const socket of pending.keys()) socket.destroy();
    },
    { once: true },
  );
  server.on('connection', (socket: Socket) => {
    const client = socket.remotePort;
    const local = socket.localPort;
    if (signal?.aborted || !client || !local || socket.remoteAddress !== host || pending.size >= maxPending) {
      socket.destroy();
      return;
    }
    let finish!: () => void;
    pending.set(
      socket,
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const drop = () => socket.destroy();
    const timeout = setTimeout(drop, deadline);
    timeout.unref();
    const release = () => {
      clearTimeout(timeout);
      pending.delete(socket);
      finish();
    };
    socket.once('close', release);
    socket.once('error', drop);
    const nonce = randomBytes(32);
    socket.write(Buffer.concat([nonce, proof(secret, 'server', nonce, client, local)]));
    readProof(socket, (response) => {
      if (
        signal?.aborted ||
        socket.destroyed ||
        !timingSafeEqual(response, proof(secret, 'relay', nonce, client, local))
      )
        return drop();
      socket.off('error', drop);
      socket.off('close', release);
      release();
      socket.pause();
      accept(socket);
    });
  });
  // Snapshot only handshakes already accepted on this port. Later attempts
  // cannot extend the wait beyond the existing authentication deadlines.
  return async () => {
    await Promise.all(pending.values());
  };
}

function forward(pipe: Socket, port: number, secret: string, connecting: Set<Promise<void>>): void {
  const tcp = createConnection({ port, host });
  // The server proof means the incumbent has registered this socket in
  // acceptRelayConnections. Do not wait for the lifetime of the RPC itself.
  let admitted!: () => void;
  const admission = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  connecting.add(admission);
  const finish = () => {
    clearTimeout(timeout);
    tcp.off('close', finish);
    connecting.delete(admission);
    admitted();
  };
  const close = () => {
    pipe.destroy();
    tcp.destroy();
  };
  pipe.once('error', close);
  tcp.once('error', close);
  let forwarding = false;
  // pipe() propagates a clean EOF after pending writes have drained.
  // Before authentication neither stream is piped, so even a clean EOF
  // must close its peer explicitly.
  pipe.once('close', () => {
    if (!forwarding || !pipe.readableEnded) tcp.destroy();
  });
  tcp.once('close', finish);
  tcp.once('close', () => {
    if (!forwarding || !tcp.readableEnded) pipe.destroy();
  });
  const timeout = setTimeout(close, deadline);
  timeout.unref();
  // Do not send a single client byte to a port that may have been reused.
  readProof(tcp, (nonce) => {
    readProof(tcp, (mac) => {
      const local = tcp.localPort;
      if (!local || !timingSafeEqual(mac, proof(secret, 'server', nonce, local, port))) return close();
      finish();
      tcp.write(proof(secret, 'relay', nonce, local, port));
      forwarding = true;
      pipe.pipe(tcp).pipe(pipe);
    });
  });
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function leaseProof(ticket: RelayTicket, routes: Route[], nonce: Buffer, role: 'holder' | 'relay'): Buffer {
  return createHmac('sha256', ticket.secret)
    .update(JSON.stringify([role, ticket.lease, routes.map((route) => route.path)]))
    .update(nonce)
    .digest();
}

async function publish({ ticket, routes }: Offer): Promise<void> {
  if (!routes.length || !isWindowsCoordinatorPipe(ticket.lease)) throw new Error('Empty or invalid relay offer');
  const leases = new Set<Socket>();
  let owner: Socket | undefined;
  let connecting = new Set<Promise<void>>();
  const control = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(deadline, () => socket.destroy());
    const nonce = randomBytes(32);
    socket.write(Buffer.concat([nonce, leaseProof(ticket, routes, nonce, 'relay')]));
    readProof(socket, (key) => {
      if (!timingSafeEqual(key, leaseProof(ticket, routes, nonce, 'holder'))) return socket.destroy();
      socket.setTimeout(0);
      leases.add(socket);
      owner ??= socket;
      // A single record switches the whole claim, including legacy names.
      // Incomplete writes never change a subset of the addresses.
      const activate = () => {
        const size = routes.length * 2;
        while (socket.readableLength >= size) {
          const update = socket.read(size) as Buffer;
          const ports = routes.map((_, i) => update.readUInt16BE(i * 2));
          if (ports.includes(0)) return socket.destroy();
          const previous = owner;
          const retiring = connecting;
          owner = socket;
          connecting = new Set();
          routes.forEach((route, i) => {
            route.port = ports[i];
          });
          // No new public accept can use the old ports beyond this point.
          // Notify their owner directly, even if durable serving was observed
          // before the successor wrote the route update.
          if (ticket.retirementNotice && previous) {
            void Promise.all(retiring).then(() => {
              if (!previous.destroyed) previous.write(retirementNotice);
            });
          }
        }
      };
      socket.on('readable', activate);
      activate();
      socket.on('close', () => {
        leases.delete(socket);
        if (!leases.size && !process.connected) process.exit(0);
      });
      socket.write('1');
    });
  });
  process.once('disconnect', () => {
    if (!leases.size) process.exit(0);
  });
  await listen(control, ticket.lease);
  secureWindowsCoordinatorPipe(ticket.lease);
  for (const route of routes) {
    const { path } = route;
    if (!isWindowsCoordinatorPipe(path)) throw new Error('Invalid public pipe');
    const server = createServer({ pauseOnConnect: true }, (socket) =>
      forward(socket, route.port, ticket.secret, connecting),
    );
    try {
      await listen(server, path);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      process.send?.({ kind: 'incumbent', socketPath: path }, () => process.exit(0));
      return;
    }
    secureWindowsCoordinatorPipe(path);
  }
  process.send?.({ kind: 'bound' });
}

export function runWindowsRelay(): void {
  if (process.platform !== 'win32' || !process.connected) throw new Error('Relay requires private Windows IPC');
  const timer = setTimeout(() => process.exit(1), 15000);
  process.once('message', (offer: Offer) => {
    clearTimeout(timer);
    void publish(offer).catch(() => process.exit(1));
  });
}

type Control = { activate: () => void; close: () => void };
type RelayControl = Control & { waitForRetirement: () => Promise<void> };
export type RelayLease = Control & {
  ticket: RelayTicket;
  setServing: (serving: boolean) => void;
  waitForAdmissions: () => Promise<void>;
};

// A lease may be activated again after rollback. Count notices even if
// they arrive before the final drain or in one read after a switch back.
function trackRouteRetirement(socket: Socket, initial: boolean) {
  let outstanding = initial ? 1 : 0;
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const done of waiters) done();
  };
  socket.on('data', (notices: Buffer) => {
    for (const notice of notices) {
      if (notice !== retirementNotice.charCodeAt(0) || !outstanding) return socket.destroy();
      outstanding--;
    }
    if (!outstanding) wake();
  });
  socket.once('close', wake);
  return {
    activate: () => {
      outstanding++;
    },
    wait: async () => {
      if (!outstanding || socket.destroyed) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(() => {
          process.emitWarning('Windows relay route retirement timed out');
          done();
        }, deadline);
        timer.unref();
        waiters.add(done);
      });
    },
  };
}

export function joinWindowsRelay(
  ticket: RelayTicket,
  routes: Route[],
  lost: () => void,
  initial = false,
): Promise<RelayControl> {
  if (!isWindowsCoordinatorPipe(ticket.lease) || !/^[0-9a-f]{64}$/u.test(ticket.secret)) {
    throw new Error('Invalid Windows relay ticket');
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(ticket.lease);
    let joined = false;
    socket.on('error', () => socket.destroy());
    socket.setTimeout(deadline, () => socket.destroy());
    socket.once('close', () => {
      if (!joined) reject(new Error('Windows relay lease unavailable'));
      else lost();
    });
    readProof(socket, (nonce) =>
      readProof(socket, (mac) => {
        if (!timingSafeEqual(mac, leaseProof(ticket, routes, nonce, 'relay'))) return socket.destroy();
        socket.write(leaseProof(ticket, routes, nonce, 'holder'));
        socket.once('data', (bytes) => {
          if (bytes.toString() !== '1') return socket.destroy();
          socket.setTimeout(0);
          joined = true;
          // Inherited tickets from older relays have no notice capability.
          const retirement = ticket.retirementNotice ? trackRouteRetirement(socket, initial) : undefined;
          resolve({
            waitForRetirement: () => retirement?.wait() ?? Promise.resolve(),
            activate: () => {
              const update = Buffer.alloc(routes.length * 2);
              routes.forEach((route, i) => update.writeUInt16BE(route.port, i * 2));
              retirement?.activate();
              socket.write(update);
            },
            close: () => {
              joined = false;
              socket.destroy();
            },
          });
        });
        socket.resume();
      }),
    );
  });
}

export async function startWindowsRelay(
  routes: { path: string; server: Server; accept: (socket: Socket) => void; signal?: AbortSignal }[],
  executable: string,
  inherited?: RelayTicket,
): Promise<RelayLease | { kind: 'incumbent'; socketPath: string }> {
  const ticket: RelayTicket = inherited ?? {
    lease: '\\\\.\\pipe\\coral-coordinator-' + randomBytes(32).toString('hex'),
    secret: randomBytes(32).toString('hex'),
    retirementNotice: true,
  };
  const bound: Route[] = [];
  const admissions: Array<() => Promise<void>> = [];
  for (const { server, accept, path, signal } of routes) {
    admissions.push(acceptRelayConnections(server, ticket.secret, accept, signal));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback listener');
    bound.push({ path, port: address.port });
  }
  // Only a serving coordinator may replace the relay. During the commit
  // window neither contender can safely claim all public names on its own.
  let serving = !inherited;
  let closed = false;
  let control: RelayControl | undefined;
  const lost = () => {
    control = undefined;
    if (closed) return;
    if (!serving) {
      process.emit('SIGTERM');
      return;
    }
    void launchRelay(executable, ticket, bound, lost)
      .then((replacement) => {
        if ('kind' in replacement) {
          if (!closed) process.emit('SIGTERM');
        } else if (closed) replacement.close();
        else control = replacement;
      })
      .catch(() => {
        if (!closed) process.emit('SIGTERM');
      });
  };
  const initial = inherited
    ? await joinWindowsRelay(ticket, bound, lost)
    : await launchRelay(executable, ticket, bound, lost);
  if ('kind' in initial) return initial;
  control = initial;
  return {
    ticket,
    waitForAdmissions: async () => {
      await control?.waitForRetirement();
      await Promise.all(admissions.map((wait) => wait()));
    },
    setServing: (value) => {
      serving = value;
    },
    activate: () => control?.activate(),
    close: () => {
      closed = true;
      control?.close();
    },
  };
}

async function launchRelay(
  executable: string,
  ticket: RelayTicket,
  bound: Route[],
  lost: () => void,
): Promise<RelayControl | { kind: 'incumbent'; socketPath: string }> {
  const child = spawn(process.execPath, [executable, '--windows-pipe-relay'], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  try {
    const result = await new Promise<Result>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Windows relay startup timed out')), 20000);
      timer.unref();
      child.once('error', reject);
      child.once('exit', () => reject(new Error('Windows relay exited during startup')));
      child.once('message', (message: Result) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.send({ ticket, routes: bound });
    });
    if (result.kind === 'incumbent') return result;
    return await joinWindowsRelay(ticket, bound, lost, true);
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}
