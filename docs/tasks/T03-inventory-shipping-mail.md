# T03: Inventory, shipping and mail services

## Goal

The three other outside systems the order job talks to, built on one small shared kit so they behave consistently.

## Build

1. `services/kit/`: what T02 used, extracted so every service shares it:
   - `http.ts`: JSON request/response helpers, a tiny router, `X-Hold-Reply` hold-and-release support, outage mode (`POST /admin/outage`), `GET /health`.
   - `idempotency.ts`: the same key rules as payments (replay, reuse error, TTL).
   Refactor `services/payments` to use the kit without changing its behaviour; its tests must still pass.
2. `services/inventory/`: `POST /reservations { order_id, sku, quantity }` reserves stock (fails `409` when out of stock), `POST /reservations/:id/release`, `GET /reservations?order_id=`, `GET /stock/:sku`. Seed stock from `INVENTORY_SEED` (JSON) or a default of three SKUs with 1000 each.
3. `services/shipping/`: `POST /shipments { order_id, address }`, `POST /shipments/:id/cancel`, `GET /shipments?order_id=`.
4. `services/mail/`: `POST /messages { to, order_id, subject, body }` appends to an outbox, `GET /messages?order_id=`. Mail can't be undone: there is no delete.
5. `services/start-all.ts`: starts all four services on consecutive ports from `SERVICES_BASE_PORT` (default 4100) with their databases under `.afterlife/services/`, and prints one JSON line with their URLs.

Every service accepts an `Idempotency-Key` on its POST endpoints.

## Tests

Each service: happy path, idempotent replay, outage, hold-and-release. Inventory: out of stock and release.

## Done when

`npm test` passes and `node services/start-all.ts` starts all four.
