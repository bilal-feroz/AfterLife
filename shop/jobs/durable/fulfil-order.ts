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
// Run it as a script with `node shop/jobs/durable/fulfil-order.ts`; settings
// come from the environment (see durableJobConfigFromEnv).

import { join } from "node:path";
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
import { isRecord, logLine } from "../../../services/kit/http.ts";
import { isMainModule } from "../../../services/kit/service.ts";
import type { NewChargeRequest } from "../../../services/payments/client.ts";
import { getOrder, recordEvent, setStatus, type Order } from "../../db.ts";
import { confirmationEmail } from "../legacy/fulfil-order.ts";
import {
  isSettled,
  markFailed,
  requireOrder,
  runOrderFromEnv,
  startProcessing,
  type DurableJobContext,
  type DurableOutcome,
} from "./kit.ts";

/** Names the saga port in the audit log and its log lines. */
export const SAGA_ACTOR = "afterlife-omega";

/** The durable task every order's epoch belongs to. The epoch id is the order id. */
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

/** The journal's file name inside the durable folder. */
export const JOURNAL_FILE = "fulfil-order.journal.jsonl";

/** One order on its way through the saga. */
type Saga = { ctx: DurableJobContext; order: Order };

type StepHandler = (saga: Saga) => Promise<OmegaDurableTaskStepHandlerOutput>;

type Undo = (saga: Saga, result: JsonValue | undefined) => Promise<JsonValue>;

export function sagaJournalPath(dir: string): string {
  return join(dir, JOURNAL_FILE);
}

export function openSagaJournal(dir: string): OmegaDurableTaskJournalStore {
  return new FileOmegaDurableTaskJournalStore(sagaJournalPath(dir));
}

/** `<step>:<orderId>`: the same on every attempt, so a repeated call is replayed instead of done twice. */
export function idempotencyKeyFor(step: string, orderId: string): string {
  return `${step}:${orderId}`;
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

function undoable(result: JsonObject, rollbackBundleId: string): OmegaDurableTaskStepHandlerOutput {
  return { result, rollbackRefs: { rollbackBundleId } };
}

// ---------------------------------------------------------------------------
// Steps: each looks first and acts only when nothing is there. The crash
// points are the legacy job's (see kit.ts): a step passes the pause point of
// the step before it as it starts, after that step is journaled.

async function reserveStock({ ctx, order }: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  const { inventory } = ctx.clients;
  const found = (await inventory.listReservations(order.id)).find((held) => held.status === "reserved");
  const reservation =
    found ??
    (await inventory.reserve(
      { order_id: order.id, sku: order.sku, quantity: order.quantity },
      { idempotencyKey: idempotencyKeyFor("reserve-stock", order.id) },
    ));
  return undoable({ reservationId: reservation.id, reused: found !== undefined }, `release:${reservation.id}`);
}

async function chargeCard({ ctx, order }: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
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
        idempotencyKey: idempotencyKeyFor("charge-card", order.id),
        ...holdReplyAt("after-charge-before-ack", ctx.crash?.env),
      })
    ).charge;
  return undoable({ chargeId: charge.id, reused: found !== undefined }, `refund:${charge.id}`);
}

async function createShipment({ ctx, order }: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  await crashpoint("after-charge", ctx.crash);
  const { shipping } = ctx.clients;
  const found = (await shipping.listShipments(order.id)).find((existing) => existing.status === "created");
  const shipment =
    found ??
    (await shipping.createShipment(
      { order_id: order.id, address: order.address },
      {
        idempotencyKey: idempotencyKeyFor("create-shipment", order.id),
        ...holdReplyAt("after-shipment-before-ack", ctx.crash?.env),
      },
    ));
  return undoable({ shipmentId: shipment.id, reused: found !== undefined }, `cancel:${shipment.id}`);
}

async function sendEmail({ ctx, order }: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  await crashpoint("after-shipment", ctx.crash);
  const { mail } = ctx.clients;
  const found = (await mail.listMessages(order.id))[0];
  const message =
    found ??
    (await mail.sendMessage(confirmationEmail(order), {
      idempotencyKey: idempotencyKeyFor("send-email", order.id),
    }));
  // An email can't be undone, so the step has no rollback refs.
  return { result: { messageId: message.id, reused: found !== undefined } };
}

