// The mock payment provider's HTTP face, modelled on Stripe's documented rules
// and strict on purpose: an Idempotency-Key replays its first response until
// the key's TTL runs out and then counts as new, the search API lags behind
// writes, and an outage switch makes the service unreachable.
// Mutating endpoints honour `X-Hold-Reply: <token>`: the change commits, then
// the reply waits for `POST /admin/release` or for the caller to hang up. That
// is how the chaos harness makes "charged, but the caller never heard back".

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  findIdempotencyKey,
  inTransaction,
  insertCharge,
  getCharge,
  listCharges,
  markRefunded,
  newChargeId,
  openPaymentsDb,
  saveIdempotencyKey,
  type ChargeFilter,
  type StoredResponse,
} from "./store.ts";

export const DEFAULT_PORT = 4100;
export const DEFAULT_DB_PATH = ".afterlife/services/payments.db";
export const DEFAULT_KEY_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SEARCH_LAG_MS = 2000;

const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_KEY_LENGTH = 255;

export type Clock = () => Date;
export type LogEntry = Record<string, unknown>;
export type Logger = (entry: LogEntry) => void;

export type PaymentsServerOptions = {
  port: number;
  dbPath: string;
  /** Source of "now". Defaults to the system clock. */
  clock?: Clock;
  /** Defaults to `PAYMENTS_KEY_TTL_MS`, else 24 hours. */
  keyTtlMs?: number;
  /** Defaults to `PAYMENTS_SEARCH_LAG_MS`, else 2000. */
  searchLagMs?: number;
  log?: Logger;
};

export type PaymentsServer = {
  url: string;
  close(): Promise<void>;
};

export type PaymentsConfig = {
  port: number;
  dbPath: string;
  keyTtlMs: number;
  searchLagMs: number;
};

type Env = Record<string, string | undefined>;

type Reply = { status: number; body: unknown; headers?: Record<string, string> };

type Result<T> = { ok: true; value: T } | { ok: false; reply: Reply };

type HeldReplies = Map<string, Set<() => void>>;

type Context = {
  db: DatabaseSync;
  clock: Clock;
  keyTtlMs: number;
  log: Logger;
  outage: { down: boolean; searchLagMs: number };
  held: HeldReplies;
};

type HandlerInput = { ctx: Context; req: IncomingMessage; url: URL };

type Route = {
  handler: (input: HandlerInput) => Reply | Promise<Reply>;
  /** Mutating routes take idempotency keys and honour X-Hold-Reply. */
  mutating: boolean;
};

type ChargeRequest = { amountCents: number; customer: string; orderId: string | null };

type OutageRequest = { down: boolean; searchLagMs: number | undefined };

/** Write one JSON object per line to stdout. */
export function logLine(entry: LogEntry): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

// ---------------------------------------------------------------------------
// Replies and request parsing

function reply(status: number, body: unknown, headers?: Record<string, string>): Reply {
  return headers === undefined ? { status, body } : { status, body, headers };
}

function errorReply(status: number, error: string, message?: string): Reply {
  return reply(status, message === undefined ? { error } : { error, message });
}

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

