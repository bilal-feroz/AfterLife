// The seven invariants from docs/ARCHITECTURE.md, checked against one order's
// snapshot. Every check is a pure function of the snapshot, and every result
// says in plain words what it saw, so a red result can be read without a
// debugger.

import type { Charge } from "../services/payments/client.ts";
import type { Reservation, Shipment } from "../shop/clients.ts";
import type { Snapshot } from "./snapshot.ts";

/** The invariants, in the order `checkInvariants` reports them. */
export const INVARIANT_NAMES = [
  "charge-at-most-once",
  "ship-at-most-once",
  "paid-implies-reserved",
  "shipped-implies-paid",
  "email-implies-shipped",
  "no-lost-orders",
  "stock-conserved",
] as const;

export type InvariantName = (typeof INVARIANT_NAMES)[number];

export type InvariantResult = { name: InvariantName; ok: boolean; detail: string };

/** How many of something an order has, e.g. `{ count: 2, label: "live charge" }`. */
type Tally = { count: number; label: string };

/** Succeeded, unrefunded charges, tagged or matched by customer and amount. */
export function liveCharges(snapshot: Snapshot): Charge[] {
  return [...snapshot.charges, ...snapshot.untaggedCharges].filter(
    (charge) => charge.status === "succeeded",
  );
}

/** Reservations still holding stock. */
export function liveReservations(snapshot: Snapshot): Reservation[] {
  return snapshot.reservations.filter((reservation) => reservation.status === "reserved");
}

/** Shipments that were not cancelled. */
export function liveShipments(snapshot: Snapshot): Shipment[] {
  return snapshot.shipments.filter((shipment) => shipment.status === "created");
}

/** `2 live charges`, `1 email`. */
function phrase(tally: Tally): string {
  return `${tally.count} ${tally.label}${tally.count === 1 ? "" : "s"}`;
}

function tally(count: number, label: string): Tally {
  return { count, label };
}

/** `given` may only exist alongside `needed`. */
function implication(name: InvariantName, given: Tally, needed: Tally): InvariantResult {
  if (given.count === 0) {
    return { name, ok: true, detail: `no ${given.label}` };
  }
  if (needed.count === 0) {
    return { name, ok: false, detail: `${phrase(given)} but no ${needed.label}` };
  }
  return { name, ok: true, detail: `${phrase(given)} and ${phrase(needed)}` };
}

/** No order has more than one successful, unrefunded charge. */
export function chargeAtMostOnce(snapshot: Snapshot): InvariantResult {
  const name = "charge-at-most-once";
  const live = liveCharges(snapshot);
  if (live.length === 0) {
    return { name, ok: true, detail: "no live charge" };
  }
  const untagged = live.filter((charge) => charge.metadata.order_id === undefined).length;
  const note = untagged === 0 ? "" : ` (${untagged} untagged, matched by customer and amount)`;
  const ids = live.map((charge) => charge.id).join(", ");
  return {
    name,
    ok: live.length === 1,
    detail: `${phrase(tally(live.length, "live charge"))}: ${ids}${note}`,
  };
}

/** No order has more than one live (not cancelled) shipment. */
export function shipAtMostOnce(snapshot: Snapshot): InvariantResult {
  const name = "ship-at-most-once";
  const live = liveShipments(snapshot);
  if (live.length === 0) {
    return { name, ok: true, detail: "no live shipment" };
  }
  const ids = live.map((shipment) => shipment.id).join(", ");
  return {
    name,
    ok: live.length === 1,
    detail: `${phrase(tally(live.length, "live shipment"))}: ${ids}`,
  };
}

/** Every charged order has a stock reservation. */
export function paidImpliesReserved(snapshot: Snapshot): InvariantResult {
  return implication(
    "paid-implies-reserved",
    tally(liveCharges(snapshot).length, "live charge"),
    tally(liveReservations(snapshot).length, "live reservation"),
  );
}

/** No shipment without a charge. */
export function shippedImpliesPaid(snapshot: Snapshot): InvariantResult {
  return implication(
    "shipped-implies-paid",
    tally(liveShipments(snapshot).length, "live shipment"),
    tally(liveCharges(snapshot).length, "live charge"),
  );
}

/** No confirmation email without a shipment. */
export function emailImpliesShipped(snapshot: Snapshot): InvariantResult {
  return implication(
    "email-implies-shipped",
    tally(snapshot.messages.length, "email"),
    tally(liveShipments(snapshot).length, "live shipment"),
  );
}

/** What a FAILED order still has that compensation should have undone. */
function leftUndone(snapshot: Snapshot): string[] {
  return [
    tally(liveCharges(snapshot).length, "live charge"),
    tally(liveReservations(snapshot).length, "live reservation"),
    tally(liveShipments(snapshot).length, "live shipment"),
  ]
    .filter((left) => left.count > 0)
    .map(phrase);
}

/** Every order ends DONE, FAILED with everything undone, or QUARANTINED; never stuck. */
export function noLostOrders(snapshot: Snapshot): InvariantResult {
  const name = "no-lost-orders";
  const { order } = snapshot;
  if (order === null) {
    return { name, ok: false, detail: `the shop has no order ${snapshot.orderId}` };
  }
  if (order.status === "DONE" || order.status === "QUARANTINED") {
    return { name, ok: true, detail: `ended ${order.status}` };
  }
  if (order.status !== "FAILED") {
    return { name, ok: false, detail: `stuck in ${order.status}` };
  }
  const left = leftUndone(snapshot);
  return left.length === 0
    ? { name, ok: true, detail: "ended FAILED with everything undone" }
    : { name, ok: false, detail: `ended FAILED without compensation: ${left.join(", ")} left` };
}

/**
 * Reserved plus available stock equals the starting stock. The SKU's counters
 * must add up, and the order must hold no more than it asked for: a
 * reservation repeated by a rerun takes stock that no order will ever ship.
 */
export function stockConserved(snapshot: Snapshot): InvariantResult {
  const name = "stock-conserved";
  const { stock, order } = snapshot;
  if (stock === null) {
    return { name, ok: true, detail: "no stock record to check" };
  }
  const { sku, initial, available, reserved } = stock;
  const balance = `${sku}: ${available} available + ${reserved} reserved, ${initial} at the start`;
  if (available + reserved !== initial) {
    return { name, ok: false, detail: `${balance} do not add up` };
  }
  const held = liveReservations(snapshot).reduce((sum, reservation) => sum + reservation.quantity, 0);
  const needs = order?.quantity ?? 0;
  const holding = `the order holds ${held} and needs ${needs}`;
  return { name, ok: held <= needs, detail: `${balance}; ${holding}` };
}

const CHECKS: readonly ((snapshot: Snapshot) => InvariantResult)[] = [
  chargeAtMostOnce,
  shipAtMostOnce,
  paidImpliesReserved,
  shippedImpliesPaid,
  emailImpliesShipped,
  noLostOrders,
  stockConserved,
];

/** Check every invariant, in the order of INVARIANT_NAMES. */
export function checkInvariants(snapshot: Snapshot): InvariantResult[] {
  return CHECKS.map((check) => check(snapshot));
}

/** The names of the invariants that do not hold. */
export function brokenInvariants(results: readonly InvariantResult[]): InvariantName[] {
  return results.filter((result) => !result.ok).map((result) => result.name);
}
