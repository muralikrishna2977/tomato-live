# Tomato Live

Order dispatch and live tracking backend. When food is ready, the nearest free rider is offered the order within seconds. No order goes to two riders, no rider exceeds their capacity, and customers watch the rider move with a live ETA.

TypeScript, Fastify, Postgres, Redis, BullMQ. API docs are served at `/docs`.

**Live:** https://tomato-live-production-e5577efa.up.railway.app · **API docs:** https://tomato-live-production-e5577efa.up.railway.app/docs

Design, data model and trade-offs are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Test logins

The password for all three is `tomato-demo-2026`. Log in with `POST /api/auth/login`, then use the token as a Bearer token (**Authorize** in `/docs`).

| Role | Email | ID |
|---|---|---|
| Customer | `customer@demo.tomato.live` | `00000000-0000-4000-8000-000000000001` |
| Restaurant | `restaurant@demo.tomato.live` | `00000000-0000-4000-8000-000000000002` |
| Rider | `rider@demo.tomato.live` | `00000000-0000-4000-8000-000000000003` |

To follow one order through:

1. **Customer:** `POST /api/orders` with any `Idempotency-Key` header and `{"restaurant_id": "00000000-0000-4000-8000-000000000002", "items": [{"name": "Veg Biryani", "quantity": 1}]}`.
2. **Customer:** `POST /api/payments/mock/:id/pay`, which sends a real signed webhook.
3. **Rider:** `POST /api/riders/:id/location` with `{"lat": 12.2958, "lng": 76.6394}`. Riders receive offers only within 60 seconds of a ping.
4. **Restaurant:** `POST /api/orders/:id/status` with `{"status": "READY"}`.
5. **Rider:** `GET /api/riders/:id/offers`, accept the offer within 30 seconds, then post `PICKED_UP` and `DELIVERED`.

These accounts are public and are created only when `EVAL_HOOKS_ENABLED=true`. `POST /api/eval/actors` creates private ones. There is no public admin login.

## Feature status

| Feature | Status |
|---|---|
| M1 Auth, roles, one error format | Done |
| M2 Order state machine, idempotent creation | Done |
| M3 Rider locations, offline after 60 seconds | Done |
| M4 Dispatch, 30-second offers, no double assignment | Done |
| M5 Live tracking and ETA over SSE | Done |
| M6 Signed payment webhooks | Done, with a mock provider |
| M7 AI support and delay reasons | Done |
| G1 Race tests | Done, in `test/integration/races.test.ts` |
| G2 Load simulator | Done, in `scripts/simulate.ts` |
| Bonus: batching, surge, rate limiting | Done |
| Sending refunds | Not built; orders are only marked `REFUND_PENDING` |
| Replacing a rider who goes silent after accepting | Manual, by an admin |

## Architecture

```
clients ──► Fastify API ──► Postgres   source of truth: orders, offers, rider capacity
               │   ▲
  rider pings ─┤   └── SSE gateway ◄── Redis pub/sub ◄── status changes and pings
               ▼
             Redis (GEO index, last-seen times, BullMQ) ──► dispatch worker ──► Postgres
```

**Postgres decides who gets an order. Redis only suggests candidates.** Losing Redis can delay a dispatch, but cannot cause a double assignment.

It ships as one image. `ROLE=all` runs everything; `ROLE=api` and `ROLE=worker` split it.

| Module | Job |
|---|---|
| `src/modules/orders` | State machine, idempotent creation |
| `src/modules/payments` | Webhook signature check, mock provider |
| `src/modules/riders` | Location pings, nearest-rider search |
| `src/modules/dispatch` | Queue, worker, offers, batching, surge |
| `src/modules/tracking` | SSE gateway, ETA |
| `src/modules/support` | AI answers and the check that they match the data |
| `src/modules/ops` | Delay classification, stalled orders |

## Run it

You need Node 22, Postgres 14+ and Redis 6.2+.

```bash
npm ci
cp .env.example .env    # set DATABASE_URL, REDIS_URL and JWT_SECRET
npm run dev             # migrations run on start; http://localhost:3000/docs
```

```bash
npm test                # needs Postgres and Redis: TEST_DATABASE_URL, TEST_REDIS_URL
npm run simulate -- --url http://localhost:3000 --orders 200 --riders 100
```

The simulator uses only the public API. It exits with code 1 if an order is accepted by two riders, a rider exceeds capacity, or an order is not delivered. Its latency figures include up to one second of rider polling.

#### Result on the live deployment

26 December 2026: 300 orders in 40 seconds, 100 riders with capacity 2, run against Railway.

| Measure | Result |
|---|---|
| Created / assigned / delivered | 300 / 300 / 300 |
| Double assignments, riders over capacity | 0 |
| Unexpected errors | 0 |
| READY to the rider seeing the offer | p50 935 ms, p95 1,543 ms, max 2,213 ms |

### Deploy to Railway

