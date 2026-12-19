// The inventory service's own database: stock per SKU and reservations keyed
// by order. Reserving takes stock out of `available`; releasing puts it back;
// a delivery adds the same units to `available` and to `initial`. So
// `available + reserved` always equals a SKU's `initial` stock.
//
// Deliveries happen only under a RestockPolicy: before a reservation takes
// stock, a SKU whose available stock is below the policy's mark gets one
// delivery of the policy's units, in the reservation's transaction. Without a
// policy there are none.

import type { DatabaseSync } from "node:sqlite";
import { newId, openServiceDb, readStatus, sqlList, textOrNull, type Row } from "../kit/db.ts";
import { IDEMPOTENCY_SCHEMA } from "../kit/idempotency.ts";

export const RESERVATION_STATUSES = ["reserved", "released"] as const;

export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

/** A reservation as the API returns it. Field names are the wire names. */
export type Reservation = {
  id: string;
  order_id: string;
  sku: string;
  quantity: number;
  status: ReservationStatus;
  created_at: string;
  released_at: string | null;
};

/** A SKU's stock. `reserved` is the sum of its live reservations. */
export type Stock = { sku: string; initial: number; available: number; reserved: number };

/** Starting stock per SKU. */
export type StockSeed = Readonly<Record<string, number>>;

export type NewReservation = {
  id: string;
  orderId: string;
  sku: string;
  quantity: number;
  createdAt: string;
};

/** When a SKU gets a delivery, and of how much: `units` more whenever its available stock is below `below`. */
export type RestockPolicy = { below: number; units: number };

/** A delivery that landed: the SKU, how many units arrived, and its available stock after them. */
export type Delivery = { sku: string; units: number; available: number };

/** How a reservation went, with the delivery that came before it, if one did. */
export type ReserveOutcome =
  | { ok: true; reservation: Reservation; delivery?: Delivery }
  | { ok: false; reason: "unknown_sku" | "out_of_stock"; delivery?: Delivery };

export const DEFAULT_SEED: StockSeed = { "SKU-LAMP": 1000, "SKU-MUG": 1000, "SKU-CHAIR": 1000 };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS stock (
  sku TEXT PRIMARY KEY,
  initial INTEGER NOT NULL CHECK (initial >= 0),
  available INTEGER NOT NULL CHECK (available >= 0)
);
CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  sku TEXT NOT NULL REFERENCES stock (sku),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  status TEXT NOT NULL CHECK (status IN (${sqlList(RESERVATION_STATUSES)})),
  created_at TEXT NOT NULL,
  released_at TEXT NULL
);
CREATE INDEX IF NOT EXISTS reservations_by_order ON reservations (order_id, created_at);
${IDEMPOTENCY_SCHEMA}`;

const STOCK_QUERY = `
SELECT stock.sku, stock.initial, stock.available,
  COALESCE(
    (SELECT SUM(quantity) FROM reservations
     WHERE reservations.sku = stock.sku AND status = 'reserved'),
    0
  ) AS reserved
