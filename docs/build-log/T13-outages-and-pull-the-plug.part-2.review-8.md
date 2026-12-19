# T13 part 2 review, round 8: most outages miss, because the shop's own workers take the order first

Reviewer: Claude Code.

The 6-hour keyless shift that began at 07:50 IST on Dec 19 is the evidence. It was 4.5 hours in when this review was written. In that time the outage generator planned 4 outages, and **only 1 killed a worker**; the other 3 missed. A night with this few stuck orders gives the crew too little to do, and gives the Morning Report too little to show.

```
11:34:43  chaos  outage: a legacy worker takes order ord_1_000899, to be SIGKILLed at before-done (plan c3a206d82bd3)
11:34:43  chaos  the outage missed: the legacy worker on order ord_1_000899 exited (exit code 0) before the kill at before-done (plan c3a206d82bd3): the worker found the order DONE, not PENDING, and left it alone
```

## 1. The cause: a race the generator mostly loses

The generator picks an order, but it does not claim it:

1. `waitForPendingOrder` (`chaos/outage.ts`) looks every 50 ms for the oldest PENDING order.
2. It logs `outage_started`, then spawns a fresh `node shop/worker.ts` with `WORKER_ORDER_ID` naming that order. The order stays PENDING all the while.
3. The two legacy workers that `chaos/traffic.ts` runs pick the oldest PENDING order every 1000 ms.
4. A fresh Node child needs about 250–300 ms to start (type stripping, imports, opening SQLite) before it reads its order.

In those 300 ms, a traffic worker often picks the order and finishes the whole job. The child then reads DONE, logs `order_skipped` and exits, and the generator logs `crash_point_not_reached` and `order_escaped`.

The timings, from the shift's `runs/traffic.log` and `runs/outage.log` (UTC):

| Order | Placed | `outage_started` | Traffic worker logs DONE | Child exits |
|---|---|---|---|---|
| `ord_1_000899` | 06:04:43.210 | 43.252 | 43.405 | 43.570 |
| `ord_1_000636` | 58.214 | 58.241 | 58.478 | 58.560 |
| `ord_1_000207` | 43.214 | 43.243 | 43.364 | 43.603 |
| `ord_1_000449` (the one hit) | 13.211 | 13.224 | — | `worker_killed` 13.549 |

Across all 998 orders of the shift, the time from placed to DONE is 198 ms at the 25th percentile and 428 ms at the median. So the child wins about half the time at best.

This is the legacy job working as designed ("picking is not claiming", `shop/worker.ts`). **Do not change the legacy worker or the legacy job to fix it**: that race is the bug AFTERLIFE exists to survive. The generator's contract also stays: it reads orders but never changes one.

## 2. The fix: when another worker takes the order first, try the next one

In `killOnOldestPending` (`chaos/outage.ts`):

1. **Retry only this case.** The worker logged `order_skipped`: it found the order no longer PENDING, so another worker had taken it before ours started. Decide this from the kill's `outcome.event`, not by matching the reason text.
2. **Each retry:**
   - Log one `outage_retried` line, with:
     - the outage's `outage` and `plan_hash`;
     - `attempt` (2, 3, ...);
     - `taken_order_id`: the order another worker took;
     - `order_id`: the next order.
   - Wait for the next PENDING order the same way as the first, skipping any order id this outage has already tried.
   - Run the kill on it.
3. **Do not log a second `outage_started` for a retry.** The Morning Report (`crew/clerk/facts.ts`, `outageOutcomesOf`) counts one outage per `outage_started`.
4. **Keep the lines for the taken order as they are,** under the same plan hash: `crash_point_not_reached` with its reason, and `order_escaped`. The report already ranks a later `worker_killed` above a `missed` line of the same outage, so an outage that lands on its second try counts as killed. Check that this holds, and add a test in `crew/clerk/facts.test.ts` for an outage whose first order was taken and whose second was killed.
5. **Never retry anything else:**
   - `double_picked`: our worker was killed, and another worker ran the order too. That is a finding, not a miss.
   - A worker that ran the order itself and finished DONE or FAILED before the crash point.
   - A worker that died of an error such as `fetch failed`.
   - `outage_failed`.
   - A stop signal.
6. **The budget:** at most `OUTAGE_ORDER_ATTEMPTS` attempts in all, with a default of 10. Read it like the other settings in `outageConfigFromEnv`, as a positive integer, with a clear RangeError for a bad value. Each attempt's wait for an order and its kill keep their own `reachTimeoutMs`. When the last attempt is also taken, the outage ends missed, as today. At a 50% chance each, ten attempts all lose about once in a thousand outages.
7. **`OutageResult`:** it describes the final attempt. Add an `attempts` count to it. Check what `pull-the-plug.ts` does with escaped outages (`escapedOutageOf`, `escapeText`) and keep it correct.

Update the comment at the top of `chaos/outage.ts`, which describes what the generator does, to cover the retry. Keep the sentence that says the generator never changes an order.

## 3. Tests

In `chaos/outage.test.ts`, with the injected `crash` function and a scripted clock, the same way the existing tests do it:

- The first order is taken (`order_skipped`), and the second is killed. Expect one `outage_started`, one `outage_retried` naming both orders, the taken order's `order_escaped`, then `worker_killed` for the second order. The result is killed, with `attempts: 2`.
- Every attempt is taken. Expect exactly `OUTAGE_ORDER_ATTEMPTS` attempts and the outage ending `order_escaped`, with no more `outage_retried` lines than attempts minus one.
- No retry after `double_picked`, after a worker that finished the order itself, after a worker error, or after `outage_failed`.
- A stop signal during a retry's wait stops the outage without another attempt.
- An order id already tried is never chosen again, even if it is somehow PENDING again.
- `OUTAGE_ORDER_ATTEMPTS`: the default, a set value, and a RangeError for `0`, `-1` and `abc`.

## 4. Docs

In `README.md`, where the outage generator is described, say in one or two sentences why an outage can try more than one order, and name `OUTAGE_ORDER_ATTEMPTS`.

## 5. Out of scope

- The schedule: `OUTAGE_EVERY_MS` (default 45 minutes) is fine. The night shift passes the environment through, so a run can set it lower.
- The legacy worker, the legacy job, the traffic and the crew.

When you are done, list the files you changed and the tests you added. Your shell is denied, so the reviewer runs the typecheck, the tests and the drills.
