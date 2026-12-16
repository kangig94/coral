import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { attemptExclusiveEpochLockSync, createMintLease, transferMintLease } from '#src/store/epoch/mint-lock.js';

describe('epoch publication lock handoff', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'coral epoch '));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function exclusive(directory: string) {
    const attempt = attemptExclusiveEpochLockSync(join(directory, '.lock'));
    if (attempt.kind === 'acquired') attempt.lease();
    return attempt.kind;
  }

  it('excludes cleanup at every address until the published lease is released', () => {
    const construction = join(root, '.coral-store-epoch-construction-a');
    const preparing = join(root, '.preparing-a');
    const mint = join(root, '.mint-a');
    const published = join(root, 'epoch-1');
    let release = createMintLease(construction);
    try {
      expect(exclusive(construction)).toBe('contended');
      renameSync(construction, preparing);
      expect(exclusive(preparing)).toBe('contended');
      renameSync(preparing, mint);
      expect(exclusive(mint)).toBe('contended');
      renameSync(mint, published);
      expect(exclusive(published)).toBe('contended');
      release = transferMintLease(published, release);
      expect(exclusive(published)).toBe('contended');
    } finally {
      release();
    }
    expect(exclusive(published)).toBe('acquired');
  });

  it('retains the other publisher when a concurrent mint fails', () => {
    const first = join(root, '.mint-first');
    const second = join(root, '.mint-second');
    const releaseFirst = createMintLease(first);
    try {
      const releaseSecond = createMintLease(second);
      releaseSecond();
      expect(exclusive(first)).toBe('contended');
    } finally {
      releaseFirst();
    }
    expect(exclusive(first)).toBe('acquired');
    expect(exclusive(second)).toBe('acquired');
  });

  if (process.platform === 'win32') {
    it('keeps the guard until a failed handoff is unwound', () => {
      const mint = join(root, '.mint-a');
      const release = createMintLease(mint);
      try {
        expect(() => transferMintLease(join(root, 'epoch-1'), release)).toThrow();
        expect(exclusive(mint)).toBe('contended');
      } finally {
        release();
      }
      expect(exclusive(mint)).toBe('acquired');
    });

    it('does not treat a malformed publication guard as a removable epoch', () => {
      const epoch = join(root, 'epoch-1');
      mkdirSync(epoch);
      writeFileSync(join(epoch, '.lock'), '');
      mkdirSync(join(root, '.coral-epoch-publication.lock'));
      expect(exclusive(epoch)).toBe('unobservable');
    });
  }
});
