// Total Ten analytics.
//   POST /logGameEvent  — one event, v1 (frozen shipped clients) or v2 envelope. Open by design.
//   POST /events/batch  — up to 100 v2 events. Open by design.
//   POST /backfill      — up to 500 historical events from localStorage gameHistory; idempotent.
//   GET  /events        — owner/agent read-back, requires x-api-key.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { replay } from './replay.mjs';

const TABLE = process.env.TABLE_NAME;
const READ_API_KEY = process.env.READ_API_KEY || '';
// Privacy policy: "Gameplay records are deleted ... 24 months after we receive them."
// DynamoDB TTL on expiresAt (epoch SECONDS), counted from receivedAt — never clientTs, so backfills aren't pre-expired.
const TTL_DAYS = Number(process.env.TTL_DAYS || 0);
export const expiresAtFor = (receivedAtMs) => (TTL_DAYS > 0 ? Math.floor(receivedAtMs / 1000) + TTL_DAYS * 86400 : undefined);
const ORIGIN_SECRET = process.env.ORIGIN_SECRET || '';

const GAMEPLAY = new Set(['attempt', 'complete', 'clear', 'abandon', 'game_start']);
const EVENTS = new Set([
  ...GAMEPLAY,
  // lifecycle + navigation (screens: play, history, stats, about, privacy)
  'app_open', 'app_background', 'app_foreground', 'session_end', 'screen_view',
  'tutorial_start', 'tutorial_step', 'tutorial_complete', 'tutorial_abandoned',
  // house ad (web-side, our own inventory — kept apart from AdMob)
  'house_ad_shown', 'house_ad_dismissed', 'house_ad_cta',
  // AdMob interstitial — reserved for a future native (Swift) emitter
  'ad_opportunity', 'ad_request', 'ad_loaded', 'ad_shown', 'ad_failed', 'ad_clicked', 'ad_closed',
  // IAP funnel (io.totalten.unlimited, one-time)
  'iap_view', 'iap_purchase_start', 'iap_purchase_success', 'iap_purchase_cancelled', 'iap_purchase_failed',
  'iap_restore_start', 'iap_restore_success', 'iap_restore_failed',
  'client_error',
]);
const GAMEPLAY_FIELDS = ['gameCode', 'isTutorial', 'difficulty', 'durationMs', 'moveCount', 'undoCount', 'cellsRemaining', 'sumRemaining', 'lastActionAt', 'moves'];
const V1_EVENTS = new Set(['attempt', 'complete', 'clear']);
const BACKFILL_EVENTS = new Set(['attempt', 'complete', 'clear']);
const DIFFICULTIES = new Set(['Easy', 'Medium', 'Hard', 'Extreme']); // internal names: Easy=Mini, Medium=Classic, Hard=Huge
const GAME_CODE_RE = /^[0-9](,[0-9])*(;[0-9](,[0-9])*)*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_RE = /^[A-Za-z0-9._:\/ -]{1,64}$/;
const MOVES_RE = /^((\d{1,3}-\d{1,3}|u):\d{1,7})(\|(\d{1,3}-\d{1,3}|u):\d{1,7})*$/;
const TS_FLOOR = 1_700_000_000_000;
// Never store anything that could identify a person beyond the random playerId.
const BANNED_PROP = /idfa|idfv|gaid|advertis|email|phone|password|token|receipt|transaction|address|^(adid|ip|ipaddr|lat|lon|lng|latitude|longitude|location|name|firstname|lastname|fullname|username)$/i;

const LIMITS = { single: 8 * 1024, batch: 256 * 1024, backfill: 256 * 1024 };
const MAX_GAME_CODE = 400;
const MAX_MOVES = 4000;

let ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
export const _setClient = (c) => { ddb = c; };

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,x-api-key',
  'access-control-max-age': '86400',
};
// Bodies are parsed as JSON whatever the Content-Type: sendBeacon must use text/plain to avoid a preflight.
const json = (statusCode, body) => ({ statusCode, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const noContent = () => ({ statusCode: 204, headers: CORS, body: '' });

const PROD_ORIGINS = new Set(['https://totalten.io', 'https://www.totalten.io', 'null']);
export const classifyOrigin = (origin) => (PROD_ORIGINS.has(origin) ? 'prod' : 'local');

function parseBody(event, max) {
  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body;
  if (typeof raw !== 'string' || raw.length > max) return { error: 'body too large or missing' };
  try { const b = JSON.parse(raw); return b && typeof b === 'object' ? { body: b } : { error: 'invalid body' }; }
  catch { return { error: 'invalid json' }; }
}

const isInt = (v, min = 0, max = 1e10) => Number.isInteger(v) && v >= min && v <= max;
const validGameCode = (g) => typeof g === 'string' && g.length <= MAX_GAME_CODE && GAME_CODE_RE.test(g);

// ---- v1: exactly what shipped clients send ----
export function validateV1(b) {
  if (!V1_EVENTS.has(b.event)) return { error: 'invalid event' };
  if (!validGameCode(b.gameCode)) return { error: 'invalid gameCode' };
  if (!Number.isFinite(b.timestamp)) return { error: 'invalid timestamp' };
  if (typeof b.isTutorial !== 'boolean') return { error: 'invalid isTutorial' };
  if (b.playerId != null && !(typeof b.playerId === 'string' && UUID_RE.test(b.playerId))) return { error: 'invalid playerId' };
  return { value: { schema: 1, event: b.event, gameCode: b.gameCode, clientTs: Math.trunc(b.timestamp), isTutorial: b.isTutorial, playerId: b.playerId ?? null } };
}

// ---- v2: generic envelope ----
function validateProps(p) {
  if (p == null) return { value: undefined };
  if (typeof p !== 'object' || Array.isArray(p)) return { error: 'props must be an object' };
  const keys = Object.keys(p);
  if (keys.length > 30) return { error: 'too many props' };
  for (const k of keys) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(k)) return { error: `bad prop key ${k}` };
    if (BANNED_PROP.test(k)) return { error: `prop not allowed: ${k}` };
    const v = p[k];
    if (!(v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 200)))
      return { error: `bad prop value for ${k}` };
  }
  return { value: p };
}

export function validateV2(input) {
  // Accept gameplay fields either top-level or inside props; hoist them so storage is uniform.
  const b = { ...input };
  if (b.props && typeof b.props === 'object' && !Array.isArray(b.props)) {
    const props = { ...b.props };
    for (const k of GAMEPLAY_FIELDS) if (k in props) { if (b[k] == null) b[k] = props[k]; delete props[k]; }
    b.props = Object.keys(props).length ? props : undefined;
  }
  if (!EVENTS.has(b.event)) return { error: 'invalid event' };
  if (!isInt(b.timestamp, TS_FLOOR, 4_102_444_800_000)) return { error: 'invalid timestamp' };
  if (b.playerId != null && !(typeof b.playerId === 'string' && UUID_RE.test(b.playerId))) return { error: 'invalid playerId' };
  if (b.sessionId != null && !(typeof b.sessionId === 'string' && UUID_RE.test(b.sessionId))) return { error: 'invalid sessionId' };
  if (!['web', 'ios'].includes(b.platform)) return { error: 'invalid platform' };
  if (!['prod', 'dev'].includes(b.build)) return { error: 'invalid build' };
  if (typeof b.appVersion !== 'string' || !SHORT_RE.test(b.appVersion)) return { error: 'invalid appVersion' };
  const props = validateProps(b.props);
  if (props.error) return props;

  const v = {
    schema: 2, event: b.event, clientTs: b.timestamp, playerId: b.playerId ?? null, sessionId: b.sessionId ?? null,
    platform: b.platform, build: b.build, appVersion: b.appVersion,
  };
  if (props.value) v.props = props.value;

  if (GAMEPLAY.has(b.event)) {
    if (!validGameCode(b.gameCode)) return { error: 'invalid gameCode' };
    if (typeof b.isTutorial !== 'boolean') return { error: 'invalid isTutorial' };
    if (b.difficulty != null && !DIFFICULTIES.has(b.difficulty)) return { error: 'invalid difficulty' };
    v.gameCode = b.gameCode;
    v.isTutorial = b.isTutorial;
    if (b.difficulty) v.difficulty = b.difficulty;
    for (const k of ['durationMs', 'moveCount', 'undoCount', 'cellsRemaining', 'sumRemaining', 'lastActionAt']) {
      if (b[k] == null) continue;
      if (!isInt(b[k], 0, k === 'lastActionAt' ? 4_102_444_800_000 : 1e9)) return { error: `invalid ${k}` };
      v[k] = b[k];
    }
    if (b.moves != null) {
      if (typeof b.moves !== 'string' || b.moves.length > MAX_MOVES || !MOVES_RE.test(b.moves)) return { error: 'invalid moves' };
      v.moves = b.moves;
      v.replay = replay(b.gameCode, b.moves); // validity + derived quality signals, computed server-side
    }
  }
  return { value: v };
}

