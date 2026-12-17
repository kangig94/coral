import { win32 } from 'node:path';

function isBareCommandName(command: string): boolean {
  return !/[\\/]/.test(command);
}

export function windowsCommandName(command: string, platform: string = process.platform): string {
  const trimmed = command.trim();
  if (platform !== 'win32' || !isBareCommandName(trimmed)) {
    return command;
  }

  return win32.extname(trimmed) ? trimmed : `${trimmed}.exe`;
}

export function shouldUseWindowsCommandShell(command: string, platform: string = process.platform): boolean {
  if (platform === 'win32' && !/\.exe$/iu.test(command)) {
    throw new Error(
      `Windows command-shell launch is unsupported because Coral cannot contain the resulting process tree: ${command}`,
    );
  }
  return false;
}

/** Never let Windows search the provider's working directory before the supplied PATH. */
export function resolveProviderExecutable(
  command: string,
  env: Readonly<NodeJS.ProcessEnv>,
  stat: (path: string) => { isFile(): boolean },
  platform: string = process.platform,
): string {
  if (platform !== 'win32') return command;
  shouldUseWindowsCommandShell(command, platform);
  if (!isBareCommandName(command)) {
    if (win32.isAbsolute(command)) return command;
    throw new Error('Expected an absolute Windows provider executable path.');
  }
  const key = Object.keys(env)
    .sort()
    .find((name) => name.toUpperCase() === 'PATH');
  const path = key === undefined ? '' : (env[key] ?? '');
  for (const entry of path.split(';')) {
    const directory = entry.trim().replace(/^"([^"]+)"$/u, '$1');
    if (!/^(?:[a-z]:[\\/]|\\\\)/iu.test(directory)) continue;
    const candidate = win32.join(directory, command);
    try {
      if (stat(candidate).isFile()) return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  throw Object.assign(new Error(`Cannot find ${command} on PATH`), { code: 'ENOENT' });
}
