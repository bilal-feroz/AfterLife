// Starts all four mock services on consecutive ports from SERVICES_BASE_PORT
// (default 4100), each with its own database under SERVICES_DATA_DIR (default
// `.afterlife/services`), and prints one JSON line with their URLs.
//
// The script reads the warehouse's deliveries from INVENTORY_RESTOCK_BELOW and
// INVENTORY_DELIVERY_UNITS (services/inventory/server.ts) and gives them to
// the inventory service. startAllServices without `restock`, as the crash
// matrix and the shop's test fixture call it, starts it with no deliveries.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isFetchBadPort, logLine, type Logger, type RunningService } from "./kit/http.ts";
import {
  closeOnSignals,
  isMainModule,
  readInteger,
  readText,
  type Env,
  type ServiceOptions,
} from "./kit/service.ts";
import { restockPolicyFromEnv, startInventoryServer } from "./inventory/server.ts";
import type { RestockPolicy } from "./inventory/store.ts";
import { startMailServer } from "./mail/server.ts";
import { startPaymentsServer } from "./payments/server.ts";
import { startShippingServer } from "./shipping/server.ts";

export const DEFAULT_BASE_PORT = 4100;
export const DEFAULT_DATA_DIR = ".afterlife/services";

/** The services, in port order. */
export const SERVICE_NAMES = ["payments", "inventory", "shipping", "mail"] as const;

export type ServiceName = (typeof SERVICE_NAMES)[number];

export type ServiceUrls = Record<ServiceName, string>;

export type StartAllConfig = {
  /** Port of the first service; the others follow. 0 gives every service a free port. */
  basePort: number;
  dataDir: string;
  /** The inventory service's deliveries. Unset: none. */
  restock?: RestockPolicy;
};

export type AllServices = {
  urls: ServiceUrls;
  /** Close every service. Calling it again is harmless. */
  close(): Promise<void>;
};

/** What a service is started with; only the inventory service is given `restock`. */
export type StarterOptions = ServiceOptions & { restock?: RestockPolicy };

export type ServiceStarter = (options: StarterOptions) => Promise<RunningService>;

export const STARTERS: Readonly<Record<ServiceName, ServiceStarter>> = {
  payments: startPaymentsServer,
  inventory: startInventoryServer,
  shipping: startShippingServer,
  mail: startMailServer,
};

/**
 * Settings from `SERVICES_BASE_PORT`, `SERVICES_DATA_DIR`, and the inventory's
 * `INVENTORY_RESTOCK_BELOW` and `INVENTORY_DELIVERY_UNITS` (`restock` is there
 * only when deliveries are on; a bad value of either is a RangeError).
 */
export function startAllConfigFromEnv(env: Env): StartAllConfig {
  const config: StartAllConfig = {
    basePort: readInteger(env, "SERVICES_BASE_PORT", DEFAULT_BASE_PORT),
    dataDir: readText(env, "SERVICES_DATA_DIR", DEFAULT_DATA_DIR),
  };
  const restock = restockPolicyFromEnv(env);
  return restock === undefined ? config : { ...config, restock };
}

/** The options the service `name` starts with: the inventory service also gets the deliveries, when there are any. */
export function starterOptions(name: ServiceName, options: ServiceOptions, restock: RestockPolicy | undefined): StarterOptions {
  return name === "inventory" && restock !== undefined ? { ...options, restock } : options;
}

/** The port of the service at `index`: consecutive from `basePort`, or free when it is 0. */
export function servicePort(basePort: number, index: number): number {
  return basePort === 0 ? 0 : basePort + index;
}

/**
 * `basePort`, unless it puts a service on a port fetch refuses to connect to
 * (FETCH_BAD_PORTS in services/kit/http.ts): then a RangeError naming the
 * service and the port, before any service starts. 0 (free ports) passes.
 */
export function requireFetchableBasePort(basePort: number): number {
  for (const [index, name] of SERVICE_NAMES.entries()) {
    const port = servicePort(basePort, index);
    if (isFetchBadPort(port)) {
      throw new RangeError(
        `SERVICES_BASE_PORT ${basePort} puts the ${name} service on port ${port}, which fetch refuses to connect to (a bad port in the Fetch standard); choose another base port`,
      );
    }
  }
  return basePort;
}

async function closeAll(services: readonly RunningService[]): Promise<void> {
  await Promise.all(services.map((service) => service.close()));
}

/**
 * Start every service in port order. A base port that puts a service on a
 * port fetch refuses is refused before anything starts
 * (requireFetchableBasePort). If one fails to start, the ones already running
 * are closed before the error is thrown.
 */
export async function startAllServices(
  config: StartAllConfig,
  log: Logger = logLine,
  starters: Readonly<Record<ServiceName, ServiceStarter>> = STARTERS,
): Promise<AllServices> {
  requireFetchableBasePort(config.basePort);
  mkdirSync(config.dataDir, { recursive: true });
  const started: RunningService[] = [];
  try {
    for (const [index, name] of SERVICE_NAMES.entries()) {
      const port = servicePort(config.basePort, index);
      const dbPath = join(config.dataDir, `${name}.db`);
      started.push(await starters[name](starterOptions(name, { port, dbPath, log }, config.restock)));
    }
  } catch (error) {
    await closeAll(started);
    throw error;
  }
  const urls = Object.fromEntries(
    SERVICE_NAMES.map((name, index) => [name, started[index]?.url]),
  ) as ServiceUrls;
  let closing: Promise<void> | undefined;
  return { urls, close: () => (closing ??= closeAll(started)) };
}

/** Start every service from environment settings and log one line with their URLs. */
export async function startAllFromEnv(
  env: Env = process.env,
  log: Logger = logLine,
): Promise<AllServices> {
  const config = startAllConfigFromEnv(env);
  const services = await startAllServices(config, log);
  log({ event: "services_started", data_dir: config.dataDir, services: services.urls });
  return services;
}

if (isMainModule(import.meta.url)) {
  closeOnSignals(await startAllFromEnv());
}
