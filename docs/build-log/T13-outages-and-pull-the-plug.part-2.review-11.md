# T13 part 2 review, round 11: the Morning Report accounts for every stuck order, and a cell that could not run is not red

Reviewer: Claude Code.

The qualifying run passed. Night-shift ran unattended and live for 6 hours 26 minutes, from 23:49 IST on Dec 19 to 06:15 IST on Dec 20. The evidence is in `runs/2026-12-20-live-shift/` (pull request #21).

- **Outages and rescues:** 15 outages killed a legacy worker mid-job, 13 orders were brought back, and Purgatory was empty by morning.
- **The night:** you fixed naive-omega, and pull request #20 passed CI, the SonarQube Cloud quality gate and the crash matrix in round 1.

Its Morning Report has two gaps a careful judge will find. Both are in what the report says, not in what the crew did.

## The fixture

I copied the night's own files, byte for byte, into `crew/clerk/fixtures/live-shift-2026-12-20/`:
- `morning/`: the manifest, the matrix, the night's resurrection and the cycles;
- `gate/2026-12-20-20.json`;
- `runs/night-shift.jsonl`.

Use them as they are; do not edit them.

`gatherFacts("2026-12-20", { morning, gate, runs }, 34 * 60_000)` on that folder renders, with the default renderer and `Asia/Kolkata`, exactly the report the night wrote: `runs/2026-12-20-live-shift/morning/2026-12-20.md`. The night's `NIGHT_AT` was 00:34 UTC, hence the 34 minutes. Every example below comes from that fixture.

## 1. A stuck order that no sweep has judged yet is missing

**What happened.** The night's lines hold 14 `order_stuck` lines (role `chaos`, field `order_id`) and one `double_picked` line, for `ord_1_001127`. The second legacy worker finished that order, so it was never stuck.

- **13 of the 14 were brought back.** Every one is in the night's resurrection or the cycles' records.
- **`ord_1_001420` was not:**
  - It got stuck at 05:44:17 IST.
  - The night's sweep ran at 06:04:40 IST, 20 minutes later.
  - The Coroner calls an order stuck only after `CORONER_STUCK_AFTER_MS`, 30 minutes by default, so the sweep did not find it.
  - The next cycle would have taken it, but the shift was stopped first.

**What the report says.** Nothing about it.
- A reader adding up "15 outages" and "13 orders brought back" cannot tell where the other two went.
- "Nobody in purgatory. Enjoy your coffee." and the short version's "Nobody needs you." read as all clear while an order is still stuck.

**The fix**, in the Clerk (`crew/clerk/facts.ts`, `crew/clerk/renderers/coroner.ts`), from the crew's own files only:

1. **Find the orders not swept yet.** These are orders an `order_stuck` line of the night names (by `order_id`) that the crew has no word on. "Word" means any of these:
   - brought back by the night's resurrect step or by any cycle;
   - in Purgatory;
   - skipped, failed or dead-lettered by any of them.

   Put them in `NightFacts`: a new field, `unswept`. Each entry has the order id, when it got stuck, and the crash point when the line carries one. List them in the order they got stuck. Make it null when the night's log could not be read.
2. **Account for every outage in "Time of death."** Use the counts of `order_stuck` and `double_picked` lines, so the numbers add up to the outages. For example:

   > 15 outages: 15 killed a legacy worker mid-job, 14 left an order stuck and 1 order was finished by a second worker; 15 workers died on the table.

   Keep today's wording where those lines are missing, as in older logs and keyless tests without them.
3. **Name the unswept orders in "Resurrected"**, after the money line. Example:

   > Not swept yet: 1 order the outages left stuck. ord_1_001420, stuck since 05:44 IST, 20 minutes before the night's sweep at 06:04 IST; the Coroner calls an order stuck after 30 minutes, so the next sweep takes it.

   - **The night's sweep time:** take it from the night's `sweep_finished` line, else its `sweep_started` line. Leave the "minutes before" part out if neither is there.
   - **The threshold:** say it only when the night's `sweep_finished` line carries it. Add it there as `stuckAfterMs`, from `config.stuckAfterMs` in `sweepStep` (`crew/steps.ts`), so future nights do.
   - **Last night's log has no `stuckAfterMs`.** For it, end the sentence with "; the next sweep looks at it again." Do not guess a number.
   - **Several orders:** one line per order, as Purgatory lists its orders.
4. **Purgatory empty, but orders not swept yet.** Do not say "Enjoy your coffee." Say, for example: "Nobody in purgatory, but 1 order is still waiting for its sweep (see Resurrected)." Keep "Nobody in purgatory. Enjoy your coffee." for a night with nothing pending.
5. **The short version** says "Nobody needs you." only when nothing is pending. With unswept orders, say so in a few words, for example: "Nobody needs you; 1 order waits for its sweep."

## 2. A crash cell that could not run is called red

**What happened.** Two of the 21 matrix rows have `ok: false` and `error: "fetch failed"`: `afterlife-omega` at `after-email` and `legacy` at `before-done`. This laptop's loopback dropped the connection, so those cells never ran.

**What the logs and the report say.**
- **The Chaos Lab's line:** "afterlife-omega red at 1 crash point".
- **Autopsy:** "afterlife-omega: red at 1 (after-email)" and "red before: 10".
- **The short version:** "Red cells: 10 before".

The reference port broke no invariant; the cell never ran. "What went wrong" already lists both cells correctly as "could not run".

**The fix.** A row with `error` is "could not run", not red, wherever red is counted for a reader or for the Surgeon's choice:

1. **`crew/jobs.ts`:**
   - `redCount` counts only cells that ran and broke an invariant: `!row.ok && row.error === undefined`.
   - Add `couldNotRunCount`.
   - So `choosePatient` never hands Tirion a job whose only non-green cells could not run: nobody can fix a dropped connection in the job's code.
   - `triageReason` for such a job says so, for example: "none of its cells that ran is red; 1 could not run".
   - The non-operable branch of `noPatientReason` follows `redCount`.
2. **`crew/steps.ts`:** `probeSummary` and the probe's line name the cells that could not run. For example:

   > ran 21 crash cells: legacy red at 6 crash points and 1 could not run, naive-omega red at 2 crash points, afterlife-omega green and 1 could not run

   - The `red` field of `probe_finished` keeps its name with the new count.
   - Add `couldNotRun` by job.
   - The Surgeon's line "handed naive-omega (red at 2 crash points)" stays as it is.
3. **The Clerk's Autopsy:**
   - `JobAutopsy.redBefore` and `redPoints`, and `AutopsyFacts.redBefore`, leave out rows with `error`.
   - Add the cells that could not run, with their error, to both.
   - Render them, for example:

     > 21 cells in the crash matrix; red before: 8; 2 could not run.
     >
     > - **legacy**: red at 6 (after-reserve, ..., after-email); before-done could not run; not operated, because it is replaced by the AFTERLIFE port, not patched.
     > - **afterlife-omega**: green at the 6 crash points that ran; after-email could not run.

   - The short version's red count leaves them out too, and says how many could not run when there are any.
4. **Do not change the Gatekeeper.** Its crash-matrix check still blocks a pull request whose branch has a cell that could not run, because nothing proves that cell green. The Clerk's after count (`redAfter`) stays as the Gatekeeper counts it.

## 3. Tests

- **`crew/clerk/facts.test.ts`:**
  - the unswept orders: `order_stuck` orders minus every kind of word on them;
  - an order brought back by a cycle, one in Purgatory, and one skipped are not unswept;
  - a `double_picked` order is not unswept;
  - a stuck line of the next night is not counted;
  - null without a log;
  - the threshold is read from `sweep_finished` when the line carries it.
- **On the fixture:**
  - `unswept` is exactly `ord_1_001420`, stuck at 2026-12-20T00:14:17Z;
  - the Autopsy has 8 red cells before and 2 that could not run;
  - afterlife-omega has no red cell, and legacy has 6.
- **`crew/clerk/renderers/coroner.test.ts`:**
  - the "Time of death", "Resurrected", Purgatory and Autopsy wording above, with and without the threshold;
  - the old wording where the new lines are missing;
  - the short version.
- **A snapshot of the fixture's whole report.** Store it next to the other snapshots in `crew/clerk/fixtures/`, so a reader sees the report the night would have written with this fix.
- **`crew/jobs.test.ts`:**
  - `redCount` ignores rows with `error`, and `couldNotRunCount` counts them;
  - `choosePatient` skips a job whose only non-green cells could not run;
  - the triage reason for it.
- **`crew/steps.test.ts`:**
  - `probeSummary` with cells that could not run;
  - `sweepStep`'s output carries `stuckAfterMs`.
- **Existing snapshots and tests that change:** update only what the new wording or the new count changes, and say which in your summary.

## 4. README

If the README shows a Morning Report or describes its sections, bring that up to date. Otherwise add nothing.

## Checks I will run

- `npm run typecheck`, the changed test files, then the full suite on a quiet machine.
- Re-file the night of 2026-12-20 from the evidence with your change:
  - `ord_1_001420` should show up as not swept yet;
  - the Purgatory line should not say "Enjoy your coffee";
  - the Autopsy should say red before 8, 2 could not run, and afterlife-omega green at the 6 points that ran.
