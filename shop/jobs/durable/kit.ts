// What both Omega ports of the order job share: where their durable state
// lives, their settings when run as a script, how an order starts and ends,
// and their log line.
//
// Both ports call crashpoint() and holdReplyAt() at the legacy job's points,
// in the legacy job's order. A port reaches a pause point such as
// `after-reserve` as the *next* step starts, so the step before it has already
// been checkpointed (naive port) or journaled (saga port); `after-email` and
// `before-done` both come as the last step starts. A `*-before-ack` point holds
// the reply of the call itself, so it lands after the effect and before
// anything is recorded.

import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CrashpointHooks } from "../../../chaos/crashpoints.ts";
import type { LogEntry, Logger } from "../../../services/kit/http.ts";
import { ensureParentDir, readText, type Env } from "../../../services/kit/service.ts";
import type { ServiceUrls } from "../../../services/start-all.ts";
import { createServiceClients, type ServiceClients } from "../../clients.ts";
import { getOrder, openShopDb, recordEvent, setStatus, type Order, type OrderStatus } from "../../db.ts";
import { DEFAULT_SHOP_DB, serviceUrlsFromEnv } from "../../worker.ts";

/** The variable naming the order a port runs on when started as a script. */
export const ORDER_ID_ENV = "ORDER_ID";

/** The variable naming the folder for checkpoints and journals. Defaults to `durable/` next to the shop database. */
export const DURABLE_DIR_ENV = "DURABLE_DIR";

/** Statuses an order never leaves: a port given such an order does nothing. */
export const SETTLED_STATUSES: readonly OrderStatus[] = ["DONE", "FAILED", "QUARANTINED"];

/** What a port runs with. */
export type DurableJobContext = {
  db: DatabaseSync;
  clients: ServiceClients;
  /** Where checkpoints and journals are kept. */
  dir: string;
  /** The crash plan's source (`env`) and the pause behaviour. Defaults to the process's. */
  crash?: CrashpointHooks;
  /** Gets the port's log lines. Defaults to one JSON line on stdout. */
  log?: Logger;
};

/** How a port left an order. `error` says why it is not DONE. */
export type DurableOutcome = { orderId: string; status: OrderStatus; error?: string };

/** A port's settings when it runs as a script. */
export type DurableJobConfig = { dbPath: string; urls: ServiceUrls; orderId: string; dir: string };

/** Where a shop's durable job state lives by default: `durable/` next to its database. */
export function durableDirFor(dbPath: string): string {
  return join(dirname(dbPath), "durable");
}

/** A file name for `orderId` that is safe on every file system. */
export function orderFileName(orderId: string, suffix: string): string {
  return `${encodeURIComponent(orderId)}${suffix}`;
}

export function isSettled(status: OrderStatus): boolean {
  return SETTLED_STATUSES.includes(status);
}

/** The order, or a thrown error when the shop has no such order. */
export function requireOrder(db: DatabaseSync, orderId: string): Order {
  const order = getOrder(db, orderId);
  if (order === undefined) {
    throw new Error(`order not found: ${orderId}`);
  }
  return order;
}

/**
 * A driver whose fencing token is stale: someone took a newer fence on the
 * order, so another driver owns it now. Thrown instead of writing, so the
 * driver stops; it is never a reason to undo anything.
 */
export class StaleFenceError extends Error {
  readonly orderId: string;
  /** The token the stale driver held; 0 when it held none. */
  readonly fence: number;

  constructor(orderId: string, fence: number | undefined, action: string) {
    const held = fence ?? 0;
    super(`stale fence ${held} on order ${orderId}: ${action} refused, because a newer fence was taken`);
    this.name = "StaleFenceError";
    this.orderId = orderId;
    this.fence = held;
  }
}

/** Whether a driver holding `fence` (none counts as 0) still owns the order: nobody took a newer fence. */
export function holdsFence(db: DatabaseSync, orderId: string, fence: number | undefined): boolean {
  return (getOrder(db, orderId)?.fence ?? 0) <= (fence ?? 0);
}

/** Throw StaleFenceError, naming `action`, unless a driver holding `fence` still owns the order. */
export function requireFence(db: DatabaseSync, orderId: string, fence: number | undefined, action: string): void {
  if (!holdsFence(db, orderId, fence)) {
    throw new StaleFenceError(orderId, fence, action);
  }
}

/** Set the order's status under `fence`, or throw StaleFenceError when the shop refuses the write. */
export function writeStatus(
  db: DatabaseSync,
  orderId: string,
  status: OrderStatus,
  fence: number | undefined,
): void {
  if (!setStatus(db, orderId, status, { fence })) {
    throw new StaleFenceError(orderId, fence, `setting it ${status}`);
  }
}

/**
 * Mark a PENDING order PROCESSING under `fence` and record that `actor`
 * started it. Any other order is left alone. Throws StaleFenceError when the
 * write is refused.
 */
export function startProcessing(db: DatabaseSync, order: Order, actor: string, fence?: number): void {
  if (order.status !== "PENDING") {
    return;
  }
  writeStatus(db, order.id, "PROCESSING", fence);
  recordEvent(db, { orderId: order.id, actor, event: "started" });
}

/** Mark the order FAILED under `fence` and record why. Throws StaleFenceError when the write is refused. */
export function markFailed(
  db: DatabaseSync,
  orderId: string,
  actor: string,
  detail: string,
  fence?: number,
): void {
  writeStatus(db, orderId, "FAILED", fence);
  recordEvent(db, { orderId, actor, event: "failed", detail });
}

/** The log line for one finished order, in the legacy worker's shape. */
export function durableOutcomeLogEntry(actor: string, outcome: DurableOutcome): LogEntry {
  const entry: LogEntry = {
    service: actor,
    event: "order_finished",
    order_id: outcome.orderId,
    status: outcome.status,
  };
  return outcome.error === undefined ? entry : { ...entry, error: outcome.error };
}

/**
 * Settings from `SHOP_DB`, the service URL variables, `ORDER_ID` (required)
 * and `DURABLE_DIR` (default `durable/` next to the shop database).
 */
export function durableJobConfigFromEnv(env: Env): DurableJobConfig {
  const dbPath = readText(env, "SHOP_DB", DEFAULT_SHOP_DB);
  const orderId = env[ORDER_ID_ENV]?.trim() ?? "";
  if (orderId === "") {
    throw new RangeError(`${ORDER_ID_ENV} must name the order to fulfil`);
  }
  return {
    dbPath,
    urls: serviceUrlsFromEnv(env),
    orderId,
    dir: readText(env, DURABLE_DIR_ENV, durableDirFor(dbPath)),
  };
}

/** A port's entry point: fulfil (or resume) one order, then log how it ended. */
export type FulfilOrder = (ctx: DurableJobContext, orderId: string) => Promise<DurableOutcome>;

/** Run `fulfil` on the order the environment names, log one line, and close the shop database. */
export async function runOrderFromEnv(
  env: Env,
  log: Logger,
  actor: string,
  fulfil: FulfilOrder,
): Promise<DurableOutcome> {
  const config = durableJobConfigFromEnv(env);
  ensureParentDir(config.dbPath);
  const db = openShopDb(config.dbPath);
  try {
    // One try per call, as the shop's own jobs have always made: no connect
    // retry (see workerClients in shop/worker.ts for why).
    const ctx: DurableJobContext = { db, clients: createServiceClients(config.urls), dir: config.dir, log };
    const outcome = await fulfil(ctx, config.orderId);
    log(durableOutcomeLogEntry(actor, outcome));
    return outcome;
  } finally {
    db.close();
  }
}