FROM stock`;

/** Open (or create) the inventory database at `path`, with WAL on and the schema in place. */
export function openInventoryDb(path: string): DatabaseSync {
  return openServiceDb(path, SCHEMA);
}

/** A fresh reservation id: `res_` plus 12 random letters and digits. */
export function newReservationId(): string {
  return newId("res");
}

/** Add SKUs the database does not hold yet. Stock already there is left alone. */
export function seedStock(db: DatabaseSync, seed: StockSeed): void {
  const insert = db.prepare(
    "INSERT INTO stock (sku, initial, available) VALUES (?, ?, ?) ON CONFLICT (sku) DO NOTHING",
  );
  for (const [sku, quantity] of Object.entries(seed)) {
    insert.run(sku, quantity, quantity);
  }
}

function toStock(row: Row): Stock {
  return {
    sku: String(row.sku),
    initial: Number(row.initial),
    available: Number(row.available),
    reserved: Number(row.reserved),
  };
}

function toReservation(row: Row): Reservation {
  return {
    id: String(row.id),
    order_id: String(row.order_id),
    sku: String(row.sku),
    quantity: Number(row.quantity),
    status: readStatus(RESERVATION_STATUSES, row, "reservation"),
    created_at: String(row.created_at),
    released_at: textOrNull(row.released_at),
  };
}

export function getStock(db: DatabaseSync, sku: string): Stock | undefined {
  const row = db.prepare(`${STOCK_QUERY} WHERE stock.sku = ?`).get(sku) as Row | undefined;
  return row === undefined ? undefined : toStock(row);
}

/** Every SKU's stock, by SKU. */
export function listStock(db: DatabaseSync): Stock[] {
  return (db.prepare(`${STOCK_QUERY} ORDER BY stock.sku`).all() as Row[]).map(toStock);
}

/**
 * One delivery for `sku` when its available stock is below `policy.below`:
 * `policy.units` more, added to both `available` and `initial`, so
 * `available + reserved` still equals `initial`. Undefined when the stock is at
 * or above the mark, or the SKU is unknown. Run it inside a transaction.
 */
export function deliverIfLow(db: DatabaseSync, sku: string, policy: RestockPolicy): Delivery | undefined {
  const row = db
    .prepare(
      `UPDATE stock SET available = available + $units, initial = initial + $units
       WHERE sku = $sku AND available < $below
       RETURNING available`,
    )
    .get({ $sku: sku, $units: policy.units, $below: policy.below }) as Row | undefined;
  return row === undefined ? undefined : { sku, units: policy.units, available: Number(row.available) };
}

/**
 * Take `quantity` out of a SKU's available stock and record the reservation.
 * With a `restock` policy, a SKU below its mark first gets a delivery
 * (deliverIfLow), which the outcome carries; a reservation larger than the
 * stock after it still fails with `out_of_stock`. Run it inside a transaction
 * so everything lands together.
 */
export function reserveStock(db: DatabaseSync, reservation: NewReservation, restock?: RestockPolicy): ReserveOutcome {
  const delivery = restock === undefined ? undefined : deliverIfLow(db, reservation.sku, restock);
  const outcome = takeStock(db, reservation);
  return delivery === undefined ? outcome : { ...outcome, delivery };
}

function takeStock(db: DatabaseSync, reservation: NewReservation): ReserveOutcome {
  const taken = db
    .prepare(
      "UPDATE stock SET available = available - $quantity WHERE sku = $sku AND available >= $quantity",
    )
    .run({ $sku: reservation.sku, $quantity: reservation.quantity });
  if (Number(taken.changes) === 0) {
    const known = getStock(db, reservation.sku) !== undefined;
    return { ok: false, reason: known ? "out_of_stock" : "unknown_sku" };
  }
  const row = db
    .prepare(
      `INSERT INTO reservations (id, order_id, sku, quantity, status, created_at)
       VALUES (?, ?, ?, ?, 'reserved', ?)
       RETURNING *`,
    )
    .get(
      reservation.id,
      reservation.orderId,
      reservation.sku,
      reservation.quantity,
      reservation.createdAt,
    ) as Row;
  return { ok: true, reservation: toReservation(row) };
}

export function getReservation(db: DatabaseSync, id: string): Reservation | undefined {
  const row = db.prepare("SELECT * FROM reservations WHERE id = ?").get(id) as Row | undefined;
  return row === undefined ? undefined : toReservation(row);
}

/** Reservations, optionally for one order, oldest first. */
export function listReservations(db: DatabaseSync, orderId?: string): Reservation[] {
  const rows = db
    .prepare(
      `SELECT * FROM reservations
       WHERE ($orderId IS NULL OR order_id = $orderId)
       ORDER BY created_at, rowid`,
    )
    .all({ $orderId: orderId ?? null }) as Row[];
  return rows.map(toReservation);
}

/**
 * Release a live reservation and put its stock back. Returns the updated
 * reservation, or undefined when it does not exist or was already released.
 * Run it inside a transaction so both land together.
 */
export function releaseReservation(
  db: DatabaseSync,
  id: string,
  releasedAt: string,
): Reservation | undefined {
  const row = db
    .prepare(
      `UPDATE reservations SET status = 'released', released_at = ?
       WHERE id = ? AND status = 'reserved'
       RETURNING *`,
    )
    .get(releasedAt, id) as Row | undefined;
  if (row === undefined) {
    return undefined;
  }
  const released = toReservation(row);
  db.prepare("UPDATE stock SET available = available + ? WHERE sku = ?").run(
    released.quantity,
    released.sku,
  );
  return released;
}
