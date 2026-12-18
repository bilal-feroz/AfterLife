// The shipping service's own database: shipments keyed by order.

import type { DatabaseSync } from "node:sqlite";
import { newId, openServiceDb, readStatus, sqlList, textOrNull, type Row } from "../kit/db.ts";
import { IDEMPOTENCY_SCHEMA } from "../kit/idempotency.ts";

export const SHIPMENT_STATUSES = ["created", "cancelled"] as const;

export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

/** A shipment as the API returns it. Field names are the wire names. */
export type Shipment = {
  id: string;
  order_id: string;
  address: string;
  status: ShipmentStatus;
  created_at: string;
  cancelled_at: string | null;
};

export type NewShipment = { id: string; orderId: string; address: string; createdAt: string };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shipments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (${sqlList(SHIPMENT_STATUSES)})),
  created_at TEXT NOT NULL,
  cancelled_at TEXT NULL
);
CREATE INDEX IF NOT EXISTS shipments_by_order ON shipments (order_id, created_at);
${IDEMPOTENCY_SCHEMA}`;

/** Open (or create) the shipping database at `path`, with WAL on and the schema in place. */
export function openShippingDb(path: string): DatabaseSync {
  return openServiceDb(path, SCHEMA);
}

/** A fresh shipment id: `shp_` plus 12 random letters and digits. */
export function newShipmentId(): string {
  return newId("shp");
}

function toShipment(row: Row): Shipment {
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    address: String(row.address),
    status: readStatus(SHIPMENT_STATUSES, row, "shipment"),
    created_at: String(row.created_at),
    cancelled_at: textOrNull(row.cancelled_at),
  };
}

export function insertShipment(db: DatabaseSync, shipment: NewShipment): Shipment {
  const row = db
    .prepare(
      `INSERT INTO shipments (id, order_id, address, status, created_at)
       VALUES (?, ?, ?, 'created', ?)
       RETURNING *`,
    )
    .get(shipment.id, shipment.orderId, shipment.address, shipment.createdAt) as Row;
  return toShipment(row);
}

export function getShipment(db: DatabaseSync, id: string): Shipment | undefined {
  const row = db.prepare("SELECT * FROM shipments WHERE id = ?").get(id) as Row | undefined;
  return row === undefined ? undefined : toShipment(row);
}

/** Shipments, optionally for one order, oldest first. */
export function listShipments(db: DatabaseSync, orderId?: string): Shipment[] {
  const rows = db
    .prepare(
      `SELECT * FROM shipments
       WHERE ($orderId IS NULL OR order_id = $orderId)
       ORDER BY created_at, rowid`,
    )
    .all({ $orderId: orderId ?? null }) as Row[];
  return rows.map(toShipment);
}

/**
 * Cancel a live shipment. Returns the updated shipment, or undefined when it
 * does not exist or was already cancelled.
 */
export function markCancelled(
  db: DatabaseSync,
  id: string,
  cancelledAt: string,
): Shipment | undefined {
  const row = db
    .prepare(
      `UPDATE shipments SET status = 'cancelled', cancelled_at = ?
       WHERE id = ? AND status = 'created'
       RETURNING *`,
    )
    .get(cancelledAt, id) as Row | undefined;
  return row === undefined ? undefined : toShipment(row);
}
