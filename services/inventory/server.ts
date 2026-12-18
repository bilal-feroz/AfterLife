// The mock inventory service: stock reservations keyed by order.
// `POST /reservations` takes stock or answers 409 when there is not enough,
// `POST /reservations/:id/release` puts it back. Both take an Idempotency-Key
// and honour `X-Hold-Reply` (see services/kit/http.ts).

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
  type StockSeed,
} from "./store.ts";

export const DEFAULT_PORT = 4101;
export const DEFAULT_DB_PATH = ".afterlife/services/inventory.db";

const SEED_ERROR = 'INVENTORY_SEED must be a JSON object of SKU to stock, e.g. {"SKU-LAMP": 1000}';

export type InventoryServerOptions = ServiceOptions & {
  /** Stock for SKUs the database does not hold yet. Defaults to `INVENTORY_SEED`, else three SKUs of 1000. */
  seed?: StockSeed;
};

export type InventoryConfig = ServiceConfig & { seed: StockSeed };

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

function createReservation(ctx: IdempotencyContext, input: ReservationRequest, at: Date): Reply {
  const outcome = reserveStock(ctx.db, {
    id: newReservationId(),
    ...input,
    createdAt: at.toISOString(),
  });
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

const ROUTES: readonly Route<IdempotencyContext>[] = [
  {
    method: "POST",
    path: "/reservations",
    handler: idempotentEndpoint(parseReservationRequest, createReservation),
    mutating: true,
  },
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

const INVENTORY: DbServiceSpec = {
  name: "inventory",
  envPrefix: "INVENTORY",
  defaultPort: DEFAULT_PORT,
  defaultDbPath: DEFAULT_DB_PATH,
  routes: ROUTES,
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
 */
export async function startInventoryServer(
  options: InventoryServerOptions,
): Promise<RunningService> {
  const seed = options.seed ?? parseStockSeed(process.env.INVENTORY_SEED);
  if (!isStockSeed(seed)) {
    throw new RangeError(SEED_ERROR);
  }
  return await startDbService({ ...INVENTORY, openDb: (path) => openSeededDb(path, seed) }, options);
}

/** Settings from `PORT`, `INVENTORY_DB`, `INVENTORY_KEY_TTL_MS` and `INVENTORY_SEED`. */
export function inventoryConfigFromEnv(env: Env): InventoryConfig {
  return { ...serviceConfigFromEnv(env, INVENTORY), seed: parseStockSeed(env.INVENTORY_SEED) };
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
