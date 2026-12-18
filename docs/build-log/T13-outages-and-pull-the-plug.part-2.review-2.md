# T13 part 2 review, round 2

Reviewer: Claude Code. Round 1 works. Type check passes, and `npm test` passes all 1019 tests.

**Live checks, in a throwaway clone of the branch:**
- **The port check.** `SERVICES_BASE_PORT=4500 node night-shift.ts` exits 2 with one plain message that names port 4500, `EACCES`, `SERVICES_BASE_PORT=5100` and the `netsh` command. No `runs/` is written.
- **A 6-minute shift**, with `NIGHT_AT` set 5 minutes ahead:
  - The catch-up night `2026-12-17` ran at once, and its report is empty, as it should be.
  - Over the next five minutes the shift had 14 outages, 9 sweep cycles that resurrected 4 orders, and 2 double picks.
  - The scheduled night `2026-12-18` then ran at `NIGHT_AT`. Its report says "14 outages: 6 killed a legacy worker mid-job, 8 missed", "4 orders brought back (RESUME 4): 4 by the 9 sweeps during the shift" and "$281.93 protected".
  - Purgatory holds `ord_1_000029`. Two legacy workers both charged it $89.99, 200 ms apart, and the Coroner proposes a refund for a human to approve. That is right, and it is the best line in the report.
  - The two cycles after `NIGHT_AT` went to the next night.
  - Ctrl+C stopped every child.

Two small things in the report remain:

## 1. "Left alone" counts orders, not sweeps

The report says "9 orders were left alone, as the manifest ordered." It was one order: `ord_1_000029`, RECONCILE, skipped by each of the 9 cycles. Count distinct order ids across the night's own resurrect step and its cycles, here "1 order was left alone, as the manifest ordered".

Check the other sums across cycles the same way. An order resurrected twice cannot happen, but an order quarantined or dead-lettered by two cycles can, so count distinct ids there as well. Test it with two cycles that skip the same order.

## 2. A missed outage is not something that went wrong

"What went wrong" listed all 8 misses, one line each: `crash_point_not_reached: the outage missed ...`. "Time of death" already counts them ("8 missed (the order finished first)"), and a miss is the shop working normally. Keep `crash_point_not_reached` and `order_escaped` out of "What went wrong". Keep `outage_failed`, `disruption_failed`, `payments_restore_failed` and the double picks in it. Update the snapshot.
