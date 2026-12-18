// The night's traffic: a steady stream of orders (ORDERS_PER_MINUTE, default
// 4) and the legacy workers that process them, the way the shop runs by day.
// Run it with `node chaos/traffic.ts`; settings come from the environment (see
// trafficConfigFromEnv). SIGINT or SIGTERM stops placing orders at once and
// stops each worker after the order in hand.
//
// Traffic never makes an order stuck by itself: it only places PENDING orders
// and runs the legacy job on them. Stuck orders come from chaos/outage.ts,
// which kills a real worker mid-job.

import type { DatabaseSync } from "node:sqlite";
import { logLine, type LogEntry, type Logger } from "../services/kit/http.ts";
import {
  ensureParentDir,
  isMainModule,
  readInteger,
  requireNonNegativeInteger,
  type Env,
} from "../services/kit/service.ts";
import type { ServiceUrls } from "../services/start-all.ts";
import { createServiceClients } from "../shop/clients.ts";
import { getOrder, insertOrder, openShopDb, type NewOrder, type Order } from "../shop/db.ts";
import type { LegacyJobContext } from "../shop/jobs/legacy/fulfil-order.ts";
import { orderStream } from "../shop/orders.ts";
import {
  runLegacyWorker,
  stopSignalFrom,
  workerConfigFromEnv,
  type WorkerOptions,
  type WorkerSummary,
} from "../shop/worker.ts";
import { CRASH_POINT_ENV } from "./crashpoints.ts";
import { requirePositiveInteger, systemLoopClock, type LoopClock } from "./loop.ts";

/** Names the traffic in its log lines. */
export const TRAFFIC_NAME = "traffic";
export const DEFAULT_ORDERS_PER_MINUTE = 4;
export const DEFAULT_TRAFFIC_SEED = 1;
export const DEFAULT_TRAFFIC_WORKERS = 2;

const MINUTE_MS = 60_000;

export type TrafficConfig = {
  dbPath: string;
  urls: ServiceUrls;
  /** How long an idle worker waits before it looks for a PENDING order again. */
  pollMs: number;
  tagCharges: boolean;
  ordersPerMinute: number;
  /** Fixes which orders are placed: the same seed places the same stream. */
  seed: number;
  /** How many legacy workers run side by side. */
  workers: number;
};

export type PlacingOptions = {
  ordersPerMinute: number;
  seed: number;
  /** Defaults to the system clock. */
  clock?: LoopClock;
  /** Stops placing at once, even mid-wait. */
  signal?: AbortSignal;
  /** Gets one entry per order placed, and the workers' entries. Defaults to one JSON line on stdout. */
  log?: Logger;
  /** Stop placing after this many orders. Defaults to no limit. */
  maxOrders?: number;
};

export type TrafficOptions = PlacingOptions & {
  ctx: LegacyJobContext;
  workers: number;
  pollMs: number;
};

export type TrafficSummary = { placed: number; workers: WorkerSummary[] };

/** The gap between two orders at `ordersPerMinute`, in milliseconds. */
export function orderIntervalMs(ordersPerMinute: number): number {
  return MINUTE_MS / requirePositiveInteger("ordersPerMinute", ordersPerMinute);
}

/**
 * Insert the stream's next order that the database does not hold yet. Ids an
 * earlier run with the same seed already placed are skipped, so a restarted
 * traffic process carries on instead of failing on a duplicate id.
 */
export function placeNextOrder(db: DatabaseSync, next: () => NewOrder): Order {
  let order = next();
  while (getOrder(db, order.id) !== undefined) {
    order = next();
  }
  return insertOrder(db, order);
}

/** The log line for one placed order. */
export function placedLogEntry(order: Order): LogEntry {
  return {
    service: TRAFFIC_NAME,
    event: "order_placed",
    order_id: order.id,
    sku: order.sku,
    quantity: order.quantity,
    amount_cents: order.amountCents,
  };
}

/** Wait until `dueAt` on `clock`, not at all when it has passed. False when the signal stopped the wait. */
function waitUntil(clock: LoopClock, dueAt: number, signal: AbortSignal | undefined): Promise<boolean> {
  return clock.sleep(Math.max(0, dueAt - clock.now()), signal);
}

/**
 * Place orders from `seed`'s stream at a steady `ordersPerMinute`, the first
 * at once, until the signal aborts or `maxOrders` are placed. Order n is due n
 * intervals after the start, so a slow insert never makes the rate drift.
 * Returns how many orders it placed.
 */
