import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TABLE_NAME = 'T';
process.env.READ_API_KEY = 'k'.repeat(24);
process.env.TTL_DAYS = '731';
const { handler, validateV1, validateV2, _setClient, classifyOrigin } = await import('../src/handler.mjs');

const validate = (raw) => { if (raw.length > 1024) return { error: 'too large' }; try { return validateV1(JSON.parse(raw)); } catch { return { error: 'json' }; } };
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

test('origin secret blocks direct hits', async () => {
  process.env.ORIGIN_SECRET = 's'.repeat(32);
  const mod = await import('../src/handler.mjs?secret');
  mod._setClient({ send: async () => ({}) });
  const body = JSON.stringify(good);
  assert.equal((await mod.handler({ routeKey: 'POST /logGameEvent', body, headers: {} })).statusCode, 403);
  assert.equal((await mod.handler({ routeKey: 'POST /logGameEvent', body, headers: { 'x-origin-secret': 's'.repeat(32) } })).statusCode, 204);
  delete process.env.ORIGIN_SECRET;
});

test('preflight from Origin null gets wildcard CORS', async () => {
  const r = await handler({ routeKey: 'OPTIONS /{proxy+}', requestContext: { http: { method: 'OPTIONS' } }, headers: { origin: 'null' } });
  assert.equal(r.statusCode, 204);
  assert.equal(r.headers['access-control-allow-origin'], '*');
  assert.match(r.headers['access-control-allow-headers'], /content-type/);
});

test('ingest response carries CORS', async () => {
  const r = await handler({ routeKey: 'POST /logGameEvent', body: JSON.stringify(good) });
  assert.equal(r.headers['access-control-allow-origin'], '*');
});

test('classifies origins', () => {
  assert.equal(classifyOrigin('https://totalten.io'), 'prod');
  assert.equal(classifyOrigin('null'), 'prod');            // iOS app
  assert.equal(classifyOrigin('http://localhost:3000'), 'local');
  assert.equal(classifyOrigin(undefined), 'local');        // curl
});

test('ingest stores source', async () => {
  await handler({ routeKey: 'POST /logGameEvent', headers: { origin: 'http://localhost:3000' }, body: JSON.stringify(good) });
  assert.equal(sent.at(-1).Item.source, 'local');
  assert.equal(sent.at(-1).Item.origin, 'http://localhost:3000');
});

// ---------------- v2 ----------------
const { replay } = await import('../src/replay.mjs');
const MINI = '2,2,5,7,1;1,1,6,3,1;1,8,7,5,4;6,3,5,2,3;1,2,1,2,1';
const env = { version: 2, timestamp: 1797551029375, playerId: '404dced3-5d51-4fb9-ac6e-34f3c9f9d872', sessionId: 'b1f0c2e4-55a7-4a0e-9c1b-2d3e4f5a6b7c', platform: 'ios', appVersion: 'ca53c40', build: 'prod' };

test('replay: peer example is legal and computes signals', () => {
  const r = replay(MINI, '7-9:2100|u:800|17-19:4300');
  assert.equal(r.valid, true);
  assert.equal(r.moves, 2);
  assert.equal(r.undos, 1);
  assert.equal(r.rows, 5);
  assert.equal(r.activeMs, 7200);
  assert.equal(r.maxGapMs, 4300);
});

test('replay: rejects a rectangle not summing to 10', () => {
  const r = replay(MINI, '0-1:100');
  assert.equal(r.valid, false);
  assert.match(r.error, /sums to 4/);
});

test('replay: zeroed cells count as 0 on later moves', () => {
  // 1,9 then 0,... : remove [9] at idx1 with [1] idx0 => row0 = 0,0 ; then rectangle covering zeros + a 10-sum
  const r = replay('1,9;4,6', '0-1:10|0-3:10');
  assert.equal(r.valid, true);
  assert.equal(r.cleared, true);
});

test('v2 single event with gameplay fields in props (peer sample shape)', async () => {
  const body = { ...env, event: 'clear', props: { gameCode: MINI, difficulty: 'Easy', isTutorial: false, durationMs: 41200, moves: '7-9:2100|u:800|17-19:4300', trigger: 'x' } };
  const r = await handler({ routeKey: 'POST /logGameEvent', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) });
  assert.equal(r.statusCode, 204);
  const it = sent.at(-1).Item;
  assert.equal(it.gameCode, MINI);
  assert.equal(it.replay.valid, true);
  assert.deepEqual(it.props, { trigger: 'x' });
  assert.equal(it.source, 'prod');
});

