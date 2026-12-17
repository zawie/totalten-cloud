import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TABLE_NAME = 'T';
process.env.READ_API_KEY = 'k'.repeat(24);
const { handler, validate, _setClient } = await import('../src/handler.mjs');

const sent = [];
_setClient({ send: async (cmd) => { sent.push(cmd.input); return { Items: [{ pk: 'x', sk: 'y', event: 'clear', isTutorial: false }] }; } });

const good = { version: 1, event: 'clear', gameCode: '4,6;3,7', timestamp: 1734451200000, isTutorial: false, playerId: '550e8400-e29b-41d4-a716-446655440000' };

test('accepts the exact client payload', async () => {
  const r = await handler({ routeKey: 'POST /logGameEvent', body: JSON.stringify(good) });
  assert.equal(r.statusCode, 204);
  const item = sent.at(-1).Item;
  assert.equal(item.event, 'clear');
  assert.equal(item.clientTs, good.timestamp);
  assert.match(item.pk, /^\d{4}-\d{2}-\d{2}$/);
});

test('accepts null playerId', () => assert.ok(validate(JSON.stringify({ ...good, playerId: null })).value));

test('rejects junk', () => {
  for (const bad of [
    { ...good, event: 'cleared' },
    { ...good, gameCode: '<script>' },
    { ...good, gameCode: '1,'.repeat(300) + '1' },
    { ...good, version: 2 },
    { ...good, playerId: 'nope' },
  ]) assert.ok(validate(JSON.stringify(bad)).error, JSON.stringify(bad));
  assert.ok(validate('x'.repeat(2000)).error);
});

test('read requires key', async () => {
  assert.equal((await handler({ routeKey: 'GET /events', headers: {} })).statusCode, 401);
  const r = await handler({ routeKey: 'GET /events', headers: { 'x-api-key': 'k'.repeat(24) }, queryStringParameters: { date: '2026-12-17' } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(JSON.parse(r.body).items, [{ event: 'clear', isTutorial: false }]);
});