export async function placeTraffic(db: DatabaseSync, options: PlacingOptions): Promise<number> {
  const intervalMs = orderIntervalMs(options.ordersPerMinute);
  const clock = options.clock ?? systemLoopClock;
  const log = options.log ?? logLine;
  const limit = options.maxOrders ?? Number.POSITIVE_INFINITY;
  const next = orderStream(options.seed);
  const startedAt = clock.now();
  let placed = 0;
  while (placed < limit && options.signal?.aborted !== true) {
    log(placedLogEntry(placeNextOrder(db, next)));
    placed += 1;
    if (placed < limit && !(await waitUntil(clock, startedAt + placed * intervalMs, options.signal))) {
      break;
    }
  }
  return placed;
}

/**
 * Place the stream of orders and run `workers` legacy workers on them side by
 * side, until the signal aborts; without a signal it never returns. The
 * workers share one database connection, and a worker picks an order and marks
 * it PROCESSING without awaiting in between, so two workers in this process
 * never take the same order.
 */
export async function runTraffic(options: TrafficOptions): Promise<TrafficSummary> {
  requirePositiveInteger("ordersPerMinute", options.ordersPerMinute);
  const workers = requirePositiveInteger("workers", options.workers);
  const workerOptions: WorkerOptions = {
    pollMs: requireNonNegativeInteger("pollMs", options.pollMs),
    once: false,
    signal: options.signal,
    log: options.log,
  };
  const placing = placeTraffic(options.ctx.db, options);
  const working = Promise.all(
    Array.from({ length: workers }, () => runLegacyWorker(options.ctx, workerOptions)),
  );
  const [placed, summaries] = await Promise.all([placing, working]);
  return { placed, workers: summaries };
}

/** Refuse a crash plan in the environment: the traffic's own workers would pause mid-job under it. */
function requireNoCrashPlan(env: Env): void {
  const plan = env[CRASH_POINT_ENV];
  if (plan !== undefined && plan.trim() !== "") {
    throw new RangeError(
      `${CRASH_POINT_ENV} must be unset for traffic, got ${plan}; outages come from chaos/outage.ts`,
    );
  }
}

/**
 * Settings from `ORDERS_PER_MINUTE` (default 4), `TRAFFIC_SEED` (default 1),
 * `TRAFFIC_WORKERS` (default 2) and the worker's own variables: `SHOP_DB`, the
 * service URLs, `WORKER_POLL_MS` and `LEGACY_TAG_CHARGES`.
 */
export function trafficConfigFromEnv(env: Env): TrafficConfig {
  requireNoCrashPlan(env);
  const worker = workerConfigFromEnv(env);
  return {
    dbPath: worker.dbPath,
    urls: worker.urls,
    pollMs: worker.pollMs,
    tagCharges: worker.tagCharges,
    ordersPerMinute: requirePositiveInteger(
      "ORDERS_PER_MINUTE",
      readInteger(env, "ORDERS_PER_MINUTE", DEFAULT_ORDERS_PER_MINUTE),
    ),
    seed: readInteger(env, "TRAFFIC_SEED", DEFAULT_TRAFFIC_SEED),
    workers: requirePositiveInteger("TRAFFIC_WORKERS", readInteger(env, "TRAFFIC_WORKERS", DEFAULT_TRAFFIC_WORKERS)),
  };
}

function startedLogEntry(config: TrafficConfig): LogEntry {
  return {
    service: TRAFFIC_NAME,
    event: "traffic_started",
    db: config.dbPath,
    orders_per_minute: config.ordersPerMinute,
    seed: config.seed,
    workers: config.workers,
  };
}

/** Open the shop database named by the environment, creating its folder, and run the traffic on it. */
export async function runTrafficFromEnv(
  env: Env,
  log: Logger,
  signal?: AbortSignal,
): Promise<TrafficSummary> {
  const config = trafficConfigFromEnv(env);
  ensureParentDir(config.dbPath);
  const db = openShopDb(config.dbPath);
  try {
    log(startedLogEntry(config));
    const summary = await runTraffic({
      ctx: { db, clients: createServiceClients(config.urls), legacyFlags: { tagCharges: config.tagCharges } },
      ordersPerMinute: config.ordersPerMinute,
      seed: config.seed,
      workers: config.workers,
      pollMs: config.pollMs,
      signal,
      log,
    });
    log({ service: TRAFFIC_NAME, event: "traffic_stopped", placed: summary.placed, workers: summary.workers });
    return summary;
  } finally {
    db.close();
  }
}

if (isMainModule(import.meta.url)) {
  await runTrafficFromEnv(process.env, logLine, stopSignalFrom(process));
}
