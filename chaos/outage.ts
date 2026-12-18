// Real outages for the night. Every OUTAGE_EVERY_MS (default 45 minutes,
// jittered by a seeded random) one outage happens:
//
//   1. a crash point is picked from a seeded plan;
//   2. a real legacy worker (`node shop/worker.ts`) starts under that plan,
//      takes the next PENDING order from the traffic, and is SIGKILLed by the
//      chaos harness at the crash point, mid-job;
//   3. sometimes the payment service also goes into outage mode, or its search
//      API lags further behind, for a while, and is then put back.
//
// Every log line names the outage's plan hash, so each stuck order can be
// traced to the kill that made it. This is the only way a night gets stuck
// orders: nothing here writes the shop database.
//
// Run it with `node chaos/outage.ts`; settings come from the environment (see
// outageConfigFromEnv). SIGINT or SIGTERM stops it between outages or mid-wait;
// the payment service is put back first.

import { createHash } from "node:crypto";
import { errorMessage, logLine, type LogEntry, type Logger } from "../services/kit/http.ts";
import { isMainModule, readInteger, readText, requireNonNegativeInteger, type Env } from "../services/kit/service.ts";
import { createPaymentsClient, type OutageRequest } from "../services/payments/client.ts";
import { DEFAULT_SEARCH_LAG_MS } from "../services/payments/server.ts";
import type { ServiceUrls } from "../services/start-all.ts";
import { seededRandom } from "../shop/orders.ts";
import { DEFAULT_SHOP_DB, readFlag, serviceUrlsFromEnv, stopSignalFrom } from "../shop/worker.ts";
import { CRASH_POINTS, planHash, type CrashPlan, type CrashPointName } from "./crashpoints.ts";
import { runToCrashPoint, type CrashPointKill, type CrashPointRun, type JobCommand } from "./harness.ts";
import { LEGACY_WORKER_SCRIPT, shopEnv } from "./jobs.ts";
import { requirePositiveInteger, systemLoopClock, type LoopClock } from "./loop.ts";

/** Names the outage generator in its log lines. */
export const OUTAGE_NAME = "outage-generator";
export const DEFAULT_OUTAGE_EVERY_MS = 45 * 60 * 1000;
export const DEFAULT_OUTAGE_SEED = 1;
/** How long a payment outage or extra search lag lasts. */
export const DEFAULT_DISRUPTION_MS = 10 * 60 * 1000;
/** How far behind the search API falls during a search-lag disruption. */
export const DEFAULT_OUTAGE_SEARCH_LAG_MS = 20 * 60 * 1000;
/** How long the worker may take to get an order and reach the crash point. */
export const DEFAULT_REACH_TIMEOUT_MS = 5 * 60 * 1000;
/** The wait before an outage lands this far either side of OUTAGE_EVERY_MS, as a fraction of it. */
export const JITTER = 0.25;
/** The share of outages that also take the payment service down, and the share that raise its search lag. */
export const PAYMENTS_DOWN_SHARE = 0.25;
export const SEARCH_LAG_SHARE = 0.25;
/**
 * How often the doomed worker looks for a PENDING order. Faster than the
 * traffic's workers, so it takes the next order before they do.
 */
export const VICTIM_POLL_MS = 50;
/** The job id in every outage's crash plan: the legacy worker. */
export const OUTAGE_JOB_ID = "legacy";

export type Disruption =
  | { kind: "none" }
  | { kind: "payments-down"; durationMs: number }
  | { kind: "search-lag"; durationMs: number; searchLagMs: number };

/** What the seed decides for every outage. */
export type OutageSettings = {
  seed: number;
  everyMs: number;
  disruptionMs: number;
  searchLagMs: number;
};

/** One outage, fixed by the seed and its index. */
export type OutagePlan = {
  index: number;
  /** How long to wait before causing it. */
  waitMs: number;
  crash: CrashPlan;
  disruption: Disruption;
};

