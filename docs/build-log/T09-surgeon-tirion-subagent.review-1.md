# T09 review, round 1

Reviewer: Claude Code. `npm run typecheck` passes. `npm test`: 142 tests, 138 pass, **4 fail**.

## 1. `git add` fails whenever `.afterlife` is gitignored (4 failing tests)

`commitAll` in `crew/surgeon/git.ts` runs:

```
git add -A -- . :(exclude).afterlife
```

The repo's `.gitignore` already ignores `.afterlife/`. Git refuses an explicit pathspec that names an ignored path and exits 1:

```
Error: git add -A -- . :(exclude).afterlife exited with 1: The following paths are ignored by one of your .gitignore files:
.afterlife
hint: Use -f if you really want to add them.
    at mustSucceed (crew/surgeon/exec.ts:56:11)
    at async commitAll (crew/surgeon/git.ts:94:3)
    at async ensureCommitted (crew/surgeon/operate.ts:298:18)
    at async operate (crew/surgeon/operate.ts:369:18)
```

Failing tests, all in `crew/surgeon/operate.test.ts`:

- line 105: runs a full operation: worktree, task file, Tirion, commit, push, pull request
- line 151: reuses the pull request after a crash right after it was opened (fails with the same git error instead of the expected `/crew killed/`)
- line 171: retries exit 75 up to twice
- line 188: gives up after the third lost connection, and a restart resumes the same session

Fix it so the crew's state is never staged, whether or not `.afterlife` is in `.gitignore`. For example, stage with a plain `git add -A`, then check `git diff --cached --name-only` and unstage anything under `.afterlife/`. Add a test where the repo's `.gitignore` lists `.afterlife/` (the real repo does) and one where it doesn't.

## 2. Let the night crew pass extra Tirion flags

On this Windows machine Tirion's shell tool hangs: every command it starts stays suspended, so a headless run waits for timeouts instead of working. The crew's Gatekeeper runs the tests and the crash matrix itself, so the Surgeon must be able to start Tirion with its shell tool turned off.

Add `TIRION_EXTRA_ARGS`: a JSON array of strings appended to Tirion's arguments, for example `["--deny-tool","shell"]`. An invalid value must fail loudly with a clear message, not be ignored. Document it in the README's Surgeon section, and test it in `tirion.test.ts`.

When the extra args deny the shell tool, the task file must not ask Tirion to run commands it can't run. In that case, say instead that the Gatekeeper runs `npm test` and the crash matrix after the surgery. Snapshot both versions of the task file.

## Everything else

The rest reads well: steps look before they act, the session id is deterministic, the env passed to Tirion is explicit, and the fake is faithful. Keep it as it is.
