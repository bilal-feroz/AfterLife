# T09: The Surgeon: Tirion as the crew's only hands

## Goal

When the Chaos Lab finds a job that breaks an invariant, hand the fix to Tirion, headless, under Omega's supervision, in a way that survives the crew being killed mid-surgery.

## Build

1. `crew/surgeon/task-file.ts`: `writeTaskFile({ job, failingPoints, invariants, specPath })` writes a Markdown task for Tirion: what broke (the matrix rows), the invariant it must restore, the files it may touch, and "run `npm test` and the crash matrix for this job before finishing". Deterministic output for the same input.
2. `crew/surgeon/tirion.ts`: a Tirion profile built with `createShellSubagentProfile`:
   - command: `TIRION_BIN` (default `tirion`),
   - args: `--prompt @<taskFile> --format result-json --access workspace --prompt-permission-mode fail-on-ask --timeout <s> --cd <worktree> --session-id <sessionId> --resume-existing`,
   - env: only `TIRION_HOME` and the provider variables named in `TIRION_PASS_ENV` (comma separated), passed through explicitly because the sandbox does not inherit the environment.
   The session id is deterministic: `surgeon-<night>-<jobId>`. Because Tirion reopens a session with the same id (`--resume-existing`), a crew that died mid-surgery continues the same conversation instead of starting over.
3. `crew/surgeon/operate.ts`: `operate({ night, job, repo })`:
   1. create or reuse branch `night/<night>/<jobId>` in a git worktree under `.afterlife/worktrees/`,
   2. write the task file,
   3. run Tirion through a `SubagentSupervisor` with a `FileSubagentSessionStore` under `.afterlife/subagents/`, and wait,
   4. parse the JSON result (`final_text`, `outcome`, `session_id`, `usage`); exit code 75 means "provider connection lost, safe to retry": retry up to twice,
   5. commit what Tirion changed with a message naming the job, the session id and the cost, push the branch, and open a pull request with `gh pr create` if none exists (look before acting: `gh pr list --head <branch>`),
   6. return `{ branch, prNumber, sessionId, outcome, costUsd }`.
   Every step checks whether its result already exists before doing it, so a restart never opens a second PR or commits twice.
4. `crew/surgeon/fake-tirion.ts`: a stand-in CLI with the same flags and JSON shape for tests and keyless demos. It applies a known patch from a fixtures folder.

## Tests

Using the fake: a full operation; a crash after the PR was opened and a re-run that reuses the PR; exit code 75 retried; a task file snapshot.

## Done when

`npm test` passes, and `operate` against the real Tirion on a throwaway branch opens a PR (manual check, documented in the README).
