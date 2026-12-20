# The live night shift, 2026-12-19 to 2026-12-20

AFTERLIFE's night shift ran unattended and live for 6 hours 26 minutes: from 23:49 IST on Dec 19 to 06:15 IST on Dec 20 (18:19 to 00:45 UTC). Nobody touched it while it ran.

- **All night:** the services took orders, the outage generator killed legacy workers, and the crew swept and rescued every 30 minutes.
- **06:04 IST:** the one live night ran:
  - **Tirion** operated on the broken job.
  - The Surgeon pushed a real branch and opened a real pull request.
  - **GitHub Actions and SonarQube Cloud** judged it.
  - The Night Clerk wrote the Morning Report for the whole shift.

This README, `SHA256SUMS` and `.gitattributes` were added afterwards. Every other file is copied byte for byte from the run, and `SHA256SUMS` lets you check that:

```sh
sha256sum -c SHA256SUMS
```

## How it ran

- **Code:** `main` at `75046d1`.
- **Command:**

  ```sh
  AFTERLIFE_LIVE=1 TIRION_BIN=<path to tirion.exe> TIRION_EXTRA_ARGS='["--deny-tool","shell"]' \
    NIGHT_CATCH_UP=off NIGHT_AT=00:34 OUTAGE_EVERY_MS=1200000 AFTERLIFE_TZ=Asia/Kolkata \
    node night-shift.ts
  ```

- **No night at the start:** `NIGHT_CATCH_UP=off` skipped the night whose window had begun before the shift started. The log says so at 23:49 IST, and `crew-state/scheduler-state.json` keeps the scheduler's `firstRun`.
- **One night at the end:** the night ran at `NIGHT_AT`, 00:34 UTC, 6 hours 15 minutes after the start, so it covers the whole shift.
- **Stopped:** a script stopped the run with `taskkill` 3 minutes after "the night shift is done", so the log has no closing line.

## What happened

| Time (IST) | What | Result |
|---|---|---|
| 23:49 | start | services, traffic, outage generator and crew up; the night of 2026-12-19 skipped |
| 00:12–06:13 | outages | 16 outages, about every 20 minutes. Each SIGKILLed a legacy worker mid-job. Three also took the payment service down for 10 minutes, and two made its search lag 20 minutes behind for 10 minutes. |
| 23:49–05:49 | sweeps | 13 sweep-and-resurrect cycles brought back 12 orders |
| 06:04 | sweep, resurrect | the night's own sweep brought back 1 more |
| 06:04–06:06 | probe | 21 crash cells: legacy red at 7 points, naive-omega red at 2, afterlife-omega red at 1 (a cell that could not run; see below) |
| 06:06–06:10 | operate | Tirion fixed naive-omega in session `sess_4601c1b54b8e8b46`. The fix makes the job look before it acts, send idempotency keys, and update its test. The Surgeon opened [pull request #20](https://github.com/bilal-feroz/AfterLife/pull/20). |
| 06:10–06:12 | gate | round 1: CI `test` passed, the SonarQube Cloud quality gate was OK, and the crash matrix was green on the branch. `AFTERLIFE_MERGE=human` left the merge to a person, with the label `ready-for-human`. |
| 06:12 | report | the Morning Report, `morning/2026-12-20.md` |

Tirion's estimated cost was $1.57, covered by the Claude plan; no API charge.

### The orders

The night's report counts 15 outages. The 16th came at 06:13, after the night, so it belongs to the next one.

- **Stuck:** of those 15 outages, 14 left an order stuck in PROCESSING. At 04:30 a second legacy worker had picked the same order, and it finished the order.
- **Rescued:** 13 of the 14 were brought back, 12 to RESUME and 1 to SAFE_EXECUTE. The report puts the duplicate charges that never happened at **$1,537.72**.
- **Quarantined, then rescued:** `ord_1_000528` was quarantined at 02:49.
  - The payment service was down then (outage 6), so the Coroner could not check the charge, and it left the order to a person rather than guess.
  - The next sweep, at 03:19, found the payment service back, confirmed the order and resumed it.
  - So Purgatory was empty by morning.
- **Not rescued:** `ord_1_001420` was stuck at 05:44 and was only 20 minutes old at the night's sweep.
  - A sweep counts an order as stuck after 30 minutes (`CORONER_STUCK_AFTER_MS`), so the night left it for the next cycle, due at 06:34.
  - The run was stopped at 06:15, before that cycle, so the order is still stuck in this run.
  - The Morning Report does not mention it. That is a gap in the report, not in these logs. Tirion fixed it afterwards, and [the re-filed report](../2026-12-20-live-shift-refiled) names the order.

### The crash matrix

Two of the 21 cells could not run: `afterlife-omega` at `after-email` and `legacy` at `before-done`. Both failed with `fetch failed`.
- **Cause:** this laptop's loopback dropped about 1 connection in 10 that night.
- **How it shows:** the matrix counts a cell that could not run as red. That is why the report shows the reference port red at 1. It also lists both cells under "What went wrong". The fixed Night Clerk counts them apart from red: see [the re-filed report](../2026-12-20-live-shift-refiled).
- **The gate's own run:** the matrix the Gatekeeper ran on pull request #20's branch was green.

## The files

- `night-shift.log` and `night-shift.jsonl`: the shift, readable and as JSON.
- `night-shift.stdout.jsonl` and `night-shift.stderr.txt`: night-shift's own start-up output.
- `services.log`, `traffic.log`, `outage.log` and `crew.log`: each child process's log.
- `morning/`: the Morning Report (`2026-12-20.md` and `.html`) and what it was built from:
  - the Recovery Manifest;
  - the crash matrix;
  - the night's resurrection;
  - every sweep cycle's resurrection.
- `crew-state/`: the crew's own records, copied from `.afterlife/`:
  - `night-2026-12-20-checkpoints.jsonl`: the Omega workflow checkpoints the night wrote as it went;
  - `night-2026-12-20-finished.json`: the night's finish record;
  - `surgeon-2026-12-20-naive-omega.json`: the Surgeon's record of Tirion's session and the pull request;
  - `gate-2026-12-20-20.json`: the Gatekeeper's record of its round;
  - `scheduler-state.json`: every sweep cycle and the night as the scheduler queued and finished them, plus its `firstRun`.
