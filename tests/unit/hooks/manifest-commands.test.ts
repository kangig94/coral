import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupFixtures, createFixture } from './_helpers.js';

afterEach(cleanupFixtures);

it.runIf(process.platform === 'win32')(
  'runs the Stop hook and blocks once per unwaited execution from PowerShell',
  () => {
    const { root, projectRoot, tmpRoot } = createFixture();
    const plugin = join(root, '한글 & active');
    const bridge = join(plugin, 'bridge');
    const command = commands('codex').find((line) => line.includes('/hooks/session-job-guard.mjs'));
    if (!command) throw new Error('Missing Stop hook.');
    mkdirSync(bridge, { recursive: true });
    mkdirSync(join(plugin, 'hooks', 'lib'), { recursive: true });
    for (const file of [
      'session-job-guard.mjs',
      'lib/hook-utils.mjs',
      'lib/plugin-paths.mjs',
      'lib/live-work-registry.mjs',
    ]) {
      copyFileSync(join(process.cwd(), 'clients', 'hooks', file), join(plugin, 'hooks', file));
    }
    writeFileSync(
      join(bridge, 'coral-cli'),
      `
    const assert = require('node:assert/strict');
    assert.equal(process.env.CORAL_OWNER, 'session-1');
    assert.equal(process.env.PATH.split(';')[0], __dirname);
    assert.deepEqual(process.argv.slice(2), ['jobs', 'list', '--mine', '--unwaited', '--json']);
    console.log(JSON.stringify([{ jobId: 'running', execution: 1 }]));
  `,
    );
    const run = () => {
      const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        env: {
          ...process.env,
          PLUGIN_ROOT: plugin,
          CORAL_WORK_ROOT_OVERRIDE: '',
          CORAL_CHILD: '',
          CORAL_FLAVOR: 'prod',
          TMP: tmpRoot,
          TEMP: tmpRoot,
          TMPDIR: tmpRoot,
        },
        input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'session-1', cwd: projectRoot }),
        cwd: projectRoot,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8_000,
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    expect(JSON.parse(run())).toMatchObject({
      decision: 'block',
      reason: expect.stringContaining('coral-cli jobs wait running'),
    });
    expect(existsSync(join(tmpRoot, 'coral-work'))).toBe(true);
    expect(run()).toBe('');
  },
  20_000,
);

function commands(host: string): string[] {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'clients', 'hooks', host + '.json'), 'utf8')) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  return Object.values(manifest.hooks)
    .flat()
    .flatMap((group) => group.hooks.map((hook) => hook.command));
}

const shells = process.platform === 'win32' ? ['pwsh.exe', 'powershell.exe'] : ['bash'];
const hosts = [
  ['claude', 'CLAUDE_PLUGIN_ROOT'],
  ['codex', 'PLUGIN_ROOT'],
  ['copilot', 'COPILOT_PLUGIN_ROOT'],
] as const;

describe.each(hosts)('%s hook commands', (host, variable) => {
  const all = commands(host);
  const command = all.find((line) => line.includes('/hooks/bash-rewrite.mjs'));
  if (!command) throw new Error('Missing command rewrite hook.');

  it('uses one launcher for every registered script and preserves its arguments', () => {
    const launchers = new Set();
    for (const line of all) {
      const match = /^(node -e "[^"]+") [.]\/hooks\/([a-z-]+[.]mjs)(.*)$/u.exec(line);
      if (!match) throw new Error('Unexpected hook command: ' + line);
      const [, launcher, script, args] = match;
      launchers.add(launcher);
      expect(existsSync(join(process.cwd(), 'clients', 'hooks', script))).toBe(true);
      expect(args).toBe(host === 'codex' && script === 'bash-rewrite.mjs' ? ' --codex-requires-allow' : '');
    }
    expect(launchers.size).toBe(1);
  });

  it.each(shells)(
    'loads the active plugin and ignores a removed installation in %s',
    (shell) => {
      const { root, projectRoot } = createFixture();
      const plugin = join(root, "한글 & $var 'plugin' #1");
      const file = join(plugin, 'hooks', 'bash-rewrite.mjs');
      const env = { ...process.env, CLAUDE_PLUGIN_ROOT: projectRoot, [variable]: plugin };
      const args = shell === 'bash' ? ['-c', command] : ['-NoProfile', '-NonInteractive', '-Command', command];
      const run = () => {
        const result = spawnSync(shell, args, {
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