export type OutageOptions = {
  services: ServiceUrls;
  dbPath: string;
  /** Whether the doomed worker tags its charges with the order id. */
  tagCharges: boolean;
  /** The search lag the payment service goes back to after a disruption. */
  normalSearchLagMs: number;
  /** How long the worker may take to reach the crash point. */
  reachTimeoutMs: number;
  /** Defaults to the system clock. */
  clock?: LoopClock;
  /** Stops the generator between outages and cuts every wait short. */
  signal?: AbortSignal;
  /** Defaults to one JSON line on stdout. */
  log?: Logger;
  /** Runs the worker to its crash point and kills it there. Defaults to the harness's `runToCrashPoint`. */
  crash?: (run: CrashPointRun) => Promise<CrashPointKill>;
};

export type OutageLoopOptions = OutageOptions & {
  settings: OutageSettings;
  /** Stop after this many outages. Defaults to no limit. */
  maxOutages?: number;
};

export type OutageResult = {
  outage: OutagePlan;
  planHash: string;
  /** Whether a worker was killed at the crash point. */
  killed: boolean;
  /** Why no worker was killed, when starting it or waiting for it failed. */
  error?: string;
};

export type OutageConfig = {
  services: ServiceUrls;
  dbPath: string;
  tagCharges: boolean;
  normalSearchLagMs: number;
  reachTimeoutMs: number;
  settings: OutageSettings;
};

type OutageContext = Required<Omit<OutageOptions, "signal">> & { signal: AbortSignal | undefined };

// ---------------------------------------------------------------------------
// Plans

/** The seed of outage `index` under `seed`: a well-mixed 32-bit number, the same every time. */
export function outageSeed(seed: number, index: number): number {
  return createHash("sha256").update(`outage:${seed}:${index}`).digest().readUInt32BE(0);
}

/** `everyMs` moved by up to JITTER of itself either way; `roll` in [0, 1) picks where. */
export function jitteredWait(everyMs: number, roll: number): number {
  return Math.round(everyMs * (1 - JITTER + 2 * JITTER * roll));
}

function pickPoint(roll: number): CrashPointName {
  return CRASH_POINTS[Math.floor(roll * CRASH_POINTS.length)];
}

/** What else goes wrong besides the kill; `roll` in [0, 1) picks it. */
export function pickDisruption(roll: number, settings: OutageSettings): Disruption {
  if (roll < PAYMENTS_DOWN_SHARE) {
    return { kind: "payments-down", durationMs: settings.disruptionMs };
  }
  if (roll < PAYMENTS_DOWN_SHARE + SEARCH_LAG_SHARE) {
    return { kind: "search-lag", durationMs: settings.disruptionMs, searchLagMs: settings.searchLagMs };
  }
  return { kind: "none" };
}

/** Outage `index` of the night `settings.seed` describes. The same seed and index always give the same plan. */
export function planOutage(settings: OutageSettings, index: number): OutagePlan {
  requireNonNegativeInteger("index", index);
  const seed = outageSeed(settings.seed, index);
  const random = seededRandom(seed);
  return {
    index,
    waitMs: jitteredWait(settings.everyMs, random()),
    crash: { jobId: OUTAGE_JOB_ID, point: pickPoint(random()), seed },
    disruption: pickDisruption(random(), settings),
  };
}

// ---------------------------------------------------------------------------
// One outage

function entry(event: string, fields: LogEntry): LogEntry {
  return { service: OUTAGE_NAME, event, ...fields };
}

function contextOf(options: OutageOptions): OutageContext {
  return {
    services: options.services,
    dbPath: options.dbPath,
    tagCharges: options.tagCharges,
    normalSearchLagMs: options.normalSearchLagMs,
    reachTimeoutMs: options.reachTimeoutMs,
    clock: options.clock ?? systemLoopClock,
    signal: options.signal,
    log: options.log ?? logLine,
    crash: options.crash ?? runToCrashPoint,
  };
}

