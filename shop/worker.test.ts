import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { LogEntry } from "../services/kit/http.ts";
import { waitFor } from "../services/kit/testing.ts";
import { resetClock, setClock } from "./clock.ts";
import { getOrder, insertOrder, listEvents, type NewOrder } from "./db.ts";
import type { LegacyJobContext } from "./jobs/legacy/fulfil-order.ts";
import { placeOrders } from "./orders.ts";
import { startShopFixture, type ShopFixture } from "./testing.ts";
import {
  DEFAULT_POLL_MS,
  DEFAULT_SHOP_DB,
  outcomeLogEntry,
  readFlag,
  runLegacyWorker,
  runLegacyWorkerOnOrder,
  runWorkerFromEnv,
  serviceUrlsFromEnv,
  skippedLogEntry,
  stopSignalFrom,
  WORKER_NAME,
  WORKER_ORDER_ID_ENV,
  workerClients,
  workerConfigFromEnv,
} from "./worker.ts";

describe("the worker's clients", () => {
  it("make one try per call, and never try a dropped connection again", async () => {
    let requests = 0;
    const server = createServer((req) => {
      requests += 1;
      req.socket.destroy();
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const clients = workerClients({ payments: url, inventory: url, shipping: url, mail: url });
      await assert.rejects(clients.inventory.listReservations("ord_1"), /fetch failed/);
      await assert.rejects(clients.payments.listCharges({ order_id: "ord_1" }), /fetch failed/);
      await assert.rejects(clients.inventory.reserve({ order_id: "ord_1", sku: "SKU-LAMP", quantity: 1 }, { idempotencyKey: "k" }), /fetch failed/);
      assert.equal(requests, 3, "one request per call, a GET and a keyed POST included");
    } finally {
      server.closeAllConnections();
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });
});

const runFile = promisify(execFile);
const WORKER_SCRIPT = fileURLToPath(new URL("./worker.ts", import.meta.url));

const BIG_ORDER: NewOrder = {
  id: "ord_big",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 5000,
  amountCents: 1,
  address: "London",
};

/** A clock that advances one second per call, from a fixed start. */
function steppingClock(): () => Date {
  let seconds = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds++));
}

function finished(orderId: string, status: string, error?: string): LogEntry {
  const entry = { service: WORKER_NAME, event: "order_finished", order_id: orderId, status };
  return error === undefined ? entry : { ...entry, error };
}

describe("outcomeLogEntry", () => {
  it("names the order and its status, and the error of a failure", () => {
    assert.deepEqual(outcomeLogEntry({ orderId: "ord_1", status: "DONE" }), finished("ord_1", "DONE"));
    assert.deepEqual(
      outcomeLogEntry({ orderId: "ord_1", status: "FAILED", error: "boom" }),
      finished("ord_1", "FAILED", "boom"),
    );
  });

  it("names an order the worker left alone, and its status", () => {
    assert.deepEqual(skippedLogEntry("ord_1", "DONE"), {
      service: WORKER_NAME,
      event: "order_skipped",
      order_id: "ord_1",
      status: "DONE",
    });
    assert.equal(skippedLogEntry("ord_gone", undefined).status, null);
  });
});

