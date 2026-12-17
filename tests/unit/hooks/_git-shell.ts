import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// System32's bash.exe launches WSL. Use the Git for Windows distribution.
export const gitRoot =
  process.platform === 'win32'
    ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '..', '..', '..')
    : undefined;
export const bash = gitRoot ? join(gitRoot, 'bin', 'bash.exe') : 'bash';
export const sh = gitRoot ? join(gitRoot, 'bin', 'sh.exe') : 'sh';
