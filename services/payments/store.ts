// The payment provider's own database: charges and idempotency keys.
// It lives in its own SQLite file, so a crash of the shop never rolls back
// a charge the provider already made.

import type { DatabaseSync } from "node:sqlite";
import { newId, openServiceDb, sqlList, type Row } from "../kit/db.ts";
import { IDEMPOTENCY_SCHEMA } from "../kit/idempotency.ts";

export { inTransaction } from "../kit/db.ts";
export {
  findIdempotencyKey,
  saveIdempotencyKey,
  type IdempotencyRecord,
  type StoredResponse,
} from "../kit/idempotency.ts";

export const CHARGE_STATUSES = ["succeeded", "refunded"] as const;

export type ChargeStatus = (typeof CHARGE_STATUSES)[number];

/** A charge as the API returns it. Field names are the wire names. */
export type Charge = {
  id: string;
  amount_cents: number;
  customer: string;
  metadata: { order_id?: string };
  status: ChargeStatus;
  created_at: string;
};

export type NewCharge = {
  id: string;
  amountCents: number;
  customer: string;
  orderId: string | null;
  createdAt: string;
};

/** Every field is optional; `createdAtOrBefore` is an inclusive ISO cut-off. */
export type ChargeFilter = {
  orderId?: string;
  customer?: string;
  createdAtOrBefore?: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS charges (
  id TEXT PRIMARY KEY,
  amount_cents INTEGER NOT NULL,
  customer TEXT NOT NULL,
  order_id TEXT NULL,
  status TEXT NOT NULL CHECK (status IN (${sqlList(CHARGE_STATUSES)})),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS charges_by_order ON charges (order_id, created_at);
CREATE INDEX IF NOT EXISTS charges_by_customer ON charges (customer, created_at);
${IDEMPOTENCY_SCHEMA}`;

/** Open (or create) the payments database at `path`, with WAL on and the schema in place. */
export function openPaymentsDb(path: string): DatabaseSync {
  return openServiceDb(path, SCHEMA);
}

/** A fresh charge id: `ch_` plus 12 random letters and digits. */
export function newChargeId(): string {
  return newId("ch");
}

export function isChargeStatus(value: unknown): value is ChargeStatus {
  return (CHARGE_STATUSES as readonly unknown[]).includes(value);
}

function toCharge(row: Row): Charge {
  const status = row.status;
  if (!isChargeStatus(status)) {
    throw new Error(`charge ${String(row.id)} has unknown status ${String(status)}`);
  }
  return {
    id: String(row.id),
    amount_cents: Number(row.amount_cents),
    customer: String(row.customer),
    metadata: row.order_id === null ? {} : { order_id: String(row.order_id) },
    status,
    created_at: String(row.created_at),
  };
}

/** Insert a new, succeeded charge. */
export function insertCharge(db: DatabaseSync, charge: NewCharge): Charge {
  const row = db
    .prepare(
      `INSERT INTO charges (id, amount_cents, customer, order_id, status, created_at)
       VALUES (?, ?, ?, ?, 'succeeded', ?)
       RETURNING *`,
    )
    .get(charge.id, charge.amountCents, charge.customer, charge.orderId, charge.createdAt);
  return toCharge(row as Row);
}

export function getCharge(db: DatabaseSync, id: string): Charge | undefined {
  const row = db.prepare("SELECT * FROM charges WHERE id = ?").get(id) as Row | undefined;
  return row === undefined ? undefined : toCharge(row);
}

/** Charges matching every given filter, oldest first. */
export function listCharges(db: DatabaseSync, filter: ChargeFilter = {}): Charge[] {
  const rows = db
    .prepare(
      `SELECT * FROM charges
       WHERE ($orderId IS NULL OR order_id = $orderId)
         AND ($customer IS NULL OR customer = $customer)
         AND ($cutoff IS NULL OR created_at <= $cutoff)
       ORDER BY created_at, rowid`,
    )
    .all({
      $orderId: filter.orderId ?? null,
      $customer: filter.customer ?? null,
      $cutoff: filter.createdAtOrBefore ?? null,
    }) as Row[];
  return rows.map(toCharge);
}

/**
 * Mark a succeeded charge refunded. Returns the updated charge, or undefined
 * when the charge does not exist or was already refunded.
 */
export function markRefunded(db: DatabaseSync, id: string): Charge | undefined {
  const row = db
    .prepare(
      "UPDATE charges SET status = 'refunded' WHERE id = ? AND status = 'succeeded' RETURNING *",
    )
    .get(id) as Row | undefined;
  return row === undefined ? undefined : toCharge(row);
}