test('v2 rejects banned props but allows similar-looking names', () => {
  assert.ok(validateV2({ ...env, event: 'screen_view', props: { idfa: 'x' } }).error);
  assert.ok(validateV2({ ...env, event: 'screen_view', props: { email: 'a' } }).error);
  assert.ok(validateV2({ ...env, event: 'iap_purchase_success', props: { transactionId: '1' } }).error);
  assert.ok(validateV2({ ...env, event: 'screen_view', props: { screen: 'stats', latencyMs: 4, relatedTab: 'x' } }).value);
});

test('batch: text/plain body, mixed valid/invalid', async () => {
  const before = sent.length;
  const events = [
    { ...env, event: 'app_open', props: { resumed: true } },
    { ...env, event: 'house_ad_shown', props: { trigger: 'clear', countdownMs: 5000 } },
    { ...env, event: 'not_a_thing' },
  ];
  const r = await handler({ routeKey: 'POST /events/batch', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ version: 2, events }) });
  assert.equal(r.statusCode, 200);
  const out = JSON.parse(r.body);
  assert.equal(out.accepted, 2);
  assert.equal(out.rejected[0].index, 2);
  assert.equal(sent.length, before + 1); // one BatchWrite call
});

test('backfill: same game from two devices dedupes to the same key; junk skipped', async () => {
  const events = [
    { event: 'clear', gameCode: MINI, timestamp: 1797551071000, isTutorial: false },
    { event: 'clear', gameCode: MINI, timestamp: 1797551071000, isTutorial: false }, // dup in-request
    { event: 'clear', gameCode: 'seen', timestamp: 1 },                               // fixture junk
  ];
  const keys = [];
  for (const pid of ['404dced3-5d51-4fb9-ac6e-34f3c9f9d872', '550e8400-e29b-41d4-a716-446655440000']) {
    const r = await handler({ routeKey: 'POST /backfill', body: JSON.stringify({ version: 2, playerId: pid, platform: 'ios', appVersion: 'x', events }) });
    assert.deepEqual(JSON.parse(r.body), { accepted: 1, skipped: 1 });
    const it = sent.at(-1).RequestItems.T[0].PutRequest.Item;
    keys.push(`${it.pk}|${it.sk}`);
    assert.equal(it.source, 'backfill');
  }
  assert.equal(keys[0], keys[1]);
});

test('replay: real dead end has 0 legal moves; fresh board has some', () => {
  const g = '2,6,2,1,6,2,5;1,9,1,2,3,6,4;1,9,7,1,2,9,4;1,2,9,8,1,9,1;3,6,3,7,5,4,7;1,1,8,2,3,1,2;1,9,7,1,3,6,6';
  const mv = '0-2:1|0-8:1|0-15:1|12-13:1|6-27:1|14-18:1|2-23:1|4-25:1|9-24:1|3-38:1|35-37:1|2-44:1|35-43:1|28-45:1|1-39:1|21-26:1|35-47:1';
  const r = replay(g, mv);
  assert.equal(r.valid, true);
  assert.equal(r.legalMovesLeft, 0);
  assert.ok(replay(g, '').legalMovesLeft > 0);
});

test('replay: Extreme-sized board (15x10) is fast', () => {
  const g = Array.from({ length: 15 }, () => Array.from({ length: 10 }, (_, i) => (i % 9) + 1).join(',')).join(';');
  const t = performance.now();
  for (let i = 0; i < 50; i++) replay(g, '');
  assert.ok((performance.now() - t) / 50 < 20);
});

test('every write carries expiresAt = receivedAt(seconds) + 731 days, incl. backfill', async () => {
  await handler({ routeKey: 'POST /logGameEvent', body: JSON.stringify(good) });
  const live = sent.at(-1).Item;
  assert.equal(live.expiresAt, Math.floor(live.receivedAt / 1000) + 731 * 86400);
  assert.ok(live.expiresAt < 1e11); // seconds, not ms
  await handler({ routeKey: 'POST /backfill', body: JSON.stringify({ version: 2, playerId: null, events: [{ event: 'clear', gameCode: '1,9', timestamp: 1700000000001, isTutorial: false }] }) });
  const bf = sent.at(-1).RequestItems.T[0].PutRequest.Item;
  assert.equal(bf.expiresAt, Math.floor(bf.receivedAt / 1000) + 731 * 86400); // from receipt, not play time
});
