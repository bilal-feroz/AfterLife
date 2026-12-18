# Omega notes: the patterns AFTERLIFE relies on

Checked against `@future-agi/omega-core` 1.5.0 on Node 22.24, Windows 11. The types live in `node_modules/@future-agi/omega-core/dist/` (`workflow.d.ts`, `durable-task.d.ts`, `subagents.d.ts`, `framework.d.ts`). These notes follow Omega's cookbook recipes 39 (crash-safe workflow), 41 (nightly agent), 42 (payment saga) and 52 (CLI subagents).

## 1. A workflow that survives a kill (recipe 39)

```ts
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  defineWorkflow, inputStep, outputStep, tool, toolStep } from "@future-agi/omega-core";

const tools = new ToolRegistry();
tools.register(tool({ name: "charge_card", description: "...", inputSchema: { orderId: "string" },
  execute: async ({ orderId }) => { /* call the service */ } }));

const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
const runner = new AgentWorkflowRunner({ runtime, agents: [], onEvent });

const workflow = defineWorkflow({ id: "fulfil-order", name: "Fulfil order", steps: [
  inputStep(),
  toolStep("charge_card", "charge_card", { arguments: { orderId: "{{input.orderId}}" } }),
  outputStep("final", { inputFrom: "nodes.charge_card.content" }),
] }).workflow;
```

- Templates pull from the input (`{{input.x}}`) and from earlier nodes (`{{nodes.<id>.content.<field>}}`).
- The runner writes nothing to disk. Persist every `workflow.checkpointed` event from `onEvent`. The runner awaits the handler, so the checkpoint is on disk before the next step starts. Write a temp file, then rename it, so a kill mid-write keeps the previous checkpoint.
- `event.checkpoint` carries `phase`, `superstep`, `nextNodeIds` and `state.input`.
- Resume: `runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint })`. Completed nodes are not run again.
- **Verified here:** a child killed with SIGKILL while a tool step was in flight resumed and finished. The in-flight tool step **ran again** (charges 1, courier bookings 2). Omega warns `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`, meaning tool calls are not journaled, so a resumed step repeats its effect. That is the naive port's flaw, and the matrix must show it.
- Register a scripted model from `@future-agi/omega-core/testing` (`echoModel()`, `functionModel(...)` or `liveOrScripted(...)`), so a run never needs an API key.

## 2. A saga with a journal (recipe 42)

```ts
import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch,
  planOmegaDurableTaskRecovery, compensateOmegaDurableTaskEpoch,
  applyOmegaDurableTaskRecoveryPlan } from "@future-agi/omega-core";

const journal = new FileOmegaDurableTaskJournalStore(join(dir, "journal.json"));
await runOmegaDurableTaskEpoch({ taskId, epochId, journal, takeOverStepIds, steps: [
  { stepId: "charge-card", stepKind: "activity", input: { amountCents },
    handler: async ({ idempotencyKey, priorResults }) => ({
      result: { chargeId }, rollbackRefs: { rollbackBundleId: `refund:${chargeId}` } }) },
  { stepId: "receipt", stepKind: "compute", handler: ({ priorResults }) => ({ result: "..." }) },
] });
```

- An **activity** is a side effect. Once it has succeeded, a re-run replays its journaled result instead of calling the handler again. A **compute** step always re-runs, so it must be a pure function of earlier results.
- `rollbackRefs` marks what can be undone. `compensateOmegaDurableTaskEpoch({ taskId, epochId, journal, compensate })` undoes every succeeded step that has `rollbackRefs`, newest first, and journals each as compensated, so a second pass finds nothing left to undo.
- A started activity with no result is an **unknown**: the effect may or may not have happened. `planOmegaDurableTaskRecovery({ taskId, epochId, journal, expectedStepIds, planId, staleAfterMs })` says `resume` while the step might still be running (default `staleAfterMs` 300 000). Once you know the process is dead, pass `staleAfterMs: 0` and the plan says `needs_review`.
- To re-drive a stuck step, run the epoch again with `takeOverStepIds: [stepId]`. That step's handler runs again, so it must be safe to repeat: look first (`GET ...?order_id=`), and send an idempotency key derived from business ids (`<step>:<orderId>`), never a random one.
- `applyOmegaDurableTaskRecoveryPlan({ plan, actions })` with a `DurableRunRecoveryActionScheduler` turns a plan's `request_review` action into a paused durable run, applied idempotently. That is how a person gets asked.

## 3. What "durable" means here

Every external step runs **at least once**. It is made safe by looking before acting and by idempotency keys derived from business ids. Never claim "exactly once".
