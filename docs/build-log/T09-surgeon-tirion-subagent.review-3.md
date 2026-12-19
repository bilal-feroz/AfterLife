# T09 review, round 3: a kill inside `operate` leaves a worktree the resumed step cannot use

Reviewer: Claude Code. The pull-the-plug drill (`node pull-the-plug.ts --step operate`) killed the crew's whole process tree 5 seconds after "step 4 of 6, operate: started". The Surgeon was then inside `git worktree add`. On restart the night picked up again from step 4, and operate failed at once:

```
00:11:15  surgeon  step 4 of 6, operate: failed: git rev-parse --abbrev-ref HEAD exited with 128: fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.
```

The night never finished. `ensureWorktree` (`crew/surgeon/git.ts`) only checks whether `<path>/.git` exists. The killed `git worktree add` had already written `.git`, but not a checkout HEAD resolves. The resumed step trusts that half-made worktree.

AGENTS.md says that the step running when the process died runs again on resume, so it must be safe to repeat. Fix it:

## 1. A half-made worktree is removed and made again

When `<path>` exists, run `git rev-parse --abbrev-ref HEAD` in it, and treat a failure as "not a worktree yet". Do not throw. Then:
- run `git worktree remove --force <path>`, ignoring its failure;
- delete the folder if it is still there;
- run `git worktree prune`;
- add the worktree again, on `branch` if it exists, else new from `base`.

On Windows, a killed git can also leave `.git/worktrees/<name>/index.lock` or `.git/index.lock`, and the next `git worktree add` then fails. If one is older than the kill, meaning no git process is running in that worktree, remove it before adding again. Log every repair as one JSON line naming the path and what was removed.

The case that throws today, an existing worktree on another branch, keeps throwing. That one is a real conflict, not a crash leftover.

## 2. Check the rest of `operate` for the same thing

Read `operate.ts` for every effect that a kill can leave half done, and say in your summary what happens to each one on a repeat:
- the task file;
- Tirion's session (`FileSubagentSessionStore`);
- the commit;
- the push;
- the pull request.

## 3. Tests

- A unit test with a fake `exec`: `.git` exists, but `rev-parse` fails. The worktree is removed, pruned and added again.
- A real-git test in a temp repo: make a worktree, then break it the way a kill does (delete its `HEAD` from `.git/worktrees/<name>/`, or leave only the `.git` file). `ensureWorktree` must repair it.
- A test for the stale lock file.

I will run `node pull-the-plug.ts --step operate` again after your fix. It must pass.
