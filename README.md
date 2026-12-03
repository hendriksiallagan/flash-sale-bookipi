# ⚡ Flash Sale System

A high-throughput flash-sale backend for **one product with limited stock**, a **configurable sale window** and a strict **one-item-per-user** rule, with a React frontend, tests at every level, and stress tests that check correctness under load and verify the result.

**Stack:** TypeScript · Node.js 22 · Fastify 5 · Redis 7 (Lua + Streams) · PostgreSQL 16 · React 19 + Vite · Vitest · autocannon · Docker Compose · Nginx

![screenshot](docs/screenshot.png)

---

## TL;DR of the design

> **All the decisions about a purchase happen inside one Redis Lua script.**
> Redis runs one script at a time, so "has this user bought?", "is the sale open?", "is there stock?", the stock decrement, recording the buyer and writing the order event all happen as **one indivisible step**. No locks, no retries, no race windows, one network round-trip.

- **Hot path (Redis):** every purchase attempt is decided in O(1) in Redis. API servers are stateless and scale horizontally.
- **Cold path (Postgres):** the same Lua script appends the order to a **Redis Stream (transactional outbox)**. A worker persists it to Postgres asynchronously and idempotently. **Only winners (≤ stock) ever touch the database**, so the DB never becomes the bottleneck no matter how many people try to buy.
- **Idempotent by construction:** a retry after a timeout can never buy a second item. It gets `ALREADY_PURCHASED`. That makes client retries, nginx retries and worker replays all safe.

---

## 1. System diagram

![architecture](docs/architecture.png)

<details>
<summary>Mermaid source (renders on GitHub)</summary>

```mermaid
flowchart TB
    U["Browser<br/>React SPA"] -->|"GET /api/sale · POST /api/purchases · GET /api/purchases/:id"| N["Nginx<br/>static · LB · per-IP rate limit"]
    N --> A1["Fastify API #1"] & A2["Fastify API #2"] & A3["Fastify API #N"]
    A2 -->|"EVALSHA purchase.lua = ONE atomic step"| R[("Redis<br/>meta · buyers · orders stream")]
    A1 --> R
    A3 --> R
    R -->|"XREADGROUP / XAUTOCLAIM"| W["Order Worker"]
    W -->|"INSERT … ON CONFLICT DO NOTHING, then XACK"| P[("PostgreSQL<br/>orders")]
```

</details>

### Purchase sequence

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API (any replica)
    participant R as Redis
    participant W as Worker
    participant P as Postgres
    C->>A: POST /api/purchases {userId}
    A->>A: validate + normalise userId
    A->>R: EVALSHA purchase.lua
    Note over R: atomic:<br/>1. HGET buyers → ALREADY_PURCHASED<br/>2. TIME vs window → NOT_STARTED / ENDED<br/>3. remaining ≤ 0 → SOLD_OUT<br/>4. HINCRBY -1, HSET buyer, XADD order
    R-->>A: SUCCESS (purchasedAt, orderId)
    A-->>C: 201 Created
    W->>R: XREADGROUP (batch)
    W->>P: INSERT … ON CONFLICT DO NOTHING
    W->>R: XACK
