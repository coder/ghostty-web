/** Install Ghostty's size-optimized release. Verify even a cached copy before using it. */
import { createHash } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { maxWasmBytes, version, wasmSha256 } from '../ghostty-build.json';

const path = fileURLToPath(new URL('../ghostty-vt.wasm', import.meta.url));
const url = `https://release.files.ghostty.org/libghostty-vt/${version}/ghostty-vt-${version}-small.wasm`;
const verified = (data: Uint8Array) =>
  data.length <= maxWasmBytes && createHash('sha256').update(data).digest('hex') === wasmSha256;

const cached = await readFile(path).catch((error) => {
  if (error.code !== 'ENOENT') throw error;
});
if (!cached || !verified(cached)) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!verified(bytes))
    throw new Error(
      `${url}: WASM exceeds the size budget or SHA-256 differs from ghostty-build.json`
    );
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, bytes, { flag: 'wx' });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
console.log(`Verified libghostty-vt ${version} (${wasmSha256})`);
