// The legacy worker: picks the oldest PENDING order, runs the legacy job on it,
// logs one JSON line, and repeats. Run it with `node shop/worker.ts`; settings
// come from the environment (see workerConfigFromEnv). SIGINT or SIGTERM stops
// it after the order in hand.
//
// With WORKER_ORDER_ID set it runs the legacy job on that one order instead, if
// it is still PENDING, and exits. That is a test hook for the chaos outage
// generator, which has to know which order the worker it kills was holding; it
// is not a fix to the legacy job.

import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { logLine, loopbackUrl, type LogEntry, type Logger } from "../services/kit/http.ts";
import {
  ensureParentDir,
  isMainModule,
  readInteger,
  readText,
  requireNonNegativeInteger,
  type Env,
} from "../services/kit/service.ts";
import type { ServiceName, ServiceUrls } from "../services/start-all.ts";
import { createServiceClients, type ServiceClients } from "./clients.ts";
import { getOrder, listOrdersByStatus, openShopDb, type Order, type OrderStatus } from "./db.ts";
import {
  fulfilOrderLegacy,
  type LegacyJobContext,
  type LegacyOutcome,
} from "./jobs/legacy/fulfil-order.ts";

/** Names the worker in its log lines. */
export const WORKER_NAME = "legacy-worker";
export const DEFAULT_SHOP_DB = ".afterlife/shop.db";
export const DEFAULT_POLL_MS = 1000;
/** Names the one order the worker runs, when set (see runLegacyWorkerOnOrder). */
export const WORKER_ORDER_ID_ENV = "WORKER_ORDER_ID";

/** Each service's URL variable and its default port, matching services/start-all.ts. */
const SERVICE_ENDPOINTS: Readonly<Record<ServiceName, { env: string; port: number }>> = {
  payments: { env: "PAYMENTS_URL", port: 4100 },
  inventory: { env: "INVENTORY_URL", port: 4101 },
  shipping: { env: "SHIPPING_URL", port: 4102 },
  mail: { env: "MAIL_URL", port: 4103 },
};

const TRUE_WORDS = ["1", "true", "yes", "on"];
const FALSE_WORDS = ["0", "false", "no", "off"];

export type WorkerOptions = {
  /** How long to wait before looking again when no order is PENDING. */
  pollMs: number;
  /** Stop as soon as no order is PENDING instead of polling for more. */
  once: boolean;
  /** Stops the worker after the order in hand, or at once while it waits. */
  signal?: AbortSignal;
  /** Gets one entry per order. Defaults to one JSON line on stdout. */
  log?: Logger;
};

export type SingleOrderOptions = {
  /** When it has aborted already, the worker does nothing. */
  signal?: AbortSignal;
  /** Gets one entry. Defaults to one JSON line on stdout. */
  log?: Logger;
};

export type WorkerSummary = { processed: number; done: number; failed: number };

export type WorkerConfig = {
  dbPath: string;
  urls: ServiceUrls;
  pollMs: number;
  once: boolean;
  tagCharges: boolean;
  /** From WORKER_ORDER_ID: run this one order, if it is still PENDING, then exit. Absent when unset. */
  orderId?: string;
};

/** What `stopSignalFrom` needs from `process`. */
export type SignalSource = {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
};

function oldestPending(db: DatabaseSync): Order | undefined {
  // LEGACY: picking is not claiming. Two workers on the same database can both
  // pick this order before either marks it PROCESSING, and both run the job.
  return listOrdersByStatus(db, "PENDING")[0];
}

/** The log line for one finished order. */
export function outcomeLogEntry(outcome: LegacyOutcome): LogEntry {
  const entry: LogEntry = {
    service: WORKER_NAME,
    event: "order_finished",
    order_id: outcome.orderId,
    status: outcome.status,
  };
  return outcome.status === "FAILED" ? { ...entry, error: outcome.error } : entry;
}

/** The log line for an order the worker was given but left alone, because it was not PENDING or does not exist. */
export function skippedLogEntry(orderId: string, status: OrderStatus | undefined): LogEntry {
  return { service: WORKER_NAME, event: "order_skipped", order_id: orderId, status: status ?? null };
}

function noWork(): WorkerSummary {
  return { processed: 0, done: 0, failed: 0 };
}

function tally(summary: WorkerSummary, outcome: LegacyOutcome): WorkerSummary {
  return {
    processed: summary.processed + 1,
    done: summary.done + (outcome.status === "DONE" ? 1 : 0),
    failed: summary.failed + (outcome.status === "FAILED" ? 1 : 0),
  };
}

/** Wait `ms`; resolves false instead when `signal` aborts first. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return delay(ms, undefined, { signal }).then(
    () => true,
    () => false,
  );
}

/**
 * Run the legacy job on the oldest PENDING order, log one line, and repeat.
 * When nothing is PENDING it waits `pollMs` and looks again, or returns when
 * `once` is set. Returns how many orders it finished, and how.
 */