```

### Components

| Component            | Responsibility                                                                                                                                                    | Why this choice                                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **React SPA**        | Status + countdown, user ID input, Buy Now, result feedback, "did I get one?"                                                                                     | Polls status every 1.5 s. Corrects for clock skew using `serverTime`. Retries 503s/network errors with jittered backoff (safe because the server is idempotent).         |
| **Nginx**            | Serves static files, load-balances API replicas (`least_conn`), per-IP rate limit on purchases, retries `POST` on another replica after a 503 or connection error | Cheap protection at the edge. Static assets never reach Node.                                                                                                            |
| **Fastify API** (×N) | Validation, mapping outcomes to HTTP, micro-caching status, load shedding                                                                                         | Fastify is one of the fastest Node frameworks. The API is **stateless**, so you scale it by adding replicas (or `WEB_CONCURRENCY` for `node:cluster`).                   |
| **Redis**            | Source of truth for the sale: window, remaining stock, buyers, order stream                                                                                       | Single-threaded command execution gives true atomicity for Lua scripts, at around 100k script calls/s per instance. Redis `TIME` gives **one clock** for every API node. |
| **Order worker**     | Moves orders from the stream to Postgres                                                                                                                          | Consumer group with at-least-once delivery plus an idempotent insert, which gives an exactly-once effect. Reclaims entries left by dead consumers (`XAUTOCLAIM`).        |
| **PostgreSQL**       | Durable system of record for orders (fulfilment, payments, reporting)                                                                                             | `PRIMARY KEY (sale_id, epoch, user_id)` enforces one-per-user a second time at the database level.                                                                       |

---

## 2. Design choices & trade-offs

### 2.1 Concurrency control: why a Redis Lua script?

| Option                                         | Verdict                                                                                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SELECT … FOR UPDATE` / row lock in SQL        | Correct, but every attempt (100k+) contends on **one hot row**. Throughput is bounded by lock hand-off time, and connection pools get exhausted.                                                  |
| Optimistic locking (version column)            | Under massive contention almost every attempt fails and retries, so it wastes most of its work.                                                                                                   |
| Distributed lock (Redlock) + read/modify/write | Several round-trips per attempt, lock-expiry edge cases, and lower throughput than doing the work atomically in Redis.                                                                            |
| Queue all requests, single consumer decides    | Correct and fair, but the user waits for an async answer, so you need polling or websockets for the result and the design gets more complex. A good **next step** for "waiting room" UX (see §6). |
| ✅ **Atomic Lua script in Redis**              | One round-trip, no locks, no retries, O(1). Check-and-write cannot interleave. The result is synchronous, so the user knows immediately.                                                          |

The **decision order** inside the script is deliberate:

1. **Already purchased?** → `ALREADY_PURCHASED` (checked first so a winner retrying after the sale sells out or ends still gets a truthful answer, which makes retries idempotent)
2. **Window** (`Redis TIME`) → `SALE_NOT_STARTED` / `SALE_ENDED`
3. **Stock** → `SOLD_OUT`
4. Otherwise decrement + record buyer + `XADD` order event → `SUCCESS`

`MemoryStore` implements exactly the same order (it is atomic because it never `await`s between check and write). It is used for unit tests and the zero-dependency demo mode. It is **not** safe across processes, and the server refuses to start in that combination.

### 2.2 Durability: transactional outbox via Redis Streams

Writing to Postgres synchronously inside the request would put the database on the hot path, and it would also open a dual-write problem: Redis decremented but the DB write failed, or the other way round. Instead, the **order event is written by the same atomic script** (`XADD`), so "stock decremented" and "order event exists" can never disagree. The worker then:

- reads batches with `XREADGROUP`,
- `INSERT … ON CONFLICT DO NOTHING` (idempotent),
- `XACK`s **only after commit**. A crash in between causes a harmless replay.
- re-reads its own pending entries on restart, and `XAUTOCLAIM`s entries stuck with dead consumers.

**Trade-off:** Postgres is _eventually_ consistent with Redis (milliseconds in practice; see stress results). Redis is the source of truth for "did I get one?", and Postgres is the durable record for fulfilment.

### 2.3 Throughput & scalability

- **Stateless API**: horizontal scaling behind nginx (`deploy.replicas: 3` in compose) or `WEB_CONCURRENCY` for multi-core on one host.
- **Status endpoint** (the most-polled endpoint): in-process **200 ms micro-cache with single-flight**, so N concurrent pollers cause one Redis read per instance per 200 ms. Could also be cached for 1 s at a CDN.
- **Fail fast on Redis problems**: `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`, 2 s command timeout. When Redis is unhealthy we answer `503 + Retry-After` in milliseconds instead of piling up sockets and memory.
- **Load shedding** (`@fastify/under-pressure`): when the event-loop delay goes over 1 s the instance answers 503 quickly instead of timing everything out.
- **No per-request logging** (`disableRequestLogging`). At 20k rps, logging alone would be a bottleneck.
- **Redis Cluster ready**: all keys of a sale share the hash tag `fs:{saleId}:…`, so the multi-key script is legal on a cluster.

### 2.4 Correctness details

