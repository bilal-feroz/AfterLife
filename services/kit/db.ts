// SQLite helpers every service store shares. Each service keeps its own file,
// so a crash of the shop never rolls back what a service already did.

import { randomInt } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Row = Record<string, unknown>;

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH = 12;

/** Open (or create) a database at `path`, with WAL on and `schema` in place. */
export function openServiceDb(path: string, schema: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(schema);
  return db;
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

/** A fresh id: `<prefix>_` plus 12 random letters and digits. */
export function newId(prefix: string): string {
  let suffix = "";
  for (let index = 0; index < ID_LENGTH; index++) {
    suffix += ID_ALPHABET.charAt(randomInt(ID_ALPHABET.length));
  }
  return `${prefix}_${suffix}`;
}

/** SQL for a `CHECK (column IN (...))` list. */
export function sqlList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(", ");
}

/** A row's `status`, refused when it is not one of `statuses`. */
export function readStatus<T extends string>(statuses: readonly T[], row: Row, what: string): T {
  const status = row.status;
  if (!(statuses as readonly unknown[]).includes(status)) {
    throw new Error(`${what} ${String(row.id)} has unknown status ${String(status)}`);
  }
  return status as T;
}

export function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
