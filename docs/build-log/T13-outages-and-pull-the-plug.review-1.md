# T13 review, round 1: a flaky test that found a real legacy bug

Reviewer: Claude Code. Steps 1 and 2 were merged in #3, and a live 100-second run with real services worked: 4 outages left exactly 4 stuck orders. Since then, one test has failed about **1 run in 8**:

```
✖ chaos/outage.test.ts:672 leaves exactly one stuck order, the one the killed worker held, while the traffic's orders finish
  AssertionError: [] 0 !== 1
```

I caught a failing run with diagnostics. The outage killed its worker at `after-reserve`, but no order was left stuck. Both orders were `fulfilled` by a legacy worker with one charge each. The order the killed worker held had **also been picked by the traffic's worker**: two processes ran `oldestPending` before either marked the order PROCESSING. `shop/worker.ts` comments on exactly this race ("picking is not claiming"). The traffic worker then finished the order, so it ended DONE with its stock reserved twice, and nothing was stuck.

This is the legacy system's real behaviour, so don't hide it, and don't make the legacy worker claim atomically. Make the generator know and say what happened, and make the test deterministic.

## 1. The generator names the order it killed

Before starting its worker, the generator chooses the order: the oldest PENDING one. Give its worker that order with a new `WORKER_ORDER_ID` setting in `shop/worker.ts`. With it set, the worker runs the legacy job on that one order if it is still PENDING, then exits. Without it, nothing changes. This is a test hook on the worker, not a fix to the legacy job. Put `order_id` on `outage_started` and `worker_killed`.

## 2. It says when the legacy race beat it

After the kill, read the order. If it is still PROCESSING, log `order_stuck`. If another worker finished or failed it (the double pick), log `double_picked` with the order id and the order's status. The Morning Report counts these under "What went wrong" for the legacy system. Add `double_picked` to nothing in `crew/clerk` yet; I will wire the report.

## 3. Deterministic tests

- With no traffic workers, the killed worker's order (by id) is PROCESSING, holds one reservation, and `order_stuck` is logged.
- The double pick on purpose: before the generator's worker starts, a second worker that the test controls runs the same order to DONE (use `WORKER_ORDER_ID` for it too, or the job function directly). Assert that `double_picked` is logged, the order is DONE, and inventory shows two reservations for it.
- The traffic-plus-outage test: replace "exactly one stuck order" with what is always true. The killed worker's order is either stuck (`order_stuck`) or `double_picked`, the log agrees with the database, and no other order is left PROCESSING.
