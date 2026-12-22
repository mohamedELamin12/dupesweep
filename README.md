# dupesweep

Find duplicate files by **content** and clean them up safely.

`dupesweep` groups files by size first, hashes only the files that could possibly
match (SHA-256), and shows you exactly what it found before touching anything.
It is a single zero-dependency Node.js CLI, so it runs the same on Windows, macOS
and Linux.

## Why another duplicate finder?

- **Report-only by default.** Nothing is deleted or moved unless you pass
  `--delete` or `--move-to`.
- **Preview before acting.** `--delete --dry-run` shows the full plan without
  changing a single file.
- **Safer alternative to deleting.** `--move-to <dir>` quarantines duplicates in
  a folder you choose (and never overwrites files already there).
- **Content-based, not name-based.** Files are only considered duplicates when
  their bytes are identical; same-size-but-different files are not grouped.
- **Sensible defaults.** `.git`, `node_modules`, `$RECYCLE.BIN` and
  `System Volume Information` are skipped; symlinks are never followed; hard
  links to the same file are counted once because removing them frees no space.
- **Friendly to scripts.** `--json` for machine-readable output and
  `--fail-on-dupes` for CI.
- **Zero dependencies.** Just Node.js 20 or newer.

## Install

```bash
git clone https://github.com/<your-username>/dupesweep.git
cd dupesweep

# run it directly
node bin/dupesweep.js --help

# or install the `dupesweep` command globally
npm link
dupesweep --help
```

## Usage

```text
dupesweep [options] [paths...]
```

`paths` can be directories or individual files and default to the current
directory.

### Examples

```bash
# Scan your Downloads folder (report only)
dupesweep ~/Downloads

# Scan several folders at once
dupesweep ~/Downloads ~/Pictures ~/Videos

# Only look at files of 1 MB or larger
dupesweep --min-size 1mb ~/Videos

# Only look at certain extensions
dupesweep --ext jpg,png,heic ~/Pictures

# Keep the oldest copy of each duplicate instead of the first one found
dupesweep --keep oldest ~/Pictures

# Preview what would be deleted (no files are changed)
dupesweep --delete --dry-run ~/Downloads

# Delete duplicates, keeping one copy per group (permanent!)
dupesweep --delete ~/Downloads

# Move duplicates into a quarantine folder instead of deleting them
dupesweep --move-to ~/dupes-quarantine ~/Downloads

# Save a JSON report
dupesweep --json ~/Downloads > dupes.json

# CI use: exit with code 1 if any duplicate exists
dupesweep --fail-on-dupes .
```

### Sample output

```text
$ dupesweep ~/Downloads
Found 2 duplicate group(s): 3 duplicate file(s), 2.1 MB wasted

1. 1 MB each, 2 copies, 1 MB wasted
   KEEP  Downloads/setup-v2.exe
   DUPE  Downloads/old/setup-v2 (1).exe

2. 4 KB each, 3 copies, 8 KB wasted
   KEEP  Downloads/notes.txt
   DUPE  Downloads/backup/notes.txt
   DUPE  Downloads/notes (copy).txt

Scanned 412 file(s) (398 considered).
```

### Options

| Option | Description |
| --- | --- |
| `--min-size <size>` | Ignore files smaller than this. Accepts `0`, `512`, `10k`, `2mb`, etc. Default: `1` (skips empty files). |
| `--ext <list>` | Only include these extensions, comma separated, e.g. `jpg,png,mp4`. |
| `--ignore <list>` | Extra directory names to skip, comma separated. Added to the default list (`.git`, `node_modules`, `$RECYCLE.BIN`, `System Volume Information`). |
| `--keep <strategy>` | Which copy to keep in each group: `first` (sorted path), `oldest`, `newest`, or `shortest` (path length). Default: `first`. |
| `--delete` | Permanently delete duplicate files, keeping one per group. |
| `--move-to <dir>` | Move duplicate files into `<dir>` instead of deleting. Name collisions get ` (1)`, ` (2)`, ... |
| `--dry-run` | Show what `--delete` / `--move-to` would do without changing any files. |
| `--json` | Print a machine-readable JSON report instead of text. |
| `--fail-on-dupes` | Exit with code `1` if duplicates were found. |
| `-v`, `--verbose` | Print skipped or failed paths to stderr. |
| `-h`, `--help` | Show help. |
| `--version` | Show version. |

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success. |
| `1` | Duplicates found and `--fail-on-dupes` was passed. |
| `2` | Invalid arguments, or a path could not be read. |

## Safety notes

- **Nothing is changed by default.** The tool only reads and hashes files unless
  you explicitly pass `--delete` or `--move-to`.
- **`--delete` is permanent.** It uses the normal filesystem delete, not the
  recycle bin. Run `--delete --dry-run` first, or use `--move-to` if you want a
  safety net.
- **Check the report.** Review the list of `KEEP`/`DUPE` paths before deleting,
  and keep backups of anything important.
- **Symlinks are skipped**, so directory loops cannot happen and linked targets
  are never touched.
- **Hard links are counted once.** Two names for the same inode are the same
  data, so deleting one would not free space; they are not reported as
  duplicates.
- **Unreadable files and folders are skipped** (and counted in the summary).
  Use `--verbose` to see why.

## How it works

1. Walk the given paths, skipping ignored directories and symlinks, collecting
   each regular file's size and modification time.
2. Drop files below `--min-size` or outside `--ext`.
3. Bucket the rest by size. Only buckets with two or more files can contain
   duplicates.
4. Stream each candidate through SHA-256 and group files with the same size and
   hash.
5. Pick one file to keep per group according to `--keep`, and treat the rest as
   duplicates.
6. Report the plan, and only if asked, delete or move the duplicates.

## Development

Requires Node.js 20 or newer. There are no dependencies to install.

```bash
npm test
```

The test suite uses Node's built-in test runner and covers scanning, filtering,
hashing, keep strategies, deletion, dry runs, moving, collision handling, and
CLI exit codes.

## License

[MIT](LICENSE)
