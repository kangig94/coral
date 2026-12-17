import type { IPty } from '@lydell/node-pty';

// @lydell/node-pty 1.2.0-beta.12 doesn't expose a dispose method. On natural
// exit the output worker stays referenced, and both exit paths leave the
// input pipe open. Don't call kill() after exit: it looks up console members
// by PID, which can already have been reused.
type WindowsTerminal = IPty & {
  _agent?: {
    inSocket?: { destroy(): void };
    _conoutSocketWorker?: { dispose(): void };
  };
};

export function windowsPtyLifetime(terminal: WindowsTerminal) {
  let stopping = false;
  return {
    kill(): void {
      if (stopping) return;
      // WindowsTerminal rejects all signal arguments, including SIGTERM.
      terminal.kill();
      stopping = true;
    },
    closed(): void {
      stopping = true;
      terminal._agent?.inSocket?.destroy();
      terminal._agent?._conoutSocketWorker?.dispose();
    },
  };
}
