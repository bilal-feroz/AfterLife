// The safe port of the order job: a saga on Omega's durable-task epoch, with
// every step journaled in a FileOmegaDurableTaskJournalStore.
//
// Omega runs each step at least once. Repeating one is made safe here, not by
// the framework:
// - every effect step first looks (`GET ...?order_id=`) and acts only when
//   nothing is there, and sends an idempotency key `<step>:<orderId>`;
// - a step that already succeeded is answered from the journal;
// - charges always carry `metadata.order_id`, so the list API can find them;
// - `send-email` is the last effect, because an email can't be undone;
// - when a step fails, `compensateOmegaDurableTaskEpoch` cancels the shipment,
//   refunds the charge and releases the stock (newest first) and the order
//   ends FAILED.
//
// After a crash, `recoverOrder` plans recovery from the journal and re-drives
// the epoch, taking over the step the dead process had started. That step
// runs again, which its look-before-act makes safe.
//
// A run can be shaped by SagaOptions, which is how the Resurrector drives this
// same saga: another epoch id, another scope for the idempotency keys, a
// fencing token every shop write carries, and results for steps the evidence
// already proves done, which are journaled from that evidence and call
// nothing. A driver whose fence has gone stale journals nothing more: no claim
// on a step and no failure, so it stops before its next step, undoes nothing,
// and leaves the epoch clean for the driver that holds the newer fence.
//
// Run it as a script with `node shop/jobs/durable/fulfil-order.ts`; settings
// come from the environment (see durableJobConfigFromEnv).

import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  FileOmegaDurableTaskJournalStore,
  compensateOmegaDurableTaskEpoch,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type JsonObject,
  type JsonValue,
  type OmegaDurableTaskCompensationRecord,
  type OmegaDurableTaskEpochReceipt,
  type OmegaDurableTaskJournalStore,
  type OmegaDurableTaskRecoveryPlan,
  type OmegaDurableTaskStepDefinition,
  type OmegaDurableTaskStepHandlerOutput,
} from "@future-agi/omega-core";
import { crashpoint, holdReplyAt } from "../../../chaos/crashpoints.ts";
import { inTransaction } from "../../../services/kit/db.ts";
import { isRecord, logLine } from "../../../services/kit/http.ts";
import { isMainModule } from "../../../services/kit/service.ts";
import type { NewChargeRequest } from "../../../services/payments/client.ts";
import { getOrder, recordEvent, type Order } from "../../db.ts";
import { confirmationEmail } from "../legacy/fulfil-order.ts";
import {
  isSettled,
  markFailed,
  requireFence,
  requireOrder,
  runOrderFromEnv,
  startProcessing,
  writeStatus,
  type DurableJobContext,
  type DurableOutcome,
} from "./kit.ts";

/** Names the saga port in the audit log and its log lines. */
export const SAGA_ACTOR = "afterlife-omega";

/** The durable task every order's epochs belong to. An order's own epoch id is the order id; a recovery may run another. */
export const FULFIL_TASK_ID = "fulfil-order";

/** The saga's steps, in the order they run. */
export const SAGA_STEP_IDS = [
  "reserve-stock",
  "charge-card",
  "create-shipment",
  "send-email",
  "mark-done",
] as const;

export type SagaStepId = (typeof SAGA_STEP_IDS)[number];

/** The steps with an effect outside the shop: the ones evidence can prove done. */
export type EffectStepId = Exclude<SagaStepId, "mark-done">;

/** The journal's file name inside the durable folder. */
export const JOURNAL_FILE = "fulfil-order.journal.jsonl";

/** What a proven step is journaled as, by step: the step calls nothing. */
export type ProvenResults = Partial<Record<EffectStepId, OmegaDurableTaskStepHandlerOutput>>;

/** An audit event a run records along with the DONE status, in the same transaction. */
export type DoneEvent = { actor: string; event: string; detail?: string };

/** How one drive of the saga runs. */
export type SagaRun = {
  /** The epoch the steps are journaled under. */
  epochId: string;
  /** Idempotency keys are `<step>:<keyScope>`. */
  keyScope: string;
  /** The fencing token every shop write carries; none writes as fence 0 (see setStatus). */
  fence?: number;
  proven: ProvenResults;
  /** Recorded with the DONE status, besides the saga's own `fulfilled` event. */
  doneEvent?: DoneEvent;
};

