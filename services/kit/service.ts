// Wiring every service shares: settings from the environment, starting a
// database-backed service, logging where it listens, running as a script, and
// a list endpoint filtered by order.

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  logLine,
  readQuery,
  reply,
  startService,
  type Clock,
  type Handler,
  type Logger,
  type Route,
  type RunningService,
} from "./http.ts";
import { DEFAULT_KEY_TTL_MS, type IdempotencyContext } from "./idempotency.ts";

export type Env = Record<string, string | undefined>;

/** What every service's `start...Server` accepts. */
export type ServiceOptions = {
  /** Port 0 picks a free port. */
  port: number;
  dbPath: string;
  /** Source of "now". Defaults to the system clock. */
  clock?: Clock;
  /** Defaults to `<PREFIX>_KEY_TTL_MS`, else 24 hours. */
  keyTtlMs?: number;
  log?: Logger;
};

/** Settings read from the environment by every service. */
export type ServiceConfig = { port: number; dbPath: string; keyTtlMs: number };

/** A service whose context is its database, its clock and its key TTL. */
export type DbServiceSpec = {
  name: string;
  /** Prefix of its environment variables, e.g. `SHIPPING` for `SHIPPING_DB`. */
  envPrefix: string;
  defaultPort: number;
  defaultDbPath: string;
  routes: readonly Route<IdempotencyContext>[];
  openDb(path: string): DatabaseSync;
};

/** What `closeOnSignals` needs from `process`. */
export type SignalHost = {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exit(code: number): unknown;
};

export const systemClock: Clock = () => new Date();

export function requireNonNegativeInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${value}`);
  }
  return value;
}

/** `env[name]` as a non-negative integer; unset or blank gives `fallback`. */
export function readInteger(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  return requireNonNegativeInteger(name, Number(raw));
}

/** `env[name]` trimmed; unset or blank gives `fallback`. */
export function readText(env: Env, name: string, fallback: string): string {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? fallback : value;
}

/** The key TTL a server runs with: the option, else `<PREFIX>_KEY_TTL_MS`, else 24 hours. */
export function keyTtlOption(prefix: string, keyTtlMs: number | undefined, env: Env = process.env): number {
  return requireNonNegativeInteger(
    "keyTtlMs",
    keyTtlMs ?? readInteger(env, `${prefix}_KEY_TTL_MS`, DEFAULT_KEY_TTL_MS),
  );
}

/** Settings from `PORT`, `<PREFIX>_DB` and `<PREFIX>_KEY_TTL_MS`. */
export function serviceConfigFromEnv(
  env: Env,
  defaults: { envPrefix: string; defaultPort: number; defaultDbPath: string },
): ServiceConfig {
  return {
    port: readInteger(env, "PORT", defaults.defaultPort),
    dbPath: readText(env, `${defaults.envPrefix}_DB`, defaults.defaultDbPath),
    keyTtlMs: readInteger(env, `${defaults.envPrefix}_KEY_TTL_MS`, DEFAULT_KEY_TTL_MS),
  };
}

/** Start a database-backed service; `close()` also closes its database. */
export async function startDbService(
  spec: DbServiceSpec,
  options: ServiceOptions,
): Promise<RunningService> {
  const keyTtlMs = keyTtlOption(spec.envPrefix, options.keyTtlMs);
  const db = spec.openDb(options.dbPath);
  return startService<IdempotencyContext>({
    name: spec.name,
    port: options.port,
    ctx: { db, clock: options.clock ?? systemClock, keyTtlMs },
    routes: spec.routes,
    log: options.log ?? logLine,
    onClose: () => db.close(),
  });
}

/** Create the folder a database file lives in. */
export function ensureParentDir(path: string): void {
  mkdirSync(dirname(resolve(path)), { recursive: true });
}

/** Start from settings, creating the database's folder, and log where it listens. */
export async function startFromEnv<T extends { dbPath: string }>(
  name: string,
  config: T,
  start: (config: T) => Promise<RunningService>,
  log: Logger,
): Promise<RunningService> {
  ensureParentDir(config.dbPath);
  const service = await start(config);
  log({ service: name, event: "listening", url: service.url, db: config.dbPath });
  return service;
}

/** Start a database-backed service from `PORT`, `<PREFIX>_DB` and `<PREFIX>_KEY_TTL_MS`. */
export async function startDbServiceFromEnv(
  spec: DbServiceSpec,
  env: Env,
  log: Logger,
): Promise<RunningService> {
  const config = serviceConfigFromEnv(env, spec);
  return await startFromEnv(spec.name, config, (settings) => startDbService(spec, { ...settings, log }), log);
}

/** Whether the module at `moduleUrl` is the script Node was asked to run. */
export function isMainModule(moduleUrl: string, entry: string | undefined = process.argv[1]): boolean {
  return entry !== undefined && pathToFileURL(resolve(entry)).href === moduleUrl;
}

/** Close `service` on SIGINT or SIGTERM, then exit 0, or 1 when closing fails. */
export function closeOnSignals(
  service: { close(): Promise<void> },
  host: SignalHost = process,
): void {
  const stop = (): void => {
    service.close().then(
      () => host.exit(0),
      () => host.exit(1),
    );
  };
  host.once("SIGINT", stop);
  host.once("SIGTERM", stop);
}

/** `GET` a list of records, optionally filtered by `?order_id=`, as `{ data }`. */
export function listByOrder<C extends { db: DatabaseSync }>(
  list: (db: DatabaseSync, orderId: string | undefined) => unknown[],
): Handler<C> {
  return ({ ctx, target }) => {
    const orderId = readQuery(target, "order_id");
    return orderId.ok ? reply(200, { data: list(ctx.db, orderId.value) }) : orderId.reply;
  };
}
