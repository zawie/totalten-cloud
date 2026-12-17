// Total Ten analytics: one Lambda for both routes.
//   POST /logGameEvent  — open ingest from the web + iOS clients (no auth, by design of the shipped client)
//   GET  /events        — owner/agent read-back, requires x-api-key == READ_API_KEY
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const TABLE = process.env.TABLE_NAME;
const READ_API_KEY = process.env.READ_API_KEY || '';
const TTL_DAYS = Number(process.env.TTL_DAYS || 0);

const EVENTS = new Set(['attempt', 'complete', 'clear']);
const GAME_CODE_RE = /^\d(,\d)*(;\d(,\d)*)*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 1024;
const MAX_GAME_CODE = 400; // 10x15 Extreme is ~299 chars

let ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
export const _setClient = (c) => { ddb = c; }; // for tests

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export function validate(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_BODY) return { error: 'body too large or missing' };
  let b;
  try { b = JSON.parse(raw); } catch { return { error: 'invalid json' }; }
  if (!b || typeof b !== 'object') return { error: 'invalid body' };
  if (b.version !== 1) return { error: 'unsupported version' };
  if (!EVENTS.has(b.event)) return { error: 'invalid event' };
  if (typeof b.gameCode !== 'string' || b.gameCode.length > MAX_GAME_CODE || !GAME_CODE_RE.test(b.gameCode))
    return { error: 'invalid gameCode' };
  if (!Number.isFinite(b.timestamp)) return { error: 'invalid timestamp' };
  if (typeof b.isTutorial !== 'boolean') return { error: 'invalid isTutorial' };
  if (b.playerId !== null && b.playerId !== undefined && !(typeof b.playerId === 'string' && UUID_RE.test(b.playerId)))
    return { error: 'invalid playerId' };
  return {
    value: {
      event: b.event,
      gameCode: b.gameCode,
      clientTs: Math.trunc(b.timestamp),
      isTutorial: b.isTutorial,
      playerId: b.playerId ?? null,
    },
  };
}

async function ingest(event) {
  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body;
  const { value, error } = validate(raw);
  if (error) return json(400, { error });

  const now = Date.now();
  const iso = new Date(now).toISOString();
  const item = {
    pk: iso.slice(0, 10),                 // UTC day partition: "2026-12-17"
    sk: `${iso}#${randomUUID()}`,         // server time, unique
    receivedAt: now,
    ...value,
  };
  if (TTL_DAYS > 0) item.expiresAt = Math.floor(now / 1000) + TTL_DAYS * 86400;
  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
  return { statusCode: 204, body: '' };
}

function authorized(event) {
  const got = Buffer.from(event.headers?.['x-api-key'] || '');
  const want = Buffer.from(READ_API_KEY);
  return want.length >= 16 && got.length === want.length && timingSafeEqual(got, want);
}

async function read(event) {
  if (!authorized(event)) return json(401, { error: 'unauthorized' });
  const q = event.queryStringParameters || {};
  const date = q.date || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(400, { error: 'date must be YYYY-MM-DD' });
  const limit = Math.min(Math.max(Number(q.limit) || 1000, 1), 1000);

  const params = {
    TableName: TABLE,
    KeyConditionExpression: 'pk = :d',
    ExpressionAttributeValues: { ':d': date },
    Limit: limit,
  };
  if (q.cursor) {
    try { params.ExclusiveStartKey = JSON.parse(Buffer.from(q.cursor, 'base64url').toString()); }
    catch { return json(400, { error: 'bad cursor' }); }
  }
  const filters = [];
  if (q.event) { filters.push('#e = :e'); params.ExpressionAttributeValues[':e'] = q.event; params.ExpressionAttributeNames = { '#e': 'event' }; }
  if (q.includeTutorial !== 'true') { filters.push('isTutorial = :f'); params.ExpressionAttributeValues[':f'] = false; }
  if (filters.length) params.FilterExpression = filters.join(' AND ');

  const res = await ddb.send(new QueryCommand(params));
  const items = (res.Items || []).map(({ pk, sk, expiresAt, ...rest }) => rest);
  const cursor = res.LastEvaluatedKey ? Buffer.from(JSON.stringify(res.LastEvaluatedKey)).toString('base64url') : null;
  return json(200, { date, count: items.length, items, cursor });
}

export async function handler(event) {
  const route = event.routeKey || '';
  try {
    if (route === 'POST /logGameEvent') return await ingest(event);
    if (route === 'GET /events') return await read(event);
    return json(404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    return json(500, { error: 'internal' });
  }
}
