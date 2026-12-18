# T05: Crash points, the chaos harness and the invariant checker

## Goal

Kill a job at an exact step with a real `SIGKILL`, every time, and prove what broke.

## Build

1. `chaos/crashpoints.ts`: the named points, in order:
   `after-reserve`, `after-charge-before-ack`, `after-charge`, `after-shipment-before-ack`, `after-shipment`, `after-email`, `before-done`.
   A `CrashPlan` is `{ jobId, point, seed }`. `planHash(plan)` is the SHA-256 of its canonical JSON; the harness logs it so every kill can be audited.
2. Jobs read the plan from env `AFTERLIFE_CRASH_POINT`. At a `*-before-ack` point the job sends `X-Hold-Reply: <token>` on that call, so the service commits and then holds its reply. At the other points the job writes a marker line `{"crashpoint": "<name>", "pid": <pid>}` to stdout and pauses.
   Add a tiny `crashpoint(name)` helper the jobs call; it is a no-op unless the env names that point.
3. `chaos/harness.ts`: `runWithCrash({ job, orderId, plan, services, dbPath })`:
   1. spawn the job in a child process (`process.execPath`, the job's runner script),
   2. wait for the marker or the held request,
   3. `child.kill("SIGKILL")`, release any held reply, and wait for exit,
   4. run the job's **restart path** (for legacy: `retryStuckOrders` + worker once; for durable jobs: resume from their checkpoint or journal),
   5. return the evidence snapshot.
   Process killing must work on Windows and Linux.
4. `chaos/invariants.ts`: `checkInvariants(snapshot)` returns `{ name, ok, detail }[]` for the six invariants in `docs/ARCHITECTURE.md`. A snapshot is the shop orders plus every service's records for the order.
5. `chaos/snapshot.ts`: `takeSnapshot(orderId, db, clients)`.

## Tests

- Each crash point is reachable for the legacy job.
- Legacy job killed at `after-charge-before-ack`, then restarted the old way, breaks `charge-at-most-once`.
- A clean run passes every invariant.
- `planHash` is stable for equal plans.

## Done when

`npm test` passes, including at least one test that spawns and kills a real child process.
