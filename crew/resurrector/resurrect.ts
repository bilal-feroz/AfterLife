// The Resurrector: acts on one entry of the Coroner's Recovery Manifest, and
// only on it. RESUME and SAFE_EXECUTE take a fencing token on the order, then
// drive the saga from shop/jobs/durable/fulfil-order.ts under a new epoch,
// `resurrect-<orderId>-<night>`, with every shop write carrying the token. The
// other classes wait for a later sweep or a person, so they are skipped.
//
// RESUME passes the Coroner's confirmed steps in: each is journaled from its
// evidence id and its service is never called. SAFE_EXECUTE drives every step
// from the start with fresh idempotency keys, `<step>:<epochId>`. Both kinds
// of key are derived from business ids, so a drain killed mid-step and run
// again sends the same keys: at least once, made safe by idempotency keys.
//
// A run that finds a newer fence on the order stops: another driver owns it.
// That is reported, never retried, and nothing is undone.
//
// A run that ends DONE records a `resurrected` audit event in the same
// transaction as the DONE status. The fence only guards the shop's own row: a
// legacy worker that wakes up late still calls the services. The Coroner's
// aftercare re-examines every order carrying that event, and catches it.

import type { DatabaseSync } from "node:sqlite";
import { isRecord, logLine } from "../../services/kit/http.ts";
import { recordEvent, getOrder, takeFenceWhile, type OrderStatus } from "../../shop/db.ts";
import {
  FULFIL_TASK_ID,
  openSagaJournal,
  provenResult,
  recoverOrder,
  type EffectStepId,
  type ProvenResults,
  type SagaOptions,
} from "../../shop/jobs/durable/fulfil-order.ts";
import { StaleFenceError, type DurableJobContext, type DurableOutcome } from "../../shop/jobs/durable/kit.ts";
import { FENCED_EVENT, RESURRECTED_EVENT, RESURRECTOR_ACTOR } from "../actors.ts";
import { requireNight, type ManifestEntry } from "../coroner/manifest.ts";
import { PROVEN_STEPS, type ConfirmedSteps, type CoronerClass, type ProvenStep } from "../coroner/rules.ts";

/** The classes the Resurrector acts on. */
export const ACTING_CLASSES = ["RESUME", "SAFE_EXECUTE"] as const;

export type ActingClass = (typeof ACTING_CLASSES)[number];

/** What resurrect needs from a manifest entry. A ManifestEntry is one. */
export type ResurrectEntry = Pick<ManifestEntry, "orderId" | "class" | "confirmedSteps">;

/** A saga context plus the night the manifest is for. */
export type ResurrectContext = DurableJobContext & { night: string };

export type Skipped = { orderId: string; class: CoronerClass; skipped: true; reason: string };

export type Driven = {
  orderId: string;
  class: ActingClass;
  skipped: false;
  epochId: string;
  fence: number;
  /** The order's status when the run ended. */
  status: OrderStatus;
  /** True when a newer fence stopped the run: another driver owns the order. */
  staleFence: boolean;
  error?: string;
  /**
   * How many charges the legacy restart path (requeue and run the whole job
   * again) would have made again, which the run reused instead: 1 when its
   * charge step reused a charge already there, else 0.
   */
  duplicateChargesAvoided: number;
  /** Those charges in cents: the money the run protected from being taken twice. */
  duplicateChargesAvoidedCents: number;
};

export type Resurrection = Skipped | Driven;

const WHY_SKIPPED: Readonly<Record<Exclude<CoronerClass, ActingClass>, string>> = {
  WAIT_RECHECK: "only the lagging search API answered, so the next sweep rechecks the order",
  RECONCILE: "the order has more than one confirmed charge, so a person approves a refund",
  QUARANTINE: "the evidence is missing, contradictory or unreachable, so a person decides",
};

/** The saga step each proven step of the Coroner is. */
const SAGA_STEP_OF: Readonly<Record<ProvenStep, EffectStepId>> = {
  reserve: "reserve-stock",
  charge: "charge-card",
  shipment: "create-shipment",
  email: "send-email",
};

export function isActingClass(value: CoronerClass): value is ActingClass {
  return (ACTING_CLASSES as readonly string[]).includes(value);
}

/** `resurrect-<orderId>-<night>`: the epoch a recovery runs under, new for each night. */
export function resurrectEpochId(orderId: string, night: string): string {
  return `resurrect-${orderId}-${requireNight(night)}`;
}

/** The saga results the confirmed steps prove: each step from the first id the evidence gave for it. */
export function provenFromConfirmed(confirmed: ConfirmedSteps): ProvenResults {
  const proven: ProvenResults = {};
  for (const step of PROVEN_STEPS) {
    const id = confirmed[step]?.[0];
    if (id !== undefined) {
      proven[SAGA_STEP_OF[step]] = provenResult(SAGA_STEP_OF[step], id);
    }
  }
  return proven;
}