function liveItem(value, source, now) {
  const iso = new Date(now).toISOString();
  const item = { pk: iso.slice(0, 10), sk: `${iso}#${randomUUID()}`, receivedAt: now, source, ...value };
  const exp = expiresAtFor(now);
  if (exp) item.expiresAt = exp;
  return item;
}

async function writeAll(items) {
  for (let i = 0; i < items.length; i += 25) {
    let req = { [TABLE]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })) };
    for (let attempt = 0; attempt < 4 && req && Object.keys(req).length; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      const res = await ddb.send(new BatchWriteCommand({ RequestItems: req }));
      req = res.UnprocessedItems && Object.keys(res.UnprocessedItems).length ? res.UnprocessedItems : null;
    }
    if (req) throw new Error('unprocessed items after retries');
  }
}

async function ingestOne(event) {
  const { body, error } = parseBody(event, LIMITS.single);
  if (error) return json(400, { error });
  const now = Date.now();
  if (body.version === 1) {
    const r = validateV1(body);
    if (r.error) return json(400, { error: r.error });
    const item = liveItem(r.value, classifyOrigin(event.headers?.origin), now);
    item.origin = (event.headers?.origin || 'none').slice(0, 100);
    await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
    return noContent();
  }
  if (body.version === 2) {
    const r = validateV2(body);
    if (r.error) return json(400, { error: r.error });
    await ddb.send(new PutCommand({ TableName: TABLE, Item: liveItem(r.value, r.value.build === 'dev' ? 'local' : 'prod', now) }));
    return noContent();
  }
  return json(400, { error: 'unsupported version' });
}

async function ingestBatch(event) {
  const { body, error } = parseBody(event, LIMITS.batch);
  if (error) return json(400, { error });
  if (body.version !== 2 || !Array.isArray(body.events) || body.events.length < 1 || body.events.length > 100)
    return json(400, { error: 'expected {version:2, events:[1..100]}' });
  const now = Date.now();
  const items = [];
  const rejected = [];
  body.events.forEach((e, i) => {
    const r = e && typeof e === 'object' ? validateV2(e) : { error: 'not an object' };
    if (r.error) rejected.push({ index: i, error: r.error });
    else items.push(liveItem(r.value, r.value.build === 'dev' ? 'local' : 'prod', now));
  });
  if (items.length) await writeAll(items);
  // 200 with per-event rejections: a client should drop rejected events, not retry them forever.
  return json(200, { accepted: items.length, rejected });
}

// Dedupe key deliberately excludes playerId: iCloud syncs one history across a player's devices,
// each with its own playerId, so the same game arrives from several ids.
const backfillKey = (e) => createHash('sha256').update(`${e.gameCode}|${e.event}|${e.timestamp}`).digest('base64url').slice(0, 22);