- **User identity normalisation**: `"  Alice@Mail.COM "` → `"alice@mail.com"`, so casing or whitespace cannot bypass one-per-user. Strict JSON schema (`{"userId": 123}` is a 400, not user "123").
- **Single clock**: the window is evaluated against `Redis TIME`, not each API server's clock, so different nodes cannot disagree at the boundary.
- **Multi-instance boot**: `init` is "create if not exists". The first instance creates the sale and the rest adopt the stored config.
- **Epochs**: an admin reset (used by the stress tests) bumps an `epoch`, so DB rows from different runs never collide. The orders stream is deliberately **not** deleted on reset, so events that have not been persisted yet survive.

### 2.5 Things I deliberately did _not_ build (pragmatism)

- **Authentication**: the spec asks for a user identifier in a text box, and I trust it. In production `userId` would come from a verified session/JWT, plus bot protection (CAPTCHA / proof-of-work) in front of Buy Now.
- **Payments / reservation expiry**: a "win" is final here. A real system would reserve for N minutes and return stock on payment timeout (a delayed job that `HINCRBY +1` and `HDEL` the buyer, atomically).
- **Waiting room**: see §6.

---

## 3. Fault tolerance: what can go wrong and what happens

| Failure                                              | Behaviour                                                                                                                                                                                                                           |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **API instance crashes** (even mid-request)          | It holds no state. Nginx `proxy_next_upstream` retries on another replica (purchase is idempotent). The `node:cluster` primary / Docker `restart` replaces it. _Verified by the chaos run below._                                   |
| **Client times out / connection drops after commit** | The client retries and gets `ALREADY_PURCHASED`, and `GET /api/purchases/:id` confirms it. The user can never get two items.                                                                                                        |
| **Redis unreachable**                                | Fail fast with `503 Retry-After: 1`. `/ready` turns red so the LB stops routing. No purchase is half-applied (the script is atomic).                                                                                                |
| **Redis restarts**                                   | AOF (`appendfsync everysec`) restores state. Worst case is losing about 1 s of writes. For zero loss use `appendfsync always` (slower) or replicas + `WAIT 1` (see §6). `maxmemory-policy noeviction` prevents silent key eviction. |
| **Worker crashes** (before/after DB commit)          | Un-acked entries stay pending. They are re-read on restart (stable `WORKER_NAME`) or claimed by another worker after 30 s. Duplicates are absorbed by the PK. _Covered by integration tests._                                       |
| **Postgres down / slow**                             | **Purchases are unaffected.** The worker backs off and retries, and the stream buffers orders until the DB is back.                                                                                                                 |
| **Traffic far above capacity**                       | Edge rate limit (429), load shedding (503) and client retries with jitter. Degrades gracefully instead of collapsing.                                                                                                               |

---

## 4. Running it

### Prerequisites

- Node.js 22.22.2 or a compatible newer Node.js 22 release, and npm.
- Docker + Docker Compose (for the full stack), **or** local `redis-server` / Postgres

### Option A: Full stack with Docker Compose (recommended)

```bash
cp .env.example .env            # optional: SALE_STOCK, SALE_START, SALE_END …
docker compose up --build
```

- App: **http://localhost:8080** (nginx → 3 API replicas → Redis → worker → Postgres)
- The default sale starts **30 s after boot** and lasts 1 h, so you can watch the countdown go from _Upcoming_ to _Live now_.
- Set a specific window: `SALE_START=2026-12-01T10:00:00Z SALE_END=2026-12-01T11:00:00Z SALE_STOCK=500 docker compose up --build`
  (the config is applied when the sale is first created. To change a running sale use the admin reset below or `docker compose down -v`.)

Reset the sale at any time (demo/testing helper, enabled only when `ADMIN_TOKEN` is set):

```bash
curl -X POST localhost:8080/api/admin/sale/reset -H 'x-admin-token: dev-admin-token' \
  -H 'content-type: application/json' \
  -d '{"totalStock":100,"startsAt":"2026-12-01T10:00:00Z","endsAt":"2026-12-01T11:00:00Z"}'
```

### Option B: Local development

