// The mock payment provider's HTTP face, modelled on Stripe's documented rules
// and strict on purpose: an Idempotency-Key replays its first response until
// the key's TTL runs out and then counts as new, the search API lags behind
// writes, and an outage switch makes the service unreachable.
// Mutating endpoints honour `X-Hold-Reply: <token>` (see services/kit/http.ts).
// That is how the chaos harness makes "charged, but the caller never heard back".

import {
  errorReply,
  invalid,
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
  logLine,
  ok,
  parseObject,
  parseStringField,
  reply,
  startService,
  type Clock,
  type Logger,
  type OutageExtension,
  type Reply,
  type RequestTarget,
  type Result,
  type Route,
  type RouteInput,
  type RunningService,
} from "../kit/http.ts";
import { idempotentEndpoint, type IdempotencyContext } from "../kit/idempotency.ts";
import {
  closeOnSignals,
  isMainModule,
  keyTtlOption,
  readInteger,
  requireNonNegativeInteger,
  serviceConfigFromEnv,
  startFromEnv,
  systemClock,
  type Env,
} from "../kit/service.ts";
import {
  getCharge,
  insertCharge,
  listCharges,
  markRefunded,
  newChargeId,
  openPaymentsDb,
  type ChargeFilter,
} from "./store.ts";

export { logLine, type Clock, type LogEntry, type Logger } from "../kit/http.ts";
export { canonicalJson, DEFAULT_KEY_TTL_MS } from "../kit/idempotency.ts";

export const DEFAULT_PORT = 4100;
export const DEFAULT_DB_PATH = ".afterlife/services/payments.db";
export const DEFAULT_SEARCH_LAG_MS = 2000;

const ENV_PREFIX = "PAYMENTS";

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

export type PaymentsServer = RunningService;

export type PaymentsConfig = {
  port: number;
  dbPath: string;
  keyTtlMs: number;
  searchLagMs: number;
};

type Context = IdempotencyContext & { search: { lagMs: number } };

type HandlerInput = RouteInput<Context>;

type ChargeRequest = { amountCents: number; customer: string; orderId: string | null };

// ---------------------------------------------------------------------------
// Request parsing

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

function parseChargeFilter(target: RequestTarget): Result<ChargeFilter> {
  const orderId = target.searchParams.get("order_id");
  const customer = target.searchParams.get("customer");
  if (orderId === "" || customer === "") {
    return invalid("order_id and customer must not be empty when given");
  }
  return ok({ orderId: orderId ?? undefined, customer: customer ?? undefined });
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

/** The list API: consistent, shows every charge at once. */
function handleListCharges({ ctx, target }: HandlerInput): Reply {
  const filter = parseChargeFilter(target);
  return filter.ok ? reply(200, { data: listCharges(ctx.db, filter.value) }) : filter.reply;
}

/** The search API: eventually consistent, hides charges younger than the lag. */
function handleSearchCharges({ ctx, target }: HandlerInput): Reply {
  const filter = parseChargeFilter(target);
  if (!filter.ok) {
    return filter.reply;
  }
  const cutoff = new Date(ctx.clock().getTime() - ctx.search.lagMs).toISOString();
  return reply(200, { data: listCharges(ctx.db, { ...filter.value, createdAtOrBefore: cutoff }) });
}

const ROUTES: readonly Route<Context>[] = [
  {
    method: "POST",
    path: "/charges",
    handler: idempotentEndpoint(parseChargeRequest, createCharge),
    mutating: true,
  },
  { method: "GET", path: "/charges", handler: handleListCharges },
  { method: "GET", path: "/charges/search", handler: handleSearchCharges },
  {
    method: "POST",
    path: "/refunds",
    handler: idempotentEndpoint(
      (body) => parseStringField(body, "charge_id"),
      (ctx: Context, chargeId: string) => refundCharge(ctx, chargeId),
    ),
    mutating: true,
  },
];

/** `POST /admin/outage` also takes `search_lag_ms`, which outlives the outage. */
function searchLagOutage(search: Context["search"]): OutageExtension {
  return {
    fields: ["search_lag_ms"],
    parse: ({ search_lag_ms: lagMs }) => {
      if (lagMs === undefined) {
        return ok(() => {});
      }
      if (!isNonNegativeInteger(lagMs)) {
        return invalid("search_lag_ms must be a non-negative integer");
      }
      const next: number = lagMs;
      return ok(() => {
        search.lagMs = next;
      });
    },
    describe: () => ({ search_lag_ms: search.lagMs }),
  };
}

// ---------------------------------------------------------------------------
// Server

/**
 * Start the payments service on 127.0.0.1. Port 0 picks a free port; the
 * returned `url` names the real one. `close()` drops held replies, stops the
 * server and closes the database; calling it again is harmless.
 */
export async function startPaymentsServer(
  options: PaymentsServerOptions,
): Promise<PaymentsServer> {
  const keyTtlMs = keyTtlOption(ENV_PREFIX, options.keyTtlMs);
  const searchLagMs = requireNonNegativeInteger(
    "searchLagMs",
    options.searchLagMs ??
      readInteger(process.env, "PAYMENTS_SEARCH_LAG_MS", DEFAULT_SEARCH_LAG_MS),
  );
  const db = openPaymentsDb(options.dbPath);
  const ctx: Context = {
    db,
    clock: options.clock ?? systemClock,
    keyTtlMs,
    search: { lagMs: searchLagMs },
  };
  return startService({
    name: "payments",
    port: options.port,
    ctx,
    routes: ROUTES,
    log: options.log ?? logLine,
    outage: searchLagOutage(ctx.search),
    onClose: () => db.close(),
  });
}

/** Settings from `PORT`, `PAYMENTS_DB`, `PAYMENTS_KEY_TTL_MS` and `PAYMENTS_SEARCH_LAG_MS`. */
export function paymentsConfigFromEnv(env: Env): PaymentsConfig {
  return {
    ...serviceConfigFromEnv(env, {
      envPrefix: ENV_PREFIX,
      defaultPort: DEFAULT_PORT,
      defaultDbPath: DEFAULT_DB_PATH,
    }),
    searchLagMs: readInteger(env, "PAYMENTS_SEARCH_LAG_MS", DEFAULT_SEARCH_LAG_MS),
  };
}

/** Start from environment settings, creating the database's folder, and log where it listens. */
export async function startPaymentsFromEnv(
  env: Env = process.env,
  log: Logger = logLine,
): Promise<PaymentsServer> {
  const config = paymentsConfigFromEnv(env);
  return await startFromEnv("payments", config, (settings) => startPaymentsServer({ ...settings, log }), log);
}

if (isMainModule(import.meta.url)) {
  closeOnSignals(await startPaymentsFromEnv());
}