function invalid(message: string): Result<never> {
  return { ok: false, reply: errorReply(400, "invalid_request", message) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A JSON object that holds no keys outside `allowed`. */
function parseObject(body: unknown, allowed: readonly string[]): Result<Record<string, unknown>> {
  if (!isRecord(body)) {
    return invalid("body must be a JSON object");
  }
  const extra = Object.keys(body).find((key) => !allowed.includes(key));
  return extra === undefined ? ok(body) : invalid(`unknown parameter: ${extra}`);
}

function parseStringField(body: unknown, field: string): Result<string> {
  const object = parseObject(body, [field]);
  if (!object.ok) {
    return object;
  }
  const value = object.value[field];
  return isNonEmptyString(value) ? ok(value) : invalid(`${field} must be a non-empty string`);
}

function parseMetadata(metadata: unknown): Result<string | null> {
  if (metadata === undefined) {
    return ok(null);
  }
  if (!isRecord(metadata)) {
    return invalid("metadata must be an object");
  }
  const extra = Object.keys(metadata).find((key) => key !== "order_id");
  if (extra !== undefined) {
    return invalid(`unsupported metadata key: ${extra}`);
  }
  const orderId = metadata.order_id;
  if (orderId === undefined) {
    return ok(null);
  }
  return isNonEmptyString(orderId)
    ? ok(orderId)
    : invalid("metadata.order_id must be a non-empty string");
}

function parseChargeRequest(body: unknown): Result<ChargeRequest> {
  const object = parseObject(body, ["amount_cents", "customer", "metadata"]);
  if (!object.ok) {
    return object;
  }
  const { amount_cents: amountCents, customer, metadata } = object.value;
  if (!isNonNegativeInteger(amountCents) || amountCents === 0) {
    return invalid("amount_cents must be a positive integer");
  }
  if (!isNonEmptyString(customer)) {
    return invalid("customer must be a non-empty string");
  }
  const orderId = parseMetadata(metadata);
  if (!orderId.ok) {
    return orderId;
  }
  return ok({ amountCents, customer, orderId: orderId.value });
}

function parseOutageRequest(body: unknown): Result<OutageRequest> {
  const object = parseObject(body, ["down", "search_lag_ms"]);
  if (!object.ok) {
    return object;
  }
  const { down, search_lag_ms: searchLagMs } = object.value;
  if (typeof down !== "boolean") {
    return invalid("down must be a boolean");
  }
  if (searchLagMs === undefined) {
    return ok({ down, searchLagMs: undefined });
  }
  return isNonNegativeInteger(searchLagMs)
    ? ok({ down, searchLagMs })
    : invalid("search_lag_ms must be a non-negative integer");
}

function parseChargeFilter(url: URL): Result<ChargeFilter> {
  const orderId = url.searchParams.get("order_id");
  const customer = url.searchParams.get("customer");
  if (orderId === "" || customer === "") {
    return invalid("order_id and customer must not be empty when given");
  }
  return ok({ orderId: orderId ?? undefined, customer: customer ?? undefined });
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw.join(", ") : raw;
}

function readIdempotencyKey(req: IncomingMessage): Result<string | undefined> {
  const key = headerValue(req, "idempotency-key");
  if (key === undefined) {
    return ok(undefined);
  }
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
    return invalid(`Idempotency-Key must be 1 to ${MAX_KEY_LENGTH} characters`);
  }
  return ok(key);
}

/** Read the whole body as JSON. Oversized bodies are drained, then refused. */
async function readJsonBody(req: IncomingMessage): Promise<Result<unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size <= MAX_BODY_BYTES) {
      chunks.push(buffer);
    }
  }
  if (size > MAX_BODY_BYTES) {
    return { ok: false, reply: errorReply(413, "body_too_large") };
  }
  try {
    return ok(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    return { ok: false, reply: errorReply(400, "invalid_json") };
  }
}

// ---------------------------------------------------------------------------
// Idempotency: the same key rules Stripe documents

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

