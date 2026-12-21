/** Compare a candidate Ghostty revision with the sources used by the current ports. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mappings, pin } from './upstream-trace.json';

const [, , checkout, revision = 'HEAD'] = process.argv;
if (!checkout) throw new Error('Usage: bun run check:upstream <ghostty-checkout> [revision]');

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trimEnd();
const candidate = git('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`);
const changed = new Set(
  git('diff', '--no-renames', '--name-only', '-z', pin, candidate, '--').split('\0')
);

// Compare whole files, not just named functions: helpers and constants also
// affect a port. Keep the names as navigation hints for the reviewer.
console.log(`Ghostty ${pin} -> ${candidate}`);
const sources = new Map<string, string>();
for (const { upstream, symbol, target, targetSymbol } of mappings) {
  if (!sources.has(upstream)) sources.set(upstream, git('show', `${pin}:${upstream}`));
  if (!sources.get(upstream)?.includes(symbol)) {
    throw new Error(`Missing upstream reference: ${upstream}: ${symbol}`);
  }
  const local = readFileSync(new URL(`../${target}`, import.meta.url), 'utf8');
  if (!local.includes(targetSymbol))
    throw new Error(`Missing local reference: ${target}: ${targetSymbol}`);
  if (changed.has(upstream)) {
    console.log(`REVIEW ${upstream} (${symbol}) -> ${target} (${targetSymbol})`);
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log(`No changes in ${sources.size} tracked Ghostty files.`);
