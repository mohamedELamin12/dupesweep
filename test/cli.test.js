import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const BIN = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'bin',
  'dupesweep.js',
);

const CONTENT = 'same content here';

async function runCli(args, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [BIN, ...args], { cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

async function writeFile(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function makeFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dupesweep-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  await writeFile(path.join(dir, 'a', 'one.txt'), CONTENT);
  await writeFile(path.join(dir, 'b', 'two.txt'), CONTENT);
  await writeFile(path.join(dir, 'c', 'three.txt'), CONTENT);
  await writeFile(path.join(dir, 'd', 'unique.txt'), 'something else entirely');
  await writeFile(path.join(dir, 'e', 'samesize.txt'), 'same content herX');
  await writeFile(path.join(dir, 'node_modules', 'copy.txt'), CONTENT);
  await writeFile(path.join(dir, 'small', 's1.txt'), 'ab');
  await writeFile(path.join(dir, 'small', 's2.txt'), 'ab');

  return dir;
}

test('--json reports duplicate groups and summary', async (t) => {
  const dir = await makeFixture(t);
  const { code, stdout, stderr } = await runCli(['--json', dir], dir);

  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout);

  // One group of three CONTENT files; node_modules copy is ignored.
  const contentGroup = report.groups.find((group) => group.size === CONTENT.length);
  assert.ok(contentGroup);
  assert.equal(contentGroup.duplicates.length, 2);
  assert.equal(contentGroup.wastedBytes, CONTENT.length * 2);
  assert.equal(contentGroup.keep, path.join('a', 'one.txt'));

  // Same-size-different-content and unique files never form a group.
  assert.equal(report.groups.some((group) => group.size === 'something else entirely'.length), false);
  assert.equal(report.groups.some((group) => group.keep.endsWith('samesize.txt')), false);

  // The two "ab" files form their own group.
  const smallGroup = report.groups.find((group) => group.size === 2);
  assert.ok(smallGroup);
  assert.equal(report.summary.filesScanned, 7);
  assert.equal(report.summary.groups, 2);
  assert.equal(report.summary.duplicateFiles, 3);
});

test('--min-size and --ext filter candidates', async (t) => {
  const dir = await makeFixture(t);

  const minSize = await runCli(['--json', '--min-size', String(CONTENT.length), dir], dir);
  assert.equal(minSize.code, 0);
  assert.equal(JSON.parse(minSize.stdout).groups.length, 1);

  const byExt = await runCli(['--json', '--ext', 'txt', dir], dir);
  assert.equal(byExt.code, 0);
  assert.equal(JSON.parse(byExt.stdout).groups.length, 2);

  const noMatch = await runCli(['--json', '--ext', 'md', dir], dir);
  assert.equal(noMatch.code, 0);
  assert.equal(JSON.parse(noMatch.stdout).groups.length, 0);
});

test('--delete --dry-run changes nothing', async (t) => {
  const dir = await makeFixture(t);
  const { code, stdout } = await runCli(['--json', '--delete', '--dry-run', dir], dir);

  assert.equal(code, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.summary.dryRun, true);
  assert.equal(report.summary.action, 'delete');
  assert.equal(report.summary.deleted, 0);
  assert.equal(report.summary.duplicateFiles, 3);
  assert.equal(await exists(path.join(dir, 'b', 'two.txt')), true);
  assert.equal(await exists(path.join(dir, 'c', 'three.txt')), true);
  assert.equal(await exists(path.join(dir, 'small', 's2.txt')), true);
});

test('--delete removes duplicates and keeps one copy per group', async (t) => {
  const dir = await makeFixture(t);
  const { code, stdout } = await runCli(['--json', '--delete', dir], dir);

  assert.equal(code, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.summary.deleted, 3);
  assert.equal(report.summary.errors, 0);
  assert.equal(report.summary.freedBytes, CONTENT.length * 2 + 2);

  // Kept copies ("first" sorted path) still exist with their content.
  assert.equal(await fs.readFile(path.join(dir, 'a', 'one.txt'), 'utf8'), CONTENT);
  assert.equal(await fs.readFile(path.join(dir, 'small', 's1.txt'), 'utf8'), 'ab');

  // Duplicates are gone.
  assert.equal(await exists(path.join(dir, 'b', 'two.txt')), false);
  assert.equal(await exists(path.join(dir, 'c', 'three.txt')), false);
  assert.equal(await exists(path.join(dir, 'small', 's2.txt')), false);

  // Ignored and unique files are untouched.
  assert.equal(await exists(path.join(dir, 'node_modules', 'copy.txt')), true);
  assert.equal(await exists(path.join(dir, 'd', 'unique.txt')), true);
});

test('--move-to moves duplicates and avoids overwriting existing names', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dupesweep-move-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  await writeFile(path.join(dir, 'x', 'same.txt'), 'duplicate body');
  await writeFile(path.join(dir, 'y', 'same.txt'), 'duplicate body');
  await writeFile(path.join(dir, 'quarantine', 'same.txt'), 'already here');

  const { code, stdout } = await runCli(
    ['--json', '--move-to', 'quarantine', dir],
    dir,
  );

  assert.equal(code, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.summary.moved, 1);
  assert.equal(report.summary.errors, 0);

  assert.equal(await exists(path.join(dir, 'x', 'same.txt')), true);
  assert.equal(await exists(path.join(dir, 'y', 'same.txt')), false);
  assert.equal(
    await fs.readFile(path.join(dir, 'quarantine', 'same.txt'), 'utf8'),
    'already here',
  );
  assert.equal(
    await fs.readFile(path.join(dir, 'quarantine', 'same (1).txt'), 'utf8'),
    'duplicate body',
  );
});

