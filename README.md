# AFTERLIFE

**A night crew that resurrects crashed background jobs on evidence, not hope.**

> 03:12 AM. The order worker dies. The customer was charged, the order is stuck in `PROCESSING`, and the job log says `SUCCESS`.
> Restart it and you charge them twice. Leave it and you lose the order.

AFTERLIFE is a team of AI agents that takes the night shift for the most dreaded on-call chore there is: cleaning up after background jobs that died halfway through. Every night it

1. **finds the dead**: jobs stuck in `PROCESSING` after a crash or outage,
2. **investigates each one** against independent evidence (payment receipts, inventory reservations, shipments, the email outbox, audit logs),
3. **resurrects what it can prove**, quarantines what it can't, and never repeats work that already happened,
4. **crash-tests every job** by killing it at every step and counting duplicate charges, lost work and broken invariants,
5. **hands every fix to Tirion** and merges nothing until SonarQube passes it,
6. **leaves a Morning Report** of what died, what came back and what needs a human.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with **Tirion** (Sonar's coding agent), **SonarQube Cloud** and **Omega** (Future AGI's agent framework).

## Status

Work in progress during the hackathon (Dec 17–23, 2026). This README grows with the project.

## The crew

| Agent | Job |
| --- | --- |
| Coroner | Sweeps for stuck jobs, gathers evidence, classifies each one with a fixed rule table, writes the Recovery Manifest |
| Resurrector | Fences each order and starts a durable Omega workflow from the confirmed state |
| Chaos Lab | Kills every job at every named crash point and checks the business invariants |
| Surgeon | Hands each unsafe job to Tirion to port or fix, then opens a pull request |
| Gatekeeper | Reads the SonarQube quality gate and sends findings back to Tirion until it passes |
| Night Clerk | Writes the Morning Report |

## Principles

- **No exactly-once claims.** External calls are at-least-once; AFTERLIFE makes them safe with idempotency keys, a journal of recorded results and look-before-you-act steps.
- **Rules decide, models explain.** Recovery decisions come from a fixed rule table. The model only writes the explanation.
- **"Not found" is not "never happened".** Missing evidence means wait and recheck, or quarantine for a human.
- **Tirion is the crew's only hands.** The agents have no file-writing tool of their own.
- **SonarQube is the merge authority.** The quality gate can't be weakened by the crew.

## How it's built

Every module starts as a spec in [`docs/tasks`](docs/tasks), is written by **Tirion** from that spec (run headless by [`scripts/tirion-task.ps1`](scripts/tirion-task.ps1), with [`AGENTS.md`](AGENTS.md) in force), and is checked by **SonarQube Cloud** before it lands. Tirion's receipt for every build session is kept in [`docs/build-log`](docs/build-log).

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for how the shop, the crash harness and the crew fit together.

## The Surgeon (T09)

`crew/surgeon/operate.ts` hands a red job to Tirion, headless, as an Omega shell subagent, in its own worktree on the branch `night/<night>/<jobId>`. It then commits the fix, pushes the branch and opens a pull request with `gh` if none exists. Tirion's session is named `surgeon-<night>-<jobId>` and is opened with `--resume-existing`, so a crew killed mid-surgery continues the same conversation. Every step looks before it acts, so a restart never commits twice or opens a second pull request.

Settings: `TIRION_BIN` (default `tirion`; a `.ts` path runs through Node), `TIRION_HOME` (default `~/.tirion`), `TIRION_PASS_ENV` (comma-separated variables passed to Tirion, such as provider keys; on Windows also `SystemRoot,USERPROFILE,APPDATA,LOCALAPPDATA`), `TIRION_TIMEOUT_SECONDS` (default 3600), `TIRION_EXTRA_ARGS` (a JSON array of strings appended to Tirion's arguments, default none), `AFTERLIFE_GIT_REMOTE` (default `origin`), `AFTERLIFE_BASE_BRANCH` (default `main`) and `GH_BIN` (default `gh`). The crew's own state under `.afterlife/`, the task file included, is never committed, whether or not `.gitignore` lists it. The tests use `crew/surgeon/fake-tirion.ts`, which takes the same flags and applies a known patch from `crew/surgeon/fixtures/`.

Where Tirion's shell tool hangs (as it does on some Windows machines), turn it off with `TIRION_EXTRA_ARGS='["--deny-tool","shell"]'`. The task file then tells Tirion that it cannot run commands, and that the Gatekeeper runs `npm test` and the crash matrix after the surgery. A value that is not a JSON array of non-empty strings stops the Surgeon with an error before it does anything.

**Manual check against the real Tirion (not done yet; a person runs it):** on a throwaway base branch with `gh` signed in, run

```sh
node --input-type=module -e "import { readFileSync } from 'node:fs'; import { operate } from './crew/surgeon/operate.ts'; const job = JSON.parse(readFileSync('crew/surgeon/fixtures/legacy-job.json', 'utf8')); console.log(await operate({ night: '2026-12-18', job, repo: '.' }));"
```

with `AFTERLIFE_BASE_BRANCH` set to that branch and `TIRION_PASS_ENV` naming your provider variables. It should print `{ branch, prNumber, sessionId, outcome, costUsd }` and open one pull request. Running it again should reuse the same pull request.

## AI tools used

- **Tirion** (Sonar): the main tool this project is built with.
- **Claude Code** (Anthropic): planning, research and review.

## License

[Apache-2.0](LICENSE)
