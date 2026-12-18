# T04: The legacy order job and its worker

## Goal

The fragile background job AFTERLIFE exists to rescue. It must look like real code a busy team would write, bugs included, because the crew will investigate and fix it.

## Build

1. `shop/jobs/legacy/fulfil-order.ts`: `fulfilOrderLegacy(ctx, orderId)` where `ctx` holds the shop db and service clients. In order:
   1. set the order `PROCESSING`,
   2. reserve stock,
   3. charge the card **without** an idempotency key, and only sends `metadata.order_id` when `ctx.legacyFlags.tagCharges` is true (older code paths didn't tag charges, which is what makes some recoveries ambiguous),
   4. create the shipment,
   5. send the confirmation email,
   6. set the order `DONE` and record one audit event `fulfilled`.
   It records no progress between steps. On any thrown error it sets `FAILED` without compensating. These are the deliberate flaws; mark each with a `// LEGACY:` comment saying what is wrong with it.
2. `shop/jobs/legacy/retry-stuck.ts`: the team's old "fix": `retryStuckOrders(ctx, olderThanMs)` sets every `PROCESSING` order older than the threshold back to `PENDING` so the worker runs the whole job again. This is the restart that double-charges.
3. `shop/worker.ts`: `runLegacyWorker(ctx, { pollMs, once })` picks the oldest `PENDING` order, runs the job, repeats. Runnable as `node shop/worker.ts` with env for the db path and service URLs. Logs one JSON line per order.
4. `shop/orders.ts`: `placeOrders(db, n, seed)` creates `n` deterministic `PENDING` orders.

## Tests

- A clean run takes an order to `DONE` with one charge, one reservation, one shipment, one email.
- Killing the job between charge and shipment (simulate with a thrown error from a fake client) leaves the order `FAILED` with a charge and no compensation.
- `retryStuckOrders` + a second run produces **two** charges for one order. This test documents the bug and must pass.

## Done when

`npm test` passes.
