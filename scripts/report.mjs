#!/usr/bin/env node
// Pulls every event through the read API and writes reports/dashboard.html (aggregates only — no ids).
// Usage: source deploy/.secrets.env && node scripts/report.mjs [--from 2026-08-01] [--include-local]
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const API = process.env.ANALYTICS_URL || 'https://analytics.totalten.io';
const KEY = process.env.READ_API_KEY;
if (!KEY) { console.error('READ_API_KEY not set — run: source deploy/.secrets.env'); process.exit(1); }
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : d; };
const FROM = arg('--from', '2026-08-01');
const INCLUDE_LOCAL = process.argv.includes('--include-local');

const days = [];
for (let d = new Date(FROM + 'T00:00:00Z'); d <= new Date(); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));

async function fetchDay(date) {
  const out = [];
  let cursor = null;
  do {
    const u = new URL('/events', API);
    u.searchParams.set('date', date);
    u.searchParams.set('includeTutorial', 'true');
    if (cursor) u.searchParams.set('cursor', cursor);
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(u, { headers: { 'x-api-key': KEY } });
      if (res.status !== 429 || attempt === 6) break; // API is throttled at 5 req/s — back off and retry
      await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
    }
    if (!res.ok) throw new Error(`${date}: HTTP ${res.status}`);
    const j = await res.json();
    out.push(...j.items.map((i) => ({ ...i, day: date })));
    cursor = j.cursor;
  } while (cursor);
  return out;
}

const all = [];
for (let i = 0; i < days.length; i += 3) {
  (await Promise.all(days.slice(i, i + 3).map(fetchDay))).forEach((x) => all.push(...x));
  process.stderr.write(`\rfetched ${Math.min(i + 3, days.length)}/${days.length} days`);
}
process.stderr.write('\n');

// ---------------- metrics ----------------
const events = all.filter((e) => INCLUDE_LOCAL || e.source !== 'local');
const MODE = (gc) => {
  const rows = gc.split(';').length, cols = gc.split(';')[0].split(',').length;
  return rows === 5 && cols === 5 ? 'Mini' : rows === 7 && cols === 7 ? 'Classic' : rows === 10 && cols === 10 ? 'Huge'
    : rows === 15 && cols === 10 ? 'Extreme' : rows * cols <= 16 ? 'Tutorial' : `${rows}×${cols}`;
};
const MODES = ['Mini', 'Classic', 'Huge', 'Extreme'];
const playDay = (e) => new Date(e.clientTs && e.clientTs > 1.7e12 ? e.clientTs : e.receivedAt).toISOString().slice(0, 10);
const gameplay = events.filter((e) => e.gameCode && !e.isTutorial && ['attempt', 'complete', 'clear', 'abandon'].includes(e.event));

// Daily active players + games, by play day
const daily = new Map(days.map((d) => [d, { players: new Set(), attempt: 0, clear: 0, complete: 0, abandon: 0 }]));
for (const e of events) {
  const d = daily.get(playDay(e));
  if (!d) continue;
  if (e.playerId) d.players.add(e.playerId);
  if (gameplay.includes(e)) d[e.event]++;
}
const dailyRows = [...daily].map(([day, v]) => ({ day, players: v.players.size, attempt: v.attempt, clear: v.clear, complete: v.complete, abandon: v.abandon }));