1. Create a project with Postgres, Redis and this repository. The `Dockerfile` and `railway.json` are picked up automatically.
2. Set `DATABASE_URL` and `REDIS_URL` as references to those services.
3. Set `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `PAYMENT_WEBHOOK_SECRET` and, optionally, `OPENROUTER_API_KEY`.
4. Set `EVAL_HOOKS_ENABLED=true` only for test deployments. It hands out tokens without a login.

## How an order moves

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. Any other move returns 409 `ILLEGAL_TRANSITION`.

- **ACCEPTED** happens when payment succeeds. The restaurant then confirms once by posting `ACCEPTED`. Before payment that call returns 409 `PAYMENT_REQUIRED`.
- **READY** starts dispatch. The status stays `READY` while a rider is found; `dispatch_state` shows `SEARCHING`, `OFFERED`, `ASSIGNED` or `STALLED`.
- **Cancelling:** customers before READY, restaurants and admins before PICKED_UP. Paid orders become `REFUND_PENDING`.

`POST /api/orders` needs an `Idempotency-Key` header. A repeat with the same body returns the original order with status 200. The same key with a different body returns 409.

Every error looks like this:

```json
{ "error": { "code": "OFFER_EXPIRED", "message": "…", "details": null, "request_id": "…" } }
```

## Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream. Send the token as a Bearer header, or as `?token=` from a browser `EventSource`.

| Event | Sent when | Main fields |
|---|---|---|
| `snapshot` | On every connect | The full order and ETA |
| `status` | The order or its rider changes | `status`, `dispatch_state`, `rider_id` |
| `location` | Each rider ping | `lat`, `lng`, `eta_seconds` |
| `eta` | After either of the above | `eta_seconds`, `eta_at` |

The stream ends after `DELIVERED` or `CANCELLED`. Railway closes HTTP responses after 15 minutes; `EventSource` reconnects by itself and gets a fresh snapshot.

## Design questions

### How is double assignment prevented?

Three layers, each enough to stop it alone in the case it covers:

1. **Row lock.** Dispatch, accept, reject, expire and cancel all lock the order row first, so they run one at a time for each order.
2. **Conditional slot reservation.** An offer reserves a slot with `UPDATE riders … WHERE active_count + reserved_count < capacity`. If the rider is full, no row changes and the next rider is tried. A slot is held from the offer onwards, so an accept cannot fail for lack of capacity.
3. **Database constraints.** Unique partial indexes allow one pending and one accepted offer per order. A `CHECK` keeps `active_count + reserved_count <= capacity`. A bug in the code would cause an error, not a double assignment.

Deadlocks are avoided by taking the order lock first and holding at most one rider row per transaction.

### What happens when a rider accepts after the timeout?

They get 409 `OFFER_EXPIRED`, always. The accept compares the offer's expiry with the database clock while holding the lock, so it does not matter whether the expiry job has run. If it has not, the late accept itself expires the offer, frees the slot and sends the order to the next rider. If accept and expiry arrive together, the lock picks one winner.

Repeating a successful accept returns the same 200, so a lost response is safe to retry.

### How do location writes scale?

- A ping is one atomic Redis script: update the GEO index, the last-seen time and the latest position, then publish. It makes **no Postgres write**, and tokens are verified without a database read.
- Memory grows with the number of riders, not the number of pings, because only the latest position is kept.
- 10,000 riders pinging every 5 seconds is 2,000 scripts a second.
- Beyond one Redis node, the index can be split by city. Riders are never matched across cities.
- Riders silent for 60 seconds are filtered out when searching, so going offline takes effect at once. A cleanup job removes them from the index.

### What if the worker or Redis crashes?

A sweep every 2 seconds reads Postgres for READY orders without a live offer, and for overdue offers. A lost job therefore costs a short delay, not an order. After 15 minutes without a rider an order becomes `STALLED`, and an admin can restart the search.

## AI support

`POST /api/support/ask` with `{"question", "order_id"?}`.

The model (Claude Haiku through OpenRouter) gets three read-only tools that take no arguments. The server fixes the order and the caller, so a prompt cannot reach another customer's data. The answer is then checked against the database. If it states a different status, or a time no tool returned, a template written from the same data replaces it. The same happens if the model is slow or unavailable.

`status`, `eta_seconds` and `delay` in the response always come from the database. `source` says who wrote the sentence.

Delay reasons come from fixed rules: whichever stage overran its allowance the most. Ops can see them at `GET /api/ops/delays`.

## Bonus features

- **Batching:** a rider already collecting from the same restaurant, with a dropoff within 2 km, gets a 400 m advantage. `GET /api/riders/:id/route` returns the best stop order, and ETAs include the earlier stops.
- **Surge:** when waiting orders outnumber free slots nearby, the search radius grows from 10 to 15 km, the batching advantage rises to 1 km, and the oldest orders are served first.
- **Rate limiting:** Redis-backed, per user, or per address without a token. Login allows 20 requests a minute and support 60.

## Known limits

- ETAs use straight-line distance with a road factor and a fixed city speed, not live traffic.
- An assigned rider who goes silent before pickup is flagged, not replaced. An admin releases the order with `POST /api/ops/orders/:id/release`.
- Refunds are marked `REFUND_PENDING`; no refund is sent.

## AI usage log

This project was built with **Claude Code (Claude Opus 5.6)**. The AI wrote most of the code, tests and documentation.

| Stage | What the AI did | What I did |
|---|---|---|
| Plan | Proposed the design and listed the unclear points in the brief | Chose TypeScript with Fastify, Railway, and Claude through OpenRouter; approved the plan |
| Build | Wrote the application, migrations and simulator | Created the GitHub repository |
| Tests | Wrote and ran the unit, integration and race tests; fixed what they found | |
| Deploy | Wrote the Dockerfile, CI and deployment steps | Set up Railway, its databases and the secrets |
| Live check | Ran the contract checks and the load test against the deployment | |
| Documents | Wrote this README and ARCHITECTURE.md | |

One bug found by testing: stalled orders kept being offered to riders when an old offer expired. Dispatch now skips them, and a test covers it.

The running app also uses AI: `POST /api/support/ask` calls Claude Haiku 5.5 through OpenRouter.
