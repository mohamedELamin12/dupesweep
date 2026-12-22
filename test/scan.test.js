import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_IGNORE,
  filterEntries,
  findDuplicates,
  planGroup,
  walk,
} from '../src/scan.js';
import { formatBytes, parseSize } from '../src/util.js';

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dupesweep-scan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeFile(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

test('parseSize handles plain numbers and units', () => {
  assert.equal(parseSize('0'), 0);
  assert.equal(parseSize('512'), 512);
  assert.equal(parseSize('10k'), 10 * 1024);
  assert.equal(parseSize('2mb'), 2 * 1024 * 1024);
  assert.equal(parseSize('1.5 KB'), 1536);
  assert.throws(() => parseSize('abc'));
  assert.throws(() => parseSize('5zz'));
  assert.throws(() => parseSize(-1));
});

test('formatBytes produces readable values', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB');
});

test('walk finds files, skips ignored directories', async (t) => {
  const dir = await makeTempDir(t);
  await writeFile(path.join(dir, 'a.txt'), 'a');
  await writeFile(path.join(dir, 'nested', 'b.txt'), 'bb');
  await writeFile(path.join(dir, 'node_modules', 'dep.js'), 'ignored');
  await writeFile(path.join(dir, '.git', 'config'), 'ignored');

  const entries = await walk([dir], { ignore: DEFAULT_IGNORE });
  const names = entries.map((entry) => path.basename(entry.path)).sort();
  assert.deepEqual(names, ['a.txt', 'b.txt']);
});

test('walk accepts a single file as a root', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'only.txt');
  await writeFile(file, 'hello');

  const entries = await walk([file]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path, path.resolve(file));
});

test('walk throws a clear error for a missing root', async () => {
  await assert.rejects(() => walk(['definitely/not/here']), /Cannot access/);
});

test('walk counts hard links only once', async (t) => {
  const dir = await makeTempDir(t);
  const original = path.join(dir, 'original.txt');
  const linked = path.join(dir, 'linked.txt');
  await writeFile(original, 'linked content');
  try {
    await fs.link(original, linked);
  } catch {
    t.skip('hard links are not supported on this filesystem');
    return;
  }

  const entries = await walk([dir]);
  assert.equal(entries.length, 1);
});

test('filterEntries applies minSize and extension filters', () => {
  const entries = [
    { path: '/x/a.txt', size: 10 },
    { path: '/x/b.TXT', size: 100 },
    { path: '/x/c.md', size: 100 },
    { path: '/x/noext', size: 100 },
  ];

  assert.deepEqual(
    filterEntries(entries, { minSize: 50 }).map((entry) => path.basename(entry.path)),
    ['b.TXT', 'c.md', 'noext'],
  );
  assert.deepEqual(
    filterEntries(entries, { minSize: 0, ext: ['txt'] }).map((entry) => path.basename(entry.path)),
    ['a.txt', 'b.TXT'],
  );
  assert.deepEqual(
    filterEntries(entries, { minSize: 0, ext: ['.md'] }).map((entry) => path.basename(entry.path)),
    ['c.md'],
  );
});

test('findDuplicates groups only identical contents', async (t) => {
  const dir = await makeTempDir(t);
  await writeFile(path.join(dir, 'one.txt'), 'same content');
  await writeFile(path.join(dir, 'sub', 'two.txt'), 'same content');
  await writeFile(path.join(dir, 'three.txt'), 'same contenX'); // same size, different bytes
  await writeFile(path.join(dir, 'unique.txt'), 'different length entirely');

  const entries = await walk([dir]);
  const groups = await findDuplicates(entries);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].files.length, 2);
  assert.equal(groups[0].size, 'same content'.length);
  assert.deepEqual(
    groups[0].files.map((entry) => path.basename(entry.path)).sort(),
    ['one.txt', 'two.txt'],
  );
});

test('findDuplicates reports unreadable candidates through onSkip', async (t) => {
  const dir = await makeTempDir(t);
  const a = path.join(dir, 'a.txt');
  const b = path.join(dir, 'b.txt');
  await writeFile(a, 'same content');
  await writeFile(b, 'same content');

  const entries = await walk([dir]);
  const skipped = [];
  // Simulate a file that vanished between scanning and hashing.
  entries[0] = { ...entries[0], path: path.join(dir, 'missing.txt') };
  const groups = await findDuplicates(entries, {
    onSkip: (target, err) => skipped.push({ target, code: err.code }),
  });

  assert.equal(groups.length, 0);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].code, 'ENOENT');
});

test('planGroup picks the right copy to keep', () => {
  const group = {
    size: 5,
    hash: 'abc',
    files: [
      { path: '/data/long-name.txt', size: 5, mtimeMs: 300 },
      { path: '/data/a.txt', size: 5, mtimeMs: 100 },
      { path: '/data/mid.txt', size: 5, mtimeMs: 200 },
    ],
  };

  assert.equal(planGroup(group, 'first').keep.path, '/data/a.txt');
  assert.equal(planGroup(group, 'oldest').keep.path, '/data/a.txt');
  assert.equal(planGroup(group, 'newest').keep.path, '/data/long-name.txt');
  assert.equal(planGroup(group, 'shortest').keep.path, '/data/a.txt');
  assert.throws(() => planGroup(group, 'bogus'), /Unknown keep strategy/);
});

test('planGroup returns the remaining files as duplicates', () => {
  const group = {
    size: 5,
    hash: 'abc',
    files: [
      { path: '/b.txt', size: 5, mtimeMs: 1 },
      { path: '/a.txt', size: 5, mtimeMs: 2 },
      { path: '/c.txt', size: 5, mtimeMs: 3 },
    ],
  };

  const plan = planGroup(group, 'first');
  assert.equal(plan.keep.path, '/a.txt');
  assert.deepEqual(plan.duplicates.map((entry) => entry.path).sort(), ['/b.txt', '/c.txt']);
});
