// Real outages for the night. Every OUTAGE_EVERY_MS (default 45 minutes,
// jittered by a seeded random) one outage happens:
//
//   1. a crash point is picked from a seeded plan;
//   2. the generator chooses the order: the oldest PENDING one, waiting for the
//      traffic to place one when there is none;
//   3. a real legacy worker (`node shop/worker.ts`) starts under that plan,
//      with WORKER_ORDER_ID naming the order, and is SIGKILLed by the chaos
//      harness at the crash point, mid-job;
//   4. the generator reads the order again and says what became of it (see
//      orderOutcome): `order_stuck`, `double_picked` when another legacy worker
//      picked the same order at the same moment ("picking is not claiming")
//      and finished or failed it, or `order_escaped`. A worker that ended
//      before its crash point gives its own reason (workerReason), which
//      `crash_point_not_reached` and `order_escaped` carry as `reason`;
//   5. the generator chooses the order but does not claim it, so the traffic's
//      legacy workers often take it in the few hundred milliseconds the fresh
//      worker needs to start. That worker then finds the order no longer
//      PENDING, logs `order_skipped` and exits, and only then does the outage
//      try another order: it logs `outage_retried` (the attempt, the order
//      taken and the next order) and runs steps 2 to 4 again on the oldest
//      PENDING order it has not tried yet, up to OUTAGE_ORDER_ATTEMPTS orders
//      in all (default 10). Anything else ends the outage: a kill, a double
//      pick, a worker that ran the order itself or died of an error, a failure,
//      a stop. An outage logs one `outage_started` however many orders it tries;
//   6. sometimes the payment service also goes into outage mode, or its search
//      API lags further behind, for a while, and is then put back.
//
// Every log line names the outage's plan hash, and every line about the order
// names its id, so each stuck order can be traced to the kill that made it.
// This is the only way a night gets stuck orders: the generator reads orders
// but never changes one.
//
// Run it with `node chaos/outage.ts`; settings come from the environment (see
// outageConfigFromEnv). SIGINT or SIGTERM stops it between outages or mid-wait;
// the payment service is put back first.

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { errorMessage, logLine, type LogEntry, type Logger } from "../services/kit/http.ts";
import {
  ensureParentDir,
  isMainModule,
  readInteger,
  readText,
  requireNonNegativeInteger,
  type Env,
} from "../services/kit/service.ts";
import { createPaymentsClient, type OutageRequest } from "../services/payments/client.ts";
import { DEFAULT_SEARCH_LAG_MS } from "../services/payments/server.ts";
import type { ServiceUrls } from "../services/start-all.ts";
import { getOrder, listOrdersByStatus, openShopDb, type Order, type OrderStatus } from "../shop/db.ts";
import { seededRandom } from "../shop/orders.ts";
import {
  DEFAULT_SHOP_DB,
  readFlag,
  serviceUrlsFromEnv,
  stopSignalFrom,
  WORKER_ORDER_ID_ENV,
} from "../shop/worker.ts";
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
/** How long the generator waits for a PENDING order, and then for its worker to reach the crash point. */
export const DEFAULT_REACH_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * How long the generator keeps looking at an order still PROCESSING after the
 * kill, in case another worker picked it too and is still running the job.
 */
export const DEFAULT_SETTLE_MS = 5000;
/** The wait before an outage lands this far either side of OUTAGE_EVERY_MS, as a fraction of it. */
export const JITTER = 0.25;
/** The share of outages that also take the payment service down, and the share that raise its search lag. */
export const PAYMENTS_DOWN_SHARE = 0.25;
export const SEARCH_LAG_SHARE = 0.25;
/** How often the generator looks for a PENDING order, and at a PROCESSING one while it settles. */
export const ORDER_POLL_MS = 50;
/** The job id in every outage's crash plan: the legacy worker. */
export const OUTAGE_JOB_ID = "legacy";
/** The most orders one outage tries: one, and the next each time another legacy worker took the order first. */
export const OUTAGE_ORDER_ATTEMPTS_ENV = "OUTAGE_ORDER_ATTEMPTS";
export const DEFAULT_OUTAGE_ORDER_ATTEMPTS = 10;
/** The line an outage logs when it tries another order, because another legacy worker took the last one first. */
export const OUTAGE_RETRY_EVENT = "outage_retried";
/** The legacy worker's line for an order it was given but found no longer PENDING, and left alone. */
const ORDER_SKIPPED_EVENT = "order_skipped";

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
  /** How long to wait for a PENDING order, and then for the worker to reach the crash point. */
  reachTimeoutMs: number;
  /** How long to keep looking at an order still PROCESSING after the kill. */
  settleMs: number;
  /**
   * The most orders one outage tries, when another legacy worker takes each
   * order first. Defaults to DEFAULT_OUTAGE_ORDER_ATTEMPTS; below 2, it tries one.
   */
  orderAttempts?: number;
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

