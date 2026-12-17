import { join, sep } from 'node:path';
import { expect, it } from 'vitest';
import { InMemoryStorage, normalizePathForStorage } from '#tools/simulation/core/memory-storage.js';

it('uses one slash-rooted tree for native paths and raw storage keys', () => {
  // Check the root before constructing storage. Its constructor walks ancestors up to this key.
  expect(normalizePathForStorage(sep)).toBe('/');
  const directory = join(sep, 'project', 'nested');
  expect(normalizePathForStorage(directory)).toBe('/project/nested');
  expect(normalizePathForStorage(Buffer.from(directory))).toBe('/project/nested');

  const storage = new InMemoryStorage({ now: () => 0 });
  storage.mkdirSync(directory, { recursive: true });
  storage.writeFileSync(join(directory, 'note'), 'content');
  expect(storage.readdirSync('/project/nested')).toEqual(['note']);
  expect(storage.observeDirectoryTraversabilitySync(directory)).toBe('traversable');
});