describe("worker settings", () => {
  it("reads flags in the usual spellings", () => {
    for (const word of ["1", "true", "YES", " on "]) {
      assert.equal(readFlag({ F: word }, "F", false), true, word);
    }
    for (const word of ["0", "False", "no", "off"]) {
      assert.equal(readFlag({ F: word }, "F", true), false, word);
    }
    assert.equal(readFlag({}, "F", true), true);
    assert.equal(readFlag({ F: "  " }, "F", false), false);
    assert.throws(() => readFlag({ F: "maybe" }, "F", false), /F must be true or false, got maybe/);
  });

  it("defaults to the local services, the local shop database and the tagged code path", () => {
    assert.deepEqual(workerConfigFromEnv({}), {
      dbPath: DEFAULT_SHOP_DB,
      urls: {
        payments: "http://127.0.0.1:4100",
        inventory: "http://127.0.0.1:4101",
        shipping: "http://127.0.0.1:4102",
        mail: "http://127.0.0.1:4103",
      },
      pollMs: DEFAULT_POLL_MS,
      once: false,
      tagCharges: true,
    });
  });

  it("reads every setting from the environment", () => {
    const env = {
      SHOP_DB: "/data/shop.db",
      PAYMENTS_URL: "http://pay",
      INVENTORY_URL: "http://inv",
      SHIPPING_URL: "http://ship",
      MAIL_URL: "http://mail",
      WORKER_POLL_MS: "25",
      WORKER_ONCE: "true",
      LEGACY_TAG_CHARGES: "0",
    };
    assert.deepEqual(workerConfigFromEnv(env), {
      dbPath: "/data/shop.db",
      urls: serviceUrlsFromEnv(env),
      pollMs: 25,
      once: true,
      tagCharges: false,
    });
    assert.deepEqual(serviceUrlsFromEnv(env), {
      payments: "http://pay",
      inventory: "http://inv",
      shipping: "http://ship",
      mail: "http://mail",
    });
    assert.throws(() => workerConfigFromEnv({ WORKER_POLL_MS: "-5" }), RangeError);
    assert.throws(() => workerConfigFromEnv({ WORKER_ONCE: "sometimes" }), RangeError);
  });

  it("reads WORKER_ORDER_ID trimmed, and leaves it out when unset or blank", () => {
    assert.equal(WORKER_ORDER_ID_ENV, "WORKER_ORDER_ID");
    assert.equal(workerConfigFromEnv({ WORKER_ORDER_ID: " ord_7 " }).orderId, "ord_7");
    assert.equal(Object.hasOwn(workerConfigFromEnv({ WORKER_ORDER_ID: "  " }), "orderId"), false);
    assert.equal(Object.hasOwn(workerConfigFromEnv({}), "orderId"), false);
  });

  it("aborts its stop signal on SIGINT or SIGTERM", () => {
    for (const event of ["SIGINT", "SIGTERM"] as const) {
      const listeners = new Map<string, () => void>();
      const signal = stopSignalFrom({ once: (name, listener) => listeners.set(name, listener) });
      assert.deepEqual([...listeners.keys()], ["SIGINT", "SIGTERM"]);
      assert.equal(signal.aborted, false);
      listeners.get(event)?.();
      assert.equal(signal.aborted, true, event);
    }
  });
});

