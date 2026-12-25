import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupFixtures, createFixture, liveWorkBackgroundDir, type BashRewriteOutput } from './_helpers.js';

afterEach(cleanupFixtures);

const hosts = [
  ['claude', 'CLAUDE_PLUGIN_ROOT'],
  ['codex', 'PLUGIN_ROOT'],
  ['copilot', 'COPILOT_PLUGIN_ROOT'],
] as const;

describe.runIf(process.platform === 'win32')('PowerShell session lifecycle', () => {
  it.each(hosts)(
    '%s blocks once, executes the suggested wait and clears the guard',
    (host, variable) => {
      const fixture = createFixture();
      const { root, projectRoot, tmpRoot } = fixture;
      const plugin = join(root, '한글 & active');
      const bridge = join(plugin, 'bridge');
      const stopHook = findHook(host, 'session-job-guard.mjs');
      const preHook = findHook(host, 'bash-rewrite.mjs');
      mkdirSync(bridge, { recursive: true });
      cpSync(join(process.cwd(), 'clients', 'hooks'), join(plugin, 'hooks'), { recursive: true });
      writeFileSync(
        join(bridge, 'coral-cli'),
        `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const marker = require('node:path').join(__dirname, 'waited');
    assert.equal(process.env.CORAL_OWNER, 'session-1');
    assert.equal(process.env.PATH.split(';')[0], __dirname);
    if (process.argv[3] === 'wait') {
      assert.deepEqual(process.argv.slice(2), ['jobs', 'wait', 'running']);
      fs.writeFileSync(marker, 'done');
      console.log('done');
    } else {
      assert.deepEqual(process.argv.slice(2), ['jobs', 'list', '--mine', '--unwaited', '--json']);
      console.log(JSON.stringify(fs.existsSync(marker) ? [] : [{ jobId: 'running', execution: 1 }]));
    }
  `,
      );
      const run = (hook: HookCommand, event?: object) => {
        const result = spawnSync(...hookProcess(hook, 'pwsh.exe'), {
          env: {
            ...process.env,
            CLAUDE_PROJECT_DIR: undefined,
            CORAL_OWNER: undefined,
            COPILOT_PLUGIN_ROOT: undefined,
            [variable]: plugin,
            CORAL_WORK_ROOT_OVERRIDE: '',
            CORAL_CHILD: '',
            CORAL_FLAVOR: 'prod',
            TMP: tmpRoot,
            TEMP: tmpRoot,
            TMPDIR: tmpRoot,
          },
          input: event && JSON.stringify({ ...event, session_id: 'session-1', cwd: projectRoot }),
          // Copilot executes plugin hooks at the plugin root and commands in the project.
          cwd: event && host === 'copilot' ? plugin : projectRoot,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 8_000,
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      const stop = () => run(stopHook, { hook_event_name: 'Stop' });
      expect(JSON.parse(stop())).toMatchObject({
        decision: 'block',
        reason: expect.stringContaining('coral-cli jobs wait running'),
      });
      expect(existsSync(join(tmpRoot, 'coral-work'))).toBe(true);
      expect(stop()).toBe('');
      const command = 'coral-cli jobs wait running';
      const pre = JSON.parse(
        run(preHook, {
          hook_event_name: 'PreToolUse',
          tool_name: host === 'claude' ? 'PowerShell' : 'Bash',
          tool_input: host === 'copilot' ? { command, mode: 'sync', description: 'wait' } : { command },
        }),
      ) as BashRewriteOutput;
      expect(pre.hookSpecificOutput.permissionDecision).toBe('allow');
      expect(run({ command: pre.hookSpecificOutput.updatedInput.command })).toBe('done');
      expect(stop()).toBe('');
      const guard = join(liveWorkBackgroundDir(fixture, 'session-1'), '..', 'job-guard.json');
      expect(JSON.parse(readFileSync(guard, 'utf8'))).toEqual({ waitedAt: expect.any(Number) });
    },
    20_000,
  );
});

type HookCommand = { command: string; args?: string[]; timeout?: number; timeoutSec?: number };

/** A hook with `args` is spawned directly; one without runs through the host's shell. */
function hookProcess(hook: HookCommand, shell: string): [string, string[]] {
  if (hook.args) return [hook.command, hook.args];
  return [shell, shell === 'bash' ? ['-c', hook.command] : ['-NoProfile', '-NonInteractive', '-Command', hook.command]];
}

function commandLine({ command, args }: HookCommand): string {
  if (!args) return command;
  const [flag, launcher, ...rest] = args;
  return `${command} ${flag} "${launcher}" ${rest.join(' ')}`;
}

function findHook(host: string, script: string): HookCommand {
  const hook = commands(host).find((entry) => commandLine(entry).includes('/hooks/' + script));
  if (!hook) throw new Error('Missing hook: ' + script);
  return hook;
}

function commands(host: string): HookCommand[] {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'clients', 'hooks', host + '.json'), 'utf8')) as {
    hooks: Record<string, { hooks: HookCommand[] }[]>;
  };
  return Object.values(manifest.hooks)
    .flat()
    .flatMap((group) => group.hooks);
}

