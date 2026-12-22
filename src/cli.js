import fsp from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_IGNORE, filterEntries, findDuplicates, planGroup, walk } from './scan.js';
import { displayPath, formatBytes, parseSize } from './util.js';
import { moveFile } from './actions.js';

const pkg = JSON.parse(
  await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8'),
);

export const VERSION = pkg.version;

export const USAGE = `dupesweep ${VERSION} - find and clean up duplicate files by content

Usage:
  dupesweep [options] [paths...]

  paths default to the current directory. A path may be a directory or a file.

Options:
  --min-size <size>   Ignore files smaller than this (e.g. 0, 512, 10k, 2mb). Default: 1
  --ext <list>        Only include these extensions (comma separated, e.g. jpg,png,mp4)
  --ignore <list>     Extra directory names to skip (comma separated). Added to defaults:
                      ${DEFAULT_IGNORE.join(', ')}
  --keep <strategy>   Which copy to keep: first | oldest | newest | shortest. Default: first
  --delete            Delete duplicate files (keeps one per group). Permanent - no recycle bin.
  --move-to <dir>     Move duplicate files into <dir> instead of deleting them
  --dry-run           Preview --delete / --move-to without touching any files
  --json              Print machine-readable JSON instead of text
  --fail-on-dupes     Exit with code 1 when duplicates are found (useful in CI)
  -v, --verbose       Report skipped or failed paths on stderr
  -h, --help          Show this help
  --version           Show version

Exit codes:
  0  success
  1  duplicates found and --fail-on-dupes was passed
  2  invalid arguments or the paths could not be read

Examples:
  dupesweep ~/Downloads
  dupesweep --min-size 1mb --ext jpg,png ~/Pictures
  dupesweep --keep oldest --move-to ~/dupes-quarantine ~/Downloads
  dupesweep --delete --dry-run ~/Downloads
  dupesweep --json . > dupes.json
`;

const VALUE_FLAGS = {
  '--min-size': 'minSize',
  '--ext': 'ext',
  '--ignore': 'ignore',
  '--keep': 'keep',
  '--move-to': 'moveTo',
};

const BOOL_FLAGS = {
  '--delete': 'delete',
  '--dry-run': 'dryRun',
  '--json': 'json',
  '--fail-on-dupes': 'failOnDupes',
  '--verbose': 'verbose',
  '-v': 'verbose',
  '--help': 'help',
  '-h': 'help',
  '--version': 'version',
};

const KEEP_STRATEGIES = new Set(['first', 'oldest', 'newest', 'shortest']);

