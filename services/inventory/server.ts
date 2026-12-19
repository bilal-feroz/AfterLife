// The mock inventory service: stock reservations keyed by order.
// `POST /reservations` takes stock or answers 409 when there is not enough,
// `POST /reservations/:id/release` puts it back. Both take an Idempotency-Key
// and honour `X-Hold-Reply` (see services/kit/http.ts).
//
// The warehouse can get deliveries: with INVENTORY_RESTOCK_BELOW set, a SKU
// whose available stock is below it gets INVENTORY_DELIVERY_UNITS (default
// 1000) more just before a reservation takes from it, and the service logs
// one `stock_delivered` line. Unset, there are no deliveries.

import type { DatabaseSync } from "node:sqlite";
import {
  errorReply,
  invalid,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
  logLine,
  ok,
  parseObject,
  reply,
  requireStrings,
  type Handler,
  type LogEntry,
  type Logger,
  type Reply,
  type Result,
  type Route,
  type RouteInput,
  type RunningService,
} from "../kit/http.ts";
import {
  idempotentAction,
  idempotentEndpoint,
  type IdempotencyContext,
} from "../kit/idempotency.ts";
import {
  closeOnSignals,
  isMainModule,
  listByOrder,
  serviceConfigFromEnv,
  startDbService,
  startFromEnv,
  type DbServiceSpec,
  type Env,
  type ServiceConfig,
  type ServiceOptions,
} from "../kit/service.ts";
import {
  DEFAULT_SEED,
  getReservation,
  getStock,
  listReservations,
  listStock,
  newReservationId,
  openInventoryDb,
  releaseReservation,
  reserveStock,
  seedStock,
  type Delivery,
  type RestockPolicy,
  type StockSeed,
} from "./store.ts";

export const DEFAULT_PORT = 4101;
export const DEFAULT_DB_PATH = ".afterlife/services/inventory.db";
export const INVENTORY_NAME = "inventory";
/** A SKU whose available stock falls below this gets a delivery before its next reservation. Unset or blank: no deliveries. */
export const RESTOCK_BELOW_ENV = "INVENTORY_RESTOCK_BELOW";
/** How many units one delivery brings. */
export const DELIVERY_UNITS_ENV = "INVENTORY_DELIVERY_UNITS";
export const DEFAULT_DELIVERY_UNITS = 1000;
/** The service's line for each delivery. */
export const STOCK_DELIVERED_EVENT = "stock_delivered";

const SEED_ERROR = 'INVENTORY_SEED must be a JSON object of SKU to stock, e.g. {"SKU-LAMP": 1000}';
const DIGITS = /^\d+$/;

export type InventoryServerOptions = ServiceOptions & {
  /** Stock for SKUs the database does not hold yet. Defaults to `INVENTORY_SEED`, else three SKUs of 1000. */
  seed?: StockSeed;
  /** When a SKU gets a delivery before a reservation. Unset: no deliveries. */
  restock?: RestockPolicy;
};

/** The service's settings; `restock` only when INVENTORY_RESTOCK_BELOW is set. */
export type InventoryConfig = ServiceConfig & { seed: StockSeed; restock?: RestockPolicy };

type ReservationRequest = { orderId: string; sku: string; quantity: number };

function parseReservationRequest(body: unknown): Result<ReservationRequest> {
  const object = parseObject(body, ["order_id", "sku", "quantity"]);
  if (!object.ok) {
    return object;
  }
  const strings = requireStrings(object.value, ["order_id", "sku"]);
  if (!strings.ok) {
    return strings;
  }
  const quantity = object.value.quantity;
  return isPositiveInteger(quantity)
    ? ok({ orderId: strings.value.order_id, sku: strings.value.sku, quantity })
    : invalid("quantity must be a positive integer");
}

function createReservation(
  ctx: IdempotencyContext,
  input: ReservationRequest,
  at: Date,
  restock: RestockPolicy | undefined,
  delivered: Delivery[],
): Reply {
  const outcome = reserveStock(ctx.db, { id: newReservationId(), ...input, createdAt: at.toISOString() }, restock);
  if (outcome.delivery !== undefined) {
    delivered.push(outcome.delivery);
  }
  if (outcome.ok) {
    return reply(201, outcome.reservation);
  }
  return outcome.reason === "out_of_stock"
    ? errorReply(409, "out_of_stock")
    : errorReply(404, "sku_not_found");
}

function releaseStock(ctx: IdempotencyContext, id: string, at: Date): Reply {
  const released = releaseReservation(ctx.db, id, at.toISOString());
  if (released !== undefined) {
    return reply(200, released);
  }
  return getReservation(ctx.db, id) === undefined
    ? errorReply(404, "reservation_not_found")
    : errorReply(409, "reservation_already_released");
}

function handleGetStock({ ctx, params }: RouteInput<IdempotencyContext>): Reply {
  const stock = getStock(ctx.db, String(params.sku));
  return stock === undefined ? errorReply(404, "sku_not_found") : reply(200, stock);
}

/** The line the service logs for a delivery: the SKU, the units that arrived, and its available stock after them. */
export function deliveryLogEntry(delivery: Delivery): LogEntry {
  return {
    service: INVENTORY_NAME,
    event: STOCK_DELIVERED_EVENT,
    sku: delivery.sku,
    units: delivery.units,
    available: delivery.available,
  };
}

/**
 * `POST /reservations`: a reservation under its idempotency key, after the
 * delivery `restock` calls for, if any. Each delivery is logged once the
 * reservation's transaction has committed, so a rolled-back one is never.
 */
