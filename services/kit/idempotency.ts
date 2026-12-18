// Idempotency keys with the rules Stripe documents, shared by every service:
// a key replays its first response until its TTL runs out and then counts as
// new, and a key reused with a different request is refused. Retries are at
// least once; these keys are what make repeating them safe.

import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction, type Row } from "./db.ts";
import {
  errorReply,
  headerValue,
  invalid,
  isRecord,
  ok,
  parseObject,
  readJsonBody,
  reply,
  type Clock,
  type Handler,
  type Params,
  type Reply,
  type Result,
} from "./http.ts";

export const DEFAULT_KEY_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_KEY_LENGTH = 255;

/** Every service database holds this table next to its own. */
export const IDEMPOTENCY_SCHEMA = `
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/** The first response to an idempotent request, kept so it can be replayed. */
export type StoredResponse = { status: number; body: unknown };

export type IdempotencyRecord = {
  key: string;
  requestHash: string;
  response: StoredResponse;
  createdAt: string;
};

/** What an idempotent endpoint needs from its service's context. */
export type IdempotencyContext = { db: DatabaseSync; clock: Clock; keyTtlMs: number };

export type EndpointOptions = {
  /** Read an empty body as this value instead of refusing it as invalid JSON. */
  emptyBody?: unknown;
};

function toIdempotencyRecord(row: Row): IdempotencyRecord {
  return {
    key: String(row.key),
    requestHash: String(row.request_hash),
    response: JSON.parse(String(row.response_json)) as StoredResponse,
    createdAt: String(row.created_at),
  };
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

/** JSON with object keys sorted, so key order never changes a request's identity. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isRecord(value)) {
    const fields = Object.keys(value)
      .sort((a, b) => a.localeCompare(b, "en"))
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Identity of a request: its method and path (`route`) and its canonical body. */
export function requestHash(route: string, body: unknown): string {
  return createHash("sha256").update(`${route}\n${canonicalJson(body)}`).digest("hex");
}

/** The request's `Idempotency-Key`, if it sent one: 1 to 255 characters. */
export function readIdempotencyKey(req: IncomingMessage): Result<string | undefined> {
  const key = headerValue(req, "idempotency-key");
  if (key === undefined) {
    return ok(undefined);
  }
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
    return invalid(`Idempotency-Key must be 1 to ${MAX_KEY_LENGTH} characters`);
  }
  return ok(key);
}

function isFresh(createdAt: string, at: Date, ttlMs: number): boolean {
  return Date.parse(createdAt) + ttlMs > at.getTime();
}

function replay(response: StoredResponse): Reply {
  return reply(response.status, response.body, { "Idempotent-Replayed": "true" });
}

/**
 * Run `execute` under an optional idempotency key, in one transaction with the
 * key's record. A fresh key with the same request replays the first response;
 * a fresh key with a different request is refused; an expired key counts as new.
 */
export function runIdempotent(
  ctx: IdempotencyContext,
  key: string | undefined,
  hash: string,
  execute: (at: Date) => Reply,
): Reply {
  return inTransaction(ctx.db, () => {
    const at = ctx.clock();
    if (key === undefined) {
      return execute(at);
    }
    const stored = findIdempotencyKey(ctx.db, key);
    if (stored !== undefined && isFresh(stored.createdAt, at, ctx.keyTtlMs)) {
      return stored.requestHash === hash
        ? replay(stored.response)
        : errorReply(400, "idempotency_key_reused");
    }
    const result = execute(at);
    saveIdempotencyKey(ctx.db, {
      key,
      requestHash: hash,
      response: { status: result.status, body: result.body },
      createdAt: at.toISOString(),
    });
    return result;
  });
}

/**
 * A mutating endpoint: read and validate the body, then execute under the
 * request's idempotency key. Requests refused by validation store no key.
 */
export function idempotentEndpoint<C extends IdempotencyContext, T>(
  parse: (body: unknown, params: Params) => Result<T>,
  execute: (ctx: C, input: T, at: Date) => Reply,
  options: EndpointOptions = {},
): Handler<C> {
  return async ({ ctx, req, target, params }) => {
    const body = await readJsonBody(req, options.emptyBody);
    if (!body.ok) {
      return body.reply;
    }
    const key = readIdempotencyKey(req);
    if (!key.ok) {
      return key.reply;
    }
    const input = parse(body.value, params);
    if (!input.ok) {
      return input.reply;
    }
    const hash = requestHash(`${req.method} ${target.pathname}`, body.value);
    return runIdempotent(ctx, key.value, hash, (at) => execute(ctx, input.value, at));
  };
}

/** The `:id` of an action route whose body is empty or `{}`. */
export function parsePathId(body: unknown, params: Params): Result<string> {
  const object = parseObject(body, []);
  return object.ok ? ok(String(params.id)) : object;
}

/**
 * An idempotent action on the record named by the route's `:id`, such as
 * `POST /shipments/:id/cancel`. It takes no parameters: the body may be empty.
 */
export function idempotentAction<C extends IdempotencyContext>(
  execute: (ctx: C, id: string, at: Date) => Reply,
): Handler<C> {
  return idempotentEndpoint(parsePathId, execute, { emptyBody: {} });
}
