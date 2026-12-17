import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

import { expect, it } from 'vitest';

import { observeProcessLiveness, probeProcessIncarnation } from '#src/infra/node-process.js';
import { windowsProviderJob } from '#src/infra/windows-provider-job.js';
import { waitForCondition } from '#tests/support/wait-for-condition.js';

it.runIf(process.platform === 'win32').each(['terminate', 'lose enforcers'])(
  'contains a Windows proxy and its detached descendant (%s)',
  async (mode) => {
    const children: ChildProcess[] = [];
    const start = (code = 'setInterval(() => {}, 1000)') => {
      const child = spawn(process.execPath, ['-e', code], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
      children.push(child);
      const pid = child.pid!;
      const incarnation = probeProcessIncarnation(pid);
      if (!incarnation) throw new Error('Missing test child incarnation');
      return { child, identity: { pid, incarnation } };
    };
    try {
      const guardian = start(),
        reaper = start();
      const proxy = start(`
        process.stdin.once('data', () => {
          const child = require('node:child_process').spawn(process.execPath,
            ['-e','setTimeout(() => {}, 30000)'], {detached:true,windowsHide:true,stdio:'ignore'});
          console.log(child.pid);
        });
      `);
      const secret = randomUUID();
      const job = windowsProviderJob(secret, proxy.identity);
      expect(() =>
        job.bind(guardian.identity, { ...reaper.identity, incarnation: guardian.identity.incarnation }),
      ).toThrow();
      job.bind(guardian.identity, reaper.identity);
      expect(() => job.bind(guardian.identity, reaper.identity)).toThrow();
      const line = once(proxy.child.stdout, 'data');
      proxy.child.stdin.end('start');
      const descendant = Number((await line)[0]);
      expect(observeProcessLiveness(descendant)).toBe('alive');
      expect(job.domain.observe().kind).toBe('populated');
      guardian.child.kill();
      await waitForCondition(() => guardian.child.exitCode !== null || guardian.child.signalCode !== null, 3000);
      expect(observeProcessLiveness(proxy.identity.pid)).toBe('alive');
      if (mode === 'terminate') {
        proxy.child.kill();
        await waitForCondition(() => observeProcessLiveness(proxy.identity.pid) === 'absent', 3000);
        expect(job.domain.observe().kind).toBe('populated');
        expect(job.domain.kill().kind).toBe('entered');
      } else {
        reaper.child.kill();
      }
      await waitForCondition(
        () =>
          observeProcessLiveness(descendant) === 'absent' && observeProcessLiveness(proxy.identity.pid) === 'absent',
        5000,
      );
      if (mode === 'terminate') {
        expect(job.domain.observe().kind).toBe('absent');
        expect(observeProcessLiveness(reaper.identity.pid)).toBe('alive');
      }
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  },
  30000,
);
