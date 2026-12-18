# T11 review, round 1

Reviewer: Claude Code. The night works. I made a real night: services up, traffic at 60 orders a minute and an outage every 10 seconds for 75 seconds, which left 2 orders stuck by real `SIGKILL`s. Then I ran `node crew/run-night.ts --night 2026-12-18` keyless. It finished all 6 steps in 1 min 56 s:

```
20:54:56  coroner  swept the shop: 2 orders in the Recovery Manifest (RESUME 2)
20:54:56  resurrector  resurrected 2 orders (RESUME 2); skipped 0, failed 0, dead-lettered 0; $115.97 of duplicate charges avoided
20:56:06  chaos-lab  ran 21 crash cells: legacy red at 7 crash points, naive-omega red at 2 crash points, afterlife-omega green
20:56:13  surgeon  handed naive-omega (red at 2 crash points) to Tirion, who ended completed; opened pull request #1 from night/2026-12-18/naive-omega
20:56:47  gatekeeper  pull request #1 merged in round 1: quality gate OK, crash matrix green and no blocking new issues
20:56:47  night-shift  the night shift is done: all 6 steps finished
```

Both resurrected orders end DONE, with exactly one charge and one shipment each, and the events `fenced`, `fulfilled`, `resurrected`. Running the night again logs "already finished". The real checkout was untouched. The tests pass: 68 of 68 for the crew. Fix these:

## 1. Type check

```
crew/night.test.ts(176,50): error TS2339: Property 'trim' does not exist on type 'never'.
```

`assert.deepEqual(written, [])` narrows `written` to `never[]`. Declare its type, or read the line without narrowing.

## 2. A keyless night must say it was keyless

The Morning Report from this night says "Pull request #1 ... merged" and bills "**surgeon operate_finished**: $1.23". Both are stand-ins: a file-based GitHub, the fake SonarQube, and the fake Tirion's default cost. A report that reads like a real merge and a real bill is not honest.

- Log the night's mode (`keyless` or `live`) on its first line and carry it into `NightFacts`, as `mode`. The coroner renderer opens a keyless report with one line, for example: "A keyless night: Tirion, SonarQube Cloud and GitHub were local stand-ins (`crew/keyless.ts`); no real pull request was opened." The surgery line then marks the pull request as a stand-in.
- In keyless mode the fake Tirion's cost is 0 unless `FAKE_TIRION_COST_MICROS` is set, so the bill shows no invented money.
- Give the bill human labels, for example "Tirion, the Surgeon on naive-omega", not "surgeon operate_finished".

## 3. "Red after: 0" claims too much

The Gatekeeper re-runs only the operated job's cells, on its branch. The report says "red before: 9 … Red after the Gatekeeper's re-run: 0", which reads as if all 9 were fixed. Report the before and after per job:
- "naive-omega: red at 2 before; 0 on its branch after the fix."
- "legacy: red at 7; not operated, because it is replaced by the AFTERLIFE port."

Test this.

## 4. One time zone for the people-facing times

`runs/night-shift.log` prints UTC (`20:54:56`), and the report prints IST. Add `AFTERLIFE_TZ`, an IANA name defaulting to `UTC`. Format the log's `HH:MM:SS` in it, and have the report use `MORNING_REPORT_TZ`, else `AFTERLIFE_TZ`. The JSON lines keep ISO UTC.

## No change needed

The report counts 0 outages because the outage generator logs to its own output. `night-shift.ts` (T13) will route those lines into the night log.
