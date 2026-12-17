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

it.runIf(process.platform === 'win32').each(['success', 'open failure', 'release failure'])(
  'keeps the Windows pipe accepting split frames across build succession (%s)',
  async (scenario) => {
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
    const log = join(home, 'interposition.jsonl');
    const rollback = scenario === 'open failure';
    const lateFailure = scenario === 'release failure';
    if (rollback) env.CORAL_TEST_SUCCESSION_OPEN_FAILURE = '1';
    if (lateFailure) env.CORAL_TEST_SUCCESSION_RELEASE_FAILURE = '1';
    if (rollback || lateFailure) env.CORAL_FIXTURE_SUCCESSION_LOG = log;
    const current = () => JSON.parse(readFileSync(record, 'utf8')) as CoordinatorDiscoveryRecord;
    const cli = (root: string, action: string) =>
      promisify(execFile)(process.execPath, [join(root, 'bridge', 'coral-cli'), 'backend', action], {
        env,
        windowsHide: true,
        timeout: 60000,
      });
    const old = createPluginFixture(roots, {
      flavor: 'prod',
      accepts: 'bundled',
      version: '0.10.35',
      ...(lateFailure ? { backend: 'succession-interposition' } : {}),
    });
    const next = createPluginFixture(roots, {
      flavor: 'prod',
      accepts: 'bundled',
      version: '0.10.36',
      ...(rollback ? { backend: 'succession-interposition' } : {}),
    });
    let serving = old.root;
    const shutdown = async () => {
      if (!existsSync(record)) return;
      let info = current();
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
        // With a deferred upgrade the supervisor can launch the target on
        // ordinary startup once the incumbent has relinquished its writer.
        if (rollback && existsSync(record)) {
          const latest = current();
          if (latest.pid !== info.pid && latest.bundleHash === next.bundleHash) {
            info = latest;
            await cli(next.root, 'shutdown');
          }
        }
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
        const splitMs = scenario === 'success' && index % 4 === 0 ? 3200 : 650;
        probes.push(health(first, splitMs).catch((error: Error) => index + '/' + probes.length + ' ' + error.message));
        if (existsSync(intent)) {
          const state = JSON.parse(readFileSync(intent, 'utf8'));
          if (
            rollback &&
            state.disposition === 'deferred' &&
            JSON.stringify(state.blockers).includes('incumbent reclaimed')
          )
            break;
          if (state.disposition === 'completed' && existsSync(record) && current().bundleHash === next.bundleHash)
            break;
        }
        await delay(80);
      }
      const failure = await start;
      if (failure) throw failure;
      const results = await Promise.all(probes);
      const last = current();
      if (last.bundleHash === next.bundleHash) serving = next.root;
      expect(last.socketPath).toBe(first.socketPath);
      const state = JSON.parse(readFileSync(intent, 'utf8'));
      if (rollback || lateFailure) {
        const point = rollback ? 'successor-committed-open' : 'incumbent-release';
        const events = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(events).toContainEqual(expect.objectContaining({ point, phase: 'enter' }));
        expect(events).not.toContainEqual(expect.objectContaining({ point, phase: 'leave' }));
      }
      if (rollback) {
        expect(state.disposition).toBe('deferred');
        expect(JSON.stringify(state.blockers)).toContain('incumbent reclaimed');
        expect(state.attemptChild).toBeNull();
        expect(last.bundleHash).toBe(old.bundleHash);
        expect(last.pid).toBe(first.pid);
        expect(last.instanceId).toBe(first.instanceId);
      } else {
        expect(last.bundleHash).toBe(next.bundleHash);
        expect(last.pid).not.toBe(first.pid);
        expect(state.disposition).toBe('completed');
      }
      expect(results.filter((pid) => pid !== first.pid && pid !== last.pid)).toEqual([]);
      expect(results).toContain(first.pid);
      expect(results).toContain(last.pid);
      expect(await health(last, 5)).toBe(last.pid);
      expect((await cli(serving, 'status')).stdout).toContain('Backend ok');
    } finally {
      await shutdown();
      for (const root of roots) await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  150000,
);
