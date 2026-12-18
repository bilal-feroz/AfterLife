# T02: A payment service that behaves like the real thing

## Goal

A mock payment provider, modelled on Stripe's documented behaviour, that the shop calls over HTTP. Recovery logic is only as trustworthy as the world it was tested against, so this mock must be strict, not friendly.

## Build

`services/payments/` with `store.ts` (SQLite), `server.ts` (`node:http`), `client.ts` (typed fetch client) and tests.

### Endpoints

- `POST /charges` with JSON `{ amount_cents, customer, metadata?: { order_id?: string } }` and an optional `Idempotency-Key` header.
  - No key: always creates a new charge.
  - Key seen within the key TTL (default 24 h, configurable `PAYMENTS_KEY_TTL_MS`) with the **same** body: replays the first response exactly, with header `Idempotent-Replayed: true`.
  - Key seen within the TTL with a **different** body: `400 { error: "idempotency_key_reused" }`.
  - Key older than the TTL: treated as new, so a new charge is created.
- `GET /charges?order_id=...`: the list API. Consistent: shows every charge immediately.
- `GET /charges/search?order_id=...`: the search API. Eventually consistent: hides charges younger than `PAYMENTS_SEARCH_LAG_MS` (default 2000).
- `POST /refunds` with `{ charge_id }` and an optional `Idempotency-Key`: marks the charge refunded.
- `POST /admin/outage` with `{ down: boolean, search_lag_ms?: number }`: while down, every non-admin endpoint returns `503`.
- `GET /health`.

### Crash point support

Every mutating endpoint accepts a header `X-Hold-Reply: <token>`. When present, the service commits the change, then waits before replying until `POST /admin/release { token }` is called or the connection closes. This is how the chaos harness reproduces "the charge happened but the caller never heard back".

### Store

`charges(id TEXT PRIMARY KEY, amount_cents, customer, order_id NULL, status TEXT, created_at)` and `idempotency_keys(key PRIMARY KEY, request_hash, response_json, created_at)`. Charge ids look like `ch_` plus 12 random characters.

### Server

`startPaymentsServer({ port, dbPath })` returns `{ url, close() }`. Also runnable as `node services/payments/server.ts` with `PORT` and `PAYMENTS_DB`.

## Tests

Cover: replay within TTL, reuse with a different body, expiry after TTL (use an injected clock), list vs search lag, outage 503, hold-and-release, refund.

## Done when

`npm test` passes, coverage of `services/payments` is above 85%.
