// The team's old "fix" for orders stuck in PROCESSING: put them back to PENDING
// so the worker runs the whole job again. It is kept as written, flaws marked
// `LEGACY:`, because it is the restart that double-charges.

import type { DatabaseSync } from "node:sqlite";
import { requireNonNegativeInteger } from "../../../services/kit/service.ts";
import { now } from "../../clock.ts";
import { listOrdersByStatus, recordEvent, setStatus, type Order } from "../../db.ts";

/** Names this fix in the audit log. */
export const RETRY_ACTOR = "legacy-retry-stuck";

export type RetryContext = { db: DatabaseSync };

/** Whether `order` was last written more than `olderThanMs` before `at` (an ISO time). */
export function isStuck(order: Order, olderThanMs: number, at: string): boolean {
  return Date.parse(at) - Date.parse(order.updatedAt) > olderThanMs;
}

/**
 * Put every PROCESSING order last written more than `olderThanMs` ago back to
 * PENDING, record a `requeued` event for each, and return their ids, oldest
 * first. An order a recovery has fenced is refused by the shop, so it is not
 * requeued, gets no event and is not returned.
 */
export function retryStuckOrders(ctx: RetryContext, olderThanMs: number): string[] {
  requireNonNegativeInteger("olderThanMs", olderThanMs);
  const at = now();
  // LEGACY: "stuck" only means "PROCESSING for a while". A slow job that is
  // still running looks the same as one whose process died after charging the
  // card, and neither case is checked against the services.
  const stuck = listOrdersByStatus(ctx.db, "PROCESSING").filter((order) =>
    isStuck(order, olderThanMs, at),
  );
  const requeued: string[] = [];
  for (const order of stuck) {
    // LEGACY: PENDING makes the worker run the whole job again from the first
    // step, so the rerun reserves stock and charges the card a second time.
    // The write has no fencing token and no check that the order is still
    // PROCESSING, so it can also undo a slow job that just finished. Only a
    // recovery's fence stops it: an unfenced write counts as fence 0, so the
    // shop refuses it once a recovery has fenced the order.
    if (!setStatus(ctx.db, order.id, "PENDING")) {
      continue;
    }
    recordEvent(ctx.db, {
      orderId: order.id,
      actor: RETRY_ACTOR,
      event: "requeued",
      detail: JSON.stringify({ stuck_since: order.updatedAt }),
    });
    requeued.push(order.id);
  }
  return requeued;
}
