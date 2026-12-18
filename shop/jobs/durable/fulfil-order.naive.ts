// The order job ported to an Omega workflow the way most teams would port it
// first (Omega cookbook recipe 39): one tool step per external call, a
// checkpoint after every step, and a resume from the last checkpoint after a
// crash. Every deliberate flaw that is left is marked `NAIVE:`;
// shop/jobs/durable/fulfil-order.ts is the port that fixes them all.
//
// The step that was running when the process died runs again on resume, so
// every step is safe to repeat: each effect step first looks (the consistent
// `GET ...?order_id=` list APIs) and acts only when nothing is there, and sends
// an Idempotency-Key `<step>:<orderId>`; mark_done leaves a DONE order alone.
// Each call runs at least once, made safe by idempotency keys.
//
// The runner writes nothing to disk itself. Each `workflow.checkpointed`
// event is written from the awaited onEvent handler, to a temp file that is
// then renamed, so a kill mid-write keeps the previous checkpoint and the
// checkpoint is on disk before the next step starts.
//
// Run it as a script with `node shop/jobs/durable/fulfil-order.naive.ts`;
// settings come from the environment (see durableJobConfigFromEnv).

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { crashpoint, holdReplyAt } from "../../../chaos/crashpoints.ts";
import { inTransaction } from "../../../services/kit/db.ts";
import { logLine } from "../../../services/kit/http.ts";
import { isMainModule } from "../../../services/kit/service.ts";
import { recordEvent, setStatus, type Order } from "../../db.ts";
import { confirmationEmail, legacyChargeRequest, type LegacyFlags } from "../legacy/fulfil-order.ts";
import { idempotencyKeyFor } from "./fulfil-order.ts";
import {
  isSettled,
  markFailed,
  orderFileName,
  requireOrder,
  runOrderFromEnv,
  startProcessing,
  type DurableJobContext,
  type DurableOutcome,
} from "./kit.ts";

/** Names the naive port in the audit log and its log lines. */
export const NAIVE_ACTOR = "naive-omega";

export const NAIVE_WORKFLOW_ID = "fulfil-order-naive";

/**
 * The charge is tagged with the order id, as the legacy job sends it in the
 * chaos harness. The tag is what lets the list API find the charge again.
 */
const NAIVE_FLAGS: LegacyFlags = { tagCharges: true };

/** Every tool step gets the order id from the run's input. */
const ORDER_ARGUMENTS: JsonObject = { orderId: "{{input.orderId}}" };

/** A step's call. `idempotencyKey` is `<step>:<orderId>`, the same on every attempt. */
type StepCall = (ctx: DurableJobContext, order: Order, idempotencyKey: string) => Promise<JsonObject>;

type NaiveStep = { id: string; description: string; call: StepCall };

/** What a look-before-act found or made, and whether it was found. */
export type Effect<T> = { record: T; reused: boolean };

/**
 * The record `look` finds, else the one `act` makes. A step that runs again
 * after its call landed finds that call's record and does nothing twice.
 */
export async function lookThenAct<T>(
  look: () => Promise<T | undefined>,
  act: () => Promise<T>,
): Promise<Effect<T>> {
  const found = await look();
  return found === undefined ? { record: await act(), reused: false } : { record: found, reused: true };
}

// Each effect step looks first and acts only when nothing is there, and sends
// its idempotency key with the call. The crash points are the legacy job's
// (see kit.ts): a step passes the pause point of the step before it as it
// starts, after that step's checkpoint.

async function reserveStock(ctx: DurableJobContext, order: Order, idempotencyKey: string): Promise<JsonObject> {
  const { inventory } = ctx.clients;
  const { record, reused } = await lookThenAct(
    async () => (await inventory.listReservations(order.id)).find((held) => held.status === "reserved"),
    () =>
      inventory.reserve(
        { order_id: order.id, sku: order.sku, quantity: order.quantity },
        { idempotencyKey },
      ),
  );
  return { reservationId: record.id, reused };
}

