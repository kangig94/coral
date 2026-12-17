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

type ProviderLaunch = { command: string; args: string[] };

/** Never let Windows search the provider's working directory before the supplied PATH. */
export function resolveProviderLaunch(
  command: string,
  args: string[],
  env: Readonly<NodeJS.ProcessEnv>,
  stat: (path: string) => { isFile(): boolean },
  platform: string = process.platform,
): ProviderLaunch {
  if (platform !== 'win32') return { command, args };
  shouldUseWindowsCommandShell(command, platform);
  const absolute = /^(?:[a-z]:[\\/]|\\\\)/iu;
  if (!isBareCommandName(command)) {
    if (absolute.test(command)) return { command, args };
    throw new Error('Expected an absolute Windows provider executable path.');
  }
  const isFile = (file: string): boolean => {
    try {
      return stat(file).isFile();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      return false;
    }
  };
  const key = Object.keys(env)
    .sort()
    .find((name) => name.toUpperCase() === 'PATH');
  const path = key === undefined ? '' : (env[key] ?? '');
  for (const entry of path.split(';')) {
    const directory = entry.trim().replace(/^"([^"]+)"$/u, '$1');
    if (!absolute.test(directory)) continue;
    const candidate = win32.join(directory, command);
    if (isFile(candidate)) return { command: candidate, args };
    // npm puts global shims in the prefix and local shims in node_modules/.bin.
    // Never interpret the batch file. Let the package's own JS entry point
    // select the platform binary and pass user arguments as separate values.
    if (command.toLowerCase() !== 'codex.exe' || !isFile(win32.join(directory, 'codex.cmd'))) continue;
    const parent = win32.dirname(directory);
    const local =
      win32.basename(directory).toLowerCase() === '.bin' && win32.basename(parent).toLowerCase() === 'node_modules';
    const modules = local ? parent : win32.join(directory, 'node_modules');
    const script = win32.join(modules, '@openai', 'codex', 'bin', 'codex.js');
    if (isFile(script)) return { command: process.execPath, args: [script, ...args] };
  }
  throw Object.assign(new Error(`Cannot find ${command} on PATH`), { code: 'ENOENT' });
}
