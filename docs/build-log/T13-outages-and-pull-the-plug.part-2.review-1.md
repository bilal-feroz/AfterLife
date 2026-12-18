# T13 part 2 review, round 1

Reviewer: Claude Code. Type check passes, and 51 of 51 tests pass for `night-shift.test.ts` and `pull-the-plug.test.ts`.

**`node pull-the-plug.ts` passed first time, as a judge would run it.** It took 2 min 10 s. It made the clone, and real outages left 3 stuck orders (after-reserve, after-charge, after-shipment). It killed the crew inside `probe` and restarted it. It printed "picked up again from step 3 of 6", and the step table read 1/1/1 for every step except probe (started 2, finished 1). All 21 invariant checks held. Keep all of it.

**`node night-shift.ts`: I ran it twice in a throwaway clone with fast intervals.**

The second run, on the default ports, went well:
- an outage killed a worker at `before-done`, the order was stuck, the next cycle resurrected it ($89.99 protected);
- killing the traffic child got "the traffic died ... restarted (pid 44960); restart 1" one second later;
- Ctrl+C in the console stopped every child, and no node process was left.

The first run, with `SERVICES_BASE_PORT=4500`, found real problems. So did reading the Morning Report both runs wrote. Fix these:

## 1. Services that cannot start: say why, and fail fast

Port 4500 is inside a range Windows reserves (`netsh interface ipv4 show excludedportrange protocol=tcp` lists 4470 to 4569 on this machine). `start-all.ts` died within about 300 ms with `listen EACCES: permission denied 127.0.0.1:4500`, seven times, while night-shift backed off to 60 s. Yet the night log said only:

```
03:29:58  night-shift  the services died (exit code 1) after 334 ms; starting it again in 1 s
```

- **Before starting any child,** check that the four service ports can be bound on 127.0.0.1: bind each one and close it again. If one cannot be bound, exit with code 2 and one plain message. Name the port, the error (`EACCES` or `EADDRINUSE`), and the fix: set `SERVICES_BASE_PORT`. For `EACCES` on Windows, also name the `netsh` command above.
- **Every death line names its cause.** Keep the last few lines of each child's stderr. Skip Node's `ExperimentalWarning` and `(Use \`node --trace-warnings ...\`)` lines and the stack frames. Put the first error line in the message and in the details as `cause`. For example: "the services died (exit code 1) after 334 ms: Error: listen EACCES: permission denied 127.0.0.1:4500; starting it again in 1 s".
- **On Windows, show an exit code of 2^31 or more as signed.** A child killed with `Stop-Process` was logged as `exit code 4294967295`; it should read `exit code -1`.

## 2. Start nothing against services that are not up

After `READY_TIMEOUT_MS`, night-shift logged `child_not_ready` and started the traffic, the outage generator and the crew anyway. Every order then failed with `fetch failed`, and every outage hit a dead shop.
- Keep waiting until all four services answer `/health`. Log one line to the night log when the wait starts, and one each minute after, naming the last death's cause. Then start the others.
- Ctrl+C must still stop everything while it waits.
- Update the header comment and the README to match, and test it.

## 3. Route every outage outcome into the night log

An outage at `after-charge` on `ord_1_000049` logged `outage_started`, then nothing in the night log. Its worker finished the order before the crash point: `crash_point_not_reached` and then `order_escaped` (status DONE) are in `runs/outage.log` only. Route these into the night log too, with role chaos and a readable message:
- `crash_point_not_reached` and `order_escaped`: "the outage missed: order ord_1_000049 finished (DONE) before the kill at after-charge (plan e4ecd13944d8)";
- `outage_failed`, `disruption_failed` and `payments_restore_failed`, with their error.

## 4. The Morning Report must cover the shift that just ended

This is the most important point here. The bonus is for the Morning Report, and today a long night's report misses most of what happened.

**a. The night window.** Today:
- the night named `N` runs at `NIGHT_AT` on UTC date `N` (`schedulesAt`);
- a log line with no `night` field belongs to the night of its own UTC date (`isOfNight`);
- night-shift tags its chaos and supervisor lines with their UTC date;
- the sweep cycle's metadata names the night by its UTC date.

So with the default `NIGHT_AT=02:00`, night `2026-12-20` runs at 02:00 UTC on Dec 20. It reports only the two hours since 00:00 UTC. Everything from 02:00 UTC on Dec 19 to midnight was tagged `2026-12-19`, whose report was written at 02:00 UTC on Dec 19, before any of it happened. Those 22 hours are in no report.

Fix it with one rule, in one exported function used by all three places. A time belongs to the night whose run comes next after it. The night named `N` covers `[NIGHT_AT on N-1, NIGHT_AT on N)`. Apply it to:
- night-shift's chaos and supervisor lines;
- the sweep cycle's night;
- the clerk, for lines that name no night.

The night's own lines keep naming their night. When the clerk has no `NIGHT_AT`, it reads the same environment variable with the same default.

**b. The cycles' resurrections.** In my run the 30-minute cycles resurrected 2 orders ($89.99 and $38.97 protected). The report said "0 orders brought back" and "$0.00". During a real shift the cycles do almost all the resurrecting, and the night's own sweep finds what is left.
- Record every cycle's drain summary for its night: append to `morning/resurrect-cycles-<night>.jsonl`, or anything the clerk reads.
- The report's Resurrected section, money protected and by-class counts are then the night's own resurrect step plus every cycle of that night. Say both, for example: "5 orders brought back: 4 by the sweeps during the shift, 1 by the night's own sweep".
- Check that an order a cycle quarantined still reaches Purgatory.

**c. A test that crosses midnight UTC.** Use a virtual clock. Outages and cycle resurrections happen before and after 00:00 UTC, then the night runs at `NIGHT_AT`. Its report counts every outage and resurrection of that shift and none of the shift before.

## 5. "What went wrong" for a long night

In my report, "What went wrong" listed `child_restarted: restarted the services (pid 40236); restart 1` five times, once per restart, and never why. Over six hours that would be dozens of lines.
- List the deaths, not the restarts, grouped by child and cause, with the first and last time. For example: "**services** died 7 times, 03:29 to 03:31 IST: listen EACCES: permission denied 127.0.0.1:4500".
- In "Time of death", count the outages by outcome. For example: "4 outages: 3 killed a legacy worker mid-job, 1 missed (the order finished first)".
- Put every `double_picked` order in "What went wrong", with its order id, as two legacy workers on one order.
- Snapshot test both, through the coroner renderer.