async function backfill(event) {
  const { body, error } = parseBody(event, LIMITS.backfill);
  if (error) return json(400, { error });
  if (body.version !== 2 || !Array.isArray(body.events) || body.events.length < 1 || body.events.length > 500)
    return json(400, { error: 'expected {version:2, events:[1..500]}' });
  if (body.playerId != null && !(typeof body.playerId === 'string' && UUID_RE.test(body.playerId))) return json(400, { error: 'invalid playerId' });
  const platform = ['web', 'ios'].includes(body.platform) ? body.platform : null;
  const appVersion = typeof body.appVersion === 'string' && SHORT_RE.test(body.appVersion) ? body.appVersion : null;
  const build = body.build === 'dev' ? 'dev' : 'prod';
  const now = Date.now();
  const seen = new Set();
  const items = [];
  let skipped = 0;
  for (const e of body.events) {
    const ok = e && BACKFILL_EVENTS.has(e.event) && validGameCode(e.gameCode) && isInt(e.timestamp, TS_FLOOR, now + 86_400_000);
    if (!ok) { skipped++; continue; }
    const key = backfillKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      pk: new Date(e.timestamp).toISOString().slice(0, 10), // filed under the day it was PLAYED
      sk: `bf#${key}`,                                       // same game from any device => same item
      receivedAt: now, source: build === 'dev' ? 'local' : 'backfill', schema: 2,
      event: e.event, gameCode: e.gameCode, clientTs: e.timestamp, isTutorial: e.isTutorial === true,
      playerId: body.playerId ?? null, platform, appVersion, build,
      ...(expiresAtFor(now) ? { expiresAt: expiresAtFor(now) } : {}),
    });
  }
  if (items.length) await writeAll(items);
  return json(200, { accepted: items.length, skipped });
}

function safeEq(a, b) {
  const got = Buffer.from(a || '');
  const want = Buffer.from(b);
  return got.length === want.length && timingSafeEqual(got, want);
}
const authorized = (event) => READ_API_KEY.length >= 16 && safeEq(event.headers?.['x-api-key'], READ_API_KEY);

async function read(event) {
  if (!authorized(event)) return json(401, { error: 'unauthorized' });
  const q = event.queryStringParameters || {};
  const date = q.date || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(400, { error: 'date must be YYYY-MM-DD' });
  const limit = Math.min(Math.max(Number(q.limit) || 1000, 1), 1000);
  const params = { TableName: TABLE, KeyConditionExpression: 'pk = :d', ExpressionAttributeValues: { ':d': date }, Limit: limit };
  const names = {};
  if (q.cursor) {
    try { params.ExclusiveStartKey = JSON.parse(Buffer.from(q.cursor, 'base64url').toString()); }
    catch { return json(400, { error: 'bad cursor' }); }
  }
  const filters = [];
  if (q.event) { filters.push('#e = :e'); params.ExpressionAttributeValues[':e'] = q.event; names['#e'] = 'event'; }
  if (q.source) {
    if (!['prod', 'local', 'backfill'].includes(q.source)) return json(400, { error: 'source must be prod, local or backfill' });
    filters.push('#s = :s'); params.ExpressionAttributeValues[':s'] = q.source; names['#s'] = 'source';
  }
  if (q.playerId) { filters.push('playerId = :p'); params.ExpressionAttributeValues[':p'] = q.playerId; }
  if (q.includeTutorial !== 'true') { filters.push('(attribute_not_exists(isTutorial) OR isTutorial = :f)'); params.ExpressionAttributeValues[':f'] = false; }
  if (filters.length) params.FilterExpression = filters.join(' AND ');
  if (Object.keys(names).length) params.ExpressionAttributeNames = names;

  const res = await ddb.send(new QueryCommand(params));
  const items = (res.Items || []).map(({ pk, sk, expiresAt, ...rest }) => rest);
  const cursor = res.LastEvaluatedKey ? Buffer.from(JSON.stringify(res.LastEvaluatedKey)).toString('base64url') : null;
  return json(200, { date, count: items.length, items, cursor });
}

const ROUTES = {
  'POST /logGameEvent': ingestOne,
  'POST /events/batch': ingestBatch,
  'POST /backfill': backfill,
  'GET /events': read,
};

export async function handler(event) {
  if (event.requestContext?.http?.method === 'OPTIONS') return noContent();
  if (ORIGIN_SECRET && !safeEq(event.headers?.['x-origin-secret'], ORIGIN_SECRET)) return json(403, { error: 'forbidden' });
  const fn = ROUTES[event.routeKey || ''];
  if (!fn) return json(404, { error: 'not found' });
  try { return await fn(event); }
  catch (err) { console.error(err); return json(500, { error: 'internal' }); }
}
