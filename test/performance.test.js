import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultRegistry } from '../src/providers/registry.js';
import { AGY_ID, CLAUDE_ID, CODEX_ID, createFixture } from './fixtures.js';

test('direct lookup returns the same session metadata for each provider', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const registry = createDefaultRegistry({ ...fixture, home: fixture.bridgeHome });
  for (const [source, id] of [['agy', AGY_ID], ['claude', CLAUDE_ID], ['codex', CODEX_ID]]) {
    const provider = registry.get(source);
    const expected = (await provider.listSessions()).find((session) => session.id === id);
    assert.ok(expected);
    assert.deepEqual(await provider.findSession(id.toUpperCase()), expected);
  }
});

import fs from 'node:fs/promises';
import path from 'node:path';
import { createUsageTools } from '../src/usage.js';

test('summary reuses persisted usage, invalidates changes and repairs corrupt cache', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  let reads = 0;
  const provider = {
    name: 'test',
    listSessions: async () => [{ file: fixture.agyFile, updatedAt: new Date().toISOString() }],
    readUsage: async () => ({ turns: ++reads }),
  };
  const summary = async () => (await createUsageTools({
    registry: { all: () => [provider] }, home: fixture.bridgeHome,
  }).getUsage()).providers.test.turns;
  assert.equal(await summary(), 1);
  assert.equal(await summary(), 1);
  await fs.appendFile(fixture.agyFile, ' ');
  assert.equal(await summary(), 2);
  await fs.writeFile(path.join(fixture.bridgeHome, 'cache', 'usage.json'), '{');
  assert.equal(await summary(), 3);
  assert.equal(await summary(), 3);
});