/** What became of the order the outage's worker was given. */
export type OrderOutcome = "order_stuck" | "double_picked" | "order_escaped";

/**
 * The order the outage's worker was given, its status once it settled, and
 * what that means; with the worker's own reason when it ended before the kill.
 */
export type OutageOrder = { id: string; status: OrderStatus | null; outcome: OrderOutcome; reason?: string };

/** What one outage did. `killed` and `order` describe the last order it tried. */
export type OutageResult = {
  outage: OutagePlan;
  planHash: string;
  /** Whether a worker was killed at the crash point. */
  killed: boolean;
  /** The last order the outage tried. Absent when no PENDING order turned up in time. */
  order?: OutageOrder;
  /**
   * Why no worker was killed, when finding an order, starting the worker or
   * waiting for it failed; for a retry, when no next order turned up.
   */
  error?: string;
  /**
   * How many orders the outage started a worker on: 1, more when another
   * legacy worker took an order first, 0 when no PENDING order turned up.
   */
  attempts: number;
};

/** What one outage did besides its disruption. */
type KillResult = Omit<OutageResult, "outage" | "planHash">;

/**
 * What the kill of one worker came to: whether it was killed, why the kill
 * failed, why the worker ended first, and whether it found its order already
 * taken by another worker (foundOrderTaken).
 */
type WorkerKill = { killed: boolean; error?: string; reason?: string; taken: boolean };

/** One order an outage tried: the kill, what became of the order, and whether another worker had taken it first. */
type OrderAttempt = { killed: boolean; error?: string; taken: boolean; order: OutageOrder };

export type OutageConfig = {
  services: ServiceUrls;
  dbPath: string;
  tagCharges: boolean;
  normalSearchLagMs: number;
  reachTimeoutMs: number;
  settleMs: number;
  orderAttempts: number;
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
    settleMs: options.settleMs,
    orderAttempts: options.orderAttempts ?? DEFAULT_OUTAGE_ORDER_ATTEMPTS,
    clock: options.clock ?? systemLoopClock,
    signal: options.signal,
    log: options.log ?? logLine,
    crash: options.crash ?? runToCrashPoint,
  };
}

/**
 * The doomed worker: the real legacy worker on the night's database and
 * services, given the one order it runs. The harness adds the crash plan.
 */
export function victimCommand(
  services: ServiceUrls,
  dbPath: string,
  tagCharges: boolean,
  orderId: string,
): JobCommand {
  return {
    args: [LEGACY_WORKER_SCRIPT],
    env: {
      ...shopEnv({ services, dbPath }),
      [WORKER_ORDER_ID_ENV]: orderId,
      LEGACY_TAG_CHARGES: String(tagCharges),
    },
  };
}

/**
 * What became of the order, from whether its worker was killed at the crash
 * point and the order's status once it settled:
 *
 * - `order_stuck`: still PROCESSING, with nobody left on it.
 * - `double_picked`: the worker was killed mid-job, yet the order is DONE or
 *   FAILED. Another legacy worker picked it before ours marked it PROCESSING
 *   (picking is not claiming) and ran the whole job too.
 * - `order_escaped`: anything else, such as another worker taking the order
 *   before ours started, so ours left it alone and was never killed.
 */
export function orderOutcome(killed: boolean, status: OrderStatus | undefined): OrderOutcome {
  if (status === "PROCESSING") {
    return "order_stuck";
  }
  if (killed && (status === "DONE" || status === "FAILED")) {
    return "double_picked";
  }
  return "order_escaped";
}

/** The first word of a line, after any leading blanks. One quantifier on one class: it never backtracks. */
const FIRST_WORD = /^\w+/;