describe("runLegacyWorker", () => {
  let fixture: ShopFixture;
  let ctx: LegacyJobContext;
  let logs: LogEntry[];
  const log = (entry: LogEntry): void => {
    logs.push(entry);
  };

  beforeEach(async () => {
    setClock(steppingClock());
    fixture = await startShopFixture();
    ctx = { db: fixture.db, clients: fixture.clients, legacyFlags: { tagCharges: true } };
    logs = [];
  });

  afterEach(async () => {
    await fixture.close();
    resetClock();
  });

  it("runs every PENDING order, oldest first, logging one line per order", async () => {
    const placed = placeOrders(fixture.db, 3, 11).map((order) => order.id);
    insertOrder(fixture.db, BIG_ORDER);
    insertOrder(fixture.db, { ...BIG_ORDER, id: "ord_done", quantity: 1, status: "DONE" });

    const summary = await runLegacyWorker(ctx, { pollMs: 10, once: true, log });

    assert.deepEqual(summary, { processed: 4, done: 3, failed: 1 });
    assert.deepEqual(logs, [
      ...placed.map((id) => finished(id, "DONE")),
      finished("ord_big", "FAILED", "inventory service replied 409 out_of_stock"),
    ]);
    for (const id of placed) {
      assert.equal(getOrder(fixture.db, id)?.status, "DONE");
    }
    assert.equal(getOrder(fixture.db, "ord_big")?.status, "FAILED");
    assert.deepEqual(listEvents(fixture.db, "ord_done"), [], "orders not PENDING are left alone");
  });

  it("returns at once when nothing is PENDING and once is set", async () => {
    assert.deepEqual(await runLegacyWorker(ctx, { pollMs: 10, once: true, log }), {
      processed: 0,
      done: 0,
      failed: 0,
    });
    assert.deepEqual(logs, []);
  });

  it("logs to stdout by default", async () => {
    const summary = await runLegacyWorker(ctx, { pollMs: 0, once: true });
    assert.equal(summary.processed, 0);
  });

  it("does nothing once its signal has aborted", async () => {
    placeOrders(fixture.db, 2, 1);
    const summary = await runLegacyWorker(ctx, {
      pollMs: 10,
      once: false,
      signal: AbortSignal.abort(),
      log,
    });
    assert.deepEqual(summary, { processed: 0, done: 0, failed: 0 });
    assert.equal(getOrder(fixture.db, "ord_1_000001")?.status, "PENDING");
  });

  it("polls for new orders until its signal aborts", async () => {
    const controller = new AbortController();
    const running = runLegacyWorker(ctx, { pollMs: 5, once: false, signal: controller.signal, log });
    const [order] = placeOrders(fixture.db, 1, 5);
    assert.ok(order !== undefined);
    await waitFor(async () => getOrder(fixture.db, order.id)?.status === "DONE");
    controller.abort();

    assert.deepEqual(await running, { processed: 1, done: 1, failed: 0 });
    assert.deepEqual(logs, [finished(order.id, "DONE")]);
  });

  it("refuses a poll interval that is not a non-negative integer", async () => {
    await assert.rejects(runLegacyWorker(ctx, { pollMs: -1, once: true, log }), RangeError);
  });

  it("runs from environment settings, with charges untagged when the flag is off", async () => {
    placeOrders(fixture.db, 2, 21);
    const env = {
      SHOP_DB: fixture.dbPath,
      PAYMENTS_URL: fixture.urls.payments,
      INVENTORY_URL: fixture.urls.inventory,
      SHIPPING_URL: fixture.urls.shipping,
      MAIL_URL: fixture.urls.mail,
      WORKER_ONCE: "1",
      LEGACY_TAG_CHARGES: "0",
    };
    assert.deepEqual(await runWorkerFromEnv(env, log), { processed: 2, done: 2, failed: 0 });
    assert.equal(logs.length, 2);
    const charges = await fixture.clients.payments.listCharges();
    assert.equal(charges.length, 2);
    assert.ok(charges.every((charge) => charge.metadata.order_id === undefined));
  });

  it("runs only the order WORKER_ORDER_ID names, when it is set", async () => {
    const [first, second] = placeOrders(fixture.db, 2, 23);
    assert.ok(first !== undefined && second !== undefined);
    const env = {
      SHOP_DB: fixture.dbPath,
      PAYMENTS_URL: fixture.urls.payments,
      INVENTORY_URL: fixture.urls.inventory,
      SHIPPING_URL: fixture.urls.shipping,
      MAIL_URL: fixture.urls.mail,
      WORKER_ORDER_ID: second.id,
    };

    assert.deepEqual(await runWorkerFromEnv(env, log), { processed: 1, done: 1, failed: 0 });

    assert.deepEqual(logs, [finished(second.id, "DONE")]);
    assert.equal(getOrder(fixture.db, second.id)?.status, "DONE");
    assert.equal(getOrder(fixture.db, first.id)?.status, "PENDING", "the older order is left alone");
  });

  it("creates the shop database's folder when it runs from the environment", async () => {
    const dbPath = join(fixture.dir, "nested", "shop.db");
    const summary = await runWorkerFromEnv({ SHOP_DB: dbPath, WORKER_ONCE: "yes" }, log);
    assert.equal(summary.processed, 0);
    assert.ok(existsSync(dbPath));
  });

  it("runs the legacy job on the one PENDING order it was given, and leaves the rest alone", async () => {
    const [first, second] = placeOrders(fixture.db, 2, 41);
    assert.ok(first !== undefined && second !== undefined);

    const summary = await runLegacyWorkerOnOrder(ctx, second.id, { log });

    assert.deepEqual(summary, { processed: 1, done: 1, failed: 0 });
    assert.deepEqual(logs, [finished(second.id, "DONE")]);
    assert.equal(getOrder(fixture.db, second.id)?.status, "DONE");
    assert.equal(getOrder(fixture.db, first.id)?.status, "PENDING");
    assert.equal((await fixture.clients.payments.listCharges({ order_id: first.id })).length, 0);
  });

  it("tallies a failed order", async () => {
    insertOrder(fixture.db, BIG_ORDER);
    assert.deepEqual(await runLegacyWorkerOnOrder(ctx, BIG_ORDER.id, { log }), { processed: 1, done: 0, failed: 1 });
    assert.deepEqual(logs, [finished("ord_big", "FAILED", "inventory service replied 409 out_of_stock")]);
  });

  it("leaves an order that is not PENDING, or does not exist, alone", async () => {
    insertOrder(fixture.db, { ...BIG_ORDER, id: "ord_done", quantity: 1, status: "DONE" });
    insertOrder(fixture.db, { ...BIG_ORDER, id: "ord_busy", quantity: 1, status: "PROCESSING" });

    for (const id of ["ord_done", "ord_busy", "ord_gone"]) {
      assert.deepEqual(await runLegacyWorkerOnOrder(ctx, id, { log }), { processed: 0, done: 0, failed: 0 }, id);
    }

    assert.deepEqual(logs, [
      skippedLogEntry("ord_done", "DONE"),
      skippedLogEntry("ord_busy", "PROCESSING"),
      skippedLogEntry("ord_gone", undefined),
    ]);
    assert.deepEqual(listEvents(fixture.db, "ord_done"), []);
    assert.equal(getOrder(fixture.db, "ord_busy")?.status, "PROCESSING");
    assert.deepEqual(await fixture.clients.inventory.listReservations(), []);
  });

  it("does nothing with its one order once its signal has aborted, and logs to stdout by default", async () => {
    const [order] = placeOrders(fixture.db, 1, 42);
    assert.ok(order !== undefined);
    const stopped = await runLegacyWorkerOnOrder(ctx, order.id, { signal: AbortSignal.abort(), log });
    assert.deepEqual(stopped, { processed: 0, done: 0, failed: 0 });
    assert.deepEqual(logs, []);
    assert.equal(getOrder(fixture.db, order.id)?.status, "PENDING");

    assert.equal((await runLegacyWorkerOnOrder(ctx, "ord_gone")).processed, 0);
  });

  it("runs as a script: node shop/worker.ts", async () => {
    const [order] = placeOrders(fixture.db, 1, 31);
    assert.ok(order !== undefined);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SHOP_DB: fixture.dbPath,
      PAYMENTS_URL: fixture.urls.payments,
      INVENTORY_URL: fixture.urls.inventory,
      SHIPPING_URL: fixture.urls.shipping,
      MAIL_URL: fixture.urls.mail,
      WORKER_ONCE: "true",
      WORKER_POLL_MS: "10",
    };
    delete env.NODE_TEST_CONTEXT;

    const { stdout } = await runFile(process.execPath, [WORKER_SCRIPT], { env, timeout: 30_000 });

    const lines = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line) as LogEntry);
    assert.equal(lines.length, 1, stdout);
    const [{ at, ...line }] = lines as [LogEntry];
    assert.equal(typeof at, "string");
    assert.deepEqual(line, finished(order.id, "DONE"));
    assert.equal(getOrder(fixture.db, order.id)?.status, "DONE");
  });
});
