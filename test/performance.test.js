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
