// The mail service's own database: an append-only outbox of every message
// sent. Mail can't be undone, so nothing here updates or deletes a message.

import type { DatabaseSync } from "node:sqlite";
import { newId, openServiceDb, type Row } from "../kit/db.ts";
import { IDEMPOTENCY_SCHEMA } from "../kit/idempotency.ts";

/** A message as the API returns it. Field names are the wire names. */
export type Message = {
  id: string;
  to: string;
  order_id: string;
  subject: string;
  body: string;
  sent_at: string;
};

export type NewMessage = {
  id: string;
  to: string;
  orderId: string;
  subject: string;
  body: string;
  sentAt: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  order_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  sent_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_order ON messages (order_id, sent_at);
${IDEMPOTENCY_SCHEMA}`;

/** Open (or create) the mail database at `path`, with WAL on and the schema in place. */
export function openMailDb(path: string): DatabaseSync {
  return openServiceDb(path, SCHEMA);
}

/** A fresh message id: `msg_` plus 12 random letters and digits. */
export function newMessageId(): string {
  return newId("msg");
}

function toMessage(row: Row): Message {
  return {
    id: String(row.id),
    to: String(row.recipient),
    order_id: String(row.order_id),
    subject: String(row.subject),
    body: String(row.body),
    sent_at: String(row.sent_at),
  };
}

/** Append a message to the outbox. */
export function appendMessage(db: DatabaseSync, message: NewMessage): Message {
  const row = db
    .prepare(
      `INSERT INTO messages (id, recipient, order_id, subject, body, sent_at)
       VALUES (?, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
    .get(
      message.id,
      message.to,
      message.orderId,
      message.subject,
      message.body,
      message.sentAt,
    ) as Row;
  return toMessage(row);
}

/** Messages, optionally for one order, in the order they were sent. */
export function listMessages(db: DatabaseSync, orderId?: string): Message[] {
  const rows = db
    .prepare(
      `SELECT * FROM messages
       WHERE ($orderId IS NULL OR order_id = $orderId)
       ORDER BY sent_at, rowid`,
    )
    .all({ $orderId: orderId ?? null }) as Row[];
  return rows.map(toMessage);
}
