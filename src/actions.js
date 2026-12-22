import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * Find a free name inside destDir, adding " (1)", " (2)", ... on collisions.
 */
export async function uniqueDestination(destDir, name) {
  const parsed = path.parse(name);
  let candidate = path.join(destDir, name);
  let counter = 1;
  while (true) {
    try {
      await fsp.access(candidate);
    } catch {
      return candidate;
    }
    candidate = path.join(destDir, `${parsed.name} (${counter})${parsed.ext}`);
    counter++;
  }
}

/**
 * Move a file into destDir without overwriting anything already there.
 * Falls back to copy+unlink when source and destination are on different drives.
 */
export async function moveFile(src, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  const dest = await uniqueDestination(destDir, path.basename(src));
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.copyFile(src, dest);
    await fsp.unlink(src);
  }
  return dest;
}
