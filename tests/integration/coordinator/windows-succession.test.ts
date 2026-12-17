import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import type { CoordinatorDiscoveryRecord } from '#src/infra/backend-discovery.js';
import { createPluginFixture } from './helpers.js';

function health(info: CoordinatorDiscoveryRecord, splitMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(info.socketPath);
    let reply = '';
    let timer: NodeJS.Timeout | undefined;
    const frame =
      JSON.stringify({
        kind: 'request',
        id: 1,
        method: 'transport.health',
        auth: { kind: 'boot', token: info.bootToken },
      }) + '\n';
    socket.once('connect', () => {
      socket.write(frame.slice(0, 9));
      timer = setTimeout(() => socket.write(frame.slice(9)), splitMs);
    });
    socket.on('error', reject);
    socket.setTimeout(10000, () => socket.destroy(new Error('Health response timeout')));
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('Pipe closed without a health response'));
    });
    socket.on('data', (chunk: Buffer) => {
      reply += chunk.toString();
      if (!reply.includes('\n')) return;
      socket.destroy();
      try {
        const response = JSON.parse(reply);
        if (response.kind !== 'response' || !Number.isInteger(response.result?.pid))
          throw new Error('Health request refused: ' + response.error?.message);
        resolve(response.result.pid);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

it.runIf(process.platform === 'win32')(
  'keeps the same Windows pipe accepting split frames across build succession',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'coral 전환 '));
    const roots = [home];
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(CORAL_|HOME$|USERPROFILE$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/i.test(key),
      ),
    );
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, '.codex'),
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
    });
    const run = join(home, '.coral', 'gen2', 'run');
    const record = join(run, 'coordinator.json');
    const intent = join(run, 'upgrade.v1.json');
    const current = () => JSON.parse(readFileSync(record, 'utf8')) as CoordinatorDiscoveryRecord;
    const cli = (root: string, action: string) =>
      promisify(execFile)(process.execPath, [join(root, 'bridge', 'coral-cli'), 'backend', action], {
        env,
        windowsHide: true,
        timeout: 60000,
      });
    const old = createPluginFixture(roots, { flavor: 'prod', accepts: 'bundled', version: '0.10.35' });
    const next = createPluginFixture(roots, { flavor: 'prod', accepts: 'bundled', version: '0.10.36' });
    let serving = old.root;
    const shutdown = async () => {
      if (!existsSync(record)) return;
      const info = current();
      await cli(serving, 'shutdown');
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
          throw error;
        }
      };
      for (let i = 0; i < 300; i++) {
        if (!existsSync(record) && !alive(info.pid) && (!info.supervision || !alive(info.supervision.parent.pid)))
          return;
        await delay(100);
      }
      throw new Error('Test backend did not finish shutdown');
    };
    try {
      await cli(old.root, 'start');
      const first = current();
      expect(await health(first, 10)).toBe(first.pid);
      const probes: Promise<string | number>[] = [];
      const end = Date.now() + 60000;
      const start = cli(next.root, 'start').then(
        () => undefined,
        (error: Error) => error,
      );
      while (Date.now() < end) {
        const index = probes.length;
        probes.push(health(first, 650).catch((error: Error) => index + '/' + probes.length + ' ' + error.message));
        if (
          existsSync(intent) &&
          JSON.parse(readFileSync(intent, 'utf8')).disposition === 'completed' &&
          existsSync(record) &&
          current().bundleHash === next.bundleHash
        )
          break;
        await delay(80);
      }
      const failure = await start;
      if (failure) throw failure;
      const last = current();
      serving = next.root;
      expect(last.bundleHash).toBe(next.bundleHash);
      expect(last.socketPath).toBe(first.socketPath);
      expect(last.pid).not.toBe(first.pid);
      expect(JSON.parse(readFileSync(intent, 'utf8')).disposition).toBe('completed');
      const results = await Promise.all(probes);
      expect(results.filter((pid) => pid !== first.pid && pid !== last.pid)).toEqual([]);
      expect(results).toContain(first.pid);
      expect(results).toContain(last.pid);
      expect(await health(last, 5)).toBe(last.pid);
    } finally {
      await shutdown();
      for (const root of roots) await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  150000,
);