/** Shapes a run. The epoch id and the key scope default to the order id; nothing is proven by default. */
export type SagaOptions = Partial<SagaRun>;

/** One order on its way through the saga. */
type Saga = { ctx: DurableJobContext; order: Order; run: SagaRun };

type StepHandler = (saga: Saga) => Promise<OmegaDurableTaskStepHandlerOutput>;

type Undo = (saga: Saga, result: JsonValue | undefined) => Promise<JsonValue>;

export function sagaJournalPath(dir: string): string {
  return join(dir, JOURNAL_FILE);
}

export function openSagaJournal(dir: string): OmegaDurableTaskJournalStore {
  return new FileOmegaDurableTaskJournalStore(sagaJournalPath(dir));
}

/** The run `options` describe for `order`. */
export function sagaRun(order: Order, options: SagaOptions = {}): SagaRun {
  return {
    epochId: options.epochId ?? order.id,
    keyScope: options.keyScope ?? order.id,
    fence: options.fence,
    proven: options.proven ?? {},
    doneEvent: options.doneEvent,
  };
}

/**
 * `<step>:<scope>`, the scope being the order id unless the run names another
 * business id: the same on every attempt, so a repeated call is replayed
 * instead of done twice.
 */
export function idempotencyKeyFor(step: string, scope: string): string {
  return `${step}:${scope}`;
}

/** The charge for `order`, always tagged with its id. */
export function sagaChargeRequest(order: Order): NewChargeRequest {
  return { amount_cents: order.amountCents, customer: order.customer, metadata: { order_id: order.id } };
}

/** The string field `field` of a step's journaled result. Throws when it is missing. */
export function resultField(result: JsonValue | undefined, field: string): string {
  const value = isRecord(result) ? result[field] : undefined;
  if (typeof value !== "string" || value === "") {
    throw new Error(`the journaled result has no ${field}`);
  }
  return value;
}

/** Each effect step's result field naming its record, and the undo its rollback ref names (none for email). */
const EFFECTS: Readonly<Record<EffectStepId, { field: string; undo: string | undefined }>> = {
  "reserve-stock": { field: "reservationId", undo: "release" },
  "charge-card": { field: "chargeId", undo: "refund" },
  "create-shipment": { field: "shipmentId", undo: "cancel" },
  "send-email": { field: "messageId", undo: undefined },
};

/** What an effect step journals for record `id`: the id, `extra`, and the rollback ref its undo needs. */
function effectResult(step: EffectStepId, id: string, extra: JsonObject): OmegaDurableTaskStepHandlerOutput {
  const { field, undo } = EFFECTS[step];
  const result: JsonObject = { [field]: id, ...extra };
  return undo === undefined ? { result } : { result, rollbackRefs: { rollbackBundleId: `${undo}:${id}` } };
}

/**
 * What `step` is journaled as when evidence proves it done by record `id`: the
 * step calls no service, and its result says it reused that record. It keeps
 * its rollback ref, so a later failed step still undoes it.
 */
export function provenResult(step: EffectStepId, id: string): OmegaDurableTaskStepHandlerOutput {
  return effectResult(step, id, { reused: true, proven: true });
}

function keyFor(step: string, saga: Saga): string {
  return idempotencyKeyFor(step, saga.run.keyScope);
}

// ---------------------------------------------------------------------------
// Steps: each looks first and acts only when nothing is there. The crash
// points are the legacy job's (see kit.ts): a step passes the pause point of
// the step before it as it starts, after that step is journaled.

async function reserveStock(saga: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  const { ctx, order } = saga;
  const { inventory } = ctx.clients;
  const found = (await inventory.listReservations(order.id)).find((held) => held.status === "reserved");
  const reservation =
    found ??
    (await inventory.reserve(
      { order_id: order.id, sku: order.sku, quantity: order.quantity },
      { idempotencyKey: keyFor("reserve-stock", saga) },
    ));
  return effectResult("reserve-stock", reservation.id, { reused: found !== undefined });
}

