import path from 'node:path';

const SIZE_UNITS = {
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
};

/**
 * Parse a human-friendly size such as "512", "10k", "2mb" into bytes.
 */
export function parseSize(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`Invalid size: ${input}`);
    }
    return Math.floor(input);
  }

  const text = String(input).trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/.exec(text);
  if (!match) {
    throw new Error(`Invalid size: "${input}" (examples: 0, 512, 10k, 2mb)`);
  }

  const value = Number(match[1]);
  const unit = match[2] || 'b';
  const factor = SIZE_UNITS[unit];
  if (!factor) {
    throw new Error(`Unknown size unit "${unit}" in "${input}"`);
  }
  return Math.floor(value * factor);
}

/**
 * Format a byte count for humans, e.g. 1536 -> "1.5 KB".
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return String(bytes);
  if (bytes < 1024) return `${bytes} B`;

  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let index = -1;
  do {
    value /= 1024;
    index++;
  } while (value >= 1024 && index < units.length - 1);

  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[index]}`;
}

/**
 * Show paths relative to the working directory when possible.
 */
export function displayPath(absPath, cwd = process.cwd()) {
  const relative = path.relative(cwd, absPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return absPath;
  }
  return relative;
}