/** Identity of a request: its method, path and canonical body. */
function requestHash(route: string, body: unknown): string {
  return createHash("sha256").update(`${route}\n${canonicalJson(body)}`).digest("hex");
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
function runIdempotent(
  ctx: Context,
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
function idempotentEndpoint<T>(
  parse: (body: unknown) => Result<T>,
  execute: (ctx: Context, input: T, at: Date) => Reply,
): Route["handler"] {
  return async ({ ctx, req, url }) => {
    const body = await readJsonBody(req);
    if (!body.ok) {
      return body.reply;
    }
    const key = readIdempotencyKey(req);
    if (!key.ok) {
      return key.reply;
    }
    const input = parse(body.value);
    if (!input.ok) {
      return input.reply;
    }
    const hash = requestHash(`${req.method} ${url.pathname}`, body.value);
    return runIdempotent(ctx, key.value, hash, (at) => execute(ctx, input.value, at));
  };
}

// ---------------------------------------------------------------------------
// Endpoints

function createCharge(ctx: Context, input: ChargeRequest, at: Date): Reply {
  const charge = insertCharge(ctx.db, {
    id: newChargeId(),
    amountCents: input.amountCents,
    customer: input.customer,
    orderId: input.orderId,
    createdAt: at.toISOString(),
  });
  return reply(201, charge);
}

function refundCharge(ctx: Context, chargeId: string): Reply {
  const refunded = markRefunded(ctx.db, chargeId);
  if (refunded !== undefined) {
    return reply(200, refunded);
  }
  return getCharge(ctx.db, chargeId) === undefined
    ? errorReply(404, "charge_not_found")
    : errorReply(400, "charge_already_refunded");
}

function handleHealth(): Reply {
  return reply(200, { ok: true, service: "payments" });
}

/** The list API: consistent, shows every charge at once. */
function handleListCharges({ ctx, url }: HandlerInput): Reply {
  const filter = parseChargeFilter(url);
  return filter.ok ? reply(200, { data: listCharges(ctx.db, filter.value) }) : filter.reply;
}

/** The search API: eventually consistent, hides charges younger than the lag. */
function handleSearchCharges({ ctx, url }: HandlerInput): Reply {
  const filter = parseChargeFilter(url);
  if (!filter.ok) {
    return filter.reply;
  }
  const cutoff = new Date(ctx.clock().getTime() - ctx.outage.searchLagMs).toISOString();
  return reply(200, { data: listCharges(ctx.db, { ...filter.value, createdAtOrBefore: cutoff }) });
}

function outageState(ctx: Context): Reply {
  return reply(200, { down: ctx.outage.down, search_lag_ms: ctx.outage.searchLagMs });
}

async function handleOutage({ ctx, req }: HandlerInput): Promise<Reply> {
  const body = await readJsonBody(req);
  const input = body.ok ? parseOutageRequest(body.value) : body;
  if (!input.ok) {
    return input.reply;
  }
  ctx.outage.down = input.value.down;
  ctx.outage.searchLagMs = input.value.searchLagMs ?? ctx.outage.searchLagMs;
  return outageState(ctx);
}

async function handleRelease({ ctx, req }: HandlerInput): Promise<Reply> {
  const body = await readJsonBody(req);
  const token = body.ok ? parseStringField(body.value, "token") : body;
  return token.ok ? reply(200, { released: releaseHeld(ctx.held, token.value) }) : token.reply;
}

function handleHeld({ ctx }: HandlerInput): Reply {
  return reply(200, { tokens: [...ctx.held.keys()] });
}

const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ["GET /health", { handler: handleHealth, mutating: false }],
  [
    "POST /charges",
    { handler: idempotentEndpoint(parseChargeRequest, createCharge), mutating: true },
  ],
  ["GET /charges", { handler: handleListCharges, mutating: false }],
  ["GET /charges/search", { handler: handleSearchCharges, mutating: false }],
  [
    "POST /refunds",
    {
      handler: idempotentEndpoint(
        (body) => parseStringField(body, "charge_id"),
        (ctx, chargeId) => refundCharge(ctx, chargeId),
      ),
      mutating: true,
    },
  ],
  ["POST /admin/outage", { handler: handleOutage, mutating: false }],
  ["POST /admin/release", { handler: handleRelease, mutating: false }],
  ["GET /admin/held", { handler: handleHeld, mutating: false }],
]);

// ---------------------------------------------------------------------------
// Held replies

function addHeld(held: HeldReplies, token: string, release: () => void): void {
  const waiting = held.get(token) ?? new Set<() => void>();
  waiting.add(release);
  held.set(token, waiting);
}

function removeHeld(held: HeldReplies, token: string, release: () => void): void {
  const waiting = held.get(token);
  waiting?.delete(release);
  if (waiting?.size === 0) {
    held.delete(token);
  }
}

/** Let every reply held under `token` go. Returns whether any was waiting. */
function releaseHeld(held: HeldReplies, token: string): boolean {
  const waiting = held.get(token);
  if (waiting === undefined) {
    return false;
  }
  held.delete(token);
  for (const release of waiting) {
    release();
  }
  return true;
}

/**
 * Wait until `token` is released (resolves true) or the caller hangs up
 * (resolves false, and the reply is never written).
 */
function waitForRelease(held: HeldReplies, token: string, res: ServerResponse): Promise<boolean> {
  if (res.socket === null || res.socket.destroyed) {
    return Promise.resolve(false);
  }
  return new Promise((resolveHold) => {
    const finish = (delivered: boolean): void => {
      removeHeld(held, token, onRelease);
      res.off("close", onHangUp);
      resolveHold(delivered);
    };
    const onRelease = (): void => finish(true);
    const onHangUp = (): void => finish(false);
    addHeld(held, token, onRelease);
    res.on("close", onHangUp);
  });
}

// ---------------------------------------------------------------------------
// Server

function send(res: ServerResponse, result: Reply): void {
  const text = JSON.stringify(result.body);
  res.writeHead(result.status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...result.headers,
  });
  res.end(text);
}