function splitList(value) {
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseArgs(argv) {
  const options = {
    minSize: '1',
    ext: null,
    ignore: [],
    keep: 'first',
    delete: false,
    moveTo: null,
    dryRun: false,
    json: false,
    failOnDupes: false,
    verbose: false,
    help: false,
    version: false,
  };
  const paths = [];

  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];

    if (arg === '--') {
      paths.push(...argv.slice(i + 1));
      break;
    }

    let inlineValue = null;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      inlineValue = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }

    if (Object.hasOwn(BOOL_FLAGS, arg)) {
      if (inlineValue !== null) {
        throw new Error(`${arg} does not take a value`);
      }
      options[BOOL_FLAGS[arg]] = true;
      continue;
    }

    if (Object.hasOwn(VALUE_FLAGS, arg)) {
      let value = inlineValue;
      if (value === null) {
        value = argv[++i];
        if (value === undefined) {
          throw new Error(`Missing value for ${arg}`);
        }
      }
      const key = VALUE_FLAGS[arg];
      if (key === 'ignore') {
        options.ignore.push(...splitList(value));
      } else {
        options[key] = value;
      }
      continue;
    }

    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown option: ${arg}`);
    }
    paths.push(arg);
  }

  return { paths, options };
}

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Drop roots that sit inside another root, so a file is never scanned twice.
 */
export function pruneRoots(roots, cwd = process.cwd()) {
  const absolute = [...new Set(roots.map((root) => path.resolve(cwd, root)))];
  return absolute.filter(
    (candidate) =>
      !absolute.some((other) => other !== candidate && isInside(candidate, other)),
  );
}

function renderText({ plans, summary, cwd, moveToAbs }) {
  const lines = [];

  if (plans.length === 0) {
    lines.push(
      `No duplicate files found. Scanned ${summary.filesScanned} file(s) ` +
        `(${summary.filesConsidered} considered).`,
    );
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    `Found ${summary.groups} duplicate group(s): ${summary.duplicateFiles} duplicate file(s), ` +
      `${formatBytes(summary.wastedBytes)} wasted`,
  );
  lines.push('');

  plans.forEach((plan, index) => {
    const copies = plan.duplicates.length + 1;
    lines.push(
      `${index + 1}. ${formatBytes(plan.size)} each, ${copies} copies, ` +
        `${formatBytes(plan.wasted)} wasted`,
    );
    lines.push(`   KEEP  ${displayPath(plan.keep.path, cwd)}`);
    for (const duplicate of plan.duplicates) {
      lines.push(`   DUPE  ${displayPath(duplicate.path, cwd)}`);
    }
    lines.push('');
  });

  if (summary.action === 'delete') {
    if (summary.dryRun) {
      lines.push(
        `Dry run: would delete ${summary.duplicateFiles} duplicate file(s) ` +
          `(${formatBytes(summary.wastedBytes)} freed).`,
      );
    } else {
      lines.push(
        `Deleted ${summary.deleted} duplicate file(s) ` +
          `(${formatBytes(summary.freedBytes)} freed).`,
      );
    }
  } else if (summary.action === 'move') {
    const target = displayPath(moveToAbs, cwd);
    if (summary.dryRun) {
      lines.push(
        `Dry run: would move ${summary.duplicateFiles} duplicate file(s) to ${target}.`,
      );
    } else {
      lines.push(
        `Moved ${summary.moved} duplicate file(s) to ${target} ` +
          `(${formatBytes(summary.freedBytes)} freed).`,
      );
    }
  }

  if (summary.errors > 0) {
    lines.push(`${summary.errors} action(s) failed.`);
  }
  lines.push(
    `Scanned ${summary.filesScanned} file(s) (${summary.filesConsidered} considered).`,
  );

  return `${lines.join('\n')}\n`;
}

export async function run(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const cwd = io.cwd ?? process.cwd();

  let parsed;
  let options;
  let roots;
  let minSize;
  let ext;
  let ignore;

  try {
    parsed = parseArgs(argv);
    options = parsed.options;

    if (options.help) {
      stdout.write(USAGE);
      return 0;
    }
    if (options.version) {
      stdout.write(`${VERSION}\n`);
      return 0;
    }

    if (!KEEP_STRATEGIES.has(options.keep)) {
      throw new Error(
        `Invalid --keep value "${options.keep}" (expected first, oldest, newest, or shortest)`,
      );
    }
    if (options.delete && options.moveTo) {
      throw new Error('Use either --delete or --move-to, not both');
    }

    minSize = parseSize(options.minSize);
    ext = options.ext ? splitList(options.ext).map((item) => item.replace(/^\./, '').toLowerCase()) : null;
    ignore = [...DEFAULT_IGNORE, ...options.ignore];
    roots = pruneRoots(parsed.paths.length > 0 ? parsed.paths : ['.'], cwd);
  } catch (err) {
    stderr.write(`dupesweep: ${err.message}\n`);
    return 2;
  }

  const skipped = [];
  const onSkip = (target, err) => {
    skipped.push({ path: target, error: err.code || err.message });
    if (options.verbose) {
      stderr.write(`skipped ${target}: ${err.code || err.message}\n`);
    }
  };

  let entries;
  try {
    entries = await walk(roots, { ignore, onSkip });
  } catch (err) {
    stderr.write(`dupesweep: ${err.message}\n`);
    return 2;
  }

  const considered = filterEntries(entries, { minSize, ext });
  const groups = await findDuplicates(considered, { onSkip });

  const plans = groups.map((group) => {
    const plan = planGroup(group, options.keep);
    return {
      size: group.size,
      hash: group.hash,
      keep: plan.keep,
      duplicates: plan.duplicates,
      wasted: group.size * plan.duplicates.length,
    };
  });

  const moveToAbs = options.moveTo ? path.resolve(cwd, options.moveTo) : null;
  const action = options.delete ? 'delete' : options.moveTo ? 'move' : 'none';
  const duplicateFiles = plans.reduce((sum, plan) => sum + plan.duplicates.length, 0);
  const wastedBytes = plans.reduce((sum, plan) => sum + plan.wasted, 0);

  let deleted = 0;
  let moved = 0;
  let freedBytes = 0;
  let errors = 0;

  if (action !== 'none') {
    for (const plan of plans) {
      for (const duplicate of plan.duplicates) {
        if (options.dryRun) continue;
        try {
          if (action === 'delete') {
            await fsp.unlink(duplicate.path);
            deleted++;
          } else {
            await moveFile(duplicate.path, moveToAbs);
            moved++;
          }
          freedBytes += duplicate.size;
        } catch (err) {
          errors++;
          if (options.verbose) {
            const verb = action === 'delete' ? 'delete' : 'move';
            stderr.write(`failed to ${verb} ${duplicate.path}: ${err.code || err.message}\n`);
          }
        }
      }
    }
  }

  const summary = {
    filesScanned: entries.length,
    filesConsidered: considered.length,
    groups: plans.length,
    duplicateFiles,
    wastedBytes,
    action,
    dryRun: Boolean(options.dryRun && action !== 'none'),
    deleted,
    moved,
    freedBytes,
    errors,
    skipped: skipped.length,
  };

  if (options.json) {
    const payload = {
      groups: plans.map((plan) => ({
        size: plan.size,
        hash: plan.hash,
        wastedBytes: plan.wasted,
        keep: displayPath(plan.keep.path, cwd),
        duplicates: plan.duplicates.map((duplicate) => displayPath(duplicate.path, cwd)),
      })),
      summary,
    };
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(renderText({ plans, summary, cwd, moveToAbs }));
  }

  if (options.failOnDupes && duplicateFiles > 0) return 1;
  return 0;
}
