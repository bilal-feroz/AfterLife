# T13: Real outages, the night runner and the pull-the-plug drill

## Goal

Give the crew genuine work all night, and make the pull-the-plug test something a judge can run with one command.

## Build

1. `chaos/traffic.ts`: places a steady stream of orders (`ORDERS_PER_MINUTE`, default 4) and runs legacy workers that process them.
2. `chaos/outage.ts`: every `OUTAGE_EVERY_MS` (default 45 minutes, jittered by a seeded random), causes one real outage: picks a crash point from a seeded plan, `SIGKILL`s a legacy worker mid-job, and sometimes also puts the payment service into outage mode or adds search lag for a while. Every outage is logged with its plan hash. Stuck orders are only ever produced this way, never inserted by hand.
3. `night-shift.ts` at the repo root: `node night-shift.ts` starts the services, traffic, the outage generator and the crew scheduler as child processes, restarts any child that dies (including the crew), and prints where the log is.
4. `pull-the-plug.ts`: `node pull-the-plug.ts` starts a keyless night, waits until the crew is inside a step (by default `probe`), kills the crew process with `SIGKILL`, starts it again, and prints the before and after lines from the log, plus proof that no finished step ran twice.
5. README section "Pull the plug yourself" with the exact commands.

## Tests

`pull-the-plug.ts --step <name>` for each step succeeds in keyless mode.

## Done when

`node night-shift.ts` runs for an hour without a human and leaves stuck orders, recoveries and a report behind.
