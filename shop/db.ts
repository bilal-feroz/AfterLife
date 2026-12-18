// The shop's own database: orders and their audit log.
// Every order write can carry a fencing token, so a late legacy worker cannot
// overwrite a recovery that took a newer token. A write with no token counts
// as token 0: it lands only while nobody has fenced the order, so code that
// knows nothing about fencing, such as the legacy worker, is refused too.

import { DatabaseSync } from "node:sqlite";
import { now } from "./clock.ts";

export const ORDER_STATUSES = [
  "PENDING",
  "PROCESSING",
  "DONE",
  "FAILED",
  "QUARANTINED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type Order = {
  id: string;
  customer: string;
  sku: string;
  quantity: number;
  amountCents: number;
  address: string;
  status: OrderStatus;
  fence: number;
  createdAt: string;
  updatedAt: string;
};

export type NewOrder = {
  id: string;
  customer: string;
  sku: string;
  quantity: number;
  amountCents: number;
  address: string;
  status?: OrderStatus;
};

export type OrderEvent = {
  id: number;
  orderId: string;
  at: string;
  actor: string;
  event: string;
  detail: string | null;
};

export type NewOrderEvent = {
  orderId: string;
  actor: string;
  event: string;
  detail?: string;
};

export type SetStatusOptions = {
  fence?: number;
};

type Row = Record<string, unknown>;

const statusList = ORDER_STATUSES.map((status) => `'${status}'`).join(", ");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer TEXT,
  sku TEXT,
  quantity INTEGER,
  amount_cents INTEGER,
  address TEXT,
  status TEXT CHECK (status IN (${statusList})),
  fence INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS orders_by_status ON orders (status, created_at);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT,
  at TEXT,
  actor TEXT,
  event TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS order_events_by_order ON order_events (order_id, id);
`;

/** Open (or create) the shop database at `path`, with WAL on and the schema in place. */
export function openShopDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

export function isOrderStatus(value: unknown): value is OrderStatus {
  return (ORDER_STATUSES as readonly unknown[]).includes(value);
}

function toOrder(row: Row): Order {
  const status = row.status;
  if (!isOrderStatus(status)) {
    throw new Error(`order ${String(row.id)} has unknown status ${String(status)}`);
  }
  return {
    id: String(row.id),
    customer: String(row.customer),
    sku: String(row.sku),
    quantity: Number(row.quantity),
    amountCents: Number(row.amount_cents),
    address: String(row.address),
    status,
    fence: Number(row.fence),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toOrderEvent(row: Row): OrderEvent {
  return {
    id: Number(row.id),
    orderId: String(row.order_id),
    at: String(row.at),
    actor: String(row.actor),
    event: String(row.event),
    detail: row.detail === null ? null : String(row.detail),
  };
}

/** Insert a new order. Status defaults to PENDING and the fence starts at 0. */
export function insertOrder(db: DatabaseSync, order: NewOrder): Order {
  const at = now();
  const row = db
    .prepare(
      `INSERT INTO orders
         (id, customer, sku, quantity, amount_cents, address, status, fence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
       RETURNING *`,
    )
    .get(
      order.id,
      order.customer,
      order.sku,
      order.quantity,
      order.amountCents,
      order.address,
      order.status ?? "PENDING",
      at,
      at,
    );
  return toOrder(row as Row);
}

export function getOrder(db: DatabaseSync, id: string): Order | undefined {
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as Row | undefined;
  return row === undefined ? undefined : toOrder(row);
}

/** Orders in one status, oldest first. */
export function listOrdersByStatus(db: DatabaseSync, status: OrderStatus): Order[] {
  const rows = db
    .prepare("SELECT * FROM orders WHERE status = ? ORDER BY created_at, id")
    .all(status) as Row[];
  return rows.map(toOrder);
}

/**
 * Set an order's status. The write only lands when the row's fence is not
 * newer than the caller's token; with no `fence` the token is 0, so it lands
 * only while nobody has fenced the order. Returns whether a row changed.
 */
export function setStatus(
  db: DatabaseSync,
  id: string,
  status: OrderStatus,
  options: SetStatusOptions = {},
): boolean {
  const result = db
    .prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND fence <= ?")
    .run(status, now(), id, options.fence ?? 0);
  return Number(result.changes) > 0;
}

/** Take a new fencing token for an order: increments its fence and returns it. */
export function takeFence(db: DatabaseSync, id: string): number {
  const row = db
    .prepare("UPDATE orders SET fence = fence + 1 WHERE id = ? RETURNING fence")
    .get(id) as Row | undefined;
  if (row === undefined) {
    throw new Error(`order not found: ${id}`);
  }
  return Number(row.fence);
}

/**
 * Take a new fencing token only while the order is in `status`, in one
 * statement, so nothing can change the status between the look and the fence.
 * Returns the token, or undefined when the order is in another status or
 * does not exist.
 */
export function takeFenceWhile(db: DatabaseSync, id: string, status: OrderStatus): number | undefined {
  const row = db
    .prepare("UPDATE orders SET fence = fence + 1 WHERE id = ? AND status = ? RETURNING fence")
    .get(id, status) as Row | undefined;
  return row === undefined ? undefined : Number(row.fence);
}

/** Append to the audit log. Returns the new event's id. */
export function recordEvent(db: DatabaseSync, event: NewOrderEvent): number {
  const result = db
    .prepare(
      "INSERT INTO order_events (order_id, at, actor, event, detail) VALUES (?, ?, ?, ?, ?)",
    )
    .run(event.orderId, now(), event.actor, event.event, event.detail ?? null);
  return Number(result.lastInsertRowid);
}

/** Every order's audit events `actor` recorded as `event` at or after `since` (an ISO time), in the order written. */
export function listEventsSince(db: DatabaseSync, actor: string, event: string, since: string): OrderEvent[] {
  const rows = db
    .prepare("SELECT * FROM order_events WHERE actor = ? AND event = ? AND at >= ? ORDER BY id")
    .all(actor, event, since) as Row[];
  return rows.map(toOrderEvent);
}

/** An order's audit log, in the order it was written. */
export function listEvents(db: DatabaseSync, orderId: string): OrderEvent[] {
  const rows = db
    .prepare("SELECT * FROM order_events WHERE order_id = ? ORDER BY id")
    .all(orderId) as Row[];
  return rows.map(toOrderEvent);
}