```bash
npm run install:all          # root tooling + server + web

# Infrastructure only (or use your own redis-server / postgres)
docker compose up -d --wait redis postgres   # --wait: return only when both are healthy

# 3 terminals
ADMIN_TOKEN=dev-admin-token npm run dev:api      # API on :3000
npm run dev:worker                               # stream → Postgres
npm run dev:web                                  # UI on http://localhost:5173 (proxies /api → :3000)
```

**Zero-dependency mode** (no Redis/Postgres, single process): `STORE=memory npm run dev:api`.

Production build: `cd server && npm run build && npm start` (`WEB_CONCURRENCY=4` runs 4 API processes via `node:cluster`), `npm run start:worker`. Frontend: `cd web && npm run build` (static files in `web/dist`).

### Configuration (server)

| Env                                                       | Default                                       | Meaning                                   |
| --------------------------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| `STORE`                                                   | `redis`                                       | `redis` or `memory` (single process only) |
| `REDIS_URL`                                               | `redis://127.0.0.1:6379`                      |                                           |
| `DATABASE_URL`                                            | `postgres://flash:flash@127.0.0.1:5432/flash` | worker only                               |
| `SALE_ID`                                                 | `limited-edition-001`                         | namespace for keys and rows               |
| `SALE_START` / `SALE_END`                                 | now+30 s / start+1 h                          | ISO-8601 or epoch ms                      |
| `SALE_STOCK`                                              | `100`                                         |                                           |
| `ADMIN_TOKEN`                                             | _(unset = admin API disabled)_                |                                           |
| `WEB_CONCURRENCY`                                         | `1`                                           | API processes (`node:cluster`)            |
| `STATUS_CACHE_MS`                                         | `200`                                         | status micro-cache                        |
| `MAX_EVENT_LOOP_DELAY_MS`                                 | `1000`                                        | load-shedding threshold (0 = off)         |
| `PORT`, `HOST`, `LOG_LEVEL`, `CORS_ORIGIN`, `WORKER_NAME` |                                               |                                           |

### API

A ready-to-import Postman collection with every endpoint (including admin resets that compute the time window for you) is in [`docs/flash-sale.postman_collection.json`](docs/flash-sale.postman_collection.json).

| Method & path                    | Response                                                                                                                                                                                                  |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/sale`                  | `200 {saleId, state: upcoming\|active\|sold_out\|ended, startsAt, endsAt, totalStock, remainingStock, serverTime}`                                                                                        |
| `POST /api/purchases` `{userId}` | `201 SUCCESS` · `409 ALREADY_PURCHASED` · `410 SOLD_OUT` · `403 SALE_NOT_STARTED / SALE_ENDED` · `400` invalid id · `503` retry. Body always has `result` + human `message` (+ `purchasedAt`, `orderId`). |
| `GET /api/purchases/:userId`     | `200 {userId, purchased, purchasedAt}`                                                                                                                                                                    |
| `GET /health` / `GET /ready`     | liveness / readiness (pings Redis)                                                                                                                                                                        |
| `POST /api/admin/sale/reset`     | header `x-admin-token`. Body `{totalStock, startsAt, endsAt}`                                                                                                                                             |

---

## 5. Testing

### Unit & integration tests

**One command** (starts Redis + Postgres in Docker, waits until healthy, runs every server and web test):

```bash
npm run install:all     # once
npm run test:all        # → server 49/49, web 10/10
```

Or step by step:

```bash
# Unit + HTTP integration (no infrastructure needed; Redis/Postgres suites auto-skip)
npm --prefix server test

# Including the real-Redis and real-Postgres suites
docker compose up -d --wait redis postgres   # --wait: return only when both are healthy
REDIS_URL=redis://127.0.0.1:6379 DATABASE_URL=postgres://flash:flash@127.0.0.1:5432/flash npm --prefix server test

