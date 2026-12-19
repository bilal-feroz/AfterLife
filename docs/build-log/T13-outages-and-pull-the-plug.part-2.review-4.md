# T13 part 2 review, round 4: a drill every judge can run, on any step and any machine

Reviewer: Claude Code. Since round 3 I ran the drill at every step the README offers.

**What passed:**
- `--step probe` and `--step gate`.
- `--step operate`, after a fix to the Surgeon. The drill found a real bug there: a kill inside `git worktree add` left a half-made worktree, and the resumed step failed on it. That fix is on main now (pull request #11).

Two things make the drill fail for reasons that are not the crew's:

## 1. A fast step cannot be drilled: hold the crew inside it

`--step report` failed:

```
>>> 00:48:59  SIGKILL to the crew's process tree (pid 38576), between steps; 9 checkpoints were on disk
[FAIL] the kill landed between steps, not inside report
```

The README warns that `sweep`, `resurrect` and `report` can finish before the kill lands. But a judge who tries `--step report` sees FAIL, and reads it as AFTERLIFE failing. Make every step drillable:

- **The hold.** Add a hold inside a step to the night, next to `AFTERLIFE_NIGHT_CRASH_AT` (`crew/night.ts`). With `AFTERLIFE_NIGHT_HOLD_IN=<step>`, the crew writes the step's `started` line, then prints one marker line (`{"nightHold":"<step>","pid":…}`) and waits, before the step does any work. Only the drill sets it, and only on the first crew run, never on the restart.
- **When the drill uses it.** For `sweep`, `resurrect` and `report` it uses the hold by default, kills while held, and its report says so plainly: "the crew was held at the start of report, so the kill lands inside it; the step had done none of its work". For `probe`, `operate` and `gate` it keeps killing mid-work, as now: a kill mid-work tests more. Add `--hold` and `--no-hold` to choose either way for any step.
- **The checks.** The verdict checks stay the same. The killed step started twice and finished once, no finished step ran twice, the night finished, and every invariant holds.

## 2. Setup must not fail on one escaped outage

On this machine, fresh Node processes sometimes cannot connect to 127.0.0.1 for a few minutes: `connect ETIMEDOUT` after about 370 ms, for 55 of 150 tries in one window. `curl` never failed. During one such window the drill stopped before the night:

```
FAIL: the drill could not run: outage 2 left no stuck order: order_escaped
```

The legacy worker had ended `ord_13_000003` FAILED before its crash point. Seeded the same way, that order was killed properly in every other run. Make setup survive it:

- **Retry the outage.** When an outage leaves no stuck order, try another one for that crash point, up to 3 more times. List the escaped outages in the report ("outage 2 escaped: the order ended FAILED before after-shipment"). Fail setup only when every try escaped.
- **Say why.** `order_escaped` and `crash_point_not_reached` carry the worker's own reason: the `error` of its last `order_finished` line, for example "fetch failed". These events come from `chaos/outage.ts`, and the night log shows the reason too.
- **Retry the drill's own reads.** The status and invariant checks are reads, so retry them on a connection error (`ETIMEDOUT`, `ECONNREFUSED`, `ECONNRESET`) up to 3 times with a short backoff. Do not retry anything that writes.

## 3. Tests

- The hold: the marker is printed and the step's work has not started; a run without the variable is not held.
- The drill's choice of hold or kill mid-work for each step, and the flags.
- An escaped outage is retried, and setup still passes.
- The worker's reason reaches `order_escaped`.
- A read retried after `ETIMEDOUT`.

I will run `--step sweep`, `--step resurrect` and `--step report` afterwards, and each must pass.
