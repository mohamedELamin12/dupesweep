#!/usr/bin/env node
/**
 * Regenerate the terminal screenshots in docs/ from real dupesweep runs.
 *
 *   node tools/make_demo.mjs
 *
 * It builds a throw-away demo folder (duplicates, same-size-different files,
 * empty files and an ignored node_modules duplicate), runs the CLI against it
 * and renders the captured output as SVG terminal windows. The outputs are
 * committed, so this only needs to run when the CLI output format changes.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'dupesweep.js');
const DOCS = path.join(ROOT, 'docs');

// ---------------------------------------------------------------- fixture ---

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bytes(size, seed) {
  const next = rng(seed);
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = Math.floor(next() * 256);
  return buf;
}

async function write(root, rel, data, mtime) {
  const file = path.join(root, rel);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, data);
  const when = new Date(mtime);
  await fsp.utimes(file, when, when);
}

async function buildFixture(root) {
  const setup = bytes(1536 * 1024, 1);
  const notes = bytes(2431, 2);
  const photo = bytes(310000, 3);
  const edited = Buffer.from(photo);
  edited[edited.length - 1] ^= 0xff; // same size, different bytes

  await write(root, 'Downloads/setup-v2.exe', setup, '2023-03-14T10:00:00Z');
  await write(root, 'Downloads/old/setup-v2 (1).exe', setup, '2024-06-02T18:30:00Z');

  await write(root, 'Downloads/notes.txt', notes, '2022-05-01T09:00:00Z');
  await write(root, 'Downloads/backup/notes.txt', notes, '2024-01-20T12:00:00Z');
  await write(root, 'Downloads/notes (copy).txt', notes, '2023-09-11T15:45:00Z');

  await write(root, 'Downloads/photo.jpg', photo, '2024-02-02T08:00:00Z');
  await write(root, 'Downloads/photo-edited.jpg', edited, '2024-02-03T08:00:00Z');

  await write(root, 'Downloads/empty-a.txt', Buffer.alloc(0), '2024-02-04T08:00:00Z');
  await write(root, 'Downloads/empty-b.txt', Buffer.alloc(0), '2024-02-04T08:00:00Z');

  // Duplicates inside node_modules must be ignored by default.
  const dep = bytes(4096, 9);
  await write(root, 'Downloads/node_modules/pkg/index.js', dep, '2024-02-05T08:00:00Z');
  await write(root, 'Downloads/node_modules/pkg/copy.js', dep, '2024-02-05T08:00:00Z');
}

// ------------------------------------------------------------- SVG output ---

const FONT = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function segments(line) {
  const prompt = /^\$ (.*)$/.exec(line);
  if (prompt) {
    return [
      { text: '$ ', fill: '#7ee787', bold: true },
      { text: prompt[1], fill: '#e6edf3', bold: true },
    ];
  }
  const keep = /^(\s+KEEP  )(.*)$/.exec(line);
  if (keep) return [{ text: keep[1], fill: '#3fb950', bold: true }, { text: keep[2], fill: '#e6edf3' }];
  const dupe = /^(\s+DUPE  )(.*)$/.exec(line);
  if (dupe) return [{ text: dupe[1], fill: '#f85149', bold: true }, { text: dupe[2], fill: '#c9d1d9' }];
  if (/^Found /.test(line)) return [{ text: line, fill: '#e6edf3', bold: true }];
  if (/^\d+\. /.test(line)) return [{ text: line, fill: '#58a6ff', bold: true }];
  if (/^Scanned /.test(line)) return [{ text: line, fill: '#8b949e' }];
  if (/^Dry run/.test(line)) return [{ text: line, fill: '#d29922', bold: true }];
  if (/^(Moved|Deleted) /.test(line)) return [{ text: line, fill: '#58a6ff', bold: true }];
  if (/^No duplicate/.test(line)) return [{ text: line, fill: '#8b949e' }];
  if (/^dupesweep: /.test(line)) return [{ text: line, fill: '#f85149' }];
  if (/^exit code/.test(line)) return [{ text: line, fill: '#8b949e' }];
  return [{ text: line, fill: '#e6edf3' }];
}

function colorizeJsonLine(line) {
  const parts = [];
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g;
  let last = 0;
  let m;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) parts.push({ text: line.slice(last, m.index), fill: '#8b949e' });
    if (m[1] && m[2]) {
      parts.push({ text: m[1], fill: '#79c0ff' });
      parts.push({ text: m[2], fill: '#8b949e' });
    } else if (m[1]) {
      parts.push({ text: m[1], fill: '#a5d6ff' });
    } else if (m[3]) {
      parts.push({ text: m[3], fill: '#f2cc60' });
    } else {
      parts.push({ text: m[0], fill: '#ff7b72' });
    }
    last = re.lastIndex;
  }
  if (last < line.length) parts.push({ text: line.slice(last), fill: '#8b949e' });
  return parts;
}

function terminalSvg(title, lines, { json = false } = {}) {
  const fontSize = 15;
  const lineHeight = 23;
  const padX = 24;
  const padTop = 56;
  const padBottom = 22;
  const charWidth = fontSize * 0.62;
  const longest = Math.max(60, ...lines.map((l) => l.length));
  const width = Math.max(860, Math.ceil(padX * 2 + longest * charWidth + 8));
  const height = padTop + lines.length * lineHeight + padBottom;

  const rows = lines
    .map((line, i) => {
      const y = padTop + fontSize + i * lineHeight;
      const parts = json && line.trim() && !line.startsWith('$') && !line.startsWith('...') && !line.startsWith('exit')
        ? colorizeJsonLine(line)
        : segments(line);
      const tspans = parts
        .map((p) => `<tspan fill="${p.fill}"${p.bold ? ' font-weight="700"' : ''}>${esc(p.text)}</tspan>`)
        .join('');
      return `<text x="${padX}" y="${y}" xml:space="preserve">${tspans}</text>`;
    })
    .join('\n  ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">
  <defs>
    <clipPath id="round"><rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" ry="12"/></clipPath>
    <linearGradient id="bar" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#21262d"/><stop offset="1" stop-color="#161b22"/>
    </linearGradient>
  </defs>
  <g clip-path="url(#round)">
    <rect x="0" y="0" width="${width}" height="${height}" fill="#0d1117"/>
    <rect x="0" y="0" width="${width}" height="38" fill="url(#bar)"/>
    <line x1="0" y1="38" x2="${width}" y2="38" stroke="#30363d" stroke-width="1"/>
    <circle cx="20" cy="19" r="6" fill="#ff5f57"/>
    <circle cx="40" cy="19" r="6" fill="#febc2e"/>
    <circle cx="60" cy="19" r="6" fill="#28c840"/>
    <text x="${width / 2}" y="24" text-anchor="middle" font-family="${FONT}" font-size="13" fill="#8b949e">${esc(title)}</text>
    <g font-family="${FONT}" font-size="${fontSize}">
  ${rows}
    </g>
  </g>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" ry="12" fill="none" stroke="#30363d" stroke-width="1"/>
</svg>
`;
}

// ------------------------------------------------------------------ runner ---

function run(cwd, args) {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
  return {
    status: result.status,
    stdout: result.stdout.replace(/\r\n/g, '\n'),
    stderr: result.stderr.replace(/\r\n/g, '\n'),
  };
}

async function main() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dupesweep-demo-'));
  try {
    await buildFixture(root);
    await fsp.mkdir(DOCS, { recursive: true });

    const report = run(root, ['--keep', 'oldest', '.']);
    const dryRun = run(root, ['--keep', 'oldest', '--delete', '--dry-run', '.']);
    const json = run(root, ['--keep', 'oldest', '--json', '.']);
    const ci = run(root, ['--fail-on-dupes', '--min-size', '1mb', '.']);
    const move = run(root, ['--keep', 'oldest', '--move-to', 'quarantine', '.']);
    const quarantined = (await fsp.readdir(path.join(root, 'quarantine'))).sort();

    for (const r of [report, dryRun, json, ci, move]) {
      if (r.status !== 0 && !(r === ci && r.status === 1)) {
        throw new Error(`dupesweep failed (${r.status}): ${r.stderr}`);
      }
    }

    const outputs = {
      'demo-report.svg': terminalSvg('dupesweep --keep oldest .', [
        '$ dupesweep --keep oldest .',
        ...report.stdout.trimEnd().split('\n'),
      ]),
      'demo-dry-run.svg': terminalSvg('dupesweep --delete --dry-run .', [
        '$ dupesweep --keep oldest --delete --dry-run .',
        ...dryRun.stdout.trimEnd().split('\n'),
      ]),
      'demo-move.svg': terminalSvg('dupesweep --move-to quarantine .', [
        '$ dupesweep --keep oldest --move-to quarantine .',
        ...move.stdout.trimEnd().split('\n'),
        '$ ls quarantine',
        ...quarantined.map((name) => `  ${name}`),
      ]),
      'demo-ci.svg': terminalSvg('dupesweep --fail-on-dupes in CI', [
        '$ dupesweep --fail-on-dupes --min-size 1mb .',
        ...ci.stdout.trimEnd().split('\n'),
        `exit code: ${ci.status}`,
      ]),
      'demo-json.svg': terminalSvg(
        'dupesweep --json .',
        [
          '$ dupesweep --keep oldest --json . | head -n 30',
          ...json.stdout.trimEnd().split('\n').slice(0, 30),
          '...',
        ],
        { json: true },
      ),
    };

    for (const [name, svg] of Object.entries(outputs)) {
      await fsp.writeFile(path.join(DOCS, name), svg, 'utf8');
      console.log(`wrote docs/${name} (${svg.length} bytes)`);
    }

    console.log('\n--- report ---\n' + report.stdout);
    console.log('--- dry run ---\n' + dryRun.stdout);
    console.log('--- move ---\n' + move.stdout);
    console.log('quarantine:', quarantined.join(', '));
    console.log('ci exit code:', ci.status);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