# Frontend component tests (jsdom + Testing Library)
npm --prefix web test
```

| Suite                         | What it proves                                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unit/sale-domain`            | state machine (`upcoming/active/sold_out/ended`, inclusive start / exclusive end), id normalisation, config validation                                                         |
| `unit/memory-store`           | decision order, one-per-user, window, no oversell with 1,000 concurrent calls, reset/epoch                                                                                     |
| `unit/sale-service`           | normalisation can't bypass the rule, single-flight status cache, cache invalidation                                                                                            |
| `integration/api`             | every endpoint and status code via `fastify.inject`, 400 validation, **503 + Retry-After when the store is down**, readiness, admin auth                                       |
| `integration/redis-store`     | Lua script parity with MemoryStore, Redis-clock window, **3,000 concurrent attempts over 20 connections → exactly 100 winners, 100 buyers, 100 stream events**                 |
| `integration/order-persister` | exactly-once persistence, **crash between DB commit and XACK → no duplicates**, takeover from a dead consumer                                                                  |
| `web/App.test`                | status rendering, every purchase outcome, button disabled outside the window, **auto-retry on 503**, purchase lookup, **re-fetches status the moment the countdown hits zero** |

Current result: **server 49/49, web 10/10 passing.**

### Code quality & CI

```bash
npm run check     # ESLint + Prettier check + TypeScript typecheck (server & web)
npm run format    # auto-format
```

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push and pull request:

| Job         | Steps                                                                                                                                                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **quality** | lint · format check · typecheck                                                                                                                                                                                                              |
| **server**  | real Redis + Postgres service containers → all 49 tests (none skipped) → build → start 2 API processes + worker → **two stress runs that fail the build if any invariant breaks** (10k users / 300 items, and one user clicking 3,000 times) |
| **web**     | component tests · production build                                                                                                                                                                                                           |

### Stress tests

Two scripts in `server/stress/`. Both talk to a running server over HTTP (`--target`, default `http://localhost:3000`; use `http://localhost:8080` for the compose stack). Both need `ADMIN_TOKEN` (`--admin-token`, default `dev-admin-token`) because they reset the sale before running.

**1. `purchase-storm`: correctness under a thundering herd**

```bash
npm run stress -- --users 20000 --stock 500 --concurrency 1000 \
  --database-url postgres://flash:flash@localhost:5432/flash
```

It fires 20,000 distinct users (half of them double/triple-clicking, about 40k requests, shuffled) with 1,000 requests in flight at once. It behaves like a good client and retries 5xx/network errors. It then **checks server-side ground truth for every user** and asserts:

1. users owning an item == `min(stock, users)` (no oversell, no undersell)
2. no user received `SUCCESS` twice
3. every `SUCCESS` the client saw is backed by server state
4. no phantom purchases (an owner who never saw `SUCCESS` must have had an ambiguous error and been recovered by an idempotent retry)
5. no request failed after retries
6. `remainingStock` is correct
7. Postgres contains exactly `stock` rows for this run (the async worker caught up)

The script exits non-zero if any invariant fails, so it can run in CI.

Useful variants: `--users 1 --dup-per-user 4999 --dup-ratio 1 --stock 10` (one user spamming 5,000 times → exactly 1 success), and `--users 300 --stock 500` (undersubscribed → everyone wins, 200 left).

**2. `throughput`: raw capacity with autocannon**

```bash
npm run stress:throughput -- --duration 15 --connections 200
```

Phases: buying with stock available (the full write path), buying when sold out (the steady state of a real flash sale), and status polling.

### Results (measured)

Environment: **one 2-vCPU Linux VM running everything at once**: 2 API processes (`WEB_CONCURRENCY=2`), Redis, Postgres, the worker **and** the load generator. A real deployment spreads these across machines, so treat these numbers as a floor.

**Storm (20k users, ~40k requests, stock 500, 1,000 concurrent):**

```
SOLD_OUT 38,678 · ALREADY_PURCHASED 742 · SUCCESS 500
HTTP status { 201: 500, 409: 742, 410: 38,678 }
Throughput 12,566 req/s | latency p50=69ms p95=138ms p99=325ms
  ✅ users owning an item == min(stock, users)      500 vs 500
  ✅ no user received SUCCESS twice                 500 SUCCESS responses
  ✅ every SUCCESS response is backed by server state
  ✅ no phantom purchases
  ✅ no request failed after retries                0 failed
  ✅ API remainingStock correct                     0
  ✅ Postgres has exactly `stock` orders            500 rows, drained in 0.01s after storm
```