async function chargeCard(ctx: DurableJobContext, order: Order, idempotencyKey: string): Promise<JsonObject> {
  await crashpoint("after-reserve", ctx.crash);
  const { payments } = ctx.clients;
  // The list API is consistent; the search API lags and could miss a charge made a moment ago.
  const { record, reused } = await lookThenAct(
    async () =>
      (await payments.listCharges({ order_id: order.id })).find((existing) => existing.status === "succeeded"),
    async () =>
      (
        await payments.createCharge(legacyChargeRequest(order, NAIVE_FLAGS), {
          idempotencyKey,
          ...holdReplyAt("after-charge-before-ack", ctx.crash?.env),
        })
      ).charge,
  );
  return { chargeId: record.id, reused };
}

async function createShipment(ctx: DurableJobContext, order: Order, idempotencyKey: string): Promise<JsonObject> {
  await crashpoint("after-charge", ctx.crash);
  const { shipping } = ctx.clients;
  const { record, reused } = await lookThenAct(
    async () => (await shipping.listShipments(order.id)).find((existing) => existing.status === "created"),
    () =>
      shipping.createShipment(
        { order_id: order.id, address: order.address },
        { idempotencyKey, ...holdReplyAt("after-shipment-before-ack", ctx.crash?.env) },
      ),
  );
  return { shipmentId: record.id, reused };
}

async function sendEmail(ctx: DurableJobContext, order: Order, idempotencyKey: string): Promise<JsonObject> {
  await crashpoint("after-shipment", ctx.crash);
  const { mail } = ctx.clients;
  const { record, reused } = await lookThenAct(
    async () => (await mail.listMessages(order.id)).at(0),
    () => mail.sendMessage(confirmationEmail(order), { idempotencyKey }),
  );
  return { messageId: record.id, reused };
}

async function markDone(ctx: DurableJobContext, order: Order): Promise<JsonObject> {
  await crashpoint("after-email", ctx.crash);
  await crashpoint("before-done", ctx.crash);
  // `order` was read as the step started. One transaction: the order is DONE
  // with its event, or neither is written.
  if (order.status !== "DONE") {
    inTransaction(ctx.db, () => {
      setStatus(ctx.db, order.id, "DONE");
      recordEvent(ctx.db, { orderId: order.id, actor: NAIVE_ACTOR, event: "fulfilled" });
    });
  }
  return { status: "DONE" };
}

/** The tool steps, in the order the workflow runs them. Each tool has the step's id as its name. */
export const NAIVE_STEPS: readonly NaiveStep[] = [
  { id: "reserve_stock", description: "Reserve the order's stock.", call: reserveStock },
  { id: "charge_card", description: "Charge the customer's card.", call: chargeCard },
  { id: "create_shipment", description: "Book the shipment.", call: createShipment },
  { id: "send_email", description: "Email the customer.", call: sendEmail },
  { id: "mark_done", description: "Mark the order DONE.", call: markDone },
];

/** The order id a tool was called with. */
export function orderIdOf(input: JsonObject): string {
  const orderId: JsonValue | undefined = input.orderId;
  if (typeof orderId !== "string" || orderId === "") {
    throw new TypeError("orderId must be a non-empty string");
  }
  return orderId;
}

/** `<step>:<orderId>`: derived from business ids only, so every attempt at a step sends the same key. */
export function naiveIdempotencyKey(stepId: string, orderId: string): string {
  return idempotencyKeyFor(stepId, orderId);
}

/** One tool per step, each reading the order from the shop database and calling one service. */
export function naiveTools(ctx: DurableJobContext): ToolDefinition[] {
  return NAIVE_STEPS.map((step) =>
    tool({
      name: step.id,
      description: step.description,
      inputSchema: { orderId: "string" },
      execute: async (input: JsonObject): Promise<JsonObject> => {
        const order = requireOrder(ctx.db, orderIdOf(input));
        return step.call(ctx, order, naiveIdempotencyKey(step.id, order.id));
      },
    }),
  );
}

