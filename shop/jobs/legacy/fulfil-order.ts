// The legacy order job: the fragile background job AFTERLIFE exists to rescue.
// It is kept the way the team wrote it, flaws included, because the crew
// investigates and fixes it. Every deliberate flaw is marked `LEGACY:`; the
// durable ports in shop/jobs/durable are where they get fixed, not here.
//
// A thrown error ends the order FAILED. A process that dies mid-job ends
// nothing: the order stays PROCESSING until retry-stuck.ts puts it back.
//
// The crashpoint() and holdReplyAt() calls are the chaos harness's kill
// switches (chaos/crashpoints.ts), not part of the job: each is a no-op unless
// AFTERLIFE_CRASH_POINT names its point.

import type { DatabaseSync } from "node:sqlite";
import { crashpoint, holdReplyAt } from "../../../chaos/crashpoints.ts";
import { errorMessage } from "../../../services/kit/http.ts";
import type { NewChargeRequest } from "../../../services/payments/client.ts";
import type { MessageRequest, ServiceClients } from "../../clients.ts";
import { getOrder, recordEvent, setStatus, type Order } from "../../db.ts";

/** Names the legacy job in the audit log. */
export const LEGACY_ACTOR = "legacy-worker";

export type LegacyFlags = {
  /** Send `metadata.order_id` with the charge. Older code paths did not. */
  tagCharges: boolean;
};

export type LegacyJobContext = {
  db: DatabaseSync;
  clients: ServiceClients;
  legacyFlags: LegacyFlags;
};

export type LegacyOutcome =
  | { orderId: string; status: "DONE" }
  | { orderId: string; status: "FAILED"; error: string };

/** Where the confirmation email for a customer goes. */
export function customerEmail(customer: string): string {
  return `${customer}@example.com`;
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** The charge the legacy job sends for `order`. */
export function legacyChargeRequest(order: Order, flags: LegacyFlags): NewChargeRequest {
  const charge = { amount_cents: order.amountCents, customer: order.customer };
  // LEGACY: older code paths never tagged the charge with the order id. Such a
  // charge can only be matched to its order by customer and amount, which is
  // what makes some recoveries ambiguous.
  return flags.tagCharges ? { ...charge, metadata: { order_id: order.id } } : charge;
}

/** The confirmation email for `order`. */
export function confirmationEmail(order: Order): MessageRequest {
  return {
    to: customerEmail(order.customer),
    order_id: order.id,
    subject: `Your order ${order.id} is on its way`,
    body: `We charged ${formatCents(order.amountCents)} for ${order.quantity} x ${order.sku}, shipping to ${order.address}.`,
  };
}

async function fulfil(ctx: LegacyJobContext, order: Order): Promise<void> {
  const { db, clients } = ctx;
  // LEGACY: no check that the order is still PENDING and no fencing token. Once
  // a recovery has fenced the order the shop refuses this job's status writes
  // (an unfenced write counts as fence 0), but the job never notices: a worker
  // that wakes up late still calls the services.
  setStatus(db, order.id, "PROCESSING");

  // LEGACY: no progress is recorded between the steps below and no call looks
  // before it acts. After a crash nobody can tell which steps ran, and running
  // the job again repeats every one of them.
  await clients.inventory.reserve({ order_id: order.id, sku: order.sku, quantity: order.quantity });
  await crashpoint("after-reserve");
  // LEGACY: the charge carries no Idempotency-Key. If the reply is lost, or the
  // job runs again, the card is charged again.
  await clients.payments.createCharge(
    legacyChargeRequest(order, ctx.legacyFlags),
    holdReplyAt("after-charge-before-ack"),
  );
  await crashpoint("after-charge");
  await clients.shipping.createShipment(
    { order_id: order.id, address: order.address },
    holdReplyAt("after-shipment-before-ack"),
  );
  await crashpoint("after-shipment");
  await clients.mail.sendMessage(confirmationEmail(order));
  await crashpoint("after-email");

  await crashpoint("before-done");
  setStatus(db, order.id, "DONE");
  recordEvent(db, { orderId: order.id, actor: LEGACY_ACTOR, event: "fulfilled" });
}

/**
 * Reserve stock, charge the card, create the shipment, email the customer and
 * mark the order DONE. On any error the order ends FAILED. Throws only when the
 * order does not exist.
 */
export async function fulfilOrderLegacy(
  ctx: LegacyJobContext,
  orderId: string,
): Promise<LegacyOutcome> {
  const order = getOrder(ctx.db, orderId);
  if (order === undefined) {
    throw new Error(`order not found: ${orderId}`);
  }
  try {
    await fulfil(ctx, order);
    return { orderId, status: "DONE" };
  } catch (error) {
    const message = errorMessage(error);
    // LEGACY: the order is marked FAILED and left there. Nothing already done
    // is undone: the stock stays reserved, the card stays charged and the
    // shipment stays booked.
    setStatus(ctx.db, orderId, "FAILED");
    recordEvent(ctx.db, { orderId, actor: LEGACY_ACTOR, event: "failed", detail: message });
    return { orderId, status: "FAILED", error: message };
  }
}
