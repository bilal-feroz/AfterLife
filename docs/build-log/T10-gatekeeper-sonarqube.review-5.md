# T10 review, round 5: the first live night, and a red CI the Gatekeeper never saw

Reviewer: Claude Code. On 2026-12-19 I ran the first live night, using the real Tirion, `gh` and SonarQube Cloud:

```
AFTERLIFE_LIVE=1 MATRIX_POINTS=after-charge-before-ack node crew/run-night.ts --night 2026-12-19
```

The loop worked end to end:
- The Chaos Lab found `naive-omega` red.
- The Surgeon handed it to the real Tirion (session `sess_f2778e3ac4e464e2`, $1.72). Tirion fixed the charge and the shipment with look-then-act and idempotency keys.
- The night opened pull request #9.
- Your code checked it: quality gate OK on SonarQube Cloud, the crash matrix green on the branch, no blocking new issues.
- It labelled the PR `ready-for-human`, because `AFTERLIFE_MERGE=human`.

**But CI failed on pull request #9.** GitHub's `test` check:

```
✖ naive-omega is red only where an effect lands before its checkpoint: it charges or ships twice
```

The Gatekeeper never looked at CI. With `AFTERLIFE_MERGE=auto` it would have merged a pull request with a failing test. The project promises that nothing merges until the checks pass, so this is the most important fix left.

Tirion predicted the failure in its own summary. It could not fix the test, because the test sits in `chaos/matrix.test.ts`, which the Surgeon does not let it touch (`crew/jobs.ts` gives naive-omega only its job file and its own test file). Fix both:

## 1. The Gatekeeper reads every check on the head commit

- **Wait for the checks.** Wait until every check on the pull request's head commit has finished: GitHub check runs and commit statuses alike, SonarCloud's included (`gh pr checks <n> --json name,state,bucket,link`, or the REST API through `gh api`). The wait has a timeout setting with a safe default. A check still pending at the timeout is a blocking finding: "CI did not finish within N minutes".
- **A check that did not pass blocks the merge.** Failed, cancelled and timed out all count. It goes into the verdict like a failing quality gate condition.
- **The fix prompt gets a `## CI` section.** List each check that did not pass, with its link. For a GitHub Actions run, include the failing test lines from `gh run view <run-id> --log-failed`: timestamps stripped, `✖` / `not ok` lines and the assertion messages kept, at most about 40 lines.
- **`AFTERLIFE_MERGE=auto` merges only when every check passed**, and with `--match-head-commit`.
- **Say the CI result everywhere the night does.** The night log line, the Gatekeeper's PR comment and the Morning Report's Surgery line all state it. For example: "pull request #9 red in round 1: CI failed (test: 1 failing test), quality gate OK, crash matrix green".
- **Keyless mode needs a stand-in CI** next to the stand-in GitHub. Run it in the worktree:
  - `npm run typecheck`;
  - `node --test` on the operated job's own test files (the `.test.ts` entries of its `files` in `crew/jobs.ts`).

  Report its result as a check named `test (local stand-in)`. Do **not** run the whole `npm test` there: it holds the pull-the-plug drill, which runs a keyless night, which would run the stand-in CI again.
- **Tests:**
  - a failed check makes the verdict red and puts the failure lines in the prompt;
  - a check still pending at the timeout makes it red;
  - auto-merge refuses a failed check;
  - the stand-in CI runs only the job's own tests.

## 2. A job's own expectations live with the job

Move the test `naive-omega is red only where an effect lands before its checkpoint: it charges or ships twice` from `chaos/matrix.test.ts` to `shop/jobs/durable/fulfil-order.naive.test.ts`, a file the Surgeon may give Tirion. A surgery that fixes the job can then update its own expectation in the same pull request. Keep the assertions exactly as they are on main: main's naive port stays red at those two crash points. That contrast is what the crash matrix shows.

`chaos/matrix.test.ts` keeps its tests of the matrix itself, on legacy and afterlife-omega.

## 3. Check it on pull request #9

Pull request #9 is still open, and its CI is red. Once this round is in, the Gatekeeper's verdict on it must be red, with that failing test in the fix prompt. I will run that check, so say how to run the Gatekeeper on an existing pull request.
