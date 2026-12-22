import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_IGNORE = [
  '.git',
  'node_modules',
  '$RECYCLE.BIN',
  'System Volume Information',
];

/**
 * Walk one or more roots and return regular files.
 * Symlinks are never followed, ignored directory names are skipped, and
 * hard links to an already-seen file are counted only once.
 */
export async function walk(roots, { ignore = DEFAULT_IGNORE, onSkip } = {}) {
  const ignoreSet = new Set(ignore.map((name) => String(name).toLowerCase()));
  const results = [];
  const seenInodes = new Set();
  const visitedDirs = new Set();

  const addFile = async (filePath) => {
    let stat;
    try {
      stat = await fsp.lstat(filePath);
    } catch (err) {
      onSkip?.(filePath, err);
      return;
    }
    if (!stat.isFile()) return;

    // Two hard links point at the same data, so deleting one frees no space.
    if (stat.ino) {
      const key = `${stat.dev}:${stat.ino}`;
      if (seenInodes.has(key)) return;
      seenInodes.add(key);
    }

    results.push({
      path: path.resolve(filePath),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  };

  const stack = [];
  for (const root of roots) {
    const abs = path.resolve(root);
    let stat;
    try {
      stat = await fsp.lstat(abs);
    } catch (err) {
      const error = new Error(`Cannot access "${root}": ${err.code || err.message}`);
      error.code = 'EROOT';
      throw error;
    }
    if (stat.isFile()) {
      await addFile(abs);
    } else if (stat.isDirectory()) {
      stack.push(abs);
    } else {
      throw new Error(`Not a file or directory: "${root}"`);
    }
  }

  while (stack.length > 0) {
    const dir = stack.pop();

    let real;
    try {
      real = await fsp.realpath(dir);
    } catch {
      real = dir;
    }
    if (visitedDirs.has(real)) continue;
    visitedDirs.add(real);

    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      onSkip?.(dir, err);
      continue;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (ignoreSet.has(entry.name.toLowerCase())) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        await addFile(full);
      }
    }
  }

  return results;
}

/**
 * Filter scanned files by minimum size and/or extension list.
 */
export function filterEntries(entries, { minSize = 0, ext = null } = {}) {
  const extSet = ext && ext.length
    ? new Set(ext.map((item) => String(item).replace(/^\./, '').toLowerCase()))
    : null;

  return entries.filter((entry) => {
    if (entry.size < minSize) return false;
    if (extSet) {
      const fileExt = path.extname(entry.path).replace(/^\./, '').toLowerCase();
      if (!fileExt || !extSet.has(fileExt)) return false;
    }
    return true;
  });
}

/**
 * SHA-256 of a file's contents, streamed so large files do not eat memory.
 */
export function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  };
  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: count }, worker));
  return results;
}

/**
 * Group files with identical contents.
 * Files are bucketed by size first so only same-size candidates are hashed.
 */
export async function findDuplicates(entries, { concurrency = 8, onSkip } = {}) {
  const bySize = new Map();
  for (const entry of entries) {
    const bucket = bySize.get(entry.size);
    if (bucket) bucket.push(entry);
    else bySize.set(entry.size, [entry]);
  }

  const candidates = [];
  for (const bucket of bySize.values()) {
    if (bucket.length > 1) candidates.push(...bucket);
  }

  const hashed = await mapLimit(candidates, concurrency, async (entry) => {
    try {
      return { entry, hash: await hashFile(entry.path) };
    } catch (err) {
      onSkip?.(entry.path, err);
      return null;
    }
  });

  const byContent = new Map();
  for (const item of hashed) {
    if (!item) continue;
    const key = `${item.entry.size}:${item.hash}`;
    const bucket = byContent.get(key);
    if (bucket) bucket.push(item);
    else byContent.set(key, [item]);
  }

  const groups = [];
  for (const bucket of byContent.values()) {
    if (bucket.length < 2) continue;
    groups.push({
      size: bucket[0].entry.size,
      hash: bucket[0].hash,
      files: bucket.map((item) => item.entry),
    });
  }

  groups.sort((a, b) => {
    const wastedDiff = b.size * (b.files.length - 1) - a.size * (a.files.length - 1);
    if (wastedDiff !== 0) return wastedDiff;
    return a.files[0].path < b.files[0].path ? -1 : a.files[0].path > b.files[0].path ? 1 : 0;
  });

  return groups;
}

function comparePath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

const KEEP_COMPARATORS = {
  first: comparePath,
  oldest: (a, b) => a.mtimeMs - b.mtimeMs || comparePath(a, b),
  newest: (a, b) => b.mtimeMs - a.mtimeMs || comparePath(a, b),
  shortest: (a, b) => a.path.length - b.path.length || comparePath(a, b),
};

/**
 * Decide which file to keep in a group and which ones are duplicates.
 */
export function planGroup(group, keep = 'first') {
  const comparator = KEEP_COMPARATORS[keep];
  if (!comparator) throw new Error(`Unknown keep strategy: ${keep}`);
  const files = [...group.files].sort(comparator);
  const [kept, ...duplicates] = files;
  return { keep: kept, duplicates };
}
