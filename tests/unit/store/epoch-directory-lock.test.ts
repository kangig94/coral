import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { acquireEpochReader, attemptEpochMove, tryAcquireWriterRecoveryLock } from '#src/store/epoch/directory-lock.js';
import { createMintLease, epochGuardPath } from '#src/store/epoch/mint-lock.js';

describe('epoch directory moves', () => {
  let root: string;
  let original: string;
  let protectedPath: string;
  const lock = (directory: string) => join(directory, '.lock');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'coral 세대 '));
    original = join(root, 'epoch-1');
    protectedPath = join(root, 'lineage', 'epoch-1');
    mkdirSync(original);
    mkdirSync(join(root, 'lineage'));
    writeFileSync(lock(original), '');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('waits for every reader, then protects both addresses through rename and restore', () => {
    const first = acquireEpochReader(lock(original), 'observe');
    const second = acquireEpochReader(lock(original), 'read');
    try {
      expect(readdirSync(root).sort()).toEqual(['epoch-1', 'lineage']);
      first();
      expect(attemptEpochMove(lock(original), 0, protectedPath).kind).toBe('contended');
    } finally {
      first();
      second();
    }
    for (const [from, to] of [
      [original, protectedPath],
      [protectedPath, original],
    ]) {
      const move = attemptEpochMove(lock(from), 0, to);
      if (move.kind !== 'acquired') throw new Error(`Epoch move refused: ${move.kind}`);
      try {
        expect(() => acquireEpochReader(lock(from), 'observe')).toThrow();
        expect(tryAcquireWriterRecoveryLock(lock(from))).toBeNull();
        renameSync(from, to);
        expect(() => acquireEpochReader(lock(to), 'read', 0)).toThrow();
        expect(() => acquireEpochReader(lock(to), 'create', 0)).toThrow();
        expect(attemptEpochMove(lock(to), 0, from).kind).toBe('contended');
      } finally {
        move.lease();
      }
      expect(existsSync(from)).toBe(false);
      acquireEpochReader(lock(to), 'observe')();
    }
  });

  if (process.platform === 'win32') {
    it('releases the source guard when the destination is busy or malformed', () => {
      const mint = createMintLease(join(root, 'lineage', '.mint-live'));
      try {
        expect(attemptEpochMove(lock(original), 0, protectedPath).kind).toBe('contended');
        acquireEpochReader(lock(original), 'observe')();
      } finally {
        mint();
      }
      const guard = epochGuardPath(protectedPath);
      renameSync(guard, join(root, 'saved'));
      mkdirSync(guard);
      expect(attemptEpochMove(lock(original), 0, protectedPath).kind).toBe('unobservable');
      acquireEpochReader(lock(original), 'observe')();
    });

    it('never recreates an epoch after a historical reader loses its address', () => {
      renameSync(original, protectedPath);
      expect(() => acquireEpochReader(lock(original), 'create', 0)).toThrow();
      expect(existsSync(original)).toBe(false);
    });
  }
});
