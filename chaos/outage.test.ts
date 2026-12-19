import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { LogEntry } from "../services/kit/http.ts";
import { DEFAULT_SEARCH_LAG_MS } from "../services/payments/server.ts";
import type { ServiceUrls } from "../services/start-all.ts";
import { getOrder, listOrdersByStatus, setStatus, type OrderStatus } from "../shop/db.ts";
import { fulfilOrderLegacy, type LegacyJobContext } from "../shop/jobs/legacy/fulfil-order.ts";
import { placeOrders, seededOrderId } from "../shop/orders.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import { DEFAULT_POLL_MS, DEFAULT_SHOP_DB, WORKER_ORDER_ID_ENV, workerConfigFromEnv } from "../shop/worker.ts";
import { CRASH_POINT_ENV, CRASH_POINTS, isCrashPlan, planHash, type CrashPointName } from "./crashpoints.ts";
import { runToCrashPoint, type CrashPointKill, type CrashPointRun } from "./harness.ts";
import { LEGACY_WORKER_SCRIPT } from "./jobs.ts";
import { virtualClock, type LoopClock } from "./loop.ts";
import {
  causeOutage,
  DEFAULT_DISRUPTION_MS,
  DEFAULT_OUTAGE_EVERY_MS,
  DEFAULT_OUTAGE_ORDER_ATTEMPTS,
  DEFAULT_OUTAGE_SEARCH_LAG_MS,
  DEFAULT_OUTAGE_SEED,
  DEFAULT_REACH_TIMEOUT_MS,
  DEFAULT_SETTLE_MS,
  disruptionRequest,
  foundOrderTaken,
  isErrorLine,
  jitteredWait,
  ORDER_POLL_MS,
  orderOutcome,
  OUTAGE_JOB_ID,
  OUTAGE_NAME,
  OUTAGE_RETRY_EVENT,
  outageConfigFromEnv,
  outageSeed,
  pickDisruption,
  planOutage,
  runOutages,
  runOutagesFromEnv,
  victimCommand,
  workerReason,
  type Disruption,
  type OutageOptions,
  type OutagePlan,
  type OutageResult,
  type OutageSettings,
} from "./outage.ts";
import { runTraffic } from "./traffic.ts";

const OUTAGE_SCRIPT = fileURLToPath(new URL("./outage.ts", import.meta.url));

const URLS: ServiceUrls = {
  payments: "http://127.0.0.1:5100",
  inventory: "http://127.0.0.1:5101",
  shipping: "http://127.0.0.1:5102",
  mail: "http://127.0.0.1:5103",
};

const SETTINGS: OutageSettings = {
  seed: 7,
  everyMs: 45 * 60 * 1000,
  disruptionMs: 10 * 60 * 1000,
  searchLagMs: 20 * 60 * 1000,
};

const KILLED: CrashPointKill = { killed: true, exit: { code: null, signal: "SIGKILL" }, pid: 4242, stderr: "" };

/** A worker that found its order no longer PENDING (`status`), because another worker took it first, and left it alone. */
function takenKill(status: OrderStatus | null = "DONE"): CrashPointKill {
  return { killed: false, exit: { code: 0, signal: null }, pid: 7, stderr: "", outcome: { event: "order_skipped", status } };
}

/** The reason a worker that found its order `status` gives. */
function takenReason(status: string): string {
  return `the worker found the order ${status}, not PENDING, and left it alone`;
}

/** The events that say what became of an outage's order. */
const OUTCOMES: readonly string[] = ["order_stuck", "double_picked", "order_escaped"];

type FakeCrash = { calls: CrashPointRun[]; crash: (run: CrashPointRun) => Promise<CrashPointKill> };

/**
 * Stands in for the harness: records each run, does to the run's order what
 * the workers would have done (`onOrder`), then answers with `result`, or throws it.
 */
