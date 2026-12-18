# T06: Two Omega ports of the order job and the three-column crash matrix

## Goal

Show, with real kills, that moving a job onto a durable framework is necessary but not enough.

## Build

1. `shop/jobs/durable/fulfil-order.naive.ts`: the order job as an Omega workflow (`defineWorkflow` with `inputStep`, a `toolStep` per external call, `outputStep`), checkpoints persisted from an awaited `onEvent` handler (temp file then rename), resumable from disk. It calls the services exactly like the legacy job: no idempotency keys, no look-before-act. This is the port most teams would write first.
2. `shop/jobs/durable/fulfil-order.ts`: the safe port, as a saga with `runOmegaDurableTaskEpoch` and a `FileOmegaDurableTaskJournalStore`:
   - step ids `reserve-stock`, `charge-card`, `create-shipment`, `send-email`, `mark-done`;
   - each effect step first **looks** (`GET ...?order_id=`) and only acts if nothing is there, and sends an idempotency key `<step>:<orderId>`;
   - charges always carry `metadata.order_id`;
   - `send-email` runs last because it can't be undone;
   - on a permanent failure, `compensateOmegaDurableTaskEpoch` releases stock, refunds and cancels in reverse order, and the order ends `FAILED`;
   - resume after a crash with `planOmegaDurableTaskRecovery`, then re-drive the epoch.
3. `chaos/matrix.ts`: `runMatrix({ jobs, points })` runs every job at every crash point through the harness and returns `{ job, point, invariants, ok }[]`. Jobs: `legacy`, `naive-omega`, `afterlife-omega`.
4. `chaos/matrix-cli.ts`: `node chaos/matrix-cli.ts` starts the services, runs the matrix, prints a table and writes `morning/matrix-latest.json` and `morning/matrix-latest.html` (a red/green grid: jobs as columns, crash points as rows, a running count of duplicate charges in dollars).

## Expected result (the test asserts this)

- `legacy` is red at several points.
- `naive-omega` is green except where the crash lands after an effect and before its checkpoint (at least `after-charge-before-ack`), where it double-charges.
- `afterlife-omega` is green everywhere.

## Done when

`npm test` passes and `node chaos/matrix-cli.ts` produces the three columns above.
