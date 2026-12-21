/**
 * Generates lib/renderer/glyph-constraint-tables.ts from a Ghostty checkout.
 *
 * Sources (paths relative to the checkout, pinned by scripts/upstream-trace.json):
 * - src/font/nerd_font_tables.zig: the 3-level lookup that
 *   src/font/nerd_font_attributes.zig `getConstraint` reads. Ghostty generates
 *   it with src/font/nerd_font_codegen.py from the Nerd Fonts font-patcher
 *   scale rules and the Symbols Nerd Font glyph bounds.
 * - src/font/sprite/draw/*.zig: the `draw<MIN>[_<MAX>]` functions whose ranges
 *   src/font/sprite/Face.zig collects; those codepoints are drawn as sprites.
 *
 * The lookup is decoded for every codepoint and re-encoded as sorted runs of
 * identical constraints. Output depends only on the input files, so running
 * the generator twice yields identical bytes.
 *
 * Usage:
 *   bun scripts/gen-glyph-constraints.ts <ghostty-checkout>          write
 *   bun scripts/gen-glyph-constraints.ts <ghostty-checkout> --check  verify
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const OUTPUT = join(ROOT, 'lib/renderer/glyph-constraint-tables.ts');
const TRACE = join(ROOT, 'scripts/upstream-trace.json');
const TABLES_PATH = 'src/font/nerd_font_tables.zig';
const SPRITE_DIR = 'src/font/sprite/draw';

/** Constraint fields in the order of `Glyph.zig` `RenderOptions.Constraint`. */
const FIELDS: Record<string, { key: string; kind: 'enum' | 'number' }> = {
  size: { key: 'size', kind: 'enum' },
  align_vertical: { key: 'alignVertical', kind: 'enum' },
  align_horizontal: { key: 'alignHorizontal', kind: 'enum' },
  pad_top: { key: 'padTop', kind: 'number' },
  pad_left: { key: 'padLeft', kind: 'number' },
  pad_right: { key: 'padRight', kind: 'number' },
  pad_bottom: { key: 'padBottom', kind: 'number' },
  relative_width: { key: 'relativeWidth', kind: 'number' },
  relative_height: { key: 'relativeHeight', kind: 'number' },
  relative_x: { key: 'relativeX', kind: 'number' },
  relative_y: { key: 'relativeY', kind: 'number' },
  max_xy_ratio: { key: 'maxXyRatio', kind: 'number' },
  max_constraint_width: { key: 'maxConstraintWidth', kind: 'number' },
  height: { key: 'height', kind: 'enum' },
};

const ENUMS: Record<string, string> = {
  fit_cover1: 'fitCover1',
  center1: 'center1',
};

function fail(message: string): never {
  throw new Error(`gen-glyph-constraints: ${message}`);
}

function numberArray(source: string, name: string, length: number): number[] {
  const match = new RegExp(`pub const ${name}: \\[(\\d+)\\]u16 = \\.\\{([^}]*)\\};`).exec(source);
  if (!match) fail(`${name} not found`);
  if (Number(match[1]) !== length && length >= 0) fail(`${name} length ${match[1]}`);
  const values = match[2]
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '')
    .map((v) => {
      if (!/^\d+$/.test(v)) fail(`${name} value ${v}`);
      return Number(v);
    });
  if (values.length !== Number(match[1])) fail(`${name} has ${values.length} values`);
  return values;
}

type Entry = Record<string, string | number> | null;

function stage3(source: string): Entry[] {
  const match = /pub const stage3: \[(\d+)\]Elem = \.\{\n([\s\S]*?)\n {8}\};/.exec(source);
  if (!match) fail('stage3 not found');
  const entries: Entry[] = [];
  const body = match[2];
  const item = /\s*(null|\.\{([^}]*)\}),/gy;
  let consumed = 0;
  for (const m of body.matchAll(item)) {
    consumed = (m.index ?? 0) + m[0].length;
    if (m[1] === 'null') {
      entries.push(null);
      continue;
    }
    const entry: Record<string, string | number> = {};
    for (const line of m[2].split('\n')) {
      const t = line.trim();
      if (t === '') continue;
      const f = /^\.([a-z_0-9]+) = (\.[a-z_0-9]+|-?\d+(?:\.\d+)?),$/.exec(t);
      if (!f) fail(`unparsed stage3 line: ${t}`);
      const field = FIELDS[f[1]];
      if (!field) fail(`unknown field ${f[1]}`);
      if (field.kind === 'enum') {
        if (!f[2].startsWith('.')) fail(`${f[1]} is not an enum`);
        const raw = f[2].slice(1);
        entry[field.key] = ENUMS[raw] ?? raw;
      } else {
        if (f[2].startsWith('.')) fail(`${f[1]} is not a number`);
        entry[field.key] = Number(f[2]);
      }
    }
    entries.push(entry);
  }
  if (body.slice(consumed).trim() !== '') fail('trailing stage3 content');
  if (entries.length !== Number(match[1])) fail(`stage3 has ${entries.length} entries`);
  if (entries[0] !== null) fail('stage3[0] must be null');
  return entries;
}