test('--keep oldest keeps the file with the earliest modification time', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dupesweep-keep-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const first = path.join(dir, 'a-newer.txt');
  const second = path.join(dir, 'b-older.txt');
  await writeFile(first, 'identical');
  await writeFile(second, 'identical');
  const old = new Date('2020-01-01T00:00:00Z');
  const recent = new Date('2025-01-01T00:00:00Z');
  await fs.utimes(first, recent, recent);
  await fs.utimes(second, old, old);

  const { code, stdout } = await runCli(['--json', '--keep', 'oldest', '--delete', dir], dir);
  assert.equal(code, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.groups[0].keep, 'b-older.txt');
  assert.equal(await exists(second), true);
  assert.equal(await exists(first), false);
});

test('--fail-on-dupes returns exit code 1 only when duplicates exist', async (t) => {
  const dir = await makeFixture(t);

  const withDupes = await runCli(['--json', '--fail-on-dupes', dir], dir);
  assert.equal(withDupes.code, 1);

  const cleanDir = path.join(dir, 'd');
  const withoutDupes = await runCli(['--json', '--fail-on-dupes', cleanDir], dir);
  assert.equal(withoutDupes.code, 0);
});

test('nested roots are only scanned once', async (t) => {
  const dir = await makeFixture(t);
  const { code, stdout } = await runCli(
    ['--json', path.join(dir, 'a'), dir],
    dir,
  );
  assert.equal(code, 0);
  const report = JSON.parse(stdout);
  // Without pruning, the two files in a/ would appear twice and inflate counts.
  const contentGroup = report.groups.find((group) => group.size === CONTENT.length);
  assert.equal(contentGroup.duplicates.length, 2);
});

test('invalid usage exits with code 2 and a helpful message', async () => {
  const unknown = await runCli(['--nope'], process.cwd());
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown option/);

  const both = await runCli(['--delete', '--move-to', 'x'], process.cwd());
  assert.equal(both.code, 2);
  assert.match(both.stderr, /not both/);

  const badKeep = await runCli(['--keep', 'whatever'], process.cwd());
  assert.equal(badKeep.code, 2);
  assert.match(badKeep.stderr, /Invalid --keep/);

  const badSize = await runCli(['--min-size', 'huge'], process.cwd());
  assert.equal(badSize.code, 2);
  assert.match(badSize.stderr, /Invalid size/);

  const missing = await runCli(['definitely/not/here'], process.cwd());
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /Cannot access/);
});

test('--help and --version exit cleanly', async () => {
  const help = await runCli(['--help'], process.cwd());
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /--move-to/);

  const version = await runCli(['--version'], process.cwd());
  assert.equal(version.code, 0);
  assert.match(version.stdout, /^\d+\.\d+\.\d+\s*$/);
});

test('text output reports duplicates and stays quiet about nothing', async (t) => {
  const dir = await makeFixture(t);
  const { code, stdout } = await runCli([dir], dir);
  assert.equal(code, 0);
  assert.match(stdout, /Found 2 duplicate group/);
  assert.match(stdout, /KEEP/);
  assert.match(stdout, /DUPE/);

  const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'dupesweep-empty-'));
  t.after(() => fs.rm(empty, { recursive: true, force: true }));
  await writeFile(path.join(empty, 'only.txt'), 'alone');
  const clean = await runCli([empty], empty);
  assert.equal(clean.code, 0);
  assert.match(clean.stdout, /No duplicate files found/);
});
