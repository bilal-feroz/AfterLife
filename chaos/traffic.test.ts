import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { LogEntry } from "../services/kit/http.ts";
import { waitFor } from "../services/kit/testing.ts";
import { getOrder, listOrdersByStatus, openShopDb } from "../shop/db.ts";
import type { LegacyJobContext } from "../shop/jobs/legacy/fulfil-order.ts";
import { orderStream, placeOrders, planOrders, seededOrderId } from "../shop/orders.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import { DEFAULT_POLL_MS, DEFAULT_SHOP_DB } from "../shop/worker.ts";
import { CRASH_POINT_ENV } from "./crashpoints.ts";
import { virtualClock, type LoopClock } from "./loop.ts";
import {
  DEFAULT_ORDERS_PER_MINUTE,
  DEFAULT_TRAFFIC_SEED,
  DEFAULT_TRAFFIC_WORKERS,
  orderIntervalMs,
  placedLogEntry,
  placeNextOrder,
  placeTraffic,
  runTraffic,
  runTrafficFromEnv,
  TRAFFIC_NAME,
  trafficConfigFromEnv,
} from "./traffic.ts";

const TRAFFIC_SCRIPT = fileURLToPath(new URL("./traffic.ts", import.meta.url));

type ScriptRun = { lines: LogEntry[]; stderr: string };

function parseLine(line: string): LogEntry {
  try {
    return JSON.parse(line) as LogEntry;
  } catch {
    return { raw: line };
  }
}