// Games: one per (player, gameCode, attempt) — pair each attempt with the next terminal event for that board.
const byBoard = new Map();
for (const e of gameplay) {
  const k = `${e.playerId}|${e.gameCode}`;
  if (!byBoard.has(k)) byBoard.set(k, []);
  byBoard.get(k).push(e);
}
const games = [];
for (const list of byBoard.values()) {
  list.sort((a, b) => (a.clientTs || 0) - (b.clientTs || 0));
  let open = null;
  for (const e of list) {
    if (e.event === 'attempt') { if (open) games.push({ ...open, outcome: 'unfinished' }); open = { mode: MODE(e.gameCode), start: e.clientTs, gameCode: e.gameCode }; continue; }
    const g = open || { mode: MODE(e.gameCode), start: null, gameCode: e.gameCode };
    const dur = e.durationMs ?? (g.start && e.clientTs > g.start ? e.clientTs - g.start : null);
    games.push({ ...g, outcome: e.event, durationMs: dur && dur < 3 * 3600e3 ? dur : null, legalMovesLeft: e.replay?.legalMovesLeft, undos: e.replay?.undos });
    open = null;
  }
  if (open) games.push({ ...open, outcome: 'unfinished' });
}
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const modeRows = MODES.map((mode) => {
  const g = games.filter((x) => x.mode === mode);
  const finished = g.filter((x) => x.outcome === 'clear' || x.outcome === 'complete');
  const dur = (o) => g.filter((x) => x.outcome === o && x.durationMs).map((x) => x.durationMs);
  return {
    mode, games: g.length,
    clear: g.filter((x) => x.outcome === 'clear').length,
    complete: g.filter((x) => x.outcome === 'complete').length,
    abandon: g.filter((x) => x.outcome === 'abandon' || x.outcome === 'unfinished').length,
    clearRate: finished.length ? g.filter((x) => x.outcome === 'clear').length / finished.length : null,
    medianClearMs: median(dur('clear')), medianDeadEndMs: median(dur('complete')),
    nDur: dur('clear').length + dur('complete').length,
  };
});

// Hardest boards: boards finished by >= 2 games, lowest clear rate
const boardStats = new Map();
for (const g of games) {
  if (g.outcome !== 'clear' && g.outcome !== 'complete') continue;
  const b = boardStats.get(g.gameCode) || { mode: g.mode, clear: 0, finished: 0 };
  b.finished++; if (g.outcome === 'clear') b.clear++;
  boardStats.set(g.gameCode, b);
}
const boards = [...boardStats.values()].filter((b) => b.finished >= 2);

// Dead ends with replay: true dead end vs stopped with a move left
const deadEnds = games.filter((g) => g.outcome === 'complete' && g.legalMovesLeft != null);
const v2 = events.filter((e) => e.schema === 2 && e.source === 'prod');
const funnel = ['app_open', 'game_start', 'attempt', 'clear'].map((ev) => ({ step: ev, n: v2.filter((e) => e.event === ev).length }));
const sessions = new Set(v2.map((e) => e.sessionId).filter(Boolean)).size;
const nullPid = v2.filter((e) => !e.playerId).length;

const players = new Set(events.map((e) => e.playerId).filter(Boolean));
const finished = games.filter((g) => g.outcome === 'clear' || g.outcome === 'complete');
const allDur = finished.map((g) => g.durationMs).filter(Boolean);
const data = {
  generatedAt: new Date().toISOString(), from: FROM, includeLocal: INCLUDE_LOCAL,
  totals: {
    events: events.length, players: players.size, games: games.length, finished: finished.length,
    clearRate: finished.length ? finished.filter((g) => g.outcome === 'clear').length / finished.length : null,
    medianMs: median(allDur), nDur: allDur.length,
  },
  daily: dailyRows, modes: modeRows,
  boardsHistogram: [0, 0.25, 0.5, 0.75].map((lo, i) => ({ bucket: `${lo * 100}–${lo * 100 + 25}%`, n: boards.filter((b) => { const r = b.clear / b.finished; return i === 3 ? r >= lo : r >= lo && r < lo + 0.25; }).length })),
  boardsTracked: boards.length,
  deadEnds: { trueDeadEnd: deadEnds.filter((g) => g.legalMovesLeft === 0).length, moveLeft: deadEnds.filter((g) => g.legalMovesLeft > 0).length },
  funnel, sessions, nullPid,
  sources: Object.entries(events.reduce((m, e) => ((m[e.source || 'v1'] = (m[e.source || 'v1'] || 0) + 1), m), {})),
};

const html = readFileSync(join(ROOT, 'scripts', 'dashboard.template.html'), 'utf8').replace('/*__DATA__*/null', JSON.stringify(data));
mkdirSync(join(ROOT, 'reports'), { recursive: true });
writeFileSync(join(ROOT, 'reports', 'dashboard.html'), html);
console.log(`wrote reports/dashboard.html — ${events.length} events, ${players.size} players, ${games.length} games`);