/**
 * The doomed worker: the real legacy worker on the night's database and
 * services, polling until it gets an order. The harness adds the crash plan.
 */
export function victimCommand(services: ServiceUrls, dbPath: string, tagCharges: boolean): JobCommand {
  return {
    args: [LEGACY_WORKER_SCRIPT],
    env: {
      ...shopEnv({ services, dbPath }),
      WORKER_ONCE: "false",
      WORKER_POLL_MS: String(VICTIM_POLL_MS),
      LEGACY_TAG_CHARGES: String(tagCharges),
    },
  };
}

/** Start the worker under the outage's plan and kill it at the crash point. Never throws: a failure is logged and returned. */
async function killWorker(outage: OutagePlan, hash: string, ctx: OutageContext): Promise<Omit<OutageResult, "outage" | "planHash">> {
  const ids = { outage: outage.index, plan_hash: hash };
  try {
    const crash = await ctx.crash({
      command: victimCommand(ctx.services, ctx.dbPath, ctx.tagCharges),
      plan: outage.crash,
      services: ctx.services,
      timeoutMs: ctx.reachTimeoutMs,
    });
    const event = crash.killed ? "worker_killed" : "crash_point_not_reached";
    const exit = { pid: crash.pid, exit_code: crash.exit.code, exit_signal: crash.exit.signal };
    ctx.log(entry(event, { ...ids, point: outage.crash.point, ...exit }));
    return { killed: crash.killed };
  } catch (error) {
    const message = errorMessage(error);
    ctx.log(entry("outage_failed", { ...ids, point: outage.crash.point, error: message }));
    return { killed: false, error: message };
  }
}

/** Put the payment service back: up, with its normal search lag. Never throws: a failure is logged. */
async function restorePayments(ctx: OutageContext, fields: LogEntry): Promise<void> {
  const payments = createPaymentsClient(ctx.services.payments);
  try {
    const state = await payments.setOutage({ down: false, search_lag_ms: ctx.normalSearchLagMs });
    ctx.log(entry("payments_restored", { ...fields, payments: state }));
  } catch (error) {
    ctx.log(entry("payments_restore_failed", { ...fields, error: errorMessage(error) }));
  }
}

/** The outage switch for a disruption that is not `none`. */
export function disruptionRequest(disruption: Exclude<Disruption, { kind: "none" }>): OutageRequest {
  return disruption.kind === "payments-down"
    ? { down: true }
    : { down: false, search_lag_ms: disruption.searchLagMs };
}

/** Disrupt the payment service for the disruption's duration, then put it back, even when stopped early. */
async function disrupt(outage: OutagePlan, hash: string, ctx: OutageContext): Promise<void> {
  const { disruption } = outage;
  if (disruption.kind === "none" || ctx.signal?.aborted === true) {
    return;
  }
  const ids = { outage: outage.index, plan_hash: hash, kind: disruption.kind };
  try {
    const state = await createPaymentsClient(ctx.services.payments).setOutage(disruptionRequest(disruption));
    ctx.log(entry("disruption_started", { ...ids, duration_ms: disruption.durationMs, payments: state }));
    await ctx.clock.sleep(disruption.durationMs, ctx.signal);
  } catch (error) {
    ctx.log(entry("disruption_failed", { ...ids, error: errorMessage(error) }));
  } finally {
    await restorePayments(ctx, ids);
  }
}

/**
 * Cause one outage: kill a real legacy worker mid-job at the plan's crash
 * point, then run the plan's disruption, if any, for its duration. The order
 * the worker held stays as the kill left it. Never throws: failures are logged
 * and returned.
 */
export async function causeOutage(outage: OutagePlan, options: OutageOptions): Promise<OutageResult> {
  const ctx = contextOf(options);
  const hash = planHash(outage.crash);
  ctx.log(
    entry("outage_started", {
      outage: outage.index,
      plan: outage.crash,
      plan_hash: hash,
      disruption: outage.disruption,
    }),
  );
  const result = await killWorker(outage, hash, ctx);
  await disrupt(outage, hash, ctx);
  return { outage, planHash: hash, ...result };
}