/** What the Resurrector's audit events about a run say: its fence, epoch and class. */
export function runDetail(fence: number, epochId: string, decided: ActingClass): string {
  return JSON.stringify({ fence, epoch_id: epochId, class: decided });
}

/**
 * How the saga runs for an acting class under `fence`: RESUME from the proven
 * steps with the order's own keys, which also match any key an earlier saga
 * run sent; SAFE_EXECUTE from the start with fresh keys scoped to the epoch.
 * Either way the run records the `resurrected` event with the DONE status.
 */
export function sagaOptionsFor(
  entry: ResurrectEntry & { class: ActingClass },
  night: string,
  fence: number,
): SagaOptions {
  const epochId = resurrectEpochId(entry.orderId, night);
  const doneEvent = { actor: RESURRECTOR_ACTOR, event: RESURRECTED_EVENT, detail: runDetail(fence, epochId, entry.class) };
  return entry.class === "RESUME"
    ? { epochId, keyScope: entry.orderId, fence, proven: provenFromConfirmed(entry.confirmedSteps), doneEvent }
    : { epochId, keyScope: epochId, fence, proven: {}, doneEvent };
}

/** Whether the epoch's charge step reused a charge that was already there instead of making one. */
export async function chargeWasReused(dir: string, epochId: string): Promise<boolean> {
  const [record] = await openSagaJournal(dir).list({ taskId: FULFIL_TASK_ID, epochId, stepId: "charge-card" });
  const result = record?.result;
  return isRecord(result) && result.reused === true;
}

function currentStatus(db: DatabaseSync, orderId: string): OrderStatus {
  const order = getOrder(db, orderId);
  if (order === undefined) {
    throw new Error(`order not found: ${orderId}`);
  }
  return order.status;
}

/** The fence on a PROCESSING order, or why there is none. Throws when the shop has no such order. */
function fenceOrder(db: DatabaseSync, orderId: string): number | string {
  const fence = takeFenceWhile(db, orderId, "PROCESSING");
  return fence ?? `the order is ${currentStatus(db, orderId)} now, not PROCESSING as the Coroner saw it`;
}

/** Drive the saga, turning a stale fence into an outcome instead of an error. */
async function driveSaga(
  ctx: ResurrectContext,
  orderId: string,
  options: SagaOptions,
): Promise<DurableOutcome & { staleFence: boolean }> {
  try {
    return { ...(await recoverOrder(ctx, orderId, options)), staleFence: false };
  } catch (error) {
    if (!(error instanceof StaleFenceError)) {
      throw error;
    }
    return { orderId, status: currentStatus(ctx.db, orderId), error: error.message, staleFence: true };
  }
}

function skip(entry: ResurrectEntry, reason: string, ctx: ResurrectContext): Skipped {
  (ctx.log ?? logLine)({
    service: RESURRECTOR_ACTOR,
    event: "order_skipped",
    order_id: entry.orderId,
    class: entry.class,
    reason,
  });
  return { orderId: entry.orderId, class: entry.class, skipped: true, reason };
}

/**
 * Act on one manifest entry. RESUME and SAFE_EXECUTE fence the order and
 * drive the saga; every other class, and an order that is no longer
 * PROCESSING, is skipped and nothing is touched. A stale fence stops the run
 * and is reported in the result. Any other failure throws, for the queue to
 * retry.
 */
export async function resurrect(entry: ResurrectEntry, ctx: ResurrectContext): Promise<Resurrection> {
  const { class: decided } = entry;
  if (!isActingClass(decided)) {
    return skip(entry, WHY_SKIPPED[decided], ctx);
  }
  const fence = fenceOrder(ctx.db, entry.orderId);
  if (typeof fence === "string") {
    return skip(entry, fence, ctx);
  }
  const options = sagaOptionsFor({ ...entry, class: decided }, ctx.night, fence);
  const epochId = options.epochId ?? entry.orderId;
  recordEvent(ctx.db, {
    orderId: entry.orderId,
    actor: RESURRECTOR_ACTOR,
    event: FENCED_EVENT,
    detail: runDetail(fence, epochId, decided),
  });
  const outcome = await driveSaga(ctx, entry.orderId, options);
  const avoided = (await chargeWasReused(ctx.dir, epochId)) ? 1 : 0;
  const amountCents = getOrder(ctx.db, entry.orderId)?.amountCents ?? 0;
  const result: Driven = {
    orderId: entry.orderId,
    class: decided,
    skipped: false,
    epochId,
    fence,
    status: outcome.status,
    staleFence: outcome.staleFence,
    duplicateChargesAvoided: avoided,
    duplicateChargesAvoidedCents: avoided * amountCents,
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
  };
  (ctx.log ?? logLine)({
    service: RESURRECTOR_ACTOR,
    event: outcome.staleFence ? "stale_fence" : "order_driven",
    order_id: entry.orderId,
    class: decided,
    epoch_id: epochId,
    fence,
    status: outcome.status,
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
  });
  return result;
}
