# T11: The night: one checkpointed Omega workflow and its log

## Goal

Wire the six agents into one Omega workflow that runs every night, survives being killed at any step, and writes a log a judge can read.

## Build

1. `crew/agents.ts`: one Omega agent spec per role (Coroner, Resurrector, Chaos Lab, Surgeon, Gatekeeper, Night Clerk), each with clear instructions and **only** its own tools (least privilege, see the table in `docs/ARCHITECTURE.md`). No agent gets a file-writing tool.
2. `crew/night.ts`: `nightWorkflow()` built with `defineWorkflow`: `input → sweep → resurrect → probe → operate → gate → report → output`, as tool steps that call the modules from T05–T12, with each step's output feeding the next (the manifest, the matrix, the PR). Use `agentStep` where a role writes prose (explanations, the report's voice).
3. Checkpoints: an awaited `onEvent` handler persists every `workflow.checkpointed` event to `.afterlife/night/<night>/checkpoint.json` (temp file, then rename) and appends to `checkpoints.jsonl`.
4. `crew/run-night.ts`: `node crew/run-night.ts [--night YYYY-MM-DD]`:
   - if a checkpoint for tonight exists, **resume** from it and log `picked up again from step N of 6`;
   - otherwise start fresh;
   - a night that already finished is not run again.
5. `crew/log.ts`: appends to `runs/night-shift.log`, one line per event, in the style of the hackathon's sample: `HH:MM:SS  <role>  <what happened>`. Also writes a JSON twin `runs/night-shift.jsonl`. Never rewrites earlier lines.
6. `crew/scheduler.ts`: `node crew/scheduler.ts` runs forever: every `SWEEP_EVERY_MS` (default 30 minutes) it runs a sweep-and-resurrect cycle, and once per night window it runs the full night. Built on Omega's durable task scheduling (`omega durable-task due-run` and `omega worker`, as in cookbook recipe 41) or the equivalent library calls, so a repeated or late trigger runs each night at most once.

## Tests

- Kill the night between every pair of steps (child process + `SIGKILL`) and resume: no step that finished runs again, and the log shows the resume line.
- A finished night is not re-run.
- Log lines are append-only and well-formed.

## Done when

`npm test` passes and `node crew/run-night.ts` completes a keyless night end to end.