// ---------------------------------------------------------------------------
// The loop

/**
 * Put the payment service back (a generator killed mid-disruption may have
 * left it down), then cause outage 0, 1, 2, ... of the seeded plan, each after
 * its jittered wait, until the signal aborts or `maxOutages` have happened.
 */
export async function runOutages(options: OutageLoopOptions): Promise<OutageResult[]> {
  const ctx = contextOf(options);
  const limit = options.maxOutages ?? Number.POSITIVE_INFINITY;
  await restorePayments(ctx, { reason: "startup" });
  const results: OutageResult[] = [];
  while (results.length < limit && ctx.signal?.aborted !== true) {
    const outage = planOutage(options.settings, results.length);
    const fields = { outage: outage.index, wait_ms: outage.waitMs, plan_hash: planHash(outage.crash) };
    ctx.log(entry("outage_scheduled", fields));
    if (!(await ctx.clock.sleep(outage.waitMs, ctx.signal))) {
      break;
    }
    results.push(await causeOutage(outage, options));
  }
  return results;
}

// ---------------------------------------------------------------------------
// Settings and the script

/**
 * Settings from `OUTAGE_EVERY_MS` (default 45 minutes), `OUTAGE_SEED`
 * (default 1), `OUTAGE_DISRUPTION_MS` (default 10 minutes),
 * `OUTAGE_SEARCH_LAG_MS` (default 20 minutes), `OUTAGE_REACH_TIMEOUT_MS`
 * (default 5 minutes), `PAYMENTS_SEARCH_LAG_MS` (the normal lag, as the
 * payment service reads it), `SHOP_DB`, the service URLs and `LEGACY_TAG_CHARGES`.
 */
export function outageConfigFromEnv(env: Env): OutageConfig {
  return {
    services: serviceUrlsFromEnv(env),
    dbPath: readText(env, "SHOP_DB", DEFAULT_SHOP_DB),
    tagCharges: readFlag(env, "LEGACY_TAG_CHARGES", true),
    normalSearchLagMs: readInteger(env, "PAYMENTS_SEARCH_LAG_MS", DEFAULT_SEARCH_LAG_MS),
    reachTimeoutMs: requirePositiveInteger(
      "OUTAGE_REACH_TIMEOUT_MS",
      readInteger(env, "OUTAGE_REACH_TIMEOUT_MS", DEFAULT_REACH_TIMEOUT_MS),
    ),
    settings: {
      seed: readInteger(env, "OUTAGE_SEED", DEFAULT_OUTAGE_SEED),
      everyMs: requirePositiveInteger("OUTAGE_EVERY_MS", readInteger(env, "OUTAGE_EVERY_MS", DEFAULT_OUTAGE_EVERY_MS)),
      disruptionMs: readInteger(env, "OUTAGE_DISRUPTION_MS", DEFAULT_DISRUPTION_MS),
      searchLagMs: readInteger(env, "OUTAGE_SEARCH_LAG_MS", DEFAULT_OUTAGE_SEARCH_LAG_MS),
    },
  };
}

/** Run the outage generator with settings from the environment until the signal aborts. */
export async function runOutagesFromEnv(env: Env, log: Logger, signal?: AbortSignal): Promise<OutageResult[]> {
  const config = outageConfigFromEnv(env);
  log(
    entry("outages_started", {
      db: config.dbPath,
      seed: config.settings.seed,
      every_ms: config.settings.everyMs,
      disruption_ms: config.settings.disruptionMs,
      search_lag_ms: config.settings.searchLagMs,
    }),
  );
  return await runOutages({ ...config, signal, log });
}

if (isMainModule(import.meta.url)) {
  await runOutagesFromEnv(process.env, logLine, stopSignalFrom(process));
}