function fakeCrash(result: CrashPointKill | Error = KILLED, onOrder: (orderId: string) => void = () => {}): FakeCrash {
  const calls: CrashPointRun[] = [];
  return {
    calls,
    crash: async (run) => {
      calls.push(run);
      onOrder(run.command.env[WORKER_ORDER_ID_ENV] ?? "");
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
  };
}

/** One run of a scripted harness: what the workers do to the run's order, and how the run ends. */
type CrashStep = { result: CrashPointKill | Error; onOrder?: (orderId: string) => void };

/** Stands in for the harness like fakeCrash, answering each run with the next of `steps`; the last one answers every run after it. */
function scriptedCrash(steps: readonly CrashStep[]): FakeCrash {
  const calls: CrashPointRun[] = [];
  return {
    calls,
    crash: async (run) => {
      calls.push(run);
      const step = steps[Math.min(calls.length, steps.length) - 1];
      assert.ok(step !== undefined, "a scripted harness needs at least one step");
      step.onOrder?.(run.command.env[WORKER_ORDER_ID_ENV] ?? "");
      if (step.result instanceof Error) {
        throw step.result;
      }
      return step.result;
    },
  };
}

function outageWith(disruption: Disruption, point: CrashPointName = "after-charge"): OutagePlan {
  return { index: 3, waitMs: 1000, crash: { jobId: OUTAGE_JOB_ID, point, seed: 99 }, disruption };
}

/** A virtual clock that runs `during` at the start of every wait. */
function clockWith(during: (ms: number) => Promise<void>): LoopClock {
  const inner = virtualClock();
  return {
    now: inner.now,
    sleep: async (ms, signal) => {
      await during(ms);
      return inner.sleep(ms, signal);
    },
  };
}

function events(logs: readonly LogEntry[]): unknown[] {
  return logs.map((entry) => entry.event);
}

/** The order each run's worker was given. */
function orderIdsOf(calls: readonly CrashPointRun[]): unknown[] {
  return calls.map((call) => call.command.env[WORKER_ORDER_ID_ENV]);
}

function parseLine(line: string): LogEntry {
  try {
    return JSON.parse(line) as LogEntry;
  } catch {
    return { raw: line };
  }
}

/** Run `script` until it logs a line `done` accepts, then SIGKILL it. Resolves with every line it logged. */
function runScriptUntil(
  script: string,
  env: NodeJS.ProcessEnv,
  done: (entry: LogEntry) => boolean,
): Promise<{ lines: LogEntry[]; stderr: string }> {
  const child = spawn(process.execPath, [script], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const lines: LogEntry[] = [];
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    const entry = parseLine(line);
    lines.push(entry);
    if (done(entry)) {
      child.kill("SIGKILL");
    }
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  return new Promise((resolveRun, rejectRun) => {
    child.once("error", rejectRun);
    child.once("close", () => {
      clearTimeout(timer);
      resolveRun({ lines, stderr });
    });
  });
}

describe("outage settings", () => {
  it("defaults to an outage every 45 minutes against the local shop", () => {
    assert.deepEqual(outageConfigFromEnv({}), {
      services: {
        payments: "http://127.0.0.1:4100",
        inventory: "http://127.0.0.1:4101",
        shipping: "http://127.0.0.1:4102",
        mail: "http://127.0.0.1:4103",
      },
      dbPath: DEFAULT_SHOP_DB,
      tagCharges: true,
      normalSearchLagMs: DEFAULT_SEARCH_LAG_MS,
      reachTimeoutMs: DEFAULT_REACH_TIMEOUT_MS,
      settleMs: DEFAULT_SETTLE_MS,
      orderAttempts: DEFAULT_OUTAGE_ORDER_ATTEMPTS,
      settings: {
        seed: DEFAULT_OUTAGE_SEED,
        everyMs: DEFAULT_OUTAGE_EVERY_MS,
        disruptionMs: DEFAULT_DISRUPTION_MS,
        searchLagMs: DEFAULT_OUTAGE_SEARCH_LAG_MS,
      },
    });
    assert.equal(DEFAULT_OUTAGE_EVERY_MS, 45 * 60 * 1000);
    assert.equal(DEFAULT_OUTAGE_ORDER_ATTEMPTS, 10);
  });

  it("reads every setting from the environment", () => {
    const env = {
      SHOP_DB: "/night/shop.db",
      PAYMENTS_URL: URLS.payments,
      INVENTORY_URL: URLS.inventory,
      SHIPPING_URL: URLS.shipping,
      MAIL_URL: URLS.mail,
      LEGACY_TAG_CHARGES: "no",
      PAYMENTS_SEARCH_LAG_MS: "500",
      OUTAGE_REACH_TIMEOUT_MS: "9000",
      OUTAGE_SETTLE_MS: "250",
      OUTAGE_ORDER_ATTEMPTS: " 4 ",
      OUTAGE_SEED: "42",
      OUTAGE_EVERY_MS: "60000",
      OUTAGE_DISRUPTION_MS: "0",
      OUTAGE_SEARCH_LAG_MS: "7000",
    };
    assert.deepEqual(outageConfigFromEnv(env), {
      services: URLS,
      dbPath: "/night/shop.db",
      tagCharges: false,
      normalSearchLagMs: 500,
      reachTimeoutMs: 9000,
      settleMs: 250,
      orderAttempts: 4,
      settings: { seed: 42, everyMs: 60_000, disruptionMs: 0, searchLagMs: 7000 },
    });
  });

  it("refuses settings that make no sense", () => {
    assert.throws(() => outageConfigFromEnv({ OUTAGE_EVERY_MS: "0" }), /OUTAGE_EVERY_MS must be a positive integer, got 0/);
    assert.throws(
      () => outageConfigFromEnv({ OUTAGE_REACH_TIMEOUT_MS: "0" }),
      /OUTAGE_REACH_TIMEOUT_MS must be a positive integer, got 0/,
    );
    assert.throws(() => outageConfigFromEnv({ OUTAGE_SEED: "-1" }), RangeError);
    assert.throws(() => outageConfigFromEnv({ OUTAGE_SETTLE_MS: "-1" }), RangeError);
    assert.throws(() => outageConfigFromEnv({ OUTAGE_SEARCH_LAG_MS: "1.5" }), RangeError);
    assert.throws(() => outageConfigFromEnv({ LEGACY_TAG_CHARGES: "maybe" }), RangeError);
  });

  it("reads OUTAGE_ORDER_ATTEMPTS as a positive integer, 10 when unset, and refuses anything else", () => {
    assert.equal(outageConfigFromEnv({}).orderAttempts, 10);
    assert.equal(outageConfigFromEnv({ OUTAGE_ORDER_ATTEMPTS: " " }).orderAttempts, 10);
    assert.equal(outageConfigFromEnv({ OUTAGE_ORDER_ATTEMPTS: "1" }).orderAttempts, 1);
    assert.equal(outageConfigFromEnv({ OUTAGE_ORDER_ATTEMPTS: "25" }).orderAttempts, 25);
    for (const bad of ["0", "-1", "abc", "2.5"]) {
      assert.throws(
        () => outageConfigFromEnv({ OUTAGE_ORDER_ATTEMPTS: bad }),
        (error: unknown) => error instanceof RangeError && error.message === `OUTAGE_ORDER_ATTEMPTS must be a positive integer, got ${bad}`,
        bad,
      );
    }
  });
});

describe("outage plans", () => {
  it("derives a fixed 32-bit seed per outage from the night's seed", () => {
    const seed = outageSeed(7, 0);
    assert.equal(outageSeed(7, 0), seed);
    assert.notEqual(outageSeed(7, 1), seed);
    assert.notEqual(outageSeed(8, 0), seed);
    assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed < 2 ** 32, String(seed));
  });

  it("jitters the wait by up to a quarter either way", () => {
    assert.equal(jitteredWait(1000, 0), 750);
    assert.equal(jitteredWait(1000, 0.5), 1000);
    assert.equal(jitteredWait(1000, 0.999_999), 1250);
  });

  it("sometimes takes payments down, sometimes adds search lag, otherwise nothing more", () => {
    const down = { kind: "payments-down", durationMs: SETTINGS.disruptionMs };
    const lag = { kind: "search-lag", durationMs: SETTINGS.disruptionMs, searchLagMs: SETTINGS.searchLagMs };
    assert.deepEqual(pickDisruption(0, SETTINGS), down);
    assert.deepEqual(pickDisruption(0.249, SETTINGS), down);
    assert.deepEqual(pickDisruption(0.25, SETTINGS), lag);
    assert.deepEqual(pickDisruption(0.499, SETTINGS), lag);
    assert.deepEqual(pickDisruption(0.5, SETTINGS), { kind: "none" });
    assert.deepEqual(pickDisruption(0.99, SETTINGS), { kind: "none" });
  });

  it("gives the same plan for the same seed and index, and a valid crash plan for the legacy worker", () => {
    const plan = planOutage(SETTINGS, 4);
    assert.deepEqual(planOutage(SETTINGS, 4), plan);
    assert.equal(plan.index, 4);
    assert.equal(plan.crash.jobId, OUTAGE_JOB_ID);
    assert.equal(plan.crash.seed, outageSeed(SETTINGS.seed, 4));
    assert.ok(isCrashPlan(plan.crash));
    assert.notDeepEqual(planOutage({ ...SETTINGS, seed: 8 }, 4), plan);
  });

  it("over a long night, uses every crash point and every kind of disruption, each outage with its own hash", () => {
    const plans = Array.from({ length: 200 }, (_, index) => planOutage(SETTINGS, index));
    assert.deepEqual(new Set(plans.map((plan) => plan.crash.point)), new Set(CRASH_POINTS));
    assert.deepEqual(
      new Set(plans.map((plan) => plan.disruption.kind)),
      new Set(["none", "payments-down", "search-lag"]),
    );
    assert.equal(new Set(plans.map((plan) => planHash(plan.crash))).size, plans.length);
    for (const plan of plans) {
      assert.ok(plan.waitMs >= SETTINGS.everyMs * 0.75 && plan.waitMs <= SETTINGS.everyMs * 1.25, String(plan.waitMs));
    }
  });

  it("refuses an index that is not a non-negative integer", () => {
    assert.throws(() => planOutage(SETTINGS, -1), /index must be a non-negative integer/);
    assert.throws(() => planOutage(SETTINGS, 0.5), RangeError);
  });
});

describe("victimCommand and disruptionRequest", () => {
  it("runs the real legacy worker on the night's database and services, on the one order it was given, with no plan of its own", () => {
    const command = victimCommand(URLS, "night/shop.db", false, "ord_9");
    assert.deepEqual(command.args, [LEGACY_WORKER_SCRIPT]);
    assert.deepEqual(workerConfigFromEnv(command.env), {
      dbPath: "night/shop.db",
      urls: URLS,
      pollMs: DEFAULT_POLL_MS,
      once: false,
      tagCharges: false,
      orderId: "ord_9",
    });
    assert.equal(command.env[CRASH_POINT_ENV], undefined, "the harness adds the plan");
  });

  it("switches payments off, or raises its search lag", () => {
    assert.deepEqual(disruptionRequest({ kind: "payments-down", durationMs: 5 }), { down: true });
    assert.deepEqual(disruptionRequest({ kind: "search-lag", durationMs: 5, searchLagMs: 9000 }), {
      down: false,
      search_lag_ms: 9000,
    });
  });
});

describe("orderOutcome", () => {
  it("takes a worker's reason from its last outcome line, else from the first error line of its stderr", () => {
    const base = { stderr: "" };
    assert.equal(workerReason({ ...base, outcome: { event: "order_finished", status: "FAILED", error: "fetch failed" } }), "fetch failed");
    assert.equal(workerReason({ ...base, outcome: { event: "order_finished", status: "DONE" } }), undefined, "a worker that finished gives no reason");
    assert.equal(
      workerReason({ ...base, outcome: { event: "order_skipped", status: "PROCESSING" } }),
      "the worker found the order PROCESSING, not PENDING, and left it alone",
    );
    assert.equal(workerReason({ ...base, outcome: { event: "order_skipped", status: null } }), "the worker found the order gone, not PENDING, and left it alone");
    const stderr = [
      "(node:1) ExperimentalWarning: Type Stripping is an experimental feature",
      "TypeError: fetch failed",
      "    at node:internal/deps/undici:13510:13",
    ].join("\n");
    assert.equal(workerReason({ stderr }), "TypeError: fetch failed");
    assert.equal(workerReason({ stderr: "(node:1) ExperimentalWarning: something\n" }), undefined);
    assert.equal(workerReason(base), undefined);
    const windows = ["file:///C:/afterlife/shop/worker.ts:42\r", "\r", "  RangeError [ERR_OUT_OF_RANGE]: the value is out of range\r", "Node.js v22.18.0\r"].join("\n");
    assert.equal(workerReason({ stderr: windows }), "RangeError [ERR_OUT_OF_RANGE]: the value is out of range", "CRLF lines and indentation are trimmed");
    assert.equal(workerReason({ stderr: "Error: first\nTypeError: second\n" }), "Error: first", "the first error line wins");
  });

  it("knows an error line by its first word: Error, or a capitalised name ending in Error", () => {
    for (const line of [
      "Error: listen EACCES",
      "TypeError: fetch failed",
      "RangeError [ERR_OUT_OF_RANGE]: the value is out of range",
      "    AggregateError [ECONNREFUSED]:",
      "\tMyError2Error: nested",
      "Error",
    ]) {
      assert.equal(isErrorLine(line), true, line);
    }
    for (const line of [
      "",
      "   ",
      "error: lower case",
      "typeError: lower case",
      "ErrorHandler started",
      "Errors: 3",
      "Warning: something",
      "(node:1) ExperimentalWarning: something",
      "    at Server.setupListenHandle (node:net:1904:21)",
      "_Error: not a name",
      "[Error] in brackets",
    ]) {
      assert.equal(isErrorLine(line), false, line);
    }
  });

  it("reads a long or blank-heavy stderr without a stall, and finds no error where there is none", () => {
    const long = `${"A".repeat(200_000)}\n${" \n".repeat(50_000)}${"\t".repeat(100_000)}x\n`;
    assert.equal(workerReason({ stderr: long }), undefined);
    assert.equal(workerReason({ stderr: `${long}TypeError: at last\n` }), "TypeError: at last");
  });

  it("calls a PROCESSING order stuck, a killed worker's finished or failed order double picked, and anything else escaped", () => {
    assert.equal(orderOutcome(true, "PROCESSING"), "order_stuck");
    assert.equal(orderOutcome(false, "PROCESSING"), "order_stuck");
    assert.equal(orderOutcome(true, "DONE"), "double_picked");
    assert.equal(orderOutcome(true, "FAILED"), "double_picked");
    assert.equal(orderOutcome(false, "DONE"), "order_escaped");
    assert.equal(orderOutcome(false, "FAILED"), "order_escaped");
    assert.equal(orderOutcome(true, "PENDING"), "order_escaped");
    assert.equal(orderOutcome(true, "QUARANTINED"), "order_escaped");
    assert.equal(orderOutcome(true, undefined), "order_escaped");
  });
});

describe("causeOutage", () => {
  let fixture: ShopFixture;
  let logs: LogEntry[];
  /** The older of two PENDING orders: the one the generator chooses. */
  let orderId: string;
  /** The newer of the two: the one an outage tries next when another worker took the first. */
  let newerId: string;

  beforeEach(async () => {
    fixture = await startShopFixture();
    logs = [];
    const [oldest, newer] = placeOrders(fixture.db, 2, 12);
    assert.ok(oldest !== undefined && newer !== undefined);
    orderId = oldest.id;
    newerId = newer.id;
  });

  afterEach(async () => {
    await fixture.close();
  });

  function options(crash: FakeCrash, clock: LoopClock): OutageOptions {
    return {
      services: fixture.urls,
      dbPath: fixture.dbPath,
      tagCharges: true,
      normalSearchLagMs: 0,
      reachTimeoutMs: 1000,
      settleMs: 0,
      clock,
      log: (entry) => logs.push(entry),
      crash: crash.crash,
    };
  }

  /** What the real worker does before any crash point: mark its order PROCESSING. */
  function stuck(id: string): void {
    setStatus(fixture.db, id, "PROCESSING");
  }

  /** Finish every PENDING order, so the generator finds none to choose. */
  function finishAll(): void {
    for (const order of listOrdersByStatus(fixture.db, "PENDING")) {
      setStatus(fixture.db, order.id, "DONE");
    }
  }

  it("chooses the oldest PENDING order, kills a worker on it at the plan's crash point, and logs the order and the plan hash", async () => {
    const outage = outageWith({ kind: "none" });
    const hash = planHash(outage.crash);
    const crash = fakeCrash(KILLED, stuck);
    const clock = virtualClock();

    const result = await causeOutage(outage, options(crash, clock));

    assert.deepEqual(result, {
      outage,
      planHash: hash,
      killed: true,
      order: { id: orderId, status: "PROCESSING", outcome: "order_stuck" },
      attempts: 1,
    });
    assert.deepEqual(crash.calls, [
      {
        command: victimCommand(fixture.urls, fixture.dbPath, true, orderId),
        plan: outage.crash,
        services: fixture.urls,
        timeoutMs: 1000,
      },
    ]);
    const ids = { service: OUTAGE_NAME, outage: 3, plan_hash: hash, order_id: orderId };
    assert.deepEqual(logs, [
      { ...ids, event: "outage_started", plan: outage.crash, disruption: { kind: "none" } },
      { ...ids, event: "worker_killed", point: "after-charge", pid: 4242, exit_code: null, exit_signal: "SIGKILL" },
      { ...ids, event: "order_stuck", status: "PROCESSING", killed: true },
    ]);
    assert.deepEqual(clock.waits, [], "an order was waiting, nobody else was on it and nothing is disrupted");
  });

  it("takes the payment service down for a while, then brings it back", async () => {
    const outage = outageWith({ kind: "payments-down", durationMs: 60_000 });
    const seen: string[] = [];
    const clock = clockWith(async () => {
      await assert.rejects(fixture.clients.payments.health(), /payments service replied 503 service_unavailable/);
      seen.push("down");
    });

    await causeOutage(outage, options(fakeCrash(KILLED, stuck), clock));

    assert.deepEqual(seen, ["down"]);
    assert.deepEqual(await fixture.clients.payments.health(), { ok: true, service: "payments" });
    assert.deepEqual(events(logs), [
      "outage_started",
      "worker_killed",
      "order_stuck",
      "disruption_started",
      "payments_restored",
    ]);
    const [, , , started, restored] = logs;
    const hash = planHash(outage.crash);
    assert.equal(started?.plan_hash, hash);
    assert.equal(started?.kind, "payments-down");
    assert.equal(started?.duration_ms, 60_000);
    assert.equal((started?.payments as { down: boolean }).down, true);
    assert.equal(restored?.plan_hash, hash);
    assert.deepEqual(restored?.payments, { down: false, search_lag_ms: 0 });
  });

  it("lets the search API fall behind for a while, then puts the normal lag back", async () => {
    await fixture.clients.payments.createCharge({ amount_cents: 100, customer: "cus_ada", metadata: { order_id: "ord_x" } });
    const outage = outageWith({ kind: "search-lag", durationMs: 60_000, searchLagMs: 600_000 });
    const seen: Array<{ search: number; list: number }> = [];
    const clock = clockWith(async () => {
      seen.push({
        search: (await fixture.clients.payments.searchCharges({ order_id: "ord_x" })).length,
        list: (await fixture.clients.payments.listCharges({ order_id: "ord_x" })).length,
      });
    });

    await causeOutage(outage, options(fakeCrash(KILLED, stuck), clock));

    assert.deepEqual(seen, [{ search: 0, list: 1 }], "only the lagging search API misses the charge");
    assert.equal((await fixture.clients.payments.searchCharges({ order_id: "ord_x" })).length, 1);
    assert.deepEqual(events(logs), [
      "outage_started",
      "worker_killed",
      "order_stuck",
      "disruption_started",
      "payments_restored",
    ]);
    assert.deepEqual(logs[3]?.payments, { down: false, search_lag_ms: 600_000 });
    assert.deepEqual(logs[4]?.payments, { down: false, search_lag_ms: 0 });
  });

  it("logs a worker it could not kill, says what became of its order, and still disrupts", async () => {
    const outage = outageWith({ kind: "payments-down", durationMs: 5 });
    const crash = fakeCrash(new Error("the job did not reach its crash point within 1000 ms"));

    const result = await causeOutage(outage, options(crash, virtualClock()));

    assert.deepEqual(result, {
      outage,
      planHash: planHash(outage.crash),
      killed: false,
      error: "the job did not reach its crash point within 1000 ms",
      order: { id: orderId, status: "PENDING", outcome: "order_escaped" },
      attempts: 1,
    });
    assert.deepEqual(events(logs), [
      "outage_started",
      "outage_failed",
      "order_escaped",
      "disruption_started",
      "payments_restored",
    ]);
    assert.equal(logs[1]?.plan_hash, planHash(outage.crash));
    assert.equal(logs[1]?.order_id, orderId);
    assert.equal(logs[1]?.error, "the job did not reach its crash point within 1000 ms");
  });

  it("says order_escaped when its worker exited before the crash point without saying why, and tries no other order", async () => {
    const outage = outageWith({ kind: "none" }, "before-done");
    const exited: CrashPointKill = { killed: false, exit: { code: 0, signal: null }, pid: 7, stderr: "" };
    const crash = fakeCrash(exited, (id) => setStatus(fixture.db, id, "DONE"));

    const result = await causeOutage(outage, options(crash, virtualClock()));

    assert.deepEqual(result, {
      outage,
      planHash: planHash(outage.crash),
      killed: false,
      order: { id: orderId, status: "DONE", outcome: "order_escaped" },
      attempts: 1,
    });
    assert.equal(crash.calls.length, 1, "without an order_skipped line, nothing says another worker took the order");
    assert.deepEqual(events(logs), ["outage_started", "crash_point_not_reached", "order_escaped"]);
    assert.equal(logs[1]?.point, "before-done");
    assert.equal(logs[1]?.exit_code, 0);
    assert.equal(logs[1]?.order_id, orderId);
    assert.deepEqual(logs[2], {
      service: OUTAGE_NAME,
      event: "order_escaped",
      outage: 3,
      plan_hash: planHash(outage.crash),
      order_id: orderId,
      status: "DONE",
      killed: false,
    });
  });

  it("carries the worker's own reason for ending before the kill to crash_point_not_reached and order_escaped", async () => {
    const outage = outageWith({ kind: "none" }, "after-shipment");
    const failed: CrashPointKill = {
      killed: false,
      exit: { code: 0, signal: null },
      pid: 7,
      stderr: "",
      outcome: { event: "order_finished", status: "FAILED", error: "fetch failed" },
    };
    const crash = fakeCrash(failed, (id) => setStatus(fixture.db, id, "FAILED"));

    const result = await causeOutage(outage, options(crash, virtualClock()));

    assert.deepEqual(result.order, { id: orderId, status: "FAILED", outcome: "order_escaped", reason: "fetch failed" });
    assert.deepEqual(events(logs), ["outage_started", "crash_point_not_reached", "order_escaped"]);
    assert.equal(logs[1]?.reason, "fetch failed");
    assert.deepEqual(logs[2], {
      service: OUTAGE_NAME,
      event: "order_escaped",
      outage: 3,
      plan_hash: planHash(outage.crash),
      order_id: orderId,
      status: "FAILED",
      killed: false,
      reason: "fetch failed",
    });
  });

  it("says double_picked when another worker finished the order its worker was killed on", async () => {
    const outage = outageWith({ kind: "none" });
    const crash = fakeCrash(KILLED, (id) => setStatus(fixture.db, id, "DONE"));

    const result = await causeOutage(outage, options(crash, virtualClock()));

    assert.deepEqual(result.order, { id: orderId, status: "DONE", outcome: "double_picked" });
    assert.deepEqual(events(logs), ["outage_started", "worker_killed", "double_picked"]);
    assert.deepEqual(logs[2], {
      service: OUTAGE_NAME,
      event: "double_picked",
      outage: 3,
      plan_hash: planHash(outage.crash),
      order_id: orderId,
      status: "DONE",
      killed: true,
    });
  });

  it("watches an order still PROCESSING, and says double_picked when another worker fails it meanwhile", async () => {
    const waits: number[] = [];
    const clock = clockWith(async (ms) => {
      waits.push(ms);
      if (waits.length === 2) {
        setStatus(fixture.db, orderId, "FAILED");
      }
    });

    const result = await causeOutage(outageWith({ kind: "none" }), {
      ...options(fakeCrash(KILLED, stuck), clock),
      settleMs: 1000,
    });

    assert.deepEqual(result.order, { id: orderId, status: "FAILED", outcome: "double_picked" });
    assert.deepEqual(waits, [ORDER_POLL_MS, ORDER_POLL_MS]);
  });

  it("stops watching the order after settleMs, and says order_stuck", async () => {
    const clock = virtualClock();

    const result = await causeOutage(outageWith({ kind: "none" }), {
      ...options(fakeCrash(KILLED, stuck), clock),
      settleMs: 4 * ORDER_POLL_MS,
    });

    assert.deepEqual(result.order, { id: orderId, status: "PROCESSING", outcome: "order_stuck" });
    assert.deepEqual(clock.waits, [ORDER_POLL_MS, ORDER_POLL_MS, ORDER_POLL_MS, ORDER_POLL_MS]);
  });

  it("waits for the traffic to place a PENDING order, and chooses that one", async () => {
    finishAll();
    const waits: number[] = [];
    const clock = clockWith(async (ms) => {
      waits.push(ms);
      if (waits.length === 3) {
        placeOrders(fixture.db, 1, 99);
      }
    });
    const crash = fakeCrash(KILLED, stuck);

    const result = await causeOutage(outageWith({ kind: "none" }), options(crash, clock));

    assert.deepEqual(result.order, { id: seededOrderId(99, 0), status: "PROCESSING", outcome: "order_stuck" });
    assert.deepEqual(orderIdsOf(crash.calls), [seededOrderId(99, 0)]);
    assert.deepEqual(waits, [ORDER_POLL_MS, ORDER_POLL_MS, ORDER_POLL_MS]);
  });

  it("logs an outage that found no PENDING order in time, and still disrupts", async () => {
    finishAll();
    const outage = outageWith({ kind: "payments-down", durationMs: 5 });
    const crash = fakeCrash(KILLED, stuck);
    const clock = virtualClock();

    const result = await causeOutage(outage, options(crash, clock));

    assert.deepEqual(result, {
      outage,
      planHash: planHash(outage.crash),
      killed: false,
      error: "no PENDING order within 1000 ms",
      attempts: 0,
    });
    assert.deepEqual(crash.calls, []);
    assert.deepEqual(events(logs), ["outage_failed", "disruption_started", "payments_restored"]);
    assert.equal(logs[0]?.plan_hash, planHash(outage.crash));
    const polls = Array.from({ length: 1000 / ORDER_POLL_MS }, () => ORDER_POLL_MS);
    assert.deepEqual(clock.waits, [...polls, 5]);
  });

  it("stops waiting for an order when it is stopped", async () => {
    finishAll();
    const crash = fakeCrash(KILLED, stuck);

    const result = await causeOutage(outageWith({ kind: "payments-down", durationMs: 5 }), {
      ...options(crash, virtualClock()),
      signal: AbortSignal.abort(),
    });

    assert.equal(result.killed, false);
    assert.equal(result.error, "stopped while waiting for a PENDING order");
    assert.equal(result.attempts, 0);
    assert.deepEqual(crash.calls, []);
    assert.deepEqual(events(logs), ["outage_failed"]);
  });

  it("logs an outage whose shop database cannot be opened, and still disrupts", async () => {
    const crash = fakeCrash(KILLED, stuck);

    const result = await causeOutage(outageWith({ kind: "payments-down", durationMs: 5 }), {
      ...options(crash, virtualClock()),
      dbPath: join(fixture.dir, "missing", "shop.db"),
    });

    assert.equal(result.killed, false);
    assert.equal(typeof result.error, "string");
    assert.equal(result.order, undefined);
    assert.equal(result.attempts, 0);
    assert.deepEqual(crash.calls, []);
    assert.deepEqual(events(logs), ["outage_failed", "disruption_started", "payments_restored"]);
  });

  it("skips the disruption once it has been stopped, and stops watching the order at once", async () => {
    const clock = virtualClock();
    const result = await causeOutage(outageWith({ kind: "payments-down", durationMs: 5 }), {
      ...options(fakeCrash(KILLED, stuck), clock),
      settleMs: 1000,
      signal: AbortSignal.abort(),
    });
    assert.deepEqual(result.order, { id: orderId, status: "PROCESSING", outcome: "order_stuck" });
    assert.deepEqual(events(logs), ["outage_started", "worker_killed", "order_stuck"]);
    assert.deepEqual(clock.waits, [ORDER_POLL_MS]);
    assert.deepEqual(await fixture.clients.payments.health(), { ok: true, service: "payments" });
  });

  it("logs a disruption the payment service refused, and the failed restore", async () => {
    const clock = virtualClock();
    const nowhere = { ...fixture.urls, payments: `${fixture.urls.mail}/nowhere` };
    await causeOutage(outageWith({ kind: "search-lag", durationMs: 5, searchLagMs: 10 }), {
      ...options(fakeCrash(KILLED, stuck), clock),
      services: nowhere,
    });
    assert.deepEqual(events(logs), [
      "outage_started",
      "worker_killed",
      "order_stuck",
      "disruption_failed",
      "payments_restore_failed",
    ]);
    assert.match(String(logs[3]?.error), /payments service replied 404 not_found/);
    assert.equal(logs[4]?.kind, "search-lag");
    assert.deepEqual(clock.waits, []);
  });

  it("tries the next order when another worker took the first, with one outage_started and one outage_retried naming both orders", async () => {
    const outage = outageWith({ kind: "none" }, "before-done");
    const hash = planHash(outage.crash);
    const crash = scriptedCrash([
      { result: takenKill("DONE"), onOrder: (id) => setStatus(fixture.db, id, "DONE") },
      { result: KILLED, onOrder: stuck },
    ]);
    const clock = virtualClock();

    const result = await causeOutage(outage, options(crash, clock));

    assert.deepEqual(result, {
      outage,
      planHash: hash,
      killed: true,
      order: { id: newerId, status: "PROCESSING", outcome: "order_stuck" },
      attempts: 2,
    });
    assert.deepEqual(orderIdsOf(crash.calls), [orderId, newerId]);
    assert.ok(crash.calls.every((call) => call.plan === outage.crash), "every try runs the outage's own plan");
    const ids = { service: OUTAGE_NAME, outage: 3, plan_hash: hash };
    const reason = takenReason("DONE");
    assert.deepEqual(logs, [
      { ...ids, event: "outage_started", plan: outage.crash, disruption: { kind: "none" }, order_id: orderId },
      { ...ids, event: "crash_point_not_reached", order_id: orderId, point: "before-done", pid: 7, exit_code: 0, exit_signal: null, reason },
      { ...ids, event: "order_escaped", order_id: orderId, status: "DONE", killed: false, reason },
      { ...ids, event: OUTAGE_RETRY_EVENT, attempt: 2, taken_order_id: orderId, order_id: newerId },
      { ...ids, event: "worker_killed", order_id: newerId, point: "before-done", pid: 4242, exit_code: null, exit_signal: "SIGKILL" },
      { ...ids, event: "order_stuck", order_id: newerId, status: "PROCESSING", killed: true },
    ]);
    assert.deepEqual(clock.waits, [], "the next order was already waiting");
  });

  it("tries at most OUTAGE_ORDER_ATTEMPTS orders when every one is taken, each once, and ends order_escaped", async () => {
    placeOrders(fixture.db, DEFAULT_OUTAGE_ORDER_ATTEMPTS, 13);
    const crash = fakeCrash(takenKill("DONE"), (id) => setStatus(fixture.db, id, "DONE"));

    const result = await causeOutage(outageWith({ kind: "none" }), options(crash, virtualClock()));

    const tried = orderIdsOf(crash.calls);
    assert.equal(tried.length, DEFAULT_OUTAGE_ORDER_ATTEMPTS);
    assert.equal(new Set(tried).size, tried.length, "no order is tried twice");
    assert.equal(result.attempts, DEFAULT_OUTAGE_ORDER_ATTEMPTS);
    assert.equal(result.killed, false);
    assert.deepEqual(result.order, { id: tried.at(-1), status: "DONE", outcome: "order_escaped", reason: takenReason("DONE") });
    assert.equal(result.error, undefined);
    const named = (event: string): LogEntry[] => logs.filter((entry) => entry.event === event);
    assert.equal(named("outage_started").length, 1);
    assert.equal(named("order_escaped").length, DEFAULT_OUTAGE_ORDER_ATTEMPTS);
    assert.deepEqual(
      named(OUTAGE_RETRY_EVENT).map((entry) => [entry.attempt, entry.taken_order_id, entry.order_id]),
      tried.slice(1).map((id, index) => [index + 2, tried[index], id]),
    );
    assert.equal(listOrdersByStatus(fixture.db, "PENDING").length, 2, "the orders past the budget are left untried");

    logs.length = 0;
    const once = fakeCrash(takenKill("DONE"), (id) => setStatus(fixture.db, id, "DONE"));
    const single = await causeOutage(outageWith({ kind: "none" }), { ...options(once, virtualClock()), orderAttempts: 1 });
    assert.equal(once.calls.length, 1, "OUTAGE_ORDER_ATTEMPTS=1 tries one order");
    assert.equal(single.attempts, 1);
    assert.deepEqual(events(logs), ["outage_started", "crash_point_not_reached", "order_escaped"]);
  });

  const noRetry: ReadonlyArray<{ name: string; step: () => CrashStep; said: string[] }> = [
    {
      name: "double_picked: its worker was killed, and another worker ran the order too",
      step: () => ({ result: KILLED, onOrder: (id) => setStatus(fixture.db, id, "DONE") }),
      said: ["outage_started", "worker_killed", "double_picked"],
    },
    {
      name: "a worker that ran the order itself to DONE before the crash point",
      step: () => ({
        result: { ...takenKill(), outcome: { event: "order_finished", status: "DONE" } },
        onOrder: (id) => setStatus(fixture.db, id, "DONE"),
      }),
      said: ["outage_started", "crash_point_not_reached", "order_escaped"],
    },
    {
      name: "a worker that ran the order itself and failed it with fetch failed",
      step: () => ({
        result: { ...takenKill(), outcome: { event: "order_finished", status: "FAILED", error: "fetch failed" } },
        onOrder: (id) => setStatus(fixture.db, id, "FAILED"),
      }),
      said: ["outage_started", "crash_point_not_reached", "order_escaped"],
    },
    {
      name: "a worker that died of an error and left the order PENDING",
      step: () => ({ result: { killed: false, exit: { code: 1, signal: null }, pid: 7, stderr: "TypeError: fetch failed\n" } }),
      said: ["outage_started", "crash_point_not_reached", "order_escaped"],
    },
    {
      name: "outage_failed: the harness could not run the worker",
      step: () => ({ result: new Error("the job did not reach its crash point within 1000 ms") }),
      said: ["outage_started", "outage_failed", "order_escaped"],
    },
  ];

  for (const { name, step, said } of noRetry) {
    it(`tries no other order after ${name}`, async () => {
      const crash = scriptedCrash([step()]);

      const result = await causeOutage(outageWith({ kind: "none" }), options(crash, virtualClock()));

      assert.deepEqual(orderIdsOf(crash.calls), [orderId], "the newer order was PENDING, and still not tried");
      assert.equal(result.attempts, 1);
      assert.deepEqual(events(logs), said);
      assert.equal(getOrder(fixture.db, newerId)?.status, "PENDING");
    });
  }

  it("tries no other order once it has been stopped", async () => {
    const crash = fakeCrash(takenKill("DONE"), (id) => setStatus(fixture.db, id, "DONE"));
    const clock = virtualClock();

    const result = await causeOutage(outageWith({ kind: "none" }), { ...options(crash, clock), signal: AbortSignal.abort() });

    assert.deepEqual(orderIdsOf(crash.calls), [orderId]);
    assert.equal(result.attempts, 1);
    assert.equal(result.error, undefined);
    assert.deepEqual(events(logs), ["outage_started", "crash_point_not_reached", "order_escaped"]);
    assert.deepEqual(clock.waits, []);
  });

  it("stops a retry's wait for the next order when it is stopped, and tries no other order", async () => {
    setStatus(fixture.db, newerId, "DONE");
    const controller = new AbortController();
    const clock = clockWith(async () => {
      controller.abort();
    });
    const crash = fakeCrash(takenKill("DONE"), (id) => setStatus(fixture.db, id, "DONE"));

    const result = await causeOutage(outageWith({ kind: "none" }), { ...options(crash, clock), signal: controller.signal });

    assert.deepEqual(orderIdsOf(crash.calls), [orderId]);
    assert.equal(result.attempts, 1);
    assert.equal(result.killed, false);
    assert.deepEqual(result.order, { id: orderId, status: "DONE", outcome: "order_escaped", reason: takenReason("DONE") });
    assert.equal(result.error, "stopped while waiting for a PENDING order");
    assert.deepEqual(events(logs), ["outage_started", "crash_point_not_reached", "order_escaped", "outage_failed"]);
    assert.deepEqual(
      [logs[3]?.attempt, logs[3]?.taken_order_id, logs[3]?.plan_hash],
      [2, orderId, planHash(outageWith({ kind: "none" }).crash)],
    );
  });

  it("never tries an order again, even when it is PENDING again, and gives up when no untried order turns up", async () => {
    // The worker found the order taken, but it is PENDING again by the time the outage looks for the next one.
    const crash = scriptedCrash([{ result: takenKill("PROCESSING") }, { result: KILLED, onOrder: stuck }]);

    const result = await causeOutage(outageWith({ kind: "none" }), options(crash, virtualClock()));

    assert.deepEqual(orderIdsOf(crash.calls), [orderId, newerId], "the oldest PENDING order was tried already");
    assert.deepEqual(result.order, { id: newerId, status: "PROCESSING", outcome: "order_stuck" });
    assert.equal(result.attempts, 2);

    logs.length = 0;
    const alone = fakeCrash(takenKill("PROCESSING"));
    const clock = virtualClock();
    const gaveUp = await causeOutage(outageWith({ kind: "none" }), options(alone, clock));
    assert.deepEqual(orderIdsOf(alone.calls), [orderId], "the only PENDING order was tried already");
    assert.equal(gaveUp.attempts, 1);
    assert.deepEqual(gaveUp.order, { id: orderId, status: "PENDING", outcome: "order_escaped", reason: takenReason("PROCESSING") });
    assert.equal(gaveUp.error, "no PENDING order within 1000 ms");
    assert.deepEqual(events(logs), ["outage_started", "crash_point_not_reached", "order_escaped", "outage_failed"]);
    assert.deepEqual(clock.waits, Array.from({ length: 1000 / ORDER_POLL_MS }, () => ORDER_POLL_MS));
  });

  it("knows a worker that found its order taken by its order_skipped line, and nothing else", () => {
    assert.equal(foundOrderTaken(takenKill("DONE")), true);
    assert.equal(foundOrderTaken(takenKill(null)), true, "an order that is gone was taken too");
    assert.equal(foundOrderTaken({ ...takenKill(), killed: true }), false);
    assert.equal(foundOrderTaken({ killed: false, outcome: { event: "order_finished", status: "DONE" } }), false);
    assert.equal(foundOrderTaken({ killed: false }), false);
  });
});

describe("causeOutage on a real worker", () => {
  let fixture: ShopFixture;

  beforeEach(async () => {
    fixture = await startShopFixture();
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("SIGKILLs a real legacy worker mid-job on the order it chose, and leaves it stuck, charged and unacknowledged", async () => {
    const [order] = placeOrders(fixture.db, 1, 12);
    assert.ok(order !== undefined);
    const outage: OutagePlan = {
      index: 0,
      waitMs: 0,
      crash: { jobId: OUTAGE_JOB_ID, point: "after-charge-before-ack", seed: 5 },
      disruption: { kind: "search-lag", durationMs: 1000, searchLagMs: 600_000 },
    };
    const seen: Array<{ search: number; list: number }> = [];
    const clock = clockWith(async () => {
      seen.push({
        search: (await fixture.clients.payments.searchCharges({ order_id: order.id })).length,
        list: (await fixture.clients.payments.listCharges({ order_id: order.id })).length,
      });
    });
    const logs: LogEntry[] = [];

    const result = await causeOutage(outage, {
      services: fixture.urls,
      dbPath: fixture.dbPath,
      tagCharges: true,
      normalSearchLagMs: 0,
      reachTimeoutMs: 20_000,
      settleMs: 0,
      clock,
      log: (entry) => logs.push(entry),
    });

    assert.equal(result.killed, true, JSON.stringify(logs));
    assert.deepEqual(result.order, { id: order.id, status: "PROCESSING", outcome: "order_stuck" });
    assert.equal(getOrder(fixture.db, order.id)?.status, "PROCESSING");
    assert.equal((await fixture.clients.payments.listCharges({ order_id: order.id })).length, 1);
    assert.deepEqual(await fixture.clients.payments.heldTokens(), [], "no reply is left held");
    assert.deepEqual(seen, [{ search: 0, list: 1 }]);
    assert.equal((await fixture.clients.payments.searchCharges({ order_id: order.id })).length, 1);
    const killed = logs.find((entry) => entry.event === "worker_killed");
    assert.equal(killed?.plan_hash, planHash(outage.crash));
    assert.equal(killed?.order_id, order.id);
    assert.equal(typeof killed?.pid, "number");
  });

  function realOptions(logs: LogEntry[]): OutageOptions {
    return {
      services: fixture.urls,
      dbPath: fixture.dbPath,
      tagCharges: true,
      normalSearchLagMs: 0,
      reachTimeoutMs: 20_000,
      settleMs: 4 * ORDER_POLL_MS,
      clock: virtualClock(),
      log: (entry) => logs.push(entry),
    };
  }

  function killAfterReserve(seed: number): OutagePlan {
    return {
      index: 0,
      waitMs: 0,
      crash: { jobId: OUTAGE_JOB_ID, point: "after-reserve", seed },
      disruption: { kind: "none" },
    };
  }

  it("with no traffic workers, leaves the killed worker's order PROCESSING with one reservation, and says order_stuck", async () => {
    const [oldest, newer] = placeOrders(fixture.db, 2, 13);
    assert.ok(oldest !== undefined && newer !== undefined);
    const outage = killAfterReserve(6);
    const logs: LogEntry[] = [];

    const result = await causeOutage(outage, realOptions(logs));

    assert.equal(result.killed, true, JSON.stringify(logs));
    assert.deepEqual(result.order, { id: oldest.id, status: "PROCESSING", outcome: "order_stuck" });
    assert.equal(getOrder(fixture.db, oldest.id)?.status, "PROCESSING");
    assert.equal((await fixture.clients.inventory.listReservations(oldest.id)).length, 1);
    assert.equal(getOrder(fixture.db, newer.id)?.status, "PENDING", "the worker ran only the order it was given");
    assert.deepEqual(await fixture.clients.inventory.listReservations(newer.id), []);
    assert.deepEqual(events(logs), ["outage_started", "worker_killed", "order_stuck"]);
    for (const entry of logs) {
      assert.equal(entry.order_id, oldest.id, JSON.stringify(entry));
      assert.equal(entry.plan_hash, planHash(outage.crash), JSON.stringify(entry));
    }
    assert.equal(logs[2]?.status, "PROCESSING");
  });

  it("says double_picked when a second worker picked the same order before ours started, and ran it to DONE", async () => {
    const [order] = placeOrders(fixture.db, 1, 14);
    assert.ok(order !== undefined);
    const orderId = order.id;
    const outage = killAfterReserve(7);
    const second: LegacyJobContext = { db: fixture.db, clients: fixture.clients, legacyFlags: { tagCharges: true } };
    let pickedWhilePending = false;
    const crash = async (run: CrashPointRun): Promise<CrashPointKill> => {
      // The second worker picks the order before ours starts, while it is still PENDING...
      pickedWhilePending = getOrder(fixture.db, orderId)?.status === "PENDING";
      const kill = await runToCrashPoint(run);
      // ...and, picking not being claiming, runs the whole job on it as well.
      await fulfilOrderLegacy(second, orderId);
      return kill;
    };
    const logs: LogEntry[] = [];

    const result = await causeOutage(outage, { ...realOptions(logs), crash });

    assert.equal(pickedWhilePending, true);
    assert.equal(result.killed, true, JSON.stringify(logs));
    assert.deepEqual(result.order, { id: orderId, status: "DONE", outcome: "double_picked" });
    assert.equal(getOrder(fixture.db, orderId)?.status, "DONE");
    assert.equal((await fixture.clients.inventory.listReservations(orderId)).length, 2);
    assert.deepEqual(events(logs), ["outage_started", "worker_killed", "double_picked"]);
    assert.deepEqual(logs[2], {
      service: OUTAGE_NAME,
      event: "double_picked",
      outage: 0,
      plan_hash: planHash(outage.crash),
      order_id: orderId,
      status: "DONE",
      killed: true,
    });
  });

  it("tries the next order when another worker ran the first to DONE before its real worker started, and kills a worker there", async () => {
    const [first, second] = placeOrders(fixture.db, 2, 15);
    assert.ok(first !== undefined && second !== undefined);
    const outage = killAfterReserve(8);
    const other: LegacyJobContext = { db: fixture.db, clients: fixture.clients, legacyFlags: { tagCharges: true } };
    let runs = 0;
    const crash = async (run: CrashPointRun): Promise<CrashPointKill> => {
      runs += 1;
      if (runs === 1) {
        // Another legacy worker takes the first order and runs the whole job before ours has started.
        await fulfilOrderLegacy(other, run.command.env[WORKER_ORDER_ID_ENV] ?? "");
      }
      return await runToCrashPoint(run);
    };
    const logs: LogEntry[] = [];

    const result = await causeOutage(outage, { ...realOptions(logs), crash });

    assert.equal(result.killed, true, JSON.stringify(logs));
    assert.equal(result.attempts, 2);
    assert.deepEqual(result.order, { id: second.id, status: "PROCESSING", outcome: "order_stuck" });
    assert.equal(getOrder(fixture.db, first.id)?.status, "DONE");
    assert.deepEqual(events(logs), [
      "outage_started",
      "crash_point_not_reached",
      "order_escaped",
      OUTAGE_RETRY_EVENT,
      "worker_killed",
      "order_stuck",
    ]);
    assert.equal(logs[1]?.reason, takenReason("DONE"), "the real worker said it found the order taken");
    assert.deepEqual([logs[3]?.attempt, logs[3]?.taken_order_id, logs[3]?.order_id], [2, first.id, second.id]);
    for (const entry of logs) {
      assert.equal(entry.plan_hash, planHash(outage.crash), JSON.stringify(entry));
    }
  });
});

describe("runOutages", () => {
  let fixture: ShopFixture;
  let logs: LogEntry[];

  beforeEach(async () => {
    fixture = await startShopFixture();
    logs = [];
  });

  afterEach(async () => {
    await fixture.close();
  });

  function base(crash: FakeCrash): OutageOptions {
    return {
      services: fixture.urls,
      dbPath: fixture.dbPath,
      tagCharges: true,
      normalSearchLagMs: 0,
      reachTimeoutMs: 1000,
      settleMs: 0,
      log: (entry) => logs.push(entry),
      crash: crash.crash,
    };
  }

  it("causes each seeded outage after its jittered wait, every line naming its plan hash", async () => {
    const settings: OutageSettings = { seed: 7, everyMs: 1000, disruptionMs: 5, searchLagMs: 100 };
    const ids = placeOrders(fixture.db, 3, 2).map((order) => order.id);
    const crash = fakeCrash(KILLED, (id) => setStatus(fixture.db, id, "PROCESSING"));
    const clock = virtualClock();

    const results = await runOutages({ ...base(crash), settings, maxOutages: 3, clock });

    const plans = [0, 1, 2].map((index) => planOutage(settings, index));
    const hashes = plans.map((plan) => planHash(plan.crash));
    assert.deepEqual(results.map((result) => result.outage), plans);
    assert.deepEqual(results.map((result) => result.planHash), hashes);
    assert.ok(results.every((result) => result.killed));
    assert.deepEqual(crash.calls.map((call) => call.plan), plans.map((plan) => plan.crash));
    assert.deepEqual(orderIdsOf(crash.calls), ids, "each outage takes the oldest order still PENDING");
    assert.deepEqual(
      results.map((result) => result.order),
      ids.map((id) => ({ id, status: "PROCESSING", outcome: "order_stuck" })),
    );
    assert.deepEqual(
      clock.waits,
      plans.flatMap((plan) => [plan.waitMs, ...(plan.disruption.kind === "none" ? [] : [plan.disruption.durationMs])]),
    );
    assert.equal(logs[0]?.event, "payments_restored");
    assert.equal(logs[0]?.reason, "startup");
    assert.deepEqual(
      logs.filter((entry) => entry.event === "outage_scheduled"),
      plans.map((plan, index) => ({
        service: OUTAGE_NAME,
        event: "outage_scheduled",
        outage: index,
        wait_ms: plan.waitMs,
        plan_hash: hashes[index],
      })),
    );
    for (const entry of logs.slice(1)) {
      assert.ok(hashes.includes(String(entry.plan_hash)), JSON.stringify(entry));
    }
    assert.deepEqual(await fixture.clients.payments.health(), { ok: true, service: "payments" });
  });

  it("puts back a payment service a killed generator left down, and stops mid-wait when its signal aborts", async () => {
    await fixture.clients.payments.setOutage({ down: true, search_lag_ms: 99_999 });
    const controller = new AbortController();
    const crash = fakeCrash();

    const results = await runOutages({
      ...base(crash),
      settings: SETTINGS,
      clock: virtualClock(),
      signal: controller.signal,
      log: (entry) => {
        logs.push(entry);
        if (entry.event === "outage_scheduled") {
          controller.abort();
        }
      },
    });

    assert.deepEqual(results, []);
    assert.deepEqual(crash.calls, []);
    assert.deepEqual(events(logs), ["payments_restored", "outage_scheduled"]);
    assert.deepEqual(await fixture.clients.payments.setOutage({ down: false }), { down: false, search_lag_ms: 0 });
  });

  it("carries on when it cannot reach the payment service at startup, logging to stdout by default", async () => {
    const nowhere = { ...fixture.urls, payments: `${fixture.urls.mail}/nowhere` };
    const crash = fakeCrash();
    const results = await runOutages({
      ...base(crash),
      services: nowhere,
      settings: SETTINGS,
      signal: AbortSignal.abort(),
      log: undefined,
    });
    assert.deepEqual(results, []);
    assert.deepEqual(crash.calls, []);
  });

  it("logs a startup restore it could not make", async () => {
    const nowhere = { ...fixture.urls, payments: `${fixture.urls.mail}/nowhere` };
    await runOutages({ ...base(fakeCrash()), services: nowhere, settings: SETTINGS, signal: AbortSignal.abort() });
    assert.deepEqual(events(logs), ["payments_restore_failed"]);
    assert.equal(logs[0]?.reason, "startup");
  });

  it("runs from environment settings until its signal aborts", async () => {
    const controller = new AbortController();
    const env = {
      SHOP_DB: fixture.dbPath,
      PAYMENTS_URL: fixture.urls.payments,
      INVENTORY_URL: fixture.urls.inventory,
      SHIPPING_URL: fixture.urls.shipping,
      MAIL_URL: fixture.urls.mail,
      OUTAGE_SEED: "3",
      OUTAGE_EVERY_MS: "60000",
    };

    const results = await runOutagesFromEnv(
      env,
      (entry) => {
        logs.push(entry);
        if (entry.event === "outage_scheduled") {
          controller.abort();
        }
      },
      controller.signal,
    );

    assert.deepEqual(results, []);
    assert.deepEqual(logs[0], {
      service: OUTAGE_NAME,
      event: "outages_started",
      db: fixture.dbPath,
      seed: 3,
      every_ms: 60_000,
      disruption_ms: DEFAULT_DISRUPTION_MS,
      search_lag_ms: DEFAULT_OUTAGE_SEARCH_LAG_MS,
      order_attempts: DEFAULT_OUTAGE_ORDER_ATTEMPTS,
    });
    assert.deepEqual(events(logs), ["outages_started", "payments_restored", "outage_scheduled"]);
    const first = planOutage(outageConfigFromEnv(env).settings, 0);
    assert.equal(logs[2]?.plan_hash, planHash(first.crash));
    assert.equal(logs[2]?.wait_ms, first.waitMs);
  });

  it("runs as a script: node chaos/outage.ts", async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SHOP_DB: fixture.dbPath,
      PAYMENTS_URL: fixture.urls.payments,
      INVENTORY_URL: fixture.urls.inventory,
      SHIPPING_URL: fixture.urls.shipping,
      MAIL_URL: fixture.urls.mail,
      OUTAGE_EVERY_MS: "3600000",
    };
    delete env.NODE_TEST_CONTEXT;

    const run = await runScriptUntil(OUTAGE_SCRIPT, env, (entry) => entry.event === "outage_scheduled");

    assert.deepEqual(events(run.lines), ["outages_started", "payments_restored", "outage_scheduled"], run.stderr);
    assert.equal(typeof run.lines[0]?.at, "string");
  });
});

describe("a night of traffic and outages", () => {
  let fixture: ShopFixture;

  beforeEach(async () => {
    fixture = await startShopFixture();
  });

  afterEach(async () => {
    await fixture.close();
  });

  /** The first night seed whose first outage kills a worker and disrupts nothing else. */
  function seedWithoutDisruption(settings: OutageSettings): number {
    let seed = settings.seed;
    while (planOutage({ ...settings, seed }, 0).disruption.kind !== "none") {
      seed += 1;
    }
    return seed;
  }

  it("leaves the outage's order as the log says, stuck or double picked when its worker was killed, and no other order PROCESSING", async () => {
    const settings = { seed: 1, everyMs: 1, disruptionMs: 0, searchLagMs: 0 };
    settings.seed = seedWithoutDisruption(settings);
    const stopTraffic = new AbortController();
    const traffic = runTraffic({
      ctx: { db: fixture.db, clients: fixture.clients, legacyFlags: { tagCharges: true } },
      ordersPerMinute: 120,
      seed: 5,
      workers: 1,
      pollMs: DEFAULT_POLL_MS,
      maxOrders: 40,
      signal: stopTraffic.signal,
      log: () => {},
    });
    const logs: LogEntry[] = [];
    let results: OutageResult[] = [];
    try {
      // On the system clock: the generator waits for the traffic's real orders,
      // then watches its order long enough for a worker that picked it too to finish.
      results = await runOutages({
        services: fixture.urls,
        dbPath: fixture.dbPath,
        tagCharges: true,
        normalSearchLagMs: 0,
        reachTimeoutMs: 30_000,
        settleMs: 3000,
        settings,
        maxOutages: 1,
        log: (entry) => logs.push(entry),
      });
    } finally {
      stopTraffic.abort();
      await traffic;
    }

    const [result] = results;
    assert.ok(result !== undefined);
    const { order } = result;
    assert.ok(order !== undefined, JSON.stringify(logs));
    // One outcome line per order tried: every order the traffic's worker took first escaped, and the last one is the result's.
    const said = logs.filter((entry) => OUTCOMES.some((outcome) => outcome === entry.event));
    assert.equal(said.length, result.attempts, JSON.stringify(logs));
    assert.deepEqual([said.at(-1)?.event, said.at(-1)?.order_id], [order.outcome, order.id], JSON.stringify(logs));
    for (const earlier of said.slice(0, -1)) {
      assert.equal(earlier.event, "order_escaped", JSON.stringify(logs));
    }
    assert.equal(logs.filter((entry) => entry.event === "outage_started").length, 1);
    assert.equal(logs.filter((entry) => entry.event === OUTAGE_RETRY_EVENT).length, result.attempts - 1);
    assert.equal(said.at(-1)?.status, getOrder(fixture.db, order.id)?.status, "the log agrees with the database");
    assert.deepEqual(
      listOrdersByStatus(fixture.db, "PROCESSING").map((processing) => processing.id),
      order.outcome === "order_stuck" ? [order.id] : [],
      "no other order is left PROCESSING",
    );
    if (result.killed) {
      assert.ok(order.outcome === "order_stuck" || order.outcome === "double_picked", order.outcome);
      const killed = logs.find((entry) => entry.event === "worker_killed");
      assert.equal(killed?.order_id, order.id);
      assert.equal(killed?.plan_hash, planHash(planOutage(settings, 0).crash));
    } else {
      // The traffic's worker took every order the outage tried, or ours finished its order before the crash point.
      assert.equal(order.outcome, "order_escaped", JSON.stringify(logs));
    }
  });
});
