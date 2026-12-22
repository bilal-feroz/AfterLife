# AFTERLIFE

[![CI](https://github.com/bilal-feroz/AfterLife/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bilal-feroz/AfterLife/actions/workflows/ci.yml?query=branch%3Amain)
[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=bilal-feroz_AfterLife&metric=alert_status)](https://sonarcloud.io/project/overview?id=bilal-feroz_AfterLife)

**A night crew that resurrects crashed background jobs on evidence, not hope.**

> 00:45 IST, on the live night shift. An outage kills the order worker just after it charged the customer's card, and order `ord_1_000225` is stuck in `PROCESSING`.
> Restart it and you charge them twice. Leave it and you lose the order.
>
> (Two real lines from [that night's log](runs/2026-12-20-live-shift/night-shift.log). The crew brought the order back at 01:19.)

AFTERLIFE is a team of AI agents that takes the night shift for the most dreaded on-call chore there is: cleaning up after background jobs that died halfway through. Every night it

1. **finds the dead**: jobs stuck in `PROCESSING` after a crash or outage,
2. **investigates each one** against independent evidence (payment receipts, inventory reservations, shipments, the email outbox, audit logs),
3. **resurrects what it can prove**, quarantines what it can't, and never repeats work that already happened,
4. **crash-tests every job** by killing it at every step and counting duplicate charges, lost work and broken invariants,
5. **hands every fix to Tirion** and merges nothing until SonarQube passes it,
6. **leaves a Morning Report** of what died, what came back and what needs a human.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with **Tirion** (Sonar's coding agent), **SonarQube Cloud** and **Omega** (Future AGI's agent framework).

## Judges: start here

**Pull the plug yourself.** It takes about three minutes and needs no keys or accounts, only git and **Node.js 22.18 or later** (check with `node --version`):

```sh
git clone https://github.com/bilal-feroz/AfterLife
cd AfterLife
npm ci
node pull-the-plug.ts
```

It SIGKILLs the crew in the middle of a night, starts it again, and ends with `PASS` or `FAIL` and one line per check. CI runs the same drill on Linux, macOS and Windows, on every pull request and every push to `main`. [What it prints, and its options](#pull-the-plug-yourself).

**See what it did on its own:**

- **The unattended run, 6 h 26 min:** [the log](runs/2026-12-20-live-shift/night-shift.log) and [how it ran](runs/2026-12-20-live-shift).
- **The Morning Report:** [as filed at 06:12](runs/2026-12-20-live-shift/morning/2026-12-20.md), and [the same night re-filed](runs/2026-12-20-live-shift-refiled) after we found what it got wrong.
- **The fix Tirion made that night:** [pull request #20](https://github.com/bilal-feroz/AfterLife/pull/20), left open for a person to merge.

## What it shows so far

**A live night, unattended.** On the night of 19 December 2026 the crew ran live and alone for **6 hours 26 minutes**, from 23:49 to 06:15 IST. [The run](runs/2026-12-20-live-shift) keeps its logs byte for byte, with checksums, and its [Morning Report](runs/2026-12-20-live-shift/morning/2026-12-20.md).
- 15 outages killed legacy workers mid-order. 14 of them left an order stuck, and the crew's sweeps, every 30 minutes, brought 13 back.
- At 06:04 the Chaos Lab found `naive-omega` red at 2 crash points. Tirion fixed it in 4 minutes, at an estimated cost of $1.57, and the Surgeon opened [pull request #20](https://github.com/bilal-feroz/AfterLife/pull/20). CI and the SonarQube Cloud quality gate passed in round 1, and the Gatekeeper left the merge to a person.
- What did not go well is written down too. The report's "What went wrong" lists two crash cells that could not run and two workers on one order at 04:30. One order, stuck at 05:44, was too young for the night's sweep, and the run was stopped before the next one, so it is still stuck. The report as filed missed that order and counted the two cells that could not run as red. Tirion fixed both, and [the same night, re-filed](runs/2026-12-20-live-shift-refiled) from the same files, gets them right.

**The crash matrix.** Each job is killed with a real `SIGKILL` at each of 7 crash points, restarted the way its team would restart it, and checked against [seven business invariants](docs/ARCHITECTURE.md#invariants) (`node chaos/matrix-cli.ts`, about 90 seconds):

| Job | Red crash points | Duplicate charges | Duplicate shipments |
| --- | --- | --- | --- |
| `legacy`: the original job, restarted by its own retry script | 7 of 7 | $599.88 | 4 |
| `naive-omega`: a straight port to an Omega workflow | 2 of 7 | $99.98 | 1 |
| `afterlife-omega`: the saga AFTERLIFE ports to | **0 of 7** | **$0.00** | **0** |

Moving to a durable framework is not enough by itself. The naive port re-runs the step that was in flight when it died, and charges or ships twice whenever the reply was lost. The AFTERLIFE port looks before every effect and sends idempotency keys derived from business ids, so repeating a step is safe. It runs each step at least once, made safe by idempotency keys. The latest grid is in [`morning/matrix-latest.html`](morning/matrix-latest.html).

**The Coroner on real crashes.** The legacy worker was killed at every crash point, once with charges tagged with the order id and once without, plus one double charge from the legacy retry. All 15 stuck orders were classified as the rule table says:
- 6 RESUME: charged once, so only the remaining steps run.
- 2 SAFE_EXECUTE: never charged, so the job runs again with fresh keys.
- 1 RECONCILE: charged twice, so refunding the extra is proposed for a person to approve.
- 6 QUARANTINE: charged with no order id, so nobody can prove whose charge it is.

`crew/coroner/real-kills.test.ts` keeps this true.

**The Resurrector and a late worker.** A recovery takes a fencing token on the order, so a legacy worker that wakes up late can't change the order or put it back in the queue. The fence can't stop calls that worker makes to other services. The end-to-end test shows that honestly: with every service up, the late worker books a second shipment. The Coroner's next sweep, its aftercare, catches it and quarantines the order with the duplicate named. See [the fence's limits](docs/ARCHITECTURE.md#resurrector-never-two-workers-on-one-order).

**The Gatekeeper on its own pull request.** Before it was merged, the Gatekeeper's own checks judged [its own pull request](https://github.com/bilal-feroz/AfterLife/pull/2) against live SonarQube Cloud. The crew was not wired together yet, so the reviewer, Claude Code, ran them by hand:

| Round | Verdict | What it found |
| --- | --- | --- |
| 1 | Red | A regular expression that could backtrack |
| 2 | Red | 3 new reliability bugs, in the code Tirion wrote to fix round 1 |
| 3 | Green | Merged at the exact commit SonarQube analysed |

Each red round's fix prompt was written by the Gatekeeper's own code. The reviewer passed it on unedited, inside the review notes, to the same Tirion session.

**Status.** Built so far:
- the shop, its four services and the legacy job;
- the crash harness, the crash matrix, steady traffic and real outages;
- the Coroner, the Resurrector, the Surgeon, the Gatekeeper and the Night Clerk.

The night workflow runs the six agents in order and picks up again from its last checkpoint after a kill. `night-shift.ts` runs the shop, its outages and the crew all night, and `pull-the-plug.ts` lets you kill the crew yourself (below).

## Pull the plug yourself

You need Node.js 22.18 or later and git. On an older Node, `npm ci` stops with `Unsupported engine`, and running a `.ts` file fails with `Unknown file extension ".ts"`. From a checkout:

```sh
npm ci
node pull-the-plug.ts
node night-shift.ts
```

**`npm ci`** installs the pinned packages. No keys or accounts are needed for the rest.

**`node pull-the-plug.ts`** runs the drill, keyless, in about three minutes (most of it is the crash matrix). It never touches your checkout or its `.afterlife` state. It clones the checkout (its committed HEAD) into a new folder under your OS temp folder, links the clone's `node_modules` to yours, and removes the clone's `origin`. Then it runs everything in the clone. It prints, in order:

- the clone's path and commit, and the services' URLs (free ports);
- the stuck orders it left. Each comes from a real outage: `chaos/outage.ts` starts a real legacy worker and SIGKILLs it mid-job at a crash point. Each line names the crash point and the plan hash. No row is written by hand. Sometimes the worker finishes or fails the order before its crash point, and the order escapes. The drill then causes another outage at the same crash point, up to 3 more times. It lists each escape with the worker's own reason, for example `outage 2 escaped: order ord_13_000003 ended FAILED before after-shipment: fetch failed`;
- the crew's pid, while it waits for the keyless night (`crew/run-night.ts`) to be inside `probe`;
- the last lines of `runs/night-shift.log` before the kill, then a `>>>` line for the SIGKILL, which goes to the crew's whole process tree (`taskkill /T /F` on Windows), and how the kill was timed: mid-work, or with the crew held at the start of the step;
- the first lines after the restart, and the resume line, `picked up again from step 3 of 6`;
- a table of each step's started and finished lines in `runs/night-shift.jsonl` and its checkpoints in `.afterlife/night/<night>/checkpoints.jsonl`. Every step reads 1, 1, 1, except the killed one, which started twice;
- each stuck order after the night: its status, and how many of the seven invariants hold;
- `PASS` or `FAIL`, one line per check, and where the clone is.

It exits 0 only when the night finished, the killed step ran again, every step before it ran once, no finished step ran twice, and every invariant holds on the resurrected orders. The modules' JSON log lines go to stderr (`node pull-the-plug.ts 2> drill.jsonl` keeps the screen to the report).

Options:

- `--step <sweep|resurrect|probe|operate|gate|report>` (default `probe`)
- `--hold` holds the crew at the start of the step and kills it there; `--no-hold` kills it mid-work. By default `sweep`, `resurrect` and `report` are held, and `probe`, `operate` and `gate` are killed mid-work
- `--stuck <n>` stuck orders (default 3)
- `--night YYYY-MM-DD` (default today, UTC)
- `--clean` deletes the clone at the end

`MATRIX_POINTS=after-charge` makes the crash matrix, and so the drill, much shorter (PowerShell: `$env:MATRIX_POINTS='after-charge'; node pull-the-plug.ts`).

Every step can be drilled. On a small shop, `sweep`, `resurrect` and `report` are over in milliseconds, before a kill mid-work could land. So for those the drill sets `AFTERLIFE_NIGHT_HOLD_IN=<step>` on the crew's first run, never on the restart. The crew writes the step's `started` line, prints `{"nightHold":"<step>","pid":…}` and waits, before the step does any work. The drill kills it there, and the report says so: "the crew was held at the start of report, so the kill lands inside it; the step had done none of its work". For `probe`, `operate` and `gate` the kill lands as soon as the step's `started` line is in the log, with the step at work, which tests more. The checks are the same either way.

The drill's own checks of each order after the night are reads, so each is tried again, up to 3 times with a short backoff, after a connection error (`ETIMEDOUT`, `ECONNREFUSED` or `ECONNRESET`). Nothing that writes is ever tried again.

Without `--clean` the clone is kept for inspection, with its night log and its Morning Report. Its `node_modules` is a link to your checkout's, so delete it with `--clean` next time, or remove that link before you delete the folder. Windows PowerShell 5.1's `Remove-Item -Recurse` can follow a junction.

**`node night-shift.ts`** runs the whole night on this machine until you press Ctrl+C. It first checks that the four service ports can be bound on 127.0.0.1, and that none is one of the Fetch standard's bad ports (such as 6000 or 10080), which fetch refuses to connect to. If one fails either check, it starts nothing and exits with code 2, with one plain message on stderr naming the port, the error (`BAD_PORT`, `EACCES` or `EADDRINUSE`) and the fix: set `SERVICES_BASE_PORT` to another port. Windows reserves some port ranges (`netsh interface ipv4 show excludedportrange protocol=tcp` lists them), and binding inside one fails with `EACCES`. A service asked for a free port never lands on a bad one: on a machine whose dynamic port range starts low (`netsh int ipv4 show dynamicport tcp`), it lets such a port go and asks again. Then it starts four child processes that share one shop database (`SHOP_DB`, default `.afterlife/shop.db`):

- the services, on ports 4100 to 4103 (`SERVICES_BASE_PORT`). The other three start only once all four services answer `/health`, however long that takes. Night-shift writes a line to the night's log when the wait starts, and one each minute after it, naming the cause of the services' last death. Ctrl+C still stops everything while it waits;
- the traffic: 4 orders a minute (`ORDERS_PER_MINUTE`) and the legacy workers;
- the outage generator: one outage about every 45 minutes (`OUTAGE_EVERY_MS`; 300000 gives one about every 5 minutes). It picks the oldest PENDING order but does not claim it, so the traffic's workers often take that order while the outage's own worker is still starting. That worker then finds the order taken and leaves it alone, and only then does the outage try the next PENDING order, up to `OUTAGE_ORDER_ATTEMPTS` orders in all (default 10), logging `outage_retried` and still counting as one outage;
- the crew's scheduler: the sweep-and-resurrect cycle every 30 minutes (`SWEEP_EVERY_MS`), and the full night once per night window (`NIGHT_AT`, default 02:00 UTC). A night not yet run for the current window starts at once. `NIGHT_CATCH_UP=off` starts a shift without running the current window's night at once, so its first night comes at `NIGHT_AT` and covers the whole shift; the night's log then says `the night of <date> is skipped: ...` and when the next night runs.

The shop's warehouse gets deliveries. Whenever a SKU's available stock is below `INVENTORY_RESTOCK_BELOW`, a delivery of `INVENTORY_DELIVERY_UNITS` (default 1000) arrives just before its next reservation, and the inventory service logs `stock_delivered`. Night-shift turns this on at 100 (unless you set `INVENTORY_RESTOCK_BELOW` yourself), so a long night never runs dry. The 2026-12-19 shift, run before this change, ran out of stock after about 6 hours. The services on their own, the crash matrix and the tests have no deliveries.

The crew is keyless unless `AFTERLIFE_LIVE=1`. Night-shift prints one JSON line, `night_shift_started`, with the mode and where every log is:

- `runs/night-shift.log` and `runs/night-shift.jsonl`: the night's log. It holds:
  - the crew's steps;
  - every outage and how it ended, with role `chaos` and the order id, plan hash and crash point: the kill, the stuck order, a miss when the worker finished first, a retry on the next order when another worker took the last one, a double pick, payment trouble and every failure;
  - every death and restart of a child, with role `night-shift`. Each death line names its cause, the first error line of the child's stderr, for example `the services died (exit code 1) after 334 ms: Error: listen EACCES: permission denied 127.0.0.1:4500; starting it again in 1 s`;
- `runs/services.log`, `runs/traffic.log`, `runs/outage.log` and `runs/crew.log`: each child's stdout and stderr, appended, so nothing is lost.

After that it prints a JSON line each time a child starts, dies or is restarted. A child that dies is started again after 1 second, doubled for each quick death in a row, up to 60 seconds (`NIGHT_SHIFT_RESTART_MS`, `NIGHT_SHIFT_RESTART_CAP_MS`). A crew killed mid-night resumes from its last checkpoint. Ctrl+C stops the children in reverse order, the services last. Each child gets `NIGHT_SHIFT_STOP_GRACE_MS` (default 10 seconds) and is then killed together with whatever it started. A second Ctrl+C kills them at once. After an hour, `runs/` holds the outages and the stuck orders they left, the crew's recoveries, and `morning/` holds the Morning Report.

The Morning Report of a night covers the whole shift before it. A moment belongs to the night whose run comes next after it (`crew/night-window.ts`). So the night named `N` covers `[NIGHT_AT on N-1, NIGHT_AT on N)`, and with the default 02:00 UTC, 03:00 on Dec 19 and 01:00 on Dec 20 both belong to the night of Dec 20. Night-shift's lines, the scheduler's sweep cycles and the Night Clerk all use that one rule. Each sweep-and-resurrect cycle adds a line to `morning/resurrect-cycles-<night>.jsonl`. The report counts those resurrections with the night's own, for example "5 orders brought back: 4 by the 12 sweeps during the shift, 1 by the night's own sweep", and keeps every order a cycle quarantined in Purgatory. Every summary names its orders by id, so an order that several sweeps left alone, or that failed or was dead-lettered more than once, counts as one order. An order left alone by one sweep and brought back by a later one counts as brought back only.

A dropped connection does not stop the crew. On some machines a fresh Node process's connection to 127.0.0.1 now and then times out at `connect`. So the crew's HTTP calls go through `services/kit/connect-retry.ts`: the Coroner's and the Resurrector's service clients, the Gatekeeper's SonarQube reads (SonarQube Cloud or the keyless stand-in) and the Clerk's Discord post.

- A call whose connect failed never reached the service, so it is tried again, whatever its method.
- A call whose connection was lost after sending is tried again only if it is a GET or HEAD, or carries an `idempotency-key` header. The Discord post has no key, so it is retried only when its connect failed.
- An HTTP answer of any status, or a call whose own signal aborted, is never tried again.

A call gets at most `CREW_CONNECT_RETRIES` more tries (default 3; 0 turns retries off), after about 250, 500 and 1000 ms with jitter. When they run out, the last error is thrown as it was. Each retry is one JSON line, `connect_retried`, with the service, method, path, attempt and the cause's code, and never a body or a header value. The shop's own worker and its jobs make one try per call, so the crash matrix and the outages still show how the legacy job behaves when a service is down.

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

Every module starts as a spec in [`docs/tasks`](docs/tasks), is written by **Tirion** from that spec (run headless by [`scripts/tirion-task.ps1`](scripts/tirion-task.ps1), with [`AGENTS.md`](AGENTS.md) in force), and is checked by **SonarQube Cloud**. The first eight modules (T01 to T08) were pushed straight to `main`, where SonarQube Cloud analyses them. Every module since T09 came through a pull request that passed the tests and the quality gate before it was merged. Tirion's receipt for every build session is kept in [`docs/build-log`](docs/build-log).

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for how the shop, the crash harness and the crew fit together.

## The Surgeon (T09)

`crew/surgeon/operate.ts` hands a red job to Tirion, headless, as an Omega shell subagent, in its own worktree on the branch `night/<night>/<jobId>`. It then commits the fix, pushes the branch and opens a pull request with `gh` if none exists. Tirion's session is named `surgeon-<night>-<jobId>` and is opened with `--resume-existing`, so a crew killed mid-surgery continues the same conversation. Every step looks before it acts, so a restart never commits twice or opens a second pull request.

A kill can stop a step halfway, and the step then runs again. A worktree that a killed `git worktree add` left half made is not trusted: one whose `.git` is missing, whose HEAD does not resolve or whose checkout never wrote an index is unlocked, removed with `git worktree remove --force --force`, deleted if it is still there, pruned, and added again. Git lock files (`index.lock`, `HEAD.lock`, `config.lock`, `packed-refs.lock` and the branch's ref lock) last changed before the restarted process started were left by a killed git, and are removed. Each repair is one `worktree-repaired` JSON log line naming the path and what was removed. A working worktree on another branch is still refused: that is a real conflict, not a crash leftover. The keyless night's throwaway clone is made again the same way when a kill cut `git clone` short.

Settings: `TIRION_BIN` (default `tirion`; a `.ts` path runs through Node), `TIRION_HOME` (default `~/.tirion`), `TIRION_PASS_ENV` (comma-separated variables passed to Tirion, such as provider keys; on Windows also `SystemRoot,USERPROFILE,APPDATA,LOCALAPPDATA`), `TIRION_TIMEOUT_SECONDS` (default 3600), `TIRION_EXTRA_ARGS` (a JSON array of strings appended to Tirion's arguments, default none), `AFTERLIFE_GIT_REMOTE` (default `origin`), `AFTERLIFE_BASE_BRANCH` (default `main`) and `GH_BIN` (default `gh`). The crew's own state under `.afterlife/`, the task file included, is never committed, whether or not `.gitignore` lists it. The tests use `crew/surgeon/fake-tirion.ts`, which takes the same flags and applies a known patch from `crew/surgeon/fixtures/`.

Where Tirion's shell tool hangs (as it does on some Windows machines), turn it off with `TIRION_EXTRA_ARGS='["--deny-tool","shell"]'`. The task file then tells Tirion that it cannot run commands, and that the Gatekeeper runs `npm test` and the crash matrix after the surgery. A value that is not a JSON array of non-empty strings stops the Surgeon with an error before it does anything.

**Against the real Tirion.** The [live night shift](runs/2026-12-20-live-shift) ran the Surgeon with the real Tirion: session `sess_4601c1b54b8e8b46` fixed `naive-omega`, and the Surgeon pushed `night/2026-12-20/naive-omega` and opened [pull request #20](https://github.com/bilal-feroz/AfterLife/pull/20). To run one surgery on its own, on a throwaway base branch with `gh` signed in, run

```sh
node --input-type=module -e "import { readFileSync } from 'node:fs'; import { operate } from './crew/surgeon/operate.ts'; const job = JSON.parse(readFileSync('crew/surgeon/fixtures/legacy-job.json', 'utf8')); console.log(await operate({ night: '2026-12-18', job, repo: '.' }));"
```

with `AFTERLIFE_BASE_BRANCH` set to that branch and `TIRION_PASS_ENV` naming your provider variables. It should print `{ branch, prNumber, sessionId, outcome, costUsd }` and open one pull request. Running it again should reuse the same pull request.

## The Gatekeeper (T10)

`crew/gatekeeper/gate.ts` judges the Surgeon's pull request: `gate({ night, pr, sessionId, job }, { runMatrix })`. Each round it makes sure the branch is pushed and waits, with backoff, for SonarQube Cloud to analyse the head commit (`wait.ts`). The wait polls `api/project_pull_requests/list` until this pull request's own entry names the head commit. It doesn't use the analyses search, because SonarQube Cloud ignores its `pullRequest` filter and answers with the main branch's analyses. Then it reads the quality gate and the new issues through a read-only client (`sonar.ts`), and re-runs the crash matrix for the job on the branch. `runMatrix` is passed in: it returns the matrix rows, and every row that is not `ok` counts as red.

The Gatekeeper is stricter than the quality gate. A new issue with severity `BLOCKER`, `CRITICAL` or `MAJOR`, or with a `BLOCKER`, `HIGH` or `MEDIUM` impact, blocks the merge even when the gate passes. `MINOR`, `INFO` and `LOW` issues don't block.

When the gate is OK, the matrix is green and no new issue blocks, the Gatekeeper squash-merges with `gh pr merge --squash --match-head-commit <sha>`. The commit body is a note listing the new issues that don't block. With `AFTERLIFE_MERGE=human` it leaves that note as a comment and labels the pull request `ready-for-human` instead. When anything blocks, it writes a fix prompt. The prompt opens by naming what blocks: failing conditions, blocking new issues (how many, and the highest severity) or red cells. Then it lists the failing conditions, each new issue (rule, `file:line`, message and the rule's rationale) and the red cells. SonarQube Cloud sends anonymous callers no rule description, so without `SONAR_TOKEN` the prompt gives each rule's name, type and severity, SonarQube's messages for it on this pull request, and its page on rules.sonarsource.com (`https://rules.sonarsource.com/typescript/RSPEC-5332/` for `typescript:S5332`). It sends that prompt to the Surgeon's Tirion session through the Surgeon's profile (`--session-id surgeon-<night>-<jobId> --resume-existing`), then commits and pushes the fix and goes round again. After three red rounds, or when SonarQube gives no verdict, it stops and reports that the pull request needs a human.

Every round is saved to `.afterlife/gate/<night>-<pr>.json`, so a restarted crew continues at the right round. Effects run at least once, made safe by looking first: the push compares the remote's commit, a fix commit is found again by its `Gatekeeper-Round` trailer, and the pull request's state and comments are read before it is merged, commented on or labelled. The note's comment carries a hidden marker naming the commit, so a restart doesn't comment twice.

Settings: `SONAR_HOST` (default `https://sonarcloud.io`), `SONAR_PROJECT_KEY` (default `bilal-feroz_AfterLife`, a public project, so no token is needed), `SONAR_TOKEN` (only for private projects), `SONAR_ORGANIZATION` (default: the part of the project key before `_` on SonarQube Cloud), `SONAR_TIMEOUT_MS` (default 30000), `SONAR_WAIT_TIMEOUT_SECONDS` (default 1200), `SONAR_POLL_SECONDS` (first pause, default 5, doubling up to `SONAR_MAX_POLL_SECONDS`, default 60) and `AFTERLIFE_MERGE` (`auto` or `human`). It also reads the Surgeon's settings for Tirion, git and `gh`. The tests use a fake SonarQube built on `node:http` on 127.0.0.1 (`crew/gatekeeper/fake-sonar.ts`).

[`crew/gatekeeper/branch-protection.md`](crew/gatekeeper/branch-protection.md) gives the branch protection rule that makes GitHub require the SonarQube check too, and how to apply it. That rule is not applied on this repository: the Gatekeeper holds the crew's own merges to the quality gate, and a person can still push to `main`.

## The Night Clerk (T12)

The Morning Report is built in two halves, so its look can change without its facts changing. `crew/clerk/facts.ts` reads only the night's files: the Coroner's manifest (`morning/manifest-<night>.json`), the crash matrix (`morning/matrix-<night>.json`, else `morning/matrix-latest.json`), the Resurrector's summary (`morning/resurrect-<night>.json`), the sweep cycles of the shift (`morning/resurrect-cycles-<night>.jsonl`, when any ran), the Gatekeeper's records (`.afterlife/gate/<night>-*.json`) and the night's lines of `runs/night-shift.jsonl`. A line that names no night counts for the night whose window its time falls in (`NIGHT_AT`, default 02:00 UTC). It turns them into plain-data `NightFacts`. A missing or unreadable file is recorded as such, its section says it doesn't know, and the file is listed under "What went wrong". A renderer in `crew/clerk/renderers/` turns the facts into Markdown, one self-contained HTML page with every fact escaped, and a short version. `MORNING_REPORT_STYLE` picks the renderer (default `coroner`). A new style is one new file and one entry in `registry.ts`. The facts keep ISO times. The renderer shows each one in the zone `MORNING_REPORT_TZ` names, else `AFTERLIFE_TZ` (an IANA name such as `Asia/Kolkata`, default `UTC`; the clock of `runs/night-shift.log` is read in it too), with the zone's short name, for example `02:30 IST`. A keyless night's report opens by saying that Tirion, SonarQube Cloud and GitHub were local stand-ins, and names its pull requests as stand-ins. The autopsy gives each job its own before and after: only the operated job is re-run, on its branch, and a red job the Surgeon left alone says why. A restart line in the log says which step the night picked up from. The bill shows dollars to the cent, and `under $0.01` for a cost above zero and below a cent. A long night stays short to read:

- "Time of death" counts the outages by outcome, for example "4 outages: 3 killed a legacy worker mid-job, 1 missed (the order finished first)". A missed outage is the shop working as usual, so it is counted there and not listed under "What went wrong". A failed outage and a payment service that could not be disrupted or put back are listed. When the log has `order_stuck` and `double_picked` lines, the killed outages are split by what they left, so the numbers add up: "15 outages: 15 killed a legacy worker mid-job, 14 left an order stuck and 1 order was finished by a second worker".
- "Resurrected" names every order an `order_stuck` line left that no sweep has judged yet: no resurrection, no Purgatory and no manifest has a word on it. Each line says when it got stuck, and how long before the night's sweep, for example "Not swept yet: 1 order the outages left stuck. ord_1_001420, stuck since 05:44 IST, 20 minutes before the night's sweep at 06:04 IST; the Coroner calls an order stuck after 30 minutes, so the next sweep takes it." The threshold comes from the `stuckAfterMs` the night's `sweep_finished` line carries; a log without it says only that the next sweep looks at the order again. While one waits, Purgatory says "Nobody in purgatory, but 1 order is still waiting for its sweep (see Resurrected)." instead of "Enjoy your coffee", and the short version "Nobody needs you; 1 order waits for its sweep."
- A crash cell that could not run (its matrix row has an `error`, such as `fetch failed`) is not red. The Autopsy, the short version, the Chaos Lab's line and the Surgeon's choice count it apart: "21 cells in the crash matrix; red before: 8; 2 could not run.", "afterlife-omega: green at the 6 crash points that ran; after-email could not run." The Surgeon never takes a job whose only non-green cells could not run. The Gatekeeper still blocks a pull request whose branch has such a cell, as nothing proves it green.
- "What went wrong" lists night-shift's child deaths once per child and cause, with the first and last time, and not each restart: "**services** died 7 times, 03:29 to 03:31 IST: Error: listen EACCES: permission denied 127.0.0.1:4500".
- "What went wrong" also lists every order two legacy workers ran at once, by its id.

An optional Omega agent pass (`crew/clerk/voice.ts`) rewrites the Markdown and the short version in the Night Clerk's voice. Its text is used only when every number in it appears in the facts and every heading is still there. Otherwise the renderer's own text is kept, and one JSON log line says why. The HTML page always keeps the renderer's text. Keyless runs use a scripted model that hands the text back unchanged. `OMEGA_LIVE_MODEL` switches to a real model, capped by `CLERK_MAX_MODEL_CALLS` (default 20), and `MORNING_REPORT_VOICE=off` skips the pass.

`writeMorningReport(night, facts, options)` in `crew/clerk/report.ts` writes `morning/<night>.md` and `morning/<night>.html`, each through a temp file and a rename. When `DISCORD_WEBHOOK_URL` is set, it posts the short version to Discord. The post runs at least once, made safe by looking first: `morning/<night>.discord.json` records an accepted post, so writing the report again doesn't post again. The webhook URL is never logged. To write a report from the files in the current directory, run `node crew/clerk/report.ts [--night YYYY-MM-DD]`; the default night is today's UTC date.

## AI tools used

- **Tirion** (Sonar) wrote the project's code: every module, its tests and every fix, from the specs in `docs/tasks`, in recorded sessions (see [`docs/build-log`](docs/build-log)). The crew also runs Tirion at night as its Surgeon.
- **SonarQube Cloud** analyses `main` and every pull request. The Gatekeeper merges nothing that its quality gate hasn't passed.
- **Omega** (Future AGI) runs the crew: workflows with checkpoints, durable-task sagas, work queues, scheduling and the CLI-subagent supervisor that runs Tirion.
- **Claude Code** (Anthropic) was used alongside them, as planner and reviewer. It researched the hackathon and the sponsor tools, and wrote the specs in `docs/tasks`, `docs/ARCHITECTURE.md`, `docs/omega-notes.md`, this README, the CI workflow and `scripts/tirion-task.ps1`. It also read every diff Tirion produced, ran the type check, the tests and live probes, and wrote the review notes in `docs/build-log/*.review-*.md` that went back to Tirion's session.

For the videos only (none of these touched the project's code):
- **Kokoro** (open-weight text-to-speech) reads the narration in the project's videos.
- **faster-whisper** (speech recognition) checked that each narration says what its script says.
- **ChatGPT** image generation (OpenAI) drew the illustrations in the explainer-style cut of the Morning Report video.
- **Claude Code** wrote the narration and cut the videos. The demo video uses only real material: Tirion's own session exports, this repo's logs and public pages, and a run of `pull-the-plug.ts` recorded on 20 Dec 2026.

A note on how the build ran: on the Windows machine this was built on, every shell command Tirion started hung, because its sandbox spawner left the child process suspended. So every build session ran with `--deny-tool shell`. Tirion wrote the code and tests, and the reviewer ran them and sent failures back to the same session.

## License

[Apache-2.0](LICENSE)