async function handleRequest(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://payments.invalid");
  if (ctx.outage.down && !url.pathname.startsWith("/admin/")) {
    send(res, errorReply(503, "service_unavailable"));
    return;
  }
  const route = ROUTES.get(`${req.method} ${url.pathname}`);
  if (route === undefined) {
    send(res, errorReply(404, "not_found"));
    return;
  }
  const result = await route.handler({ ctx, req, url });
  const holdToken = route.mutating ? headerValue(req, "x-hold-reply") : undefined;
  if (isNonEmptyString(holdToken) && !(await waitForRelease(ctx.held, holdToken, res))) {
    return;
  }
  send(res, result);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestListener(ctx: Context) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    handleRequest(ctx, req, res).catch((error: unknown) => {
      ctx.log({
        service: "payments",
        event: "request_failed",
        method: req.method,
        path: req.url,
        error: errorMessage(error),
      });
      if (!res.headersSent && !res.destroyed) {
        send(res, errorReply(500, "internal_error"));
      }
    });
  };
}

function requireNonNegativeInteger(name: string, value: number): number {
  if (!isNonNegativeInteger(value)) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
  return value;
}

function readInteger(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  return requireNonNegativeInteger(name, Number(raw));
}

function createContext(options: PaymentsServerOptions): Context {
  const keyTtlMs = requireNonNegativeInteger(
    "keyTtlMs",
    options.keyTtlMs ?? readInteger(process.env, "PAYMENTS_KEY_TTL_MS", DEFAULT_KEY_TTL_MS),
  );
  const searchLagMs = requireNonNegativeInteger(
    "searchLagMs",
    options.searchLagMs ??
      readInteger(process.env, "PAYMENTS_SEARCH_LAG_MS", DEFAULT_SEARCH_LAG_MS),
  );
  return {
    db: openPaymentsDb(options.dbPath),
    clock: options.clock ?? (() => new Date()),
    keyTtlMs,
    log: options.log ?? logLine,
    outage: { down: false, searchLagMs },
    held: new Map(),
  };
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, HOST, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
}

async function closeServer(server: Server, db: DatabaseSync): Promise<void> {
  const closed = new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
  });
  server.closeAllConnections();
  await closed;
  db.close();
}

/**
 * Start the payments service on 127.0.0.1. Port 0 picks a free port; the
 * returned `url` names the real one. `close()` drops held replies, stops the
 * server and closes the database; calling it again is harmless.
 */
export async function startPaymentsServer(
  options: PaymentsServerOptions,
): Promise<PaymentsServer> {
  const ctx = createContext(options);
  const server = createServer(requestListener(ctx));
  try {
    await listen(server, options.port);
  } catch (error) {
    ctx.db.close();
    throw error;
  }
  const { port } = server.address() as AddressInfo;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${HOST}:${port}`,
    close: () => (closing ??= closeServer(server, ctx.db)),
  };
}

/** Settings from `PORT`, `PAYMENTS_DB`, `PAYMENTS_KEY_TTL_MS` and `PAYMENTS_SEARCH_LAG_MS`. */
export function paymentsConfigFromEnv(env: Env): PaymentsConfig {
  const dbPath = env.PAYMENTS_DB?.trim();
  return {
    port: readInteger(env, "PORT", DEFAULT_PORT),
    dbPath: dbPath === undefined || dbPath === "" ? DEFAULT_DB_PATH : dbPath,
    keyTtlMs: readInteger(env, "PAYMENTS_KEY_TTL_MS", DEFAULT_KEY_TTL_MS),
    searchLagMs: readInteger(env, "PAYMENTS_SEARCH_LAG_MS", DEFAULT_SEARCH_LAG_MS),
  };
}

/** Start from environment settings, creating the database's folder, and log where it listens. */
export async function startPaymentsFromEnv(
  env: Env = process.env,
  log: Logger = logLine,
): Promise<PaymentsServer> {
  const config = paymentsConfigFromEnv(env);
  mkdirSync(dirname(resolve(config.dbPath)), { recursive: true });
  const server = await startPaymentsServer({ ...config, log });
  log({ service: "payments", event: "listening", url: server.url, db: config.dbPath });
  return server;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(resolve(entry)).href === import.meta.url;
}

if (isMainModule()) {
  const server = await startPaymentsFromEnv();
  const stop = (): void => {
    server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