const shells = process.platform === 'win32' ? ['pwsh.exe', 'powershell.exe'] : ['bash'];

it('starts hooks without a shell only on Claude, except the one that spawns the backend', () => {
  const viaShell = commands('claude').filter((hook) => !hook.args);
  expect(viaShell).toEqual([findHook('claude', 'session-start.mjs')]);
  for (const host of ['codex', 'copilot']) expect(commands(host).filter((hook) => hook.args)).toEqual([]);
});

it.each(hosts)('leaves every %s hook room for a slow process start', (host) => {
  const tight = commands(host).filter((hook) => (hook.timeout ?? hook.timeoutSec ?? 0) < 15);
  expect(tight.map(commandLine)).toEqual([]);
});

it.runIf(process.platform === 'win32').each(['default install', 'CLAUDE_CODE_GIT_BASH_PATH'])(
  'names the project when git is missing from the Windows PATH, using the %s',
  (source) => {
    const { projectRoot } = createFixture();
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: projectRoot, encoding: 'utf8', windowsHide: true });
    expect(git('init').status).toBe(0);
    expect(git('remote', 'add', 'origin', 'https://github.com/owner/repo.git').status).toBe(0);
    // <install>/mingw64/libexec/git-core
    const install = dirname(dirname(dirname(git('--exec-path').stdout.trim())));
    const location =
      source === 'default install'
        ? { ProgramFiles: dirname(install) }
        : { CLAUDE_CODE_GIT_BASH_PATH: join(install, 'bin', 'bash.exe') };
    const lib = pathToFileURL(join(process.cwd(), 'clients', 'hooks', 'lib', 'hook-utils.mjs')).href;
    const script = `import { resolveProjectSource } from '${lib}'; console.log(resolveProjectSource(process.cwd()));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: projectRoot,
      env: { SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot ?? '', 'System32'), ...location },
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(result.stdout.trim(), result.stderr).toBe('owner/repo');
  },
  20_000,
);

describe.each(hosts)('%s hook commands', (host, variable) => {
  const hook = findHook(host, 'bash-rewrite.mjs');

  it('uses one launcher for every registered script and preserves its arguments', () => {
    const launchers = new Set();
    for (const line of commands(host).map(commandLine)) {
      const match = /^(node -e "[^"]+") [.]\/hooks\/([a-z-]+[.]mjs)(.*)$/u.exec(line);
      if (!match) throw new Error('Unexpected hook command: ' + line);
      const [, launcher, script, args] = match;
      launchers.add(launcher);
      expect(existsSync(join(process.cwd(), 'clients', 'hooks', script))).toBe(true);
      expect(args).toBe(host === 'codex' && script === 'bash-rewrite.mjs' ? ' --codex-requires-allow' : '');
    }
    expect(launchers.size).toBe(1);
  });

  it.each(hook.args ? ['no shell'] : shells)(
    'loads the active plugin and ignores a removed installation in %s',
    (shell) => {
      const { root, projectRoot } = createFixture();
      const plugin = join(root, "한글 & $var 'plugin' #1");
      const file = join(plugin, 'hooks', 'bash-rewrite.mjs');
      const env = { ...process.env, CLAUDE_PLUGIN_ROOT: projectRoot, [variable]: plugin };
      const run = () => {
        const result = spawnSync(...hookProcess(hook, shell), {
          cwd: projectRoot,
          env,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 8_000,
          input: '{"event":"probe"}',
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toBe('');
        return result.stdout.trim();
      };
      mkdirSync(join(projectRoot, 'hooks'));
      writeFileSync(join(projectRoot, 'hooks', 'bash-rewrite.mjs'), 'throw Error("wrong installation")');
      expect(run()).toBe('');
      mkdirSync(join(plugin, 'hooks'), { recursive: true });
      writeFileSync(
        file,
        `
      import { fileURLToPath } from 'node:url';
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      console.log(JSON.stringify({
        main: fileURLToPath(import.meta.url) === process.argv[1],
        root: process.env.CLAUDE_PLUGIN_ROOT === process.env.${variable},
        args: process.argv.slice(2),
        input: JSON.parse(input),
      }));
    `,
      );
      expect(JSON.parse(run())).toEqual({
        main: true,
        root: true,
        args: host === 'codex' ? ['--codex-requires-allow'] : [],
        input: { event: 'probe' },
      });
    },
    20_000,
  );
});