/** Run `script` until it logs a line `done` accepts, then SIGKILL it. Resolves with every line it logged. */
function runScriptUntil(script: string, env: NodeJS.ProcessEnv, done: (entry: LogEntry) => boolean): Promise<ScriptRun> {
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

function placedIds(logs: readonly LogEntry[]): unknown[] {
  return logs.filter((entry) => entry.event === "order_placed").map((entry) => entry.order_id);
}

describe("traffic settings", () => {
  it("defaults to 4 orders a minute, seed 1 and two workers on the local shop", () => {
    assert.deepEqual(trafficConfigFromEnv({}), {
      dbPath: DEFAULT_SHOP_DB,
      urls: {
        payments: "http://127.0.0.1:4100",
        inventory: "http://127.0.0.1:4101",
        shipping: "http://127.0.0.1:4102",
        mail: "http://127.0.0.1:4103",
      },
      pollMs: DEFAULT_POLL_MS,
      tagCharges: true,
      ordersPerMinute: DEFAULT_ORDERS_PER_MINUTE,
      seed: DEFAULT_TRAFFIC_SEED,
      workers: DEFAULT_TRAFFIC_WORKERS,
    });
    assert.equal(DEFAULT_ORDERS_PER_MINUTE, 4);
  });

  it("reads every setting from the environment", () => {
    const env = {
      SHOP_DB: "/data/shop.db",
      PAYMENTS_URL: "http://pay",
      INVENTORY_URL: "http://inv",
      SHIPPING_URL: "http://ship",
      MAIL_URL: "http://mail",
      WORKER_POLL_MS: "25",
      LEGACY_TAG_CHARGES: "off",
      ORDERS_PER_MINUTE: "12",
      TRAFFIC_SEED: "9",
      TRAFFIC_WORKERS: "3",
      [CRASH_POINT_ENV]: " ",
    };
    assert.deepEqual(trafficConfigFromEnv(env), {
      dbPath: "/data/shop.db",
      urls: { payments: "http://pay", inventory: "http://inv", shipping: "http://ship", mail: "http://mail" },
      pollMs: 25,
      tagCharges: false,
      ordersPerMinute: 12,
      seed: 9,
      workers: 3,
    });
  });

  it("refuses a rate or worker count that is not positive", () => {
    assert.throws(() => trafficConfigFromEnv({ ORDERS_PER_MINUTE: "0" }), /ORDERS_PER_MINUTE must be a positive integer, got 0/);
    assert.throws(() => trafficConfigFromEnv({ ORDERS_PER_MINUTE: "-3" }), RangeError);
    assert.throws(() => trafficConfigFromEnv({ TRAFFIC_WORKERS: "0" }), /TRAFFIC_WORKERS must be a positive integer, got 0/);
    assert.throws(() => trafficConfigFromEnv({ TRAFFIC_SEED: "x" }), RangeError);
  });

  it("refuses to run its workers under a crash plan", () => {
    assert.throws(
      () => trafficConfigFromEnv({ [CRASH_POINT_ENV]: "after-charge" }),
      /AFTERLIFE_CRASH_POINT must be unset for traffic, got after-charge; outages come from chaos\/outage.ts/,
    );
  });

  it("spaces orders evenly over the minute", () => {
    assert.equal(orderIntervalMs(4), 15_000);
    assert.equal(orderIntervalMs(60), 1000);
    assert.equal(orderIntervalMs(7), 60_000 / 7);
    assert.throws(() => orderIntervalMs(0), /ordersPerMinute must be a positive integer, got 0/);
  });
});

describe("placing orders", () => {
  let dir: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-traffic-"));
    db = openShopDb(join(dir, "shop.db"));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("places the stream's next order, skipping ids an earlier run already placed", () => {
    placeOrders(db, 2, 5);
    const next = orderStream(5);
    const { fence: _fence, createdAt: _createdAt, updatedAt: _updatedAt, ...order } = placeNextOrder(db, next);
    assert.equal(order.id, seededOrderId(5, 2));
    assert.deepEqual(order, planOrders(3, 5)[2]);
    assert.equal(placeNextOrder(db, next).id, seededOrderId(5, 3));
  });

  it("logs each placed order on one line", () => {
    const order = placeNextOrder(db, orderStream(2));
    assert.deepEqual(placedLogEntry(order), {
      service: TRAFFIC_NAME,
      event: "order_placed",
      order_id: order.id,
      sku: order.sku,
      quantity: order.quantity,
      amount_cents: order.amountCents,
    });
  });

  it("places the first order at once, then one every interval, only PENDING orders", async () => {
    const clock = virtualClock();
    const logs: LogEntry[] = [];
    const placed = await placeTraffic(db, {
      ordersPerMinute: 4,
      seed: 5,
      clock,
      maxOrders: 5,
      log: (entry) => logs.push(entry),
    });

    assert.equal(placed, 5);
    assert.deepEqual(clock.waits, [15_000, 15_000, 15_000, 15_000]);
    const ids = planOrders(5, 5).map((order) => order.id);
    assert.deepEqual(placedIds(logs), ids);
    assert.deepEqual(listOrdersByStatus(db, "PENDING").map((order) => order.id), ids);
    assert.deepEqual(listOrdersByStatus(db, "PROCESSING"), []);
  });

  it("keeps to its schedule when the loop runs late", async () => {
    const inner = virtualClock();
    let late = 0;
    // Every wait overruns by 5 s, as if the machine were busy.
    const clock: LoopClock = {
      now: () => inner.now() + late,
      sleep: (ms, signal) => {
        late += 5000;
        return inner.sleep(ms, signal);
      },
    };
    await placeTraffic(db, { ordersPerMinute: 4, seed: 1, clock, maxOrders: 5, log: () => {} });
    assert.deepEqual(inner.waits, [15_000, 10_000, 10_000, 10_000]);
  });

  it("stops at once when its signal aborts, even mid-wait", async () => {
    const controller = new AbortController();
    const logs: LogEntry[] = [];
    const placed = await placeTraffic(db, {
      ordersPerMinute: 4,
      seed: 3,
      clock: virtualClock(),
      signal: controller.signal,
      log: (entry) => {
        logs.push(entry);
        if (logs.length === 3) {
          controller.abort();
        }
      },
    });
    assert.equal(placed, 3);
    assert.equal(listOrdersByStatus(db, "PENDING").length, 3);

    assert.equal(await placeTraffic(db, { ordersPerMinute: 4, seed: 4, signal: AbortSignal.abort() }), 0);
    assert.equal(listOrdersByStatus(db, "PENDING").length, 3);
  });

  it("uses the system clock and stdout by default", async () => {
    assert.equal(await placeTraffic(db, { ordersPerMinute: 1, seed: 6, maxOrders: 1 }), 1);
    assert.ok(getOrder(db, seededOrderId(6, 0)) !== undefined);
  });

  it("refuses a rate that is not a positive integer", async () => {
    await assert.rejects(placeTraffic(db, { ordersPerMinute: 0, seed: 1 }), RangeError);
    assert.deepEqual(listOrdersByStatus(db, "PENDING"), []);
  });
});

describe("runTraffic", () => {
  let fixture: ShopFixture;
  let ctx: LegacyJobContext;

  beforeEach(async () => {
    fixture = await startShopFixture();
    ctx = { db: fixture.db, clients: fixture.clients, legacyFlags: { tagCharges: true } };
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("places orders and its workers take every one to DONE, each order once", async () => {
    const controller = new AbortController();
    const logs: LogEntry[] = [];
    const running = runTraffic({
      ctx,
      ordersPerMinute: 4,
      seed: 8,
      workers: 2,
      pollMs: 5,
      clock: virtualClock(),
      maxOrders: 6,
      signal: controller.signal,
      log: (entry) => logs.push(entry),
    });
    await waitFor(async () => listOrdersByStatus(fixture.db, "DONE").length === 6, 20_000);
    controller.abort();
    const summary = await running;

    assert.equal(summary.placed, 6);
    assert.equal(summary.workers.length, 2);
    assert.equal(summary.workers.reduce((sum, worker) => sum + worker.processed, 0), 6);
    assert.equal(summary.workers.reduce((sum, worker) => sum + worker.done, 0), 6);
    const ids = planOrders(6, 8).map((order) => order.id);
    assert.deepEqual(placedIds(logs), ids);
    const charged = (await fixture.clients.payments.listCharges()).map((charge) => charge.metadata.order_id);
    assert.deepEqual([...charged].sort(), [...ids].sort(), "one charge per order: no two workers took one order");
    assert.equal(logs.filter((entry) => entry.event === "order_finished" && entry.status === "DONE").length, 6);
  });

  it("refuses a bad worker count, rate or poll interval before it places anything", async () => {
    const base = { ctx, ordersPerMinute: 4, seed: 1, workers: 1, pollMs: 5, log: () => {} };
    await assert.rejects(runTraffic({ ...base, workers: 0 }), /workers must be a positive integer, got 0/);
    await assert.rejects(runTraffic({ ...base, ordersPerMinute: 0 }), /ordersPerMinute must be a positive integer, got 0/);
    await assert.rejects(runTraffic({ ...base, pollMs: -1 }), /pollMs must be a non-negative integer, got -1/);
    assert.deepEqual(listOrdersByStatus(fixture.db, "PENDING"), []);
  });

  it("runs from environment settings until its signal aborts", async () => {
    const controller = new AbortController();
    const logs: LogEntry[] = [];
    const env = {
      SHOP_DB: fixture.dbPath,
      PAYMENTS_URL: fixture.urls.payments,
      INVENTORY_URL: fixture.urls.inventory,
      SHIPPING_URL: fixture.urls.shipping,
      MAIL_URL: fixture.urls.mail,
      ORDERS_PER_MINUTE: "6000",
      TRAFFIC_SEED: "4",
      TRAFFIC_WORKERS: "1",
      WORKER_POLL_MS: "5",
    };
    const summary = await runTrafficFromEnv(
      env,
      (entry) => {
        logs.push(entry);
        if (entry.event === "order_finished") {
          controller.abort();
        }
      },
      controller.signal,
    );

    assert.ok(summary.placed >= 1);
    assert.equal(summary.workers[0]?.done, 1);
    assert.deepEqual(logs[0], {
      service: TRAFFIC_NAME,
      event: "traffic_started",
      db: fixture.dbPath,
      orders_per_minute: 6000,
      seed: 4,
      workers: 1,
    });
    assert.deepEqual(logs.at(-1), {
      service: TRAFFIC_NAME,
      event: "traffic_stopped",
      placed: summary.placed,
      workers: summary.workers,
    });
    assert.equal(getOrder(fixture.db, seededOrderId(4, 0))?.status, "DONE");
  });

  it("creates the shop database's folder when it runs from the environment", async () => {
    const dbPath = join(fixture.dir, "nested", "shop.db");
    const summary = await runTrafficFromEnv({ SHOP_DB: dbPath }, () => {}, AbortSignal.abort());
    assert.deepEqual(summary, { placed: 0, workers: [{ processed: 0, done: 0, failed: 0 }, { processed: 0, done: 0, failed: 0 }] });
    assert.ok(existsSync(dbPath));
  });

  it("runs as a script: node chaos/traffic.ts", async () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SHOP_DB: fixture.dbPath,
      PAYMENTS_URL: fixture.urls.payments,
      INVENTORY_URL: fixture.urls.inventory,
      SHIPPING_URL: fixture.urls.shipping,
      MAIL_URL: fixture.urls.mail,
      ORDERS_PER_MINUTE: "600",
      TRAFFIC_WORKERS: "1",
      WORKER_POLL_MS: "10",
    };
    delete env.NODE_TEST_CONTEXT;
    delete env[CRASH_POINT_ENV];

    const run = await runScriptUntil(TRAFFIC_SCRIPT, env, (entry) => entry.event === "order_finished");

    assert.equal(run.lines[0]?.event, "traffic_started", run.stderr);
    assert.equal(typeof run.lines[0]?.at, "string");
    assert.ok(run.lines.some((entry) => entry.event === "order_placed"), run.stderr);
    const finished = run.lines.find((entry) => entry.event === "order_finished");
    assert.equal(finished?.status, "DONE", run.stderr);
    assert.equal(getOrder(fixture.db, String(finished?.order_id))?.status, "DONE");
  });
});