/** The workflow: the input, one tool step per external call, the output. */
export function naiveWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: NAIVE_WORKFLOW_ID,
    name: "Fulfil order (naive port)",
    steps: [
      inputStep(),
      ...NAIVE_STEPS.map((step) => toolStep(step.id, step.id, { arguments: ORDER_ARGUMENTS })),
      outputStep("final", { inputFrom: "nodes.mark_done.content" }),
    ],
  }).workflow;
}

// ---------------------------------------------------------------------------
// Checkpoints on disk

/** Where the naive port keeps an order's last checkpoint. */
export function naiveCheckpointPath(dir: string, orderId: string): string {
  return join(dir, "naive", orderFileName(orderId, ".checkpoint.json"));
}

/** Write `checkpoint` to a temp file next to `path`, then rename it over `path`. */
export async function writeCheckpoint(path: string, checkpoint: AgentWorkflowCheckpoint): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(checkpoint));
  await rename(temp, path);
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** The checkpoint saved at `path`, or undefined when there is none. */
export async function readCheckpoint(path: string): Promise<AgentWorkflowCheckpoint | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as AgentWorkflowCheckpoint;
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

/** The onEvent handler: write every checkpoint of this run before the runner goes on. */
export function checkpointSaver(path: string): (event: AgentWorkflowStreamEvent) => Promise<void> {
  return async (event) => {
    if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
      await writeCheckpoint(path, event.checkpoint);
    }
  };
}

// ---------------------------------------------------------------------------
// Running and resuming

function createRunner(ctx: DurableJobContext, checkpointPath: string): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  for (const definition of naiveTools(ctx)) {
    tools.register(definition);
  }
  const runtime = new OmegaRuntime({
    tools,
    providers: new ProviderRegistry().register(echoModel()),
    autoTracing: false,
  });
  // NAIVE: no tool journal, as in the recipe, so a resumed tool step runs
  // again; each step's look before acting and idempotency key make that
  // repeat safe. `false` pins that whatever OMEGA_TOOL_JOURNAL_DIR says.
  return new AgentWorkflowRunner({
    runtime,
    agents: [],
    journal: false,
    onEvent: checkpointSaver(checkpointPath),
  });
}

/** Why a run that did not succeed stopped: its first failed step's error. */
export function runFailure(output: AgentWorkflowRunOutput): string {
  const failed = output.steps.find((step) => step.status === "failed");
  return failed === undefined
    ? `workflow ended ${output.status}`
    : `${failed.nodeId}: ${failed.error ?? "failed"}`;
}

function settle(ctx: DurableJobContext, orderId: string, output: AgentWorkflowRunOutput): DurableOutcome {
  if (output.status === "succeeded") {
    return { orderId, status: "DONE" };
  }
  // NAIVE: like the legacy job, a failure marks the order FAILED and undoes
  // nothing that already happened.
  const error = runFailure(output);
  markFailed(ctx.db, orderId, NAIVE_ACTOR, error);
  return { orderId, status: "FAILED", error };
}

/**
 * Fulfil an order with the workflow, or resume it from its last checkpoint on
 * disk when it has one. Completed steps are not run again; the step that was
 * running when the process died is, and finds and reuses whatever its first
 * attempt already did. A settled order is left as it is.
 * Throws only when the order does not exist.
 */
export async function fulfilOrderNaive(ctx: DurableJobContext, orderId: string): Promise<DurableOutcome> {
  const order = requireOrder(ctx.db, orderId);
  if (isSettled(order.status)) {
    return { orderId, status: order.status };
  }
  const path = naiveCheckpointPath(ctx.dir, orderId);
  const checkpoint = await readCheckpoint(path);
  const runner = createRunner(ctx, path);
  const workflow = naiveWorkflow();
  if (checkpoint === undefined) {
    startProcessing(ctx.db, order, NAIVE_ACTOR);
    return settle(ctx, orderId, await runner.run(workflow, { input: { orderId } }));
  }
  const input = checkpoint.state.input ?? { orderId };
  return settle(ctx, orderId, await runner.resume(workflow, { input }, { checkpoint }));
}

if (isMainModule(import.meta.url)) {
  await runOrderFromEnv(process.env, logLine, NAIVE_ACTOR, fulfilOrderNaive);
}
