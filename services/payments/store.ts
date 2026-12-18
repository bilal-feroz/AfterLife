// The payment provider's own database: charges and idempotency keys.
// It lives in its own SQLite file, so a crash of the shop never rolls back
// a charge the provider already made.

import { randomInt } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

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

/** The first response to an idempotent request, kept so it can be replayed. */
export type StoredResponse = { status: number; body: unknown };

export type IdempotencyRecord = {
  key: string;
  requestHash: string;
  response: StoredResponse;
  createdAt: string;
};

type Row = Record<string, unknown>;

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH = 12;

const statusList = CHARGE_STATUSES.map((status) => `'${status}'`).join(", ");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS charges (
  id TEXT PRIMARY KEY,
  amount_cents INTEGER NOT NULL,
  customer TEXT NOT NULL,
  order_id TEXT NULL,
  status TEXT NOT NULL CHECK (status IN (${statusList})),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS charges_by_order ON charges (order_id, created_at);
CREATE INDEX IF NOT EXISTS charges_by_customer ON charges (customer, created_at);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/** Open (or create) the payments database at `path`, with WAL on and the schema in place. */
export function openPaymentsDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

/** A fresh charge id: `ch_` plus 12 random letters and digits. */
export function newChargeId(): string {
  let suffix = "";
  for (let index = 0; index < ID_LENGTH; index++) {
    suffix += ID_ALPHABET.charAt(randomInt(ID_ALPHABET.length));
  }
  return `ch_${suffix}`;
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

function toIdempotencyRecord(row: Row): IdempotencyRecord {
  return {
    key: String(row.key),
    requestHash: String(row.request_hash),
    response: JSON.parse(String(row.response_json)) as StoredResponse,
    createdAt: String(row.created_at),
  };
}

/** Run `work` inside one write transaction: all of it lands, or none of it. */
export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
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

export function findIdempotencyKey(db: DatabaseSync, key: string): IdempotencyRecord | undefined {
  const row = db.prepare("SELECT * FROM idempotency_keys WHERE key = ?").get(key) as
    | Row
    | undefined;
  return row === undefined ? undefined : toIdempotencyRecord(row);
}

/** Store a key's first response. An expired key is overwritten, starting its TTL again. */
export function saveIdempotencyKey(db: DatabaseSync, record: IdempotencyRecord): void {
  db.prepare(
    `INSERT INTO idempotency_keys (key, request_hash, response_json, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET
       request_hash = excluded.request_hash,
       response_json = excluded.response_json,
       created_at = excluded.created_at`,
  ).run(record.key, record.requestHash, JSON.stringify(record.response), record.createdAt);
}
