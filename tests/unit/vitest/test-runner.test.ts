import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// Exercise the actual runner without recursively starting the repository's test suite.
function runFixture(ci: boolean, typecheckExit: number, vitestExit: number, report: object = { testResults: [] }) {
  const root = mkdtempSync(join(tmpdir(), 'coral runner 한글 '));
  try {
    mkdirSync(join(root, 'scripts'));
    for (const file of ['test.mjs', 'test-report.mjs']) {
      copyFileSync(join('scripts', file), join(root, 'scripts', file));
    }
    function install(name: string, command: string, source: string) {
      const dir = join(root, 'node_modules', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, bin: { [command]: './cli.mjs' } }));
      writeFileSync(join(dir, 'cli.mjs'), source);
    }
    install(
      'typescript',
      'tsc',
      `
      import assert from 'node:assert/strict';
      assert.deepEqual(process.argv.slice(2), ['-p', 'tsconfig/typecheck.json']);
      process.exitCode = ${typecheckExit};
    `,
    );
    install(
      'vitest',
      'vitest',
      `
      import assert from 'node:assert/strict';
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const report = join(process.cwd(), 'reports', 'vitest-default.json');
      assert.deepEqual(process.argv.slice(2), [
        'run', '--config', 'vitest/default.ts', '--reporter=default', '--reporter=json', '--outputFile.json=' + report,
      ]);
      writeFileSync(report, JSON.stringify(${JSON.stringify(report)}));
      process.exitCode = ${vitestExit};
    `,
    );
    const result = spawnSync(process.execPath, ['scripts/test.mjs'], {
      cwd: root,
      env: { ...process.env, CI: ci ? 'true' : '', PATH: '', CORAL_HEADROOM_RATIO: '1.5' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    return result;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it('runs both local tools without a shell and preserves the typecheck failure', () => {
  const result = runFixture(false, 7, 0);
  expect(result.stdout).toContain('vitest default durations');
  expect(result.stderr).toContain('exit 7: tsc');
  expect(result.status).toBe(1);
});

it('uses the separate CI typecheck and passes a single report argument even with spaces', () => {
  const result = runFixture(true, 7, 0);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('vitest default durations');
});

it('fails when Vitest fails despite a readable report', () => {
  const result = runFixture(false, 0, 9);
  expect(result.stderr).toContain('exit 9: vitest');
  expect(result.status).toBe(1);
});

it('distinguishes a pending worker from a collection error and still fails a zero exit', () => {
  const result = runFixture(true, 0, 0, {
    numPendingTestSuites: 1,
    testResults: [
      { name: 'collection.ts', status: 'failed', assertionResults: [] },
      { name: 'worker.ts', status: 'passed', assertionResults: [{ status: 'pending' }] },
    ],
  });
  expect(result.stderr).toContain('worker.ts');
  expect(result.stderr).not.toContain('collection.ts');
  expect(result.status).toBe(1);
});
