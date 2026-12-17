# totalten-cloud

The server half of Total Ten's analytics. The shipped web + iOS clients already POST to
`https://analytics.totalten.io/logGameEvent` (src/GameStats.js), but that host has never existed —
this is it.

**Stack:** API Gateway HTTP API → one Lambda (Node 22, arm64, 128 MB) → DynamoDB on-demand.
No servers, nothing idle. Expected cost at a few thousand events/day: **~$0/month** (free tier);
roughly **$1–3 per million events** after that.

## Endpoints

| Route | Auth | Notes |
|---|---|---|
| `POST /logGameEvent` | none (shipped client sends none) | Validates the exact v1 payload, returns 204. CORS preflight handled by API Gateway. |
| `GET /events?date=YYYY-MM-DD[&event=clear][&includeTutorial=true][&limit=1000][&cursor=…]` | `x-api-key` header | For you / an agent. Tutorial events excluded by default. |

Stored per event: `event, gameCode, clientTs, isTutorial, playerId, receivedAt` (server time).

## Cost guards
- API-wide throttle (default 20 req/s, burst 50) → excess gets 429 instead of a bill.
- Strict validation + 1 KB body cap; junk never reaches DynamoDB.
- 7-day Lambda log retention.
- Optional `TtlDays` auto-delete and `BudgetEmail` spend alert.

## Deploy
```bash
brew install aws-sam-cli
sam build
sam deploy --guided   # stack name e.g. totalten-analytics; set ReadApiKey=$(openssl rand -hex 24)
```

## Point analytics.totalten.io at it (Cloudflare DNS)
1. ACM (same region) → request cert for `analytics.totalten.io`, add the CNAME validation record in Cloudflare.
2. API Gateway → Custom domain names → create `analytics.totalten.io` with that cert, API mapping → this API, stage `$default`.
3. Cloudflare → CNAME `analytics` → the custom domain's "API Gateway domain name", **DNS only (grey cloud)**.

## Read it back
```bash
curl -H "x-api-key: $KEY" "https://analytics.totalten.io/events?date=2026-12-17&event=clear"
```

## Test
```bash
npm install && npm test
```