/**
 * Whether a line of stderr starts an error: its first word, after any leading
 * blanks, is `Error` or a capitalised name ending in `Error`, as in
 * `Error: ...`, `TypeError: fetch failed` or `RangeError [ERR_X]: ...`.
 */
export function isErrorLine(line: string): boolean {
  const word = FIRST_WORD.exec(line.trimStart())?.[0];
  if (word === undefined || !word.endsWith("Error")) {
    return false;
  }
  const first = word.charAt(0);
  return first >= "A" && first <= "Z";
}

/**
 * Why a worker ended before its crash point, in its own words: the error of
 * its last `order_finished` line (such as `fetch failed`), or that it found
 * its order taken and left it alone (`order_skipped`). Without an outcome
 * line, the first error line of its stderr. Undefined when it gives no reason,
 * as when it finished the order DONE.
 */
export function workerReason(kill: Pick<CrashPointKill, "outcome" | "stderr">): string | undefined {
  const { outcome } = kill;
  if (outcome?.error !== undefined) {
    return outcome.error;
  }
  if (outcome?.event === "order_skipped") {
    return `the worker found the order ${outcome.status ?? "gone"}, not PENDING, and left it alone`;
  }
  if (outcome !== undefined) {
    return undefined;
  }
  return kill.stderr.split("\n").find(isErrorLine)?.trim();
}

/**
 * Whether the worker found its order already taken: it ended before the crash
 * point and logged `order_skipped`, as the legacy worker does for an order no
 * longer PENDING when it starts. Another worker got there first, so the outage
 * may try the next order. Decided from the worker's outcome line, never from
 * the words of its reason.
 */
export function foundOrderTaken(kill: Pick<CrashPointKill, "killed" | "outcome">): boolean {
  return !kill.killed && kill.outcome?.event === ORDER_SKIPPED_EVENT;
}

function withReason<T extends object>(fields: T, reason: string | undefined): T & { reason?: string } {
  return reason === undefined ? fields : { ...fields, reason };
}

/** The oldest PENDING order not in `tried`: the one a legacy worker would pick next, and the outage has not tried. */
function oldestPending(db: DatabaseSync, tried: ReadonlySet<string>): Order | undefined {
  return listOrdersByStatus(db, "PENDING").find((order) => !tried.has(order.id));
}

/**
 * The oldest PENDING order not in `tried`, looking again every ORDER_POLL_MS
 * until one turns up. Undefined when none does within reachTimeoutMs, or the
 * generator stops.
 */
async function waitForPendingOrder(db: DatabaseSync, tried: ReadonlySet<string>, ctx: OutageContext): Promise<Order | undefined> {
  const giveUpAt = ctx.clock.now() + ctx.reachTimeoutMs;
  let order = oldestPending(db, tried);
  while (order === undefined && ctx.clock.now() < giveUpAt) {
    if (!(await ctx.clock.sleep(ORDER_POLL_MS, ctx.signal))) {
      return undefined;
    }
    order = oldestPending(db, tried);
  }
  return order;
}

/**
 * The order's status once nobody is on it: while it is PROCESSING it is read
 * again every ORDER_POLL_MS, for up to settleMs, so a worker that picked it
 * too gets to finish. Undefined when the order no longer exists.
 */
async function settledStatus(db: DatabaseSync, orderId: string, ctx: OutageContext): Promise<OrderStatus | undefined> {
  const giveUpAt = ctx.clock.now() + ctx.settleMs;
  let status = getOrder(db, orderId)?.status;
  while (status === "PROCESSING" && ctx.clock.now() < giveUpAt) {
    if (!(await ctx.clock.sleep(ORDER_POLL_MS, ctx.signal))) {
      break;
    }
    status = getOrder(db, orderId)?.status;
  }
  return status;
}

/**
 * Start the worker on `orderId` under the outage's plan and kill it at the
 * crash point. A worker that ended first gives its reason. Never throws: a
 * failure is logged and returned.
 */