async function chargeCard(saga: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  const { ctx, order } = saga;
  await crashpoint("after-reserve", ctx.crash);
  const { payments } = ctx.clients;
  // The list API is consistent; the search API lags and could miss a charge made a moment ago.
  const found = (await payments.listCharges({ order_id: order.id })).find(
    (existing) => existing.status === "succeeded",
  );
  const charge =
    found ??
    (
      await payments.createCharge(sagaChargeRequest(order), {
        idempotencyKey: keyFor("charge-card", saga),
        ...holdReplyAt("after-charge-before-ack", ctx.crash?.env),
      })
    ).charge;
  return effectResult("charge-card", charge.id, { reused: found !== undefined });
}

async function createShipment(saga: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  const { ctx, order } = saga;
  await crashpoint("after-charge", ctx.crash);
  const { shipping } = ctx.clients;
  const found = (await shipping.listShipments(order.id)).find((existing) => existing.status === "created");
  const shipment =
    found ??
    (await shipping.createShipment(
      { order_id: order.id, address: order.address },
      {
        idempotencyKey: keyFor("create-shipment", saga),
        ...holdReplyAt("after-shipment-before-ack", ctx.crash?.env),
      },
    ));
  return effectResult("create-shipment", shipment.id, { reused: found !== undefined });
}

async function sendEmail(saga: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  const { ctx, order } = saga;
  await crashpoint("after-shipment", ctx.crash);
  const { mail } = ctx.clients;
  const found = (await mail.listMessages(order.id))[0];
  const message =
    found ??
    (await mail.sendMessage(confirmationEmail(order), {
      idempotencyKey: keyFor("send-email", saga),
    }));
  // An email can't be undone, so the step has no rollback refs.
  return effectResult("send-email", message.id, { reused: found !== undefined });
}

async function markDone({ ctx, order, run }: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  await crashpoint("after-email", ctx.crash);
  await crashpoint("before-done", ctx.crash);
  if (getOrder(ctx.db, order.id)?.status !== "DONE") {
    // One transaction: the order is DONE with its events, or none of it is.
    // Refused under a stale fence, it rolls back and the error stops the run.
    inTransaction(ctx.db, () => {
      writeStatus(ctx.db, order.id, "DONE", run.fence);
      recordEvent(ctx.db, { orderId: order.id, actor: SAGA_ACTOR, event: "fulfilled" });
      if (run.doneEvent !== undefined) {
        recordEvent(ctx.db, { orderId: order.id, ...run.doneEvent });
      }
    });
  }
  return { result: { status: "DONE" } };
}

const HANDLERS: Readonly<Record<SagaStepId, StepHandler>> = {
  "reserve-stock": reserveStock,
  "charge-card": chargeCard,
  "create-shipment": createShipment,
  "send-email": sendEmail,
  "mark-done": markDone,
};

/** The step's proven result when the run has one, else what its handler does. */
async function runStep(saga: Saga, stepId: SagaStepId): Promise<OmegaDurableTaskStepHandlerOutput> {
  const proven = stepId === "mark-done" ? undefined : saga.run.proven[stepId];
  return proven ?? (await HANDLERS[stepId](saga));
}

function stepsOf(saga: Saga): OmegaDurableTaskStepDefinition[] {
  return SAGA_STEP_IDS.map((stepId): OmegaDurableTaskStepDefinition => ({
    stepId,
    stepKind: "activity",
    input: { orderId: saga.order.id },
    handler: () => runStep(saga, stepId),
  }));
}

/**
 * The epoch's steps for `order`, shaped by `options`. Each is an activity:
 * once it succeeded, a re-run replays its journaled result. A proven step is
 * journaled from its proven result and calls nothing.
 */
export function sagaSteps(
  ctx: DurableJobContext,
  order: Order,
  options: SagaOptions = {},
): OmegaDurableTaskStepDefinition[] {
  return stepsOf({ ctx, order, run: sagaRun(order, options) });
}

/**
 * The journal as a driver holding `fence` on the order sees it: once the fence
 * is stale, saving a claim (`started`) or a failure throws StaleFenceError, so
 * the driver neither starts another step nor records a failure the driver
 * holding the newer fence would have to compensate. Saving what succeeded is
 * still allowed, because that effect happened.
 */
