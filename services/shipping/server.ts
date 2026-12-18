// The mock shipping service: shipments keyed by order.
// `POST /shipments` creates one and `POST /shipments/:id/cancel` cancels it.
// Both take an Idempotency-Key and honour `X-Hold-Reply` (see services/kit/http.ts).

import {
  errorReply,
  logLine,
  ok,
  parseStringFields,
  reply,
  type Logger,
  type Reply,
  type Result,
  type Route,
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
  startDbServiceFromEnv,
  type DbServiceSpec,
  type Env,
  type ServiceConfig,
  type ServiceOptions,
} from "../kit/service.ts";
import {
  getShipment,
  insertShipment,
  listShipments,
  markCancelled,
  newShipmentId,
  openShippingDb,
} from "./store.ts";

export const DEFAULT_PORT = 4102;
export const DEFAULT_DB_PATH = ".afterlife/services/shipping.db";

type ShipmentRequest = { orderId: string; address: string };

function parseShipmentRequest(body: unknown): Result<ShipmentRequest> {
  const fields = parseStringFields(body, ["order_id", "address"]);
  return fields.ok
    ? ok({ orderId: fields.value.order_id, address: fields.value.address })
    : fields;
}

function createShipment(ctx: IdempotencyContext, input: ShipmentRequest, at: Date): Reply {
  const shipment = insertShipment(ctx.db, {
    id: newShipmentId(),
    ...input,
    createdAt: at.toISOString(),
  });
  return reply(201, shipment);
}

function cancelShipment(ctx: IdempotencyContext, id: string, at: Date): Reply {
  const cancelled = markCancelled(ctx.db, id, at.toISOString());
  if (cancelled !== undefined) {
    return reply(200, cancelled);
  }
  return getShipment(ctx.db, id) === undefined
    ? errorReply(404, "shipment_not_found")
    : errorReply(409, "shipment_already_cancelled");
}

const ROUTES: readonly Route<IdempotencyContext>[] = [
  {
    method: "POST",
    path: "/shipments",
    handler: idempotentEndpoint(parseShipmentRequest, createShipment),
    mutating: true,
  },
  {
    method: "POST",
    path: "/shipments/:id/cancel",
    handler: idempotentAction(cancelShipment),
    mutating: true,
  },
  { method: "GET", path: "/shipments", handler: listByOrder(listShipments) },
];

const SHIPPING: DbServiceSpec = {
  name: "shipping",
  envPrefix: "SHIPPING",
  defaultPort: DEFAULT_PORT,
  defaultDbPath: DEFAULT_DB_PATH,
  routes: ROUTES,
  openDb: openShippingDb,
};

/** Start the shipping service on 127.0.0.1. Port 0 picks a free port. */
export function startShippingServer(options: ServiceOptions): Promise<RunningService> {
  return startDbService(SHIPPING, options);
}

/** Settings from `PORT`, `SHIPPING_DB` and `SHIPPING_KEY_TTL_MS`. */
export function shippingConfigFromEnv(env: Env): ServiceConfig {
  return serviceConfigFromEnv(env, SHIPPING);
}

/** Start from environment settings, creating the database's folder, and log where it listens. */
export function startShippingFromEnv(
  env: Env = process.env,
  log: Logger = logLine,
): Promise<RunningService> {
  return startDbServiceFromEnv(SHIPPING, env, log);
}

if (isMainModule(import.meta.url)) {
  closeOnSignals(await startShippingFromEnv());
}
