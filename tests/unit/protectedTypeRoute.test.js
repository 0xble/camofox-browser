import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import express from 'express';

const SYNTHETIC = '4111111111111111';

describe('POST /tabs/:tabId/type mode=protected', () => {
  let api, apiOrigin, behaviour;
  const events = [];
  const logs = [];
  const calls = [];

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    const source = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
    const start = source.indexOf("app.post('/tabs/:tabId/type'");
    const end = source.indexOf('\n});', start) + 5;
    class StaleRefsError extends Error {}
    vm.runInNewContext(source.slice(start, end), {
      app, StaleRefsError,
      sessions: new Map([['owner', {}]]), normalizeUserId: String,
      findTab: () => ({ tabState: { page: {}, refs: new Map([['e1', {}]]), toolCalls: 0 } }),
      tabNotFoundResponse: res => res.status(404).json({ error: 'Tab not found' }),
      selectorValidationError: () => null, invalidSelectorError: e => new Error(e),
      withTabLock: (_id, work) => work(),
      refToLocator: (_page, ref, refs, options) => { calls.push(['locator', ref, options]); return ref === 'e1' || refs.has(ref) ? { ref } : null; },
      refreshTabRefs: async () => { calls.push(['refresh']); return new Map([['e1', {}], ['e2', {}]]); },
      protectedType: async (...args) => { calls.push(['protected', args[2], args[3]]); return behaviour(); },
      isNativeSelect: async () => false, selectOption: async () => {}, fillLocator: async () => { calls.push(['fill']); },
      pluginEvents: { emit: (...args) => events.push(args) }, typeEventPayload: p => p,
      log: (...args) => logs.push(args),
      handleRouteError: (_err, _req, res) => res.status(500).json({ error: 'unexpected' }),
      isNavigationRaceError: () => false, safePageUrl: () => '',
    });
    api = createServer(app);
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
    apiOrigin = `http://127.0.0.1:${api.address().port}`;
  });
  afterAll(() => new Promise(resolve => api.close(resolve)));
  beforeEach(() => { events.length = 0; logs.length = 0; calls.length = 0; behaviour = async () => ({ filled: true, kind: 'text' }); });

  const type = async body => {
    const response = await fetch(`${apiOrigin}/tabs/t/type`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'owner', mode: 'protected', ref: 'e1', text: SYNTHETIC, merchantOrigin: 'https://merchant.test', ...body }),
    });
    return { status: response.status, body: await response.json() };
  };

  test('returns only the fill status, with a strict frame ref and no plugin event', async () => {
    const reply = await type({});
    expect(reply).toEqual({ status: 200, body: { ok: true, filled: true, kind: 'text' } });
    expect(calls).toContainEqual(['locator', 'e1', { strictFrame: true }]);
    expect(calls).toContainEqual(['protected', SYNTHETIC, { merchantOrigin: 'https://merchant.test' }]);
    expect(events).toEqual([]);
    expect(JSON.stringify(logs)).not.toContain(SYNTHETIC);
  });

  test('failures never echo the text into the reply or logs', async () => {
    behaviour = async () => { throw new Error(`fill failed for value ${SYNTHETIC}`); };
    const reply = await type({});
    expect(reply.status).toBe(422);
    expect(reply.body.code).toBe('protected_type_failed');
    expect(JSON.stringify(reply)).not.toContain(SYNTHETIC);
    expect(JSON.stringify(logs)).not.toContain(SYNTHETIC);
    expect(events).toEqual([]);
  });

  test('a stale protected ref is refused, never rebuilt and rebound to whatever now holds that ID', async () => {
    const reply = await type({ ref: 'e2' });
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe('stale_refs');
    expect(calls.map(call => call[0])).toEqual(['locator']);
    expect(JSON.stringify(reply)).not.toContain(SYNTHETIC);
  });

  test('an ordinary fill still rebuilds refs once before giving up', async () => {
    await type({ mode: 'fill', ref: 'e2', merchantOrigin: undefined });
    expect(calls.map(call => call[0])).toEqual(['locator', 'refresh', 'locator', 'fill']);
  });

  test.each([
    [{ ref: undefined, selector: '#pan' }],
    [{ selector: '#pan' }],
    [{ submit: true }],
    [{ merchantOrigin: undefined }],
  ])('rejects unsafe shapes %j without typing', async extra => {
    const reply = await type(extra);
    expect(reply.status).toBe(400);
    expect(calls.filter(call => call[0] !== 'locator')).toEqual([]);
  });
});