export function fencedJournal(
  journal: OmegaDurableTaskJournalStore,
  db: DatabaseSync,
  orderId: string,
  fence: number | undefined,
): OmegaDurableTaskJournalStore {
  return {
    save: async (record) => {
      if (record.status === "started" || record.status === "failed") {
        requireFence(db, orderId, fence, `journaling step ${record.stepId} as ${record.status}`);
      }
      return await journal.save(record);
    },
    get: (idempotencyKey) => journal.get(idempotencyKey),
    list: (filter) => journal.list(filter),
  };
}

// ---------------------------------------------------------------------------
// Compensation: each undo looks first and acts only when there is something to undo

async function releaseStock(saga: Saga, result: JsonValue | undefined): Promise<JsonValue> {
  const id = resultField(result, "reservationId");
  const { inventory } = saga.ctx.clients;
  const live = (await inventory.listReservations(saga.order.id)).some(
    (held) => held.id === id && held.status === "reserved",
  );
  if (live) {
    await inventory.release(id, { idempotencyKey: keyFor("release-stock", saga) });
  }
  return { reservationId: id, releasedNow: live };
}

async function refundCharge(saga: Saga, result: JsonValue | undefined): Promise<JsonValue> {
  const id = resultField(result, "chargeId");
  const { payments } = saga.ctx.clients;
  const live = (await payments.listCharges({ order_id: saga.order.id })).some(
    (charge) => charge.id === id && charge.status === "succeeded",
  );
  if (live) {
    await payments.refund(id, { idempotencyKey: keyFor("refund-charge", saga) });
  }
  return { chargeId: id, refundedNow: live };
}

async function cancelShipment(saga: Saga, result: JsonValue | undefined): Promise<JsonValue> {
  const id = resultField(result, "shipmentId");
  const { shipping } = saga.ctx.clients;
  const live = (await shipping.listShipments(saga.order.id)).some(
    (shipment) => shipment.id === id && shipment.status === "created",
  );
  if (live) {
    await shipping.cancelShipment(id, { idempotencyKey: keyFor("cancel-shipment", saga) });
  }
  return { shipmentId: id, cancelledNow: live };
}

const UNDO: Readonly<Record<string, Undo>> = {
  "reserve-stock": releaseStock,
  "charge-card": refundCharge,
  "create-shipment": cancelShipment,
};

async function undoStep(saga: Saga, record: OmegaDurableTaskCompensationRecord): Promise<JsonValue> {
  const undo = Object.hasOwn(UNDO, record.stepId) ? UNDO[record.stepId] : undefined;
  if (undo === undefined) {
    throw new Error(`step ${record.stepId} has no compensation`);
  }
  return await undo(saga, record.result);
}

/**
 * Undo every succeeded step that can be undone, newest first, then mark the
 * order FAILED. Omega journals each undone step as compensated, so a second
 * pass finds nothing left to undo. If an undo throws, the order stays
 * PROCESSING and the error propagates; recovery compensates the rest later.
 * A driver whose fence is stale undoes nothing: it throws StaleFenceError.
 */
async function compensateAndFail(
  saga: Saga,
  journal: OmegaDurableTaskJournalStore,
  error: string,
): Promise<DurableOutcome> {
  const { order, ctx, run } = saga;
  requireFence(ctx.db, order.id, run.fence, `undoing the saga after ${error}`);
  const receipt = await compensateOmegaDurableTaskEpoch({
    taskId: FULFIL_TASK_ID,
    epochId: run.epochId,
    journal,
    compensate: (record) => undoStep(saga, record),
  });
  const compensated = receipt.steps.map((step) => step.stepId);
  markFailed(ctx.db, order.id, SAGA_ACTOR, JSON.stringify({ error, compensated }), run.fence);
  return { orderId: order.id, status: "FAILED", error };
}

// ---------------------------------------------------------------------------
// Driving the epoch, and recovering it after a crash

/**
 * The recovery plan for an epoch: the order's own (its epoch id is the order
 * id) or a recovery's. `staleAfterMs: 0` because whoever asks knows that the
 * process that started a step is gone.
 */
export function planRecovery(
  journal: OmegaDurableTaskJournalStore,
  epochId: string,
): Promise<OmegaDurableTaskRecoveryPlan> {
  return planOmegaDurableTaskRecovery({
    taskId: FULFIL_TASK_ID,
    epochId,
    journal,
    expectedStepIds: SAGA_STEP_IDS,
    staleAfterMs: 0,
  });
}

