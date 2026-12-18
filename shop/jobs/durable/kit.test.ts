import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CRASH_POINTS } from "../../../chaos/crashpoints.ts";
import type { LogEntry } from "../../../services/kit/http.ts";
import { getOrder, insertOrder, listEvents, openShopDb, ORDER_STATUSES, takeFence, type NewOrder } from "../../db.ts";
import {
  DURABLE_DIR_ENV,
  durableDirFor,
  durableJobConfigFromEnv,
  durableOutcomeLogEntry,
  holdsFence,
  isSettled,
  markFailed,
  ORDER_ID_ENV,
  orderFileName,
  requireFence,
  requireOrder,
  runOrderFromEnv,
  StaleFenceError,
  startProcessing,
  writeStatus,
  type DurableJobContext,
} from "./kit.ts";

const ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-MUG",
  quantity: 1,
  amountCents: 1299,
  address: "London",
};

const URL_ENV = {
  PAYMENTS_URL: "http://127.0.0.1:5100",
  INVENTORY_URL: "http://127.0.0.1:5101",
  SHIPPING_URL: "http://127.0.0.1:5102",
  MAIL_URL: "http://127.0.0.1:5103",
};

const URLS = {
  payments: "http://127.0.0.1:5100",
  inventory: "http://127.0.0.1:5101",
  shipping: "http://127.0.0.1:5102",
  mail: "http://127.0.0.1:5103",
};

