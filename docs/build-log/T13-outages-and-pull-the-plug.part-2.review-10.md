# T13 part 2 review, round 10: let a shift start without running a night at once

Reviewer: Claude Code.

The first live night shift since round 9 worked end to end. Night-shift started live at 23:12 IST on Dec 19. The Chaos Lab found naive-omega red at 2 crash points, and Tirion fixed it. The Surgeon opened pull request #17, and the Gatekeeper passed it in round 1: real CI and SonarQube Cloud were green and the crash matrix was green. The PR is labelled ready-for-human. The night was done 10 minutes after the start.

One thing stands between this and the qualifying run.

## 1. The problem: a shift always runs a night the moment it starts

`schedulesAt` (`crew/scheduler.ts`) makes the current window's night due from the window's start, so the first tick of a fresh scheduler runs it at once. For a long shift started in the evening, that is wrong twice over:

1. **The night runs first, with nothing to report.** The night that covers the shift's outages and rescues comes only at the next `NIGHT_AT`, which can be up to 24 hours later. For a 6-hour shift, the only full night is the empty one at the start.
2. **Tonight, it runs the night of 2026-12-19, and that name is taken.** `night/2026-12-19/naive-omega` is the branch of pull request #9, an early live test from before the job's own test moved next to it. The Surgeon reuses the pull request of its branch by design (`ghPullRequests.find`, `--state all`). Every start before 00:00 UTC tonight names its current night 2026-12-19, whatever `NIGHT_AT` is.

## 2. The fix: `NIGHT_CATCH_UP`

A new setting for the scheduler, `NIGHT_CATCH_UP`:

- **`on`, the default:** exactly today's behaviour, so a judge who runs `node night-shift.ts` still sees a night at once.
- **`off`:** a night whose window had already begun when this scheduler first ran is skipped. The first night runs at the next `NIGHT_AT`.
- **Anything else** is a `RangeError` naming the setting, at start-up. Read it in `schedulerConfigFromEnv`.

**It must survive a restart.** A crash and restart in the middle of a shift must neither skip a night it should run nor run the skipped one. So:

1. Record when the scheduler first ran, once, in its state file (`.afterlife/scheduler/state.json`, temp file then rename, as now). Keep that record across restarts and never overwrite it.
2. While the current window is the one that had begun at that first run, and `NIGHT_CATCH_UP=off`, the night is not due.
3. From the next window on, the night is due exactly as today, and the queue port's key still runs each night at most once.
4. A state file written before this change has no such record. Treat it as catch-up on, so an existing crew's behaviour does not change.

**Say so in the logs.** When the scheduler skips the start window's night, it logs one JSON line, `night_skipped`, with the night, `NIGHT_CATCH_UP`, and when the next night runs (ISO time). Log it once, not on every tick, and not again after a restart that finds the record already there.

Night-shift carries this line into the night's log (`runs/night-shift.log` and `.jsonl`), the way it carries the crew's other lines. That way a reader of the log sees why no night ran at the start. For example:

```
the night of 2026-12-19 is skipped: its window had begun before the shift started (NIGHT_CATCH_UP=off); the next night runs at 06:15 IST
```

Night-shift passes `NIGHT_CATCH_UP` to the crew unchanged; it sets no default of its own.

Do not change how nights are named (`crew/night-window.ts`), how sweep cycles are scheduled, or anything in the Surgeon or the Gatekeeper.

## 3. Tests

- `crew/scheduler.test.ts`:
  - with `off`, the first tick inside a window queues no night;
  - the first tick of the next window queues that night, once;
  - a restart inside the start window still queues none, and does not log `night_skipped` again;
  - a restart in a later window queues that window's night as today;
  - a state file without the record behaves as catch-up on;
  - with `on` and unset, behaviour is unchanged;
  - a bad value is refused with a `RangeError`;
  - sweep cycles run as before in every case.
- `night-shift.test.ts`: a `night_skipped` line from the crew shows up in the night's log, readable as above.

## 4. README

In the night-shift section, add one line: `NIGHT_CATCH_UP=off` starts a shift without running the current window's night at once, so its first night comes at `NIGHT_AT` and covers the whole shift.

## Checks I will run

- `npm run typecheck`, the changed test files, then the full suite on a quiet machine.
- A short live-free check: start night-shift keyless with `NIGHT_CATCH_UP=off` and `NIGHT_AT` a few minutes ahead. No night should run at the start, `night_skipped` should appear in the night's log, and the night should run at `NIGHT_AT`.