async function markDone({ ctx, order }: Saga): Promise<OmegaDurableTaskStepHandlerOutput> {
  await crashpoint("after-email", ctx.crash);
  await crashpoint("before-done", ctx.crash);
  if (getOrder(ctx.db, order.id)?.status !== "DONE") {
    setStatus(ctx.db, order.id, "DONE");
    recordEvent(ctx.db, { orderId: order.id, actor: SAGA_ACTOR, event: "fulfilled" });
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

/** The epoch's steps for `order`. Each is an activity: once it succeeded, a re-run replays its journaled result. */
export function sagaSteps(ctx: DurableJobContext, order: Order): OmegaDurableTaskStepDefinition[] {
  return SAGA_STEP_IDS.map((stepId): OmegaDurableTaskStepDefinition => ({
    stepId,
    stepKind: "activity",
    input: { orderId: order.id },
    handler: () => HANDLERS[stepId]({ ctx, order }),
  }));
}

// ---------------------------------------------------------------------------
// Compensation: each undo looks first and acts only when there is something to undo

async function releaseStock({ ctx, order }: Saga, result: JsonValue | undefined): Promise<JsonValue> {
  const id = resultField(result, "reservationId");
  const { inventory } = ctx.clients;
  const live = (await inventory.listReservations(order.id)).some(
    (held) => held.id === id && held.status === "reserved",
  );
  if (live) {
    await inventory.release(id, { idempotencyKey: idempotencyKeyFor("release-stock", order.id) });
  }
  return { reservationId: id, releasedNow: live };
}

async function refundCharge({ ctx, order }: Saga, result: JsonValue | undefined): Promise<JsonValue> {
  const id = resultField(result, "chargeId");
  const { payments } = ctx.clients;
  const live = (await payments.listCharges({ order_id: order.id })).some(
    (charge) => charge.id === id && charge.status === "succeeded",
  );
  if (live) {
    await payments.refund(id, { idempotencyKey: idempotencyKeyFor("refund-charge", order.id) });
  }
  return { chargeId: id, refundedNow: live };
}

async function cancelShipment({ ctx, order }: Saga, result: JsonValue | undefined): Promise<JsonValue> {
  const id = resultField(result, "shipmentId");
  const { shipping } = ctx.clients;
  const live = (await shipping.listShipments(order.id)).some(
    (shipment) => shipment.id === id && shipment.status === "created",
  );
  if (live) {
    await shipping.cancelShipment(id, { idempotencyKey: idempotencyKeyFor("cancel-shipment", order.id) });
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
 */
async function compensateAndFail(
  saga: Saga,
  journal: OmegaDurableTaskJournalStore,
  error: string,
): Promise<DurableOutcome> {
  const { order, ctx } = saga;
  const receipt = await compensateOmegaDurableTaskEpoch({
    taskId: FULFIL_TASK_ID,
    epochId: order.id,
    journal,
    compensate: (record) => undoStep(saga, record),
  });
  const compensated = receipt.steps.map((step) => step.stepId);
  markFailed(ctx.db, order.id, SAGA_ACTOR, JSON.stringify({ error, compensated }));
  return { orderId: order.id, status: "FAILED", error };
}

// ---------------------------------------------------------------------------
// Driving the epoch, and recovering it after a crash

/**
 * The recovery plan for an order's epoch. `staleAfterMs: 0` because whoever
 * asks knows that the process that started a step is gone.
 */
export function planRecovery(
  journal: OmegaDurableTaskJournalStore,
  orderId: string,
): Promise<OmegaDurableTaskRecoveryPlan> {
  return planOmegaDurableTaskRecovery({
    taskId: FULFIL_TASK_ID,
    epochId: orderId,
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
 * failed: the order stays PROCESSING and nothing is undone.
 */
async function driveEpoch(
  saga: Saga,
  journal: OmegaDurableTaskJournalStore,
  takeOverStepIds: readonly string[],
): Promise<DurableOutcome> {
  const orderId = saga.order.id;
  const receipt = await runOmegaDurableTaskEpoch({
    taskId: FULFIL_TASK_ID,
    epochId: orderId,
    journal,
    steps: sagaSteps(saga.ctx, saga.order),
    takeOverStepIds,
  });
  if (receipt.status === "succeeded") {
    return { orderId, status: "DONE" };
  }
  const error = epochFailure(receipt);
  const plan = await planRecovery(journal, orderId);
  return plan.failedStepIds.length > 0
    ? await compensateAndFail(saga, journal, error)
    : { orderId, status: "PROCESSING", error };
}

/**
 * Fulfil an order: reserve stock, charge the card, book the shipment, email
 * the customer and mark it DONE, each step journaled. On a failed step,
 * compensate and end FAILED. A settled order is left as it is. Throws when
 * the order does not exist, or when compensation cannot finish.
 */
export async function fulfilOrder(ctx: DurableJobContext, orderId: string): Promise<DurableOutcome> {
  const order = requireOrder(ctx.db, orderId);
  if (isSettled(order.status)) {
    return { orderId, status: order.status };
  }
  startProcessing(ctx.db, order, SAGA_ACTOR);
  return await driveEpoch({ ctx, order }, openSagaJournal(ctx.dir), []);
}

/**
 * Recover an order whose process died: plan from the journal, then compensate
 * a failed epoch, or re-drive it, taking over every step the dead process had
 * started. Recovery takes those steps over instead of asking a person to
 * review them, because each one looks before it acts and sends a key derived
 * from the order id. A settled order is left as it is.
 */
export async function recoverOrder(ctx: DurableJobContext, orderId: string): Promise<DurableOutcome> {
  const order = requireOrder(ctx.db, orderId);
  if (isSettled(order.status)) {
    return { orderId, status: order.status };
  }
  const journal = openSagaJournal(ctx.dir);
  const plan = await planRecovery(journal, orderId);
  (ctx.log ?? logLine)({
    service: SAGA_ACTOR,
    event: "recovery_planned",
    order_id: orderId,
    decision: plan.decision,
    started: plan.startedStepIds,
    failed: plan.failedStepIds,
    completed: plan.completedStepIds,
  });
  const saga: Saga = { ctx, order };
  if (plan.failedStepIds.length > 0) {
    return await compensateAndFail(saga, journal, plan.reasons.join(" "));
  }
  startProcessing(ctx.db, order, SAGA_ACTOR);
  return await driveEpoch(saga, journal, plan.startedStepIds);
}

if (isMainModule(import.meta.url)) {
  await runOrderFromEnv(process.env, logLine, SAGA_ACTOR, fulfilOrder);
}
