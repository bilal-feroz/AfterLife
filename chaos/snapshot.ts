// The evidence for one order: the shop's row and audit log, and every
// service's records for it, read through the services' own APIs. The chaos
// harness takes one when it has killed a job and one after the job's restart
// path; the invariant checker reads them.

import type { DatabaseSync } from "node:sqlite";
import {
  ServiceApiError,
  type InventoryClient,
  type Message,
  type PaymentsClient,
  type Reservation,
  type ServiceClients,
  type Shipment,
  type Stock,
} from "../shop/clients.ts";
import { getOrder, listEvents, type Order, type OrderEvent } from "../shop/db.ts";
import type { Charge } from "../services/payments/client.ts";

export type Snapshot = {
  orderId: string;
  /** The shop's row for the order, or null when the shop has no such order. */
  order: Order | null;
  /** The order's audit log, oldest first. */
  events: OrderEvent[];
  /** Charges tagged with the order id, from the consistent list API. */
  charges: Charge[];
  /**
   * Charges with no order id whose customer and amount match the order: how an
   * untagged legacy charge for it looks. The match is only exact while the
   * order is the customer's only one at that amount, as in a harness run.
   */
  untaggedCharges: Charge[];
  reservations: Reservation[];
  /** The stock of the order's SKU, or null when there is no order or the inventory does not know the SKU. */
  stock: Stock | null;
  shipments: Shipment[];
  messages: Message[];
};

/** Charges with no order id whose customer and amount match `order`. */
export async function untaggedChargesFor(order: Order, payments: PaymentsClient): Promise<Charge[]> {
  const charges = await payments.listCharges({ customer: order.customer });
  return charges.filter(
    (charge) => charge.metadata.order_id === undefined && charge.amount_cents === order.amountCents,
  );
}

/** The stock of `sku`, or null when the inventory does not know it. Other failures propagate. */
export async function stockOf(sku: string, inventory: InventoryClient): Promise<Stock | null> {
  try {
    return await inventory.getStock(sku);
  } catch (error) {
    if (error instanceof ServiceApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

/** Read everything the shop and the services hold about `orderId`. */
export async function takeSnapshot(
  orderId: string,
  db: DatabaseSync,
  clients: ServiceClients,
): Promise<Snapshot> {
  const order = getOrder(db, orderId) ?? null;
  const [charges, untaggedCharges, reservations, stock, shipments, messages] = await Promise.all([
    clients.payments.listCharges({ order_id: orderId }),
    order === null ? [] : untaggedChargesFor(order, clients.payments),
    clients.inventory.listReservations(orderId),
    order === null ? null : stockOf(order.sku, clients.inventory),
    clients.shipping.listShipments(orderId),
    clients.mail.listMessages(orderId),
  ]);
  return {
    orderId,
    order,
    events: listEvents(db, orderId),
    charges,
    untaggedCharges,
    reservations,
    stock,
    shipments,
    messages,
  };
}