/** The points a job's source passes to crashpoint() and holdReplyAt(), in the order they appear. */
function crashPointsIn(relativePath: string): string[] {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  return [...source.matchAll(/\b(?:crashpoint|holdReplyAt)\("([a-z-]+)"/g)].map((match) => match[1] ?? "");
}

function memoryDb(): DatabaseSync {
  return openShopDb(":memory:");
}

describe("durableDirFor and orderFileName", () => {
  it("keeps durable state in durable/ next to the shop database", () => {
    assert.equal(durableDirFor(join("runs", "shop.db")), join("runs", "durable"));
  });

  it("makes a file name any order id can use", () => {
    assert.equal(orderFileName("ord_1", ".json"), "ord_1.json");
    assert.equal(orderFileName("ord/1:x", ".json"), "ord%2F1%3Ax.json");
  });
});

describe("the ports' crash points", () => {
  it("are the legacy job's, called in the legacy job's order", () => {
    const legacy = crashPointsIn("../legacy/fulfil-order.ts");
    assert.deepEqual(legacy, [...CRASH_POINTS]);
    assert.deepEqual(crashPointsIn("./fulfil-order.naive.ts"), legacy);
    assert.deepEqual(crashPointsIn("./fulfil-order.ts"), legacy);
  });
});

describe("order helpers", () => {
  it("knows which statuses are settled", () => {
    assert.deepEqual(
      ORDER_STATUSES.filter((status) => isSettled(status)),
      ["DONE", "FAILED", "QUARANTINED"],
    );
  });

  it("finds an order or throws", () => {
    const db = memoryDb();
    try {
      insertOrder(db, ORDER);
      assert.equal(requireOrder(db, "ord_1").id, "ord_1");
      assert.throws(() => requireOrder(db, "ord_404"), /order not found: ord_404/);
    } finally {
      db.close();
    }
  });

  it("starts a PENDING order once and leaves any other alone", () => {
    const db = memoryDb();
    try {
      const order = insertOrder(db, ORDER);
      startProcessing(db, order, "tester");
      startProcessing(db, requireOrder(db, "ord_1"), "tester");
      assert.equal(getOrder(db, "ord_1")?.status, "PROCESSING");
      assert.deepEqual(
        listEvents(db, "ord_1").map((event) => [event.actor, event.event]),
        [["tester", "started"]],
      );
    } finally {
      db.close();
    }
  });

  it("marks an order FAILED with the reason", () => {
    const db = memoryDb();
    try {
      insertOrder(db, ORDER);
      markFailed(db, "ord_1", "tester", "out of stock");
      assert.equal(getOrder(db, "ord_1")?.status, "FAILED");
      assert.deepEqual(
        listEvents(db, "ord_1").map((event) => [event.actor, event.event, event.detail]),
        [["tester", "failed", "out of stock"]],
      );
    } finally {
      db.close();
    }
  });
});

describe("fenced writes", () => {
  it("lets the holder of the newest fence write, and nobody with an older one", () => {
    const db = memoryDb();
    try {
      insertOrder(db, ORDER);
      assert.equal(holdsFence(db, "ord_1", undefined), true, "nobody has fenced it yet");
      const stale = takeFence(db, "ord_1");
      const fresh = takeFence(db, "ord_1");

      assert.equal(holdsFence(db, "ord_1", fresh), true);
      assert.equal(holdsFence(db, "ord_1", stale), false);
      assert.equal(holdsFence(db, "ord_1", undefined), false);
      requireFence(db, "ord_1", fresh, "charging");
      assert.throws(
        () => requireFence(db, "ord_1", stale, "charging"),
        (error: unknown) =>
          error instanceof StaleFenceError &&
          error.orderId === "ord_1" &&
          error.fence === stale &&
          error.message === "stale fence 1 on order ord_1: charging refused, because a newer fence was taken",
      );

      writeStatus(db, "ord_1", "DONE", fresh);
      assert.equal(getOrder(db, "ord_1")?.status, "DONE");
      assert.throws(() => writeStatus(db, "ord_1", "FAILED", stale), /stale fence 1 on order ord_1: setting it FAILED/);
      assert.throws(() => writeStatus(db, "ord_1", "FAILED", undefined), /stale fence 0 on order ord_1/);
      assert.equal(getOrder(db, "ord_1")?.status, "DONE");
    } finally {
      db.close();
    }
  });

  it("starts and fails an order under a fence, recording nothing when the write is refused", () => {
    const db = memoryDb();
    try {
      const order = insertOrder(db, ORDER);
      const fence = takeFence(db, "ord_1");
      assert.throws(() => startProcessing(db, order, "late"), StaleFenceError);
      startProcessing(db, order, "tester", fence);
      assert.equal(getOrder(db, "ord_1")?.status, "PROCESSING");

      assert.throws(() => markFailed(db, "ord_1", "late", "boom"), StaleFenceError);
      markFailed(db, "ord_1", "tester", "boom", fence);
      assert.equal(getOrder(db, "ord_1")?.status, "FAILED");
      assert.deepEqual(
        listEvents(db, "ord_1").map((event) => [event.actor, event.event]),
        [
          ["tester", "started"],
          ["tester", "failed"],
        ],
      );
    } finally {
      db.close();
    }
  });
});

describe("durableOutcomeLogEntry", () => {
  it("logs a finished order like the legacy worker, with the error when there is one", () => {
    assert.deepEqual(durableOutcomeLogEntry("naive-omega", { orderId: "ord_1", status: "DONE" }), {
      service: "naive-omega",
      event: "order_finished",
      order_id: "ord_1",
      status: "DONE",
    });
    assert.deepEqual(
      durableOutcomeLogEntry("afterlife-omega", { orderId: "ord_1", status: "FAILED", error: "boom" }),
      { service: "afterlife-omega", event: "order_finished", order_id: "ord_1", status: "FAILED", error: "boom" },
    );
  });
});

describe("durableJobConfigFromEnv", () => {
  it("reads the database, the services, the order and the durable folder", () => {
    const env = { ...URL_ENV, SHOP_DB: "runs/shop.db", [ORDER_ID_ENV]: " ord_1 ", [DURABLE_DIR_ENV]: "state" };
    assert.deepEqual(durableJobConfigFromEnv(env), {
      dbPath: "runs/shop.db",
      urls: URLS,
      orderId: "ord_1",
      dir: "state",
    });
  });

  it("keeps durable state next to the database unless told otherwise", () => {
    const config = durableJobConfigFromEnv({ ...URL_ENV, SHOP_DB: "runs/shop.db", [ORDER_ID_ENV]: "ord_1" });
    assert.equal(config.dir, durableDirFor("runs/shop.db"));
  });

  it("refuses to run without an order", () => {
    assert.throws(() => durableJobConfigFromEnv({ ...URL_ENV }), /ORDER_ID must name the order to fulfil/);
    assert.throws(() => durableJobConfigFromEnv({ [ORDER_ID_ENV]: "  " }), /ORDER_ID/);
  });
});

describe("runOrderFromEnv", () => {
  it("opens the database, fulfils the order, logs one line and closes the database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "afterlife-kit-"));
    try {
      const dbPath = join(dir, "nested", "shop.db");
      const logs: LogEntry[] = [];
      let seen: DurableJobContext | undefined;
      const outcome = await runOrderFromEnv(
        { ...URL_ENV, SHOP_DB: dbPath, [ORDER_ID_ENV]: "ord_1" },
        (entry) => logs.push(entry),
        "tester",
        async (ctx, orderId) => {
          seen = ctx;
          return { orderId, status: "DONE" };
        },
      );
      assert.deepEqual(outcome, { orderId: "ord_1", status: "DONE" });
      assert.ok(existsSync(dbPath));
      assert.equal(seen?.dir, durableDirFor(dbPath));
      assert.equal(seen?.clients.payments.url, URLS.payments);
      assert.throws(() => seen?.db.exec("SELECT 1"));
      assert.deepEqual(logs, [{ service: "tester", event: "order_finished", order_id: "ord_1", status: "DONE" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