function reservationsHandler(restock: RestockPolicy | undefined, log: Logger): Handler<IdempotencyContext> {
  return async (route) => {
    const delivered: Delivery[] = [];
    const handle = idempotentEndpoint(parseReservationRequest, (ctx: IdempotencyContext, input: ReservationRequest, at: Date) =>
      createReservation(ctx, input, at, restock, delivered),
    );
    const answer = await handle(route);
    for (const delivery of delivered) {
      log(deliveryLogEntry(delivery));
    }
    return answer;
  };
}

/** Every route but `POST /reservations`: none of them depends on deliveries. */
const OTHER_ROUTES: readonly Route<IdempotencyContext>[] = [
  {
    method: "POST",
    path: "/reservations/:id/release",
    handler: idempotentAction(releaseStock),
    mutating: true,
  },
  { method: "GET", path: "/reservations", handler: listByOrder(listReservations) },
  { method: "GET", path: "/stock", handler: ({ ctx }) => reply(200, { data: listStock(ctx.db) }) },
  { method: "GET", path: "/stock/:sku", handler: handleGetStock },
];

/** The service's routes, with deliveries as `restock` says, logged to `log`. */
function inventoryRoutes(restock: RestockPolicy | undefined, log: Logger): Route<IdempotencyContext>[] {
  return [
    { method: "POST", path: "/reservations", handler: reservationsHandler(restock, log), mutating: true },
    ...OTHER_ROUTES,
  ];
}

const INVENTORY: DbServiceSpec = {
  name: INVENTORY_NAME,
  envPrefix: "INVENTORY",
  defaultPort: DEFAULT_PORT,
  defaultDbPath: DEFAULT_DB_PATH,
  routes: inventoryRoutes(undefined, logLine),
  openDb: openInventoryDb,
};

function isStockSeed(value: unknown): value is StockSeed {
  return (
    isRecord(value) &&
    Object.entries(value).every(([sku, stock]) => sku !== "" && isNonNegativeInteger(stock))
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The seed named by `INVENTORY_SEED`'s JSON; unset or blank gives the default three SKUs. */
export function parseStockSeed(text: string | undefined): StockSeed {
  if (text === undefined || text.trim() === "") {
    return DEFAULT_SEED;
  }
  const seed = parseJson(text);
  if (!isStockSeed(seed)) {
    throw new RangeError(SEED_ERROR);
  }
  return seed;
}

/** `env[name]` as a positive integer; unset or blank gives undefined. Anything else is a RangeError naming the setting. */
function readPositiveSetting(env: Env, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!DIGITS.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${raw}`);
  }
  return value;
}

/**
 * The deliveries INVENTORY_RESTOCK_BELOW and INVENTORY_DELIVERY_UNITS (default
 * 1000) ask for; undefined, no deliveries, when INVENTORY_RESTOCK_BELOW is
 * unset or blank. A bad value of either is a RangeError naming it, even when
 * deliveries are off.
 */
export function restockPolicyFromEnv(env: Env): RestockPolicy | undefined {
  const units = readPositiveSetting(env, DELIVERY_UNITS_ENV) ?? DEFAULT_DELIVERY_UNITS;
  const below = readPositiveSetting(env, RESTOCK_BELOW_ENV);
  return below === undefined ? undefined : { below, units };
}

function isPositive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** `policy`, or a RangeError when its mark or its units are not positive integers. */
export function requireRestockPolicy(policy: RestockPolicy): RestockPolicy {
  if (!isPositive(policy.below) || !isPositive(policy.units)) {
    throw new RangeError(`a restock policy needs a positive mark and positive units, got below ${policy.below}, units ${policy.units}`);
  }
  return policy;
}

function openSeededDb(path: string, seed: StockSeed): DatabaseSync {
  const db = openInventoryDb(path);
  try {
    seedStock(db, seed);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Start the inventory service on 127.0.0.1. Port 0 picks a free port. The
 * seed only adds SKUs the database lacks, so a restart keeps current stock.
 * Deliveries come only from `options.restock`: without it there are none,
 * whatever the environment says (inventoryConfigFromEnv and
 * services/start-all.ts read the settings).
 */
export async function startInventoryServer(
  options: InventoryServerOptions,
): Promise<RunningService> {
  const seed = options.seed ?? parseStockSeed(process.env.INVENTORY_SEED);
  if (!isStockSeed(seed)) {
    throw new RangeError(SEED_ERROR);
  }
  const restock = options.restock === undefined ? undefined : requireRestockPolicy(options.restock);
  const spec: DbServiceSpec = {
    ...INVENTORY,
    routes: inventoryRoutes(restock, options.log ?? logLine),
    openDb: (path) => openSeededDb(path, seed),
  };
  return await startDbService(spec, options);
}

/**
 * Settings from `PORT`, `INVENTORY_DB`, `INVENTORY_KEY_TTL_MS`,
 * `INVENTORY_SEED`, `INVENTORY_RESTOCK_BELOW` and `INVENTORY_DELIVERY_UNITS`
 * (restockPolicyFromEnv; `restock` is there only when deliveries are on).
 */
export function inventoryConfigFromEnv(env: Env): InventoryConfig {
  const config: InventoryConfig = { ...serviceConfigFromEnv(env, INVENTORY), seed: parseStockSeed(env.INVENTORY_SEED) };
  const restock = restockPolicyFromEnv(env);
  return restock === undefined ? config : { ...config, restock };
}

/** Start from environment settings, creating the database's folder, and log where it listens. */
export async function startInventoryFromEnv(
  env: Env = process.env,
  log: Logger = logLine,
): Promise<RunningService> {
  const config = inventoryConfigFromEnv(env);
  return await startFromEnv(
    "inventory",
    config,
    (settings) => startInventoryServer({ ...settings, log }),
    log,
  );
}

if (isMainModule(import.meta.url)) {
  closeOnSignals(await startInventoryFromEnv());
}