**Chaos run:** 60k users, about 120k requests, stock 5,000. At t+3 s, `kill -9` one of the two API processes **and** the order worker, then restart the worker 2 s later ([full log](docs/chaos-run.log)):

```
Client retries after 5xx/network errors: 442
  ✅ users owning an item == min(stock, users)      5000 vs 5000
  ✅ no request failed after retries                0 failed
  ✅ Postgres has exactly `stock` orders            5000 rows
All invariants hold ✔
```

The killed process's in-flight connections failed, clients retried (idempotently), the cluster primary replaced the process, and the restarted worker persisted everything. **No oversell, no lost or duplicated order.**

**Throughput (autocannon, 200 connections, 10 s per phase):**

| Phase                                                           | req/s       | p50  | p99   |
| --------------------------------------------------------------- | ----------- | ---- | ----- |
| Buy, unique users, stock available (full Lua write path + XADD) | **~17,900** | 9 ms | 31 ms |
| Buy, sold out                                                   | **~24,400** | 7 ms | 22 ms |
| `GET /api/sale` (micro-cached)                                  | **~45,300** | 3 ms | 14 ms |

The ~179k orders created in phase 1 were all persisted to Postgres by the worker, and the consumer group ended with `lag 0, pending 0`.

**How to read these:** on this box the limit is CPU shared between Node and the load generator, not Redis. Redis executes the purchase script in microseconds and can sustain on the order of 100k scripts/s. Adding API replicas therefore scales throughput almost linearly until Redis's single core saturates (see §6).

---

## 6. Scaling further (beyond this project)

1. **More API replicas.** Linear, since they're stateless. Put a CDN in front of static assets and `GET /api/sale` (1 s TTL).
2. **Sold-out short-circuit.** Once the sale is sold out, publish a flag (Redis pub/sub) so API nodes answer `SOLD_OUT` without a Redis call. I didn't do it here because the order "already purchased → sold out" matters for UX, and it would need a local buyer-cache or a second check.
3. **Hot-key limit.** All attempts hit one Redis key/slot. If a single Redis core (~100k ops/s) is ever not enough: **shard the stock** into K buckets on K slots, route users by `hash(userId) % K`, and spill over to other buckets when one runs out. One-per-user still holds because a user always maps to the same bucket. The trade-off is weaker global fairness at the very end of the sale.
4. **Waiting room / admission tokens.** Admit users at a rate the backend can take (queue + signed token), which gives fairness ("first come, first served" by arrival) and a predictable load. It is the industry-standard front for very large drops.
5. **Stronger durability.** Redis replicas + Sentinel/Cluster failover, and `WAIT 1 <ms>` after the script for synchronous replication of each win (a few hundred µs of latency added per _winning_ request only).
6. **Observability.** Prometheus metrics (outcome counters, latency histograms, stream lag), and alerts on stream lag and 503 rate.

---

## 7. Project structure

```
.
├── .github/workflows/ci.yml    # lint, typecheck, tests on real Redis/Postgres, stress gates
├── docker-compose.yml          # nginx(web) + api×3 + worker + redis + postgres
├── eslint.config.mjs           # lint (TypeScript + React hooks); Prettier in .prettierrc.json
├── docs/                       # architecture diagram, screenshot, chaos log, Postman collection
├── server/
│   ├── src/
│   │   ├── domain/sale.ts           # pure types + rules (state machine, id normalisation)
│   │   ├── store/lua.ts             # ★ the atomic Lua scripts
│   │   ├── store/redis-store.ts     # production store
│   │   ├── store/memory-store.ts    # single-process store (tests / demo)
│   │   ├── services/sale-service.ts # validation, status cache, use-cases
│   │   ├── http/app.ts              # Fastify routes, error mapping, load shedding
│   │   ├── server.ts                # entry point, node:cluster, graceful shutdown
│   │   ├── worker/                  # stream → Postgres persister
│   │   └── db/schema.ts
│   ├── test/{unit,integration}/
│   └── stress/{purchase-storm,throughput}.ts
└── web/                        # React + Vite SPA, nginx.conf, component tests
```
