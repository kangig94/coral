import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRealRuntime } from '#src/runtime/real.js';

describe('durable publication on the host filesystem', () => {
  const storage = createRealRuntime('prod').storage;
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'coral 동기화 '));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('syncs existing entries without changing their contents or creating missing ones', async () => {
    const path = join(directory, 'value');
    expect(storage.syncDirectoryDurableSync(path)).toBe(false);
    expect(await storage.syncDirectoryDurable(path)).toBe(false);
    expect(await storage.syncFileDataDurable(path)).toBe(false);
    expect(readdirSync(directory)).toEqual([]);
    writeFileSync(path, 'original');
    expect(await storage.syncFileDataDurable(path)).toBe(true);
    expect(storage.syncDirectoryDurableSync(directory)).toBe(true);
    expect(await storage.syncDirectoryDurable(directory)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('original');
  });

  it('keeps the old value on veto and replaces it only after the stage is ready', () => {
    const path = join(directory, 'state');
    expect(storage.writeAtomicDurableSync(path, 'old')).toBe(true);
    expect(storage.writeAtomicDurableSync(path, 'rejected', { beforeRename: () => false })).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('old');
    expect(storage.writeAtomicDurableSync(path, 'new')).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('new');
    expect(readdirSync(directory)).toEqual(['state']);
  });

  it('publishes a staged file once and never replaces a competing publication', () => {
    const path = join(directory, 'record');
    const stage = join(directory, 'stage');
    writeFileSync(stage, 'first');
    expect(storage.publishFileNoReplaceSync(stage, path)).toEqual({ kind: 'published' });
    writeFileSync(stage, 'second');
    expect(storage.publishFileNoReplaceSync(stage, path)).toEqual({ kind: 'exists' });
    expect(readFileSync(path, 'utf8')).toBe('first');
    expect(readdirSync(directory)).toEqual(['record']);
  });
});