export async function runLegacyWorker(
  ctx: LegacyJobContext,
  options: WorkerOptions,
): Promise<WorkerSummary> {
  const pollMs = requireNonNegativeInteger("pollMs", options.pollMs);
  const log = options.log ?? logLine;
  let summary = noWork();
  while (options.signal?.aborted !== true) {
    const order = oldestPending(ctx.db);
    if (order !== undefined) {
      const outcome = await fulfilOrderLegacy(ctx, order.id);
      log(outcomeLogEntry(outcome));
      summary = tally(summary, outcome);
    } else if (options.once || !(await pause(pollMs, options.signal))) {
      break;
    }
  }
  return summary;
}

/**
 * A test hook, not a fix to the legacy job: run the legacy job on `orderId`
 * alone if it is still PENDING, log one line, and return. An order that is not
 * PENDING, or does not exist, is left alone and logged as `order_skipped`.
 */
export async function runLegacyWorkerOnOrder(
  ctx: LegacyJobContext,
  orderId: string,
  options: SingleOrderOptions = {},
): Promise<WorkerSummary> {
  const log = options.log ?? logLine;
  if (options.signal?.aborted === true) {
    return noWork();
  }
  // LEGACY: looking is not claiming here either. Another worker can pick the
  // same order between this read and the job marking it PROCESSING.
  const order = getOrder(ctx.db, orderId);
  if (order?.status !== "PENDING") {
    log(skippedLogEntry(orderId, order?.status));
    return noWork();
  }
  const outcome = await fulfilOrderLegacy(ctx, orderId);
  log(outcomeLogEntry(outcome));
  return tally(noWork(), outcome);
}

/** `env[name]` as a yes/no flag (1/0, true/false, yes/no, on/off); unset or blank gives `fallback`. */
export function readFlag(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") {
    return fallback;
  }
  if (TRUE_WORDS.includes(raw)) {
    return true;
  }
  if (FALSE_WORDS.includes(raw)) {
    return false;
  }
  throw new RangeError(`${name} must be true or false, got ${env[name]}`);
}

function serviceUrlFromEnv(env: Env, name: ServiceName): string {
  const { env: variable, port } = SERVICE_ENDPOINTS[name];
  return readText(env, variable, loopbackUrl(port));
}

/** Service URLs from `PAYMENTS_URL`, `INVENTORY_URL`, `SHIPPING_URL` and `MAIL_URL`. */
export function serviceUrlsFromEnv(env: Env): ServiceUrls {
  return {
    payments: serviceUrlFromEnv(env, "payments"),
    inventory: serviceUrlFromEnv(env, "inventory"),
    shipping: serviceUrlFromEnv(env, "shipping"),
    mail: serviceUrlFromEnv(env, "mail"),
  };
}

/**
 * Settings from `SHOP_DB`, the service URL variables, `WORKER_POLL_MS`,
 * `WORKER_ONCE` (default off), `LEGACY_TAG_CHARGES` (default on) and
 * `WORKER_ORDER_ID` (default unset: the worker picks orders itself).
 */
export function workerConfigFromEnv(env: Env): WorkerConfig {
  const config: WorkerConfig = {
    dbPath: readText(env, "SHOP_DB", DEFAULT_SHOP_DB),
    urls: serviceUrlsFromEnv(env),
    pollMs: readInteger(env, "WORKER_POLL_MS", DEFAULT_POLL_MS),
    once: readFlag(env, "WORKER_ONCE", false),
    tagCharges: readFlag(env, "LEGACY_TAG_CHARGES", true),
  };
  const orderId = readText(env, WORKER_ORDER_ID_ENV, "");
  return orderId === "" ? config : { ...config, orderId };
}

/**
 * The worker's clients: one try per call, and no retry of a dropped
 * connection, whatever CREW_CONNECT_RETRIES says. The crew's calls retry
 * (services/kit/connect-retry.ts); the shop's own worker and the jobs it runs,
 * legacy and durable, do not, because the crash matrix and the outages show
 * how those jobs behave when a service is down, and that picture must not
 * change. The Coroner's LEGACY_REACH_MS (crew/coroner/sweep.ts) also counts
 * one try per call when it decides a legacy worker can no longer act.
 */
export function workerClients(urls: ServiceUrls): ServiceClients {
  return createServiceClients(urls);
}

/**
 * Open the shop database named by the environment, creating its folder, and
 * run the worker on it: on the one order WORKER_ORDER_ID names, when it is set.
 */
export async function runWorkerFromEnv(
  env: Env,
  log: Logger,
  signal?: AbortSignal,
): Promise<WorkerSummary> {
  const config = workerConfigFromEnv(env);
  ensureParentDir(config.dbPath);
  const db = openShopDb(config.dbPath);
  try {
    const ctx: LegacyJobContext = {
      db,
      clients: workerClients(config.urls),
      legacyFlags: { tagCharges: config.tagCharges },
    };
    return config.orderId === undefined
      ? await runLegacyWorker(ctx, { pollMs: config.pollMs, once: config.once, signal, log })
      : await runLegacyWorkerOnOrder(ctx, config.orderId, { signal, log });
  } finally {
    db.close();
  }
}

/** A signal that aborts on SIGINT or SIGTERM, so the worker stops after the order in hand. */
export function stopSignalFrom(source: SignalSource): AbortSignal {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  source.once("SIGINT", stop);
  source.once("SIGTERM", stop);
  return controller.signal;
}

if (isMainModule(import.meta.url)) {
  await runWorkerFromEnv(process.env, logLine, stopSignalFrom(process));
}