async function killWorkerOn(outage: OutagePlan, ids: LogEntry, orderId: string, ctx: OutageContext): Promise<WorkerKill> {
  try {
    const crash = await ctx.crash({
      command: victimCommand(ctx.services, ctx.dbPath, ctx.tagCharges, orderId),
      plan: outage.crash,
      services: ctx.services,
      timeoutMs: ctx.reachTimeoutMs,
    });
    const exit = { pid: crash.pid, exit_code: crash.exit.code, exit_signal: crash.exit.signal };
    const fields = { ...ids, order_id: orderId, point: outage.crash.point, ...exit };
    if (crash.killed) {
      ctx.log(entry("worker_killed", fields));
      return { killed: true, taken: false };
    }
    const reason = workerReason(crash);
    ctx.log(entry("crash_point_not_reached", withReason(fields, reason)));
    return withReason({ killed: false, taken: foundOrderTaken(crash) }, reason);
  } catch (error) {
    const message = errorMessage(error);
    ctx.log(entry("outage_failed", { ...ids, order_id: orderId, point: outage.crash.point, error: message }));
    return { killed: false, error: message, taken: false };
  }
}

function noOrderError(ctx: OutageContext): string {
  return ctx.signal?.aborted === true
    ? "stopped while waiting for a PENDING order"
    : `no PENDING order within ${ctx.reachTimeoutMs} ms`;
}

/**
 * The next order to try: the oldest PENDING one not in `tried`. When none
 * turns up, logs `outage_failed` with `fields` and returns why.
 */
async function nextOrder(
  db: DatabaseSync,
  tried: ReadonlySet<string>,
  fields: LogEntry,
  ctx: OutageContext,
): Promise<{ order: Order } | { error: string }> {
  const order = await waitForPendingOrder(db, tried, ctx);
  if (order !== undefined) {
    return { order };
  }
  const error = noOrderError(ctx);
  ctx.log(entry("outage_failed", { ...fields, error }));
  return { error };
}

/** Kill a worker on `orderId`, then say what became of the order: `order_stuck`, `double_picked` or `order_escaped`. */
async function attemptOn(
  outage: OutagePlan,
  ids: LogEntry,
  orderId: string,
  db: DatabaseSync,
  ctx: OutageContext,
): Promise<OrderAttempt> {
  const { reason, taken, ...kill } = await killWorkerOn(outage, ids, orderId, ctx);
  const settled = await settledStatus(db, orderId, ctx);
  const outcome = orderOutcome(kill.killed, settled);
  const order: OutageOrder = withReason({ id: orderId, status: settled ?? null, outcome }, outcome === "order_escaped" ? reason : undefined);
  ctx.log(entry(order.outcome, withReason({ ...ids, order_id: order.id, status: order.status, killed: kill.killed }, order.reason)));
  return { ...kill, taken, order };
}

/** Whether the outage tries another order: only when another worker took the last one, the budget allows, and it has not been stopped. */
function triesAnother(last: OrderAttempt, attempts: number, ctx: OutageContext): boolean {
  return last.taken && attempts < ctx.orderAttempts && ctx.signal?.aborted !== true;
}

/** The outage's result from its last order, how many orders it tried, and why it stopped short, if it did. */
function resultOf(last: OrderAttempt, attempts: number, error: string | undefined = last.error): KillResult {
  const result: KillResult = { killed: last.killed, order: last.order, attempts };
  return error === undefined ? result : { ...result, error };
}

/**
 * Choose the oldest PENDING order, kill a worker on it, and say what became of
 * the order. While the worker finds its order already taken by another legacy
 * worker, try the oldest PENDING order not tried yet, logging `outage_retried`
 * before each, up to orderAttempts orders in all.
 */
async function killOnOldestPending(outage: OutagePlan, hash: string, db: DatabaseSync, ctx: OutageContext): Promise<KillResult> {
  const ids = { outage: outage.index, plan_hash: hash };
  const tried = new Set<string>();
  const first = await nextOrder(db, tried, { ...ids, point: outage.crash.point }, ctx);
  if ("error" in first) {
    return { killed: false, error: first.error, attempts: 0 };
  }
  const { disruption } = outage;
  ctx.log(entry("outage_started", { ...ids, plan: outage.crash, disruption, order_id: first.order.id }));
  tried.add(first.order.id);
  let last = await attemptOn(outage, ids, first.order.id, db, ctx);
  while (triesAnother(last, tried.size, ctx)) {
    const retry = { attempt: tried.size + 1, taken_order_id: last.order.id };
    const next = await nextOrder(db, tried, { ...ids, point: outage.crash.point, ...retry }, ctx);
    if ("error" in next) {
      return resultOf(last, tried.size, next.error);
    }
    tried.add(next.order.id);
    ctx.log(entry(OUTAGE_RETRY_EVENT, { ...ids, ...retry, order_id: next.order.id }));
    last = await attemptOn(outage, ids, next.order.id, db, ctx);
  }
  return resultOf(last, tried.size);
}

