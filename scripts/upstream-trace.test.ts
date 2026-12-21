import { expect, test } from 'bun:test';
import { version } from '../ghostty-build.json';
import trace from './upstream-trace.json';

test('the upstream port review covers the pinned libghostty-vt release', () => {
  expect(
    trace.version,
    `Run bun run check:upstream <ghostty-checkout> vt-${version}, review the affected ports, then update scripts/upstream-trace.json.`
  ).toBe(version);
});