function canonical(entry: Record<string, string | number>): string {
  const keys = Object.values(FIELDS)
    .map((f) => f.key)
    .filter((k) => k in entry);
  return `{ ${keys.map((k) => `${k}: ${JSON.stringify(entry[k]).replace(/"/g, "'")}`).join(', ')} }`;
}

function spriteRanges(dir: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.zig')) continue;
    const source = readFileSync(join(dir, file), 'utf8');
    for (const m of source.matchAll(/^pub fn draw([0-9A-F]+)(?:_([0-9A-F]+))?\(/gm)) {
      const min = Number.parseInt(m[1], 16);
      const max = m[2] ? Number.parseInt(m[2], 16) : min;
      ranges.push([min, max]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  // Merge adjacent ranges; Face.zig rejects overlaps at compile time.
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) fail(`overlapping sprite range ${r[0].toString(16)}`);
    if (last && r[0] === last[1] + 1) last[1] = r[1];
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

function hex(cp: number): string {
  return `0x${cp.toString(16).toUpperCase()}`;
}

function generate(checkout: string): string {
  const trace = JSON.parse(readFileSync(TRACE, 'utf8')) as { pin: string };
  const head = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  if (head !== trace.pin) fail(`checkout is at ${head}, expected pin ${trace.pin}`);

  const tablesSource = readFileSync(join(checkout, TABLES_PATH), 'utf8');
  const s1 = numberArray(tablesSource, 'stage1', 0x2000);
  const s2 = numberArray(tablesSource, 'stage2', -1);
  const s3 = stage3(tablesSource);

  // Deduplicate constraints by value, numbered in first-use codepoint order.
  const ids = new Map<string, number>();
  const constraints: string[] = [];
  const runs: number[] = [];
  let runStart = 0;
  let runId = -1;
  const flush = (end: number) => {
    if (runId >= 0) runs.push(runStart, end, runId);
  };
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    const entry = s3[s2[s1[cp >> 8] + (cp & 0xff)]];
    let id = -1;
    if (entry) {
      const key = canonical(entry);
      id = ids.get(key) ?? -1;
      if (id < 0) {
        id = constraints.length;
        ids.set(key, id);
        constraints.push(key);
      }
    }
    if (id !== runId) {
      flush(cp - 1);
      runStart = cp;
      runId = id;
    }
  }
  flush(0x10ffff);

  const sprites = spriteRanges(join(checkout, SPRITE_DIR));
  const digest = createHash('sha256').update(tablesSource).digest('hex');

  const lines: string[] = [];
  lines.push('// This file is generated by scripts/gen-glyph-constraints.ts. DO NOT EDIT.');
  lines.push('//');
  lines.push(`// Source: ghostty ${trace.pin}`);
  lines.push(`//   ${TABLES_PATH} (sha256 ${digest})`);
  lines.push(`//   ${SPRITE_DIR}/*.zig draw<MIN>[_<MAX>] function names`);
  lines.push('// The Nerd Font constraints are Ghostty data derived from the Nerd Fonts');
  lines.push('// font-patcher scale rules (src/font/nerd_font_codegen.py).');
  lines.push('');
  lines.push("import type { GlyphConstraint } from './glyph-constraint';");
  lines.push('');
  lines.push('/** Distinct Nerd Font constraints, indexed by NERD_FONT_RUNS. */');
  lines.push('// prettier-ignore');
  lines.push('export const NERD_FONT_CONSTRAINTS: readonly GlyphConstraint[] = [');
  for (const c of constraints) lines.push(`  ${c},`);
  lines.push('];');
  lines.push('');
  lines.push('/**');
  lines.push(' * Sorted, disjoint runs `first, last, constraint index` covering every');
  lines.push(' * codepoint for which `getConstraint` (nerd_font_attributes.zig) is non-null.');
  lines.push(' */');
  lines.push('// prettier-ignore');
  lines.push('export const NERD_FONT_RUNS: readonly number[] = [');
  for (let i = 0; i < runs.length; i += 3) {
    lines.push(`  ${hex(runs[i])}, ${hex(runs[i + 1])}, ${runs[i + 2]},`);
  }
  lines.push('];');
  lines.push('');
  lines.push(
    '/** Sorted, disjoint inclusive ranges drawn by the sprite face (sprite/Face.zig). */'
  );
  lines.push('// prettier-ignore');
  lines.push('export const SPRITE_RANGES: readonly number[] = [');
  for (const [min, max] of sprites) lines.push(`  ${hex(min)}, ${hex(max)},`);
  lines.push('];');
  lines.push('');
  return lines.join('\n');
}

const [checkoutArg, mode] = process.argv.slice(2);
if (!checkoutArg) fail('usage: gen-glyph-constraints.ts <ghostty-checkout> [--check]');
const output = generate(resolve(checkoutArg));
if (mode === '--check') {
  const current = readFileSync(OUTPUT, 'utf8');
  if (current !== output) fail(`${OUTPUT} is out of date; rerun without --check`);
  console.log('glyph constraint tables are up to date');
} else {
  writeFileSync(OUTPUT, output);
  console.log(`wrote ${OUTPUT}`);
}
