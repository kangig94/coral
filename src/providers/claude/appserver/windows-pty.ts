import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { IWindowsPtyForkOptions } from '@lydell/node-pty';
import type { ChildExit, ClaudeBrokerChild } from './session-contract.js';

export const WINDOWS_PTY_MODE = '--windows-claude-pty';

type Launch = { command: string; args: string[]; options: IWindowsPtyForkOptions };
type Reply = { ready: true } | { error: string } | { exitCode: number } | string;

// node-pty drops the pseudoconsole ID before reporting natural exit. At that
// point even its native kill(id) cannot close the HPCON. Give each PTY a
// one-shot owner in the broker's Windows Job so the OS reclaims its handles.
export function spawnWindowsPty(entry: string, launch: Launch): Promise<ClaudeBrokerChild> {
  const owner = spawn(process.execPath, [entry, WINDOWS_PTY_MODE], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: launch.options.env,
  });
  const events = new EventEmitter<{ data: [string]; exit: [ChildExit] }>();
  let stopping = false;
  let ready = false;
  let exitCode: number | undefined;
  let failure: Error | undefined;
  const child: ClaudeBrokerChild = {
    write(data) {
      if (stopping || !owner.connected) throw new Error('Claude PTY is closed.');
      owner.send(data);
    },
    kill() {
      if (stopping || !owner.connected) return;
      stopping = true;
      owner.send({ stop: true });
    },
    onData(handler) {
      events.on('data', handler);
      return () => events.off('data', handler);
    },
    onExit(handler) {
      events.on('exit', handler);
      return () => events.off('exit', handler);
    },
  };
  return new Promise((resolve, reject) => {
    owner.on('error', (error) => {
      failure = error;
      if (owner.connected) owner.disconnect();
    });
    owner.on('message', (message: Reply) => {
      if (typeof message === 'string') events.emit('data', message);
      else if ('ready' in message) {
        ready = true;
        resolve(child);
      } else if ('error' in message) failure = new Error(message.error);
      else exitCode = message.exitCode;
    });
    // A PTY exit message alone does not prove its handles have been released.
    owner.once('close', (code, signal) => {
      stopping = true;
      if (!ready) {
        reject(failure ?? new Error('Claude PTY owner exited before startup.'));
        return;
      }
      events.emit('exit', { code: exitCode ?? code, signal, ...(failure ? { error: failure } : {}) });
      events.removeAllListeners();
    });
    if (owner.connected) owner.send(launch);
  });
}

export function runWindowsPtyOwner(): void {
  if (!process.send) throw new Error('Claude PTY owner requires an IPC channel.');
  const send = process.send.bind(process);
  const finish = (reply: Reply, code: number) => {
    if (!process.connected) process.exit(code);
    // Flush all preceding terminal data before exiting, even if the native
    // output worker is still keeping the event loop alive.
    send(reply, () => process.exit(code));
  };
  const start = async ({ command, args, options }: Launch) => {
    const pty = await import('@lydell/node-pty');
    if (!process.connected) return;
    const terminal = pty.spawn(command, args, options);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      terminal.kill(); // WindowsTerminal rejects POSIX signal arguments.
    };
    process.once('disconnect', stop);
    process.on('message', (input: string | { stop: true }) => {
      if (typeof input === 'string') terminal.write(input);
      else stop();
    });
    terminal.onData((text) => {
      if (process.connected) send(text);
    });
    terminal.onExit(({ exitCode }) => {
      stopping = true;
      finish({ exitCode }, 0);
    });
    send({ ready: true });
  };
  process.once('message', (launch: Launch) => {
    void start(launch).catch((error: unknown) => {
      finish({ error: error instanceof Error ? error.message : String(error) }, 1);
    });
  });
}
