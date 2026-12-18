# totalten-cloud

The server half of Total Ten's analytics. The shipped web + iOS clients already POST to
`https://analytics.totalten.io/logGameEvent` (src/GameStats.js), but that host has never existed —
this is it.

**Stack:** API Gateway HTTP API → one Lambda (Node 22, arm64, 128 MB) → DynamoDB on-demand.
No servers, nothing idle. Expected cost at a few thousand events/day: **~$0/month** (free tier);
roughly **$1–3 per million events** after that.

## Endpoints

All POST bodies are parsed as JSON whatever the Content-Type (`sendBeacon` sends `text/plain`).
CORS (`*`, including `Origin: null` from the iOS WKWebView) is answered by the Lambda.

| Route | Auth | Notes |
|---|---|---|
| `POST /logGameEvent` | none | One event: v1 (frozen shipped clients, unchanged forever) or a v2 envelope. 204. |
| `POST /events/batch` | none | `{version:2, events:[1..100]}` → `200 {accepted, rejected:[{index,error}]}`. Drop rejected, retry on 5xx/429. |
| `POST /backfill` | none | `{version:2, playerId, platform, appVersion, build, events:[1..500 {event,gameCode,timestamp,isTutorial}]}`. Idempotent: key = hash(gameCode\|event\|timestamp), **not** playerId (iCloud shares history across devices). Filed under the day played. |
| `GET /events?date=YYYY-MM-DD[&event=][&source=prod\|local\|backfill][&playerId=][&includeTutorial=true][&limit=1000][&cursor=]` | `x-api-key` | Date is UTC (defaults to today UTC). Tutorial events hidden by default. |

### v2 envelope
`version:2, event, timestamp (epoch ms), platform: web|ios, build: prod|dev, appVersion, playerId (uuid|null), sessionId (uuid|null), props {flat, ≤30 keys}`.
`source` is stored as `prod`, `local` (build=dev, or v1 from a non-prod origin) or `backfill`.

Gameplay events (`attempt, complete, clear, abandon, game_start`) also take `gameCode, isTutorial, difficulty (Easy=Mini, Medium=Classic, Hard=Huge, Extreme), durationMs, moveCount, undoCount, lastActionAt, moves` — top-level or inside `props`.

**Move log:** `"<topLeft>-<bottomRight>:<msSincePrev>|u:<ms>|…"`, row-major indices into the *starting* board (cells zero in place, nothing shifts; boards aren't always square — Extreme is 15×10). The server replays it and stores
`replay = {valid, error, moves, undos, cellsRemaining, sumRemaining, cleared, legalMovesLeft, activeMs, maxGapMs, rows, cols}`.
`legalMovesLeft = 0` on an uncleared board is a true dead end; `> 0` means the player stopped with a move available. Invalid logs are stored with `valid:false`, not rejected.

**Event whitelist:** gameplay above · `app_open, app_background, app_foreground, session_end, screen_view` · `tutorial_start, tutorial_step, tutorial_complete, tutorial_abandoned` · `house_ad_shown, house_ad_dismissed, house_ad_cta` · `ad_opportunity` (+ `ad_request, ad_loaded, ad_shown, ad_failed, ad_clicked, ad_closed` reserved for native) · `iap_view, iap_purchase_{start,success,cancelled,failed}, iap_restore_{start,success,failed}` · `client_error`.

**Privacy:** props keys that look like ad IDs, email, phone, names, location, tokens, receipts or transaction ids are rejected. The random `playerId` is the only identifier.

**Reading caveats:** `session_end` travels only by beacon and undercounts — derive session length from `app_open`/`app_background`. Abandon durations run to the last action, not to when the player left.

## Cost & DDoS guards (layered, ~free)
1. **Cloudflare proxy (free):** absorbs floods, plus one free rate-limiting rule per IP.
2. **Origin lock:** Cloudflare adds a secret `x-origin-secret` header; the Lambda returns 403 to anything without it,
   before parsing or touching DynamoDB. With `DomainName` set, the default `execute-api` URL is disabled.
3. **API Gateway throttle:** 5 req/s, burst 20 (real traffic is ~0.05 req/s). Hard ceiling ≈ $20–25/month even under sustained attack.
4. **Validation:** strict v1 schema, 1 KB body cap. Logs kept 7 days.
5. **Budget alert:** set `BudgetEmail` to get emailed if forecast spend passes `MonthlyBudgetUsd` ($5).

AWS WAF is deliberately not used: ~$5+/month baseline and it can't attach to HTTP APIs.

## Deploy
```bash
brew install aws-sam-cli
openssl rand -hex 24   # ReadApiKey
openssl rand -hex 32   # OriginSecret
```
1. **ACM** (same region as the stack): request a cert for `analytics.totalten.io`; add its CNAME validation record in Cloudflare (DNS only); wait for "Issued".
2. Deploy:
   ```bash
   sam build && sam deploy --guided
   ```
   Set `DomainName=analytics.totalten.io`, `CertificateArn=<arn>`, `ReadApiKey`, `OriginSecret`, `BudgetEmail`.
3. **Cloudflare → DNS:** CNAME `analytics` → the `CloudflareCnameTarget` output, **Proxied (orange cloud)**.
4. **Cloudflare → SSL/TLS:** mode **Full (strict)**.
5. **Cloudflare → Rules → Transform Rules → Modify Request Header:** when hostname equals `analytics.totalten.io`,
   set static header `x-origin-secret` = your OriginSecret.
6. **Cloudflare → Security → WAF → Rate limiting rules** (free tier allows one): path equals `/logGameEvent`,
   30 requests / 10 s per IP → Block.

Smoke test: `curl -i -X POST https://analytics.totalten.io/logGameEvent -H 'content-type: application/json' -d '{"version":1,"event":"attempt","gameCode":"4,6;3,7","timestamp":0,"isTutorial":true,"playerId":null}'` → 204.
Hitting the `CloudflareCnameTarget` hostname directly should fail or 403.

## Read it back
```bash
curl -H "x-api-key: $KEY" "https://analytics.totalten.io/events?date=2026-12-17&event=clear"
```

## Test
```bash
npm install && npm test
```
