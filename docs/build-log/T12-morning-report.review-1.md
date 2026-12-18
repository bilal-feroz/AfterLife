# T12 review, round 1

Reviewer: Claude Code. `npm run typecheck` passes. The clerk's tests: 74 of 75 pass.

I also ran the report script on real files from tonight's checks: the Coroner's manifest from 15 orders left by real kills, the crash matrix from `morning/matrix-latest.json`, and a four-line night log. There was no Resurrector summary and no gate record. The report was honest. It named both missing files under "What went wrong", fell back to `matrix-latest.json` and said so, and invented nothing. The split into facts and renderer is what I asked for. Four things to fix.

## 1. The failing test

```
✖ crew/clerk/voice.test.ts:105 keeps the renderer's text when the model says nothing, says too much or fails
  AssertionError: The input did not match /^the model answered nothing$/. Input:
  'the model call failed: The model returned no user-visible content during turn 1.'
```

Omega 1.5.0 treats an empty answer as a failed call: it rejects with "returned no user-visible content". The behaviour is right, because the renderer's text is kept. Report it as "the model answered nothing" in both cases (an empty answer, and this rejection), so the log line tells a reader what happened. Keep the test's expectation.

## 2. Event details in "What went wrong"

`detailText` only reads `error`, `reason` and `message`. A restart line like `{"role":"crew","event":"resumed","message":"picked up again from step 3 of 6"}` prints fine. Also read `detail` when it is a string, because the outage generator and older lines use it. And make sure a resumed night says which step it resumed from.

## 3. The bill's dollars

`Total: $0.0000.` reads like a bug. Show two decimals, and "under $0.01" for any amount above zero and below a cent. Do the same for each line of the bill.

## 4. The night's time zone

The night runs in India (IST), and the report says `21:00 UTC`. Add `MORNING_REPORT_TZ` (an IANA name, default `UTC`), format every time in the report with `Intl.DateTimeFormat` in that zone, and print the zone's short name, for example `02:30 IST`. Test it with `Asia/Kolkata`. The facts keep ISO times, and only renderers format them.

## For later, no change now

The night log will come from the night workflow (T11) and `night-shift.ts` (T13). They will write `role`, `event` and `message` and route the outage generator's `outage_started` and `worker_killed` lines into `runs/night-shift.jsonl`. Your `OUTAGE_EVENTS` and `WORKER_DEATH_EVENTS` already match those names.
