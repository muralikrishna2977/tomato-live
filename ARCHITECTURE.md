# Architecture

Tomato Live offers each ready order to the nearest free rider and streams the delivery to the customer. The hard rule is that an order never has two riders and a rider never exceeds capacity.

## System diagram

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API[Fastify API]
  R[Restaurant] -->|status| API
  D[Rider] -->|pings, accept| API
  P[Payment provider] -->|signed webhook| API
  API -->|orders, offers, capacity| PG[(Postgres)]
  API -->|location, publish| RD[(Redis)]
  API -->|dispatch jobs| Q[BullMQ in Redis]
  Q --> W[Dispatch worker]
  W -->|nearest riders| RD
  W -->|locks, offers| PG
  RD -->|pub/sub| SSE[SSE gateway in the API]
  SSE -->|status, location, ETA| C
  API -->|read-only tools| LLM[Claude via OpenRouter]
```

Postgres is the source of truth. Redis holds only what can be rebuilt: positions, last-seen times, jobs and messages. A Redis outage can delay dispatch but cannot cause a double assignment.

One Docker image runs everything. `ROLE=all` is used today; `ROLE=api` and `ROLE=worker` let the two scale separately.

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "same id"
  users ||--o| riders : "same id"
  users ||--o{ orders : places
  restaurants ||--o{ menu_items : lists
  restaurants ||--o{ orders : prepares
  riders |o--o{ orders : delivers
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : receives
  orders ||--o{ order_events : logs
  orders ||--o{ payment_events : "paid by"
  riders {
    int capacity
    int active_count
    int reserved_count
  }
  orders {
    text status
    text payment_status
    uuid rider_id
    text idempotency_key
    timestamptz promised_at
  }
  offers {
    text status
    timestamptz expires_at
  }
  payment_events {
    text id PK "provider event id"
  }
```

`payment_events.order_id` is a plain reference with no foreign key. The full schema is in [`migrations/001_init.sql`](migrations/001_init.sql).

The rules that matter are enforced by the database, not only by the code:

| Rule | Enforced by |
|---|---|
| One live offer per order | Unique partial index on `offers (order_id)` where `PENDING` |
| One winner per order | Unique partial index on `offers (order_id)` where `ACCEPTED` |
| Rider never over capacity | `CHECK (active_count + reserved_count <= capacity)` |
| A retried create makes one order | `UNIQUE (customer_id, idempotency_key)` |
| A repeated webhook counts once | Provider event ID is the primary key |

In Redis: a GEO index of riders, a sorted set of last-seen times, and one hash per rider with the latest position.

## From READY to assigned

1. The restaurant posts `READY`. The change commits, then a dispatch job is queued.
2. The worker asks Redis for riders near the restaurant, leaving out anyone silent for 60 seconds.
3. In one transaction it locks the order, reserves a slot on the best rider who still has one, and inserts an offer that expires in 30 seconds.
4. Accepting locks the order, checks the expiry against the database clock, and turns the reserved slot into an active one.
5. On rejection or timeout the slot is freed and the next rider is asked.

A sweep every 2 seconds finds waiting orders and overdue offers in Postgres, so a lost job or a crash costs a short delay, not an order.

Every path locks the order first and holds at most one rider row at a time, which prevents deadlocks.

## Trade-offs

| Choice | Why | Cost |
|---|---|---|
| Postgres row locks, not a Redis lock | A Redis lock can expire while its holder is still working. A row lock lasts exactly as long as the transaction. | More work for Postgres, but only per offer, not per ping |
| Offer to one rider at a time | Nobody races for an order and then loses it | An ignored offer costs up to 30 seconds |
| Slot reserved when offered | An accept cannot fail because the rider is full | A slot is held while the rider decides |
| Pings go only to Redis | Pings are the busiest write, and only the latest position matters | No location history. Losing Redis loses positions until the next ping |
| SSE, not WebSockets | Tracking is one-way, and browsers reconnect by themselves | Railway ends responses after 15 minutes, so clients reconnect and get a fresh snapshot |
| One service for API and worker | Simple and cheap to run at this size | They share CPU until split with `ROLE` |
| Straight-line distance with a road factor | No paid maps API, and fast enough to run on every ping | ETAs ignore traffic and real roads |
| Status and delay reasons from code, wording from the model | The model cannot invent a status. A template takes over if it fails the check. | Some good answers may be replaced by plainer ones |
| Silent rider after accepting is flagged, not replaced | They may already be carrying the food | An admin has to release the order |

## What changes at larger scale

1. Run the API and worker as separate services, with several of each. Locks and constraints already make parallel workers safe.
2. Split the rider index by city. Riders are never matched across cities.
3. Archive old `order_events` and `offers`, or partition them by month.
4. Replace the distance estimate with a routing service for ETAs.