/** Open the shop database and run the outage's kill on it. Never throws: a failure is logged and returned. */
async function killInShop(outage: OutagePlan, hash: string, ctx: OutageContext): Promise<KillResult> {
  let db: DatabaseSync | undefined;
  try {
    db = openShopDb(ctx.dbPath);
    return await killOnOldestPending(outage, hash, db, ctx);
  } catch (error) {
    const message = errorMessage(error);
    ctx.log(entry("outage_failed", { outage: outage.index, plan_hash: hash, point: outage.crash.point, error: message }));
    return { killed: false, error: message, attempts: 0 };
  } finally {
    db?.close();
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
 * Cause one outage: choose the oldest PENDING order, kill a real legacy worker
 * mid-job on it at the plan's crash point, say what became of the order (and
 * try the next order while another worker takes each first), then run the
 * plan's disruption, if any, for its duration. The order stays as the kill
 * left it. Never throws: failures are logged and returned.
 */
export async function causeOutage(outage: OutagePlan, options: OutageOptions): Promise<OutageResult> {
  const ctx = contextOf(options);
  const hash = planHash(outage.crash);
  const result = await killInShop(outage, hash, ctx);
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

/** `env[name]` as a positive integer; unset or blank gives `fallback`. Anything else is a RangeError naming the setting and what it got. */
function readPositiveInteger(env: Env, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${raw}`);
  }
  return value;
}

/**
 * Settings from `OUTAGE_EVERY_MS` (default 45 minutes), `OUTAGE_SEED`
 * (default 1), `OUTAGE_DISRUPTION_MS` (default 10 minutes),
 * `OUTAGE_SEARCH_LAG_MS` (default 20 minutes), `OUTAGE_REACH_TIMEOUT_MS`
 * (default 5 minutes), `OUTAGE_SETTLE_MS` (default 5 seconds),
 * `OUTAGE_ORDER_ATTEMPTS` (default 10), `PAYMENTS_SEARCH_LAG_MS` (the normal
 * lag, as the payment service reads it), `SHOP_DB`, the service URLs and
 * `LEGACY_TAG_CHARGES`.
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
    settleMs: readInteger(env, "OUTAGE_SETTLE_MS", DEFAULT_SETTLE_MS),
    orderAttempts: readPositiveInteger(env, OUTAGE_ORDER_ATTEMPTS_ENV, DEFAULT_OUTAGE_ORDER_ATTEMPTS),
    settings: {
      seed: readInteger(env, "OUTAGE_SEED", DEFAULT_OUTAGE_SEED),
      everyMs: requirePositiveInteger("OUTAGE_EVERY_MS", readInteger(env, "OUTAGE_EVERY_MS", DEFAULT_OUTAGE_EVERY_MS)),
      disruptionMs: readInteger(env, "OUTAGE_DISRUPTION_MS", DEFAULT_DISRUPTION_MS),
      searchLagMs: readInteger(env, "OUTAGE_SEARCH_LAG_MS", DEFAULT_OUTAGE_SEARCH_LAG_MS),
    },
  };
}

/** Run the outage generator with settings from the environment, creating the shop database's folder, until the signal aborts. */
export async function runOutagesFromEnv(env: Env, log: Logger, signal?: AbortSignal): Promise<OutageResult[]> {
  const config = outageConfigFromEnv(env);
  ensureParentDir(config.dbPath);
  log(
    entry("outages_started", {
      db: config.dbPath,
      seed: config.settings.seed,
      every_ms: config.settings.everyMs,
      disruption_ms: config.settings.disruptionMs,
      search_lag_ms: config.settings.searchLagMs,
      order_attempts: config.orderAttempts,
    }),
  );
  return await runOutages({ ...config, signal, log });
}

if (isMainModule(import.meta.url)) {
  await runOutagesFromEnv(process.env, logLine, stopSignalFrom(process));
}