/** Why an epoch failed: its failed step and that step's error. */
export function epochFailure(receipt: OmegaDurableTaskEpochReceipt): string {
  const failed = receipt.steps.find((step) => step.status === "failed");
  return failed === undefined ? "the epoch failed" : `${failed.stepId}: ${failed.error ?? "failed"}`;
}

/**
 * Run the epoch, taking over `takeOverStepIds`. A failed step journaled as
 * failed is permanent (Omega never runs it again), so the saga compensates.
 * A step refused because another live driver holds it is not journaled as
 * failed: the order stays PROCESSING and nothing is undone. A driver whose
 * fence went stale throws StaleFenceError and undoes nothing.
 */
async function driveEpoch(
  saga: Saga,
  journal: OmegaDurableTaskJournalStore,
  takeOverStepIds: readonly string[],
): Promise<DurableOutcome> {
  const { ctx, order, run } = saga;
  const receipt = await runOmegaDurableTaskEpoch({
    taskId: FULFIL_TASK_ID,
    epochId: run.epochId,
    journal: fencedJournal(journal, ctx.db, order.id, run.fence),
    steps: stepsOf(saga),
    takeOverStepIds,
  });
  if (receipt.status === "succeeded") {
    return { orderId: order.id, status: "DONE" };
  }
  const error = epochFailure(receipt);
  requireFence(ctx.db, order.id, run.fence, `going on after ${error}`);
  const plan = await planRecovery(journal, run.epochId);
  return plan.failedStepIds.length > 0
    ? await compensateAndFail(saga, journal, error)
    : { orderId: order.id, status: "PROCESSING", error };
}

/**
 * Fulfil an order: reserve stock, charge the card, book the shipment, email
 * the customer and mark it DONE, each step journaled. On a failed step,
 * compensate and end FAILED. A settled order is left as it is. Throws when
 * the order does not exist, when compensation cannot finish, or
 * StaleFenceError when `options.fence` is stale.
 */
export async function fulfilOrder(
  ctx: DurableJobContext,
  orderId: string,
  options: SagaOptions = {},
): Promise<DurableOutcome> {
  const order = requireOrder(ctx.db, orderId);
  if (isSettled(order.status)) {
    return { orderId, status: order.status };
  }
  const run = sagaRun(order, options);
  startProcessing(ctx.db, order, SAGA_ACTOR, run.fence);
  return await driveEpoch({ ctx, order, run }, openSagaJournal(ctx.dir), []);
}

/**
 * Recover an order whose process died: plan from the journal, then compensate
 * a failed epoch, or re-drive it, taking over every step the dead process had
 * started. Recovery takes those steps over instead of asking a person to
 * review them, because each one looks before it acts and sends a key derived
 * from business ids. A settled order is left as it is. `options` shape the
 * run, as for fulfilOrder; an epoch with no journal yet starts from its first
 * step.
 */
export async function recoverOrder(
  ctx: DurableJobContext,
  orderId: string,
  options: SagaOptions = {},
): Promise<DurableOutcome> {
  const order = requireOrder(ctx.db, orderId);
  if (isSettled(order.status)) {
    return { orderId, status: order.status };
  }
  const run = sagaRun(order, options);
  const journal = openSagaJournal(ctx.dir);
  const plan = await planRecovery(journal, run.epochId);
  (ctx.log ?? logLine)({
    service: SAGA_ACTOR,
    event: "recovery_planned",
    order_id: orderId,
    epoch_id: run.epochId,
    decision: plan.decision,
    started: plan.startedStepIds,
    failed: plan.failedStepIds,
    completed: plan.completedStepIds,
  });
  const saga: Saga = { ctx, order, run };
  if (plan.failedStepIds.length > 0) {
    return await compensateAndFail(saga, journal, plan.reasons.join(" "));
  }
  startProcessing(ctx.db, order, SAGA_ACTOR, run.fence);
  return await driveEpoch(saga, journal, plan.startedStepIds);
}

if (isMainModule(import.meta.url)) {
  await runOrderFromEnv(process.env, logLine, SAGA_ACTOR, fulfilOrder);
}
