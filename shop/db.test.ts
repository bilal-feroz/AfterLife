import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resetClock, setClock } from "./clock.ts";
import {
  getOrder,
  insertOrder,
  isOrderStatus,
  listEvents,
  listEventsSince,
  listOrdersByStatus,
  openShopDb,
  recordEvent,
  setStatus,
  takeFence,
  takeFenceWhile,
  type NewOrder,
  type OrderStatus,
} from "./db.ts";

function order(id: string, overrides: Partial<NewOrder> = {}): NewOrder {
  return {
    id,
    customer: "cus_ada",
    sku: "SKU-LAMP",
    quantity: 2,
    amountCents: 4999,
    address: "1 Analytical Way, London",
    ...overrides,
  };
}

/** A clock that advances one second per call, from a fixed start. */
function steppingClock(): () => Date {
  let seconds = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds++));
}

describe("shop db", () => {
  let dir: string;
  let dbPath: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-shop-"));
    dbPath = join(dir, "shop.db");
    setClock(steppingClock());
    db = openShopDb(dbPath);
  });

  afterEach(() => {
    db.close();
    resetClock();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  describe("openShopDb", () => {
    it("turns WAL on", () => {
      const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      assert.equal(row.journal_mode, "wal");
    });

    it("creates the orders and order_events tables", () => {
      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[];
      const names = rows.map((row) => row.name);
      assert.ok(names.includes("orders"));
      assert.ok(names.includes("order_events"));
    });

    it("reopens an existing database without losing data", () => {
      insertOrder(db, order("ord_1"));
      db.close();
      db = openShopDb(dbPath);
      assert.equal(getOrder(db, "ord_1")?.id, "ord_1");
    });
  });

  describe("insertOrder and getOrder", () => {
    it("stores a new order as PENDING with fence 0 and clock timestamps", () => {
      const inserted = insertOrder(db, order("ord_1"));
      const expected = {
        id: "ord_1",
        customer: "cus_ada",
        sku: "SKU-LAMP",
        quantity: 2,
        amountCents: 4999,
        address: "1 Analytical Way, London",
        status: "PENDING",
        fence: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      assert.deepEqual(inserted, expected);
      assert.deepEqual(getOrder(db, "ord_1"), expected);
    });

    it("keeps an explicit status", () => {
      insertOrder(db, order("ord_1", { status: "QUARANTINED" }));
      assert.equal(getOrder(db, "ord_1")?.status, "QUARANTINED");
    });

    it("returns undefined for an unknown order", () => {
      assert.equal(getOrder(db, "ord_missing"), undefined);
    });

    it("rejects a duplicate id", () => {
      insertOrder(db, order("ord_1"));
      assert.throws(() => insertOrder(db, order("ord_1")), /UNIQUE constraint failed/);
    });

    it("rejects a status outside the allowed set", () => {
      const bad = order("ord_1", { status: "SHIPPED" as string as OrderStatus });
      assert.throws(() => insertOrder(db, bad), /CHECK constraint failed/);
    });

    it("refuses to read a row whose status was corrupted", () => {
      insertOrder(db, order("ord_1"));
      db.exec("PRAGMA ignore_check_constraints = ON");
      db.prepare("UPDATE orders SET status = 'LOST' WHERE id = ?").run("ord_1");
      assert.throws(() => getOrder(db, "ord_1"), /unknown status LOST/);
    });
  });

  describe("isOrderStatus", () => {
    it("accepts only the five statuses", () => {
      for (const status of ["PENDING", "PROCESSING", "DONE", "FAILED", "QUARANTINED"]) {
        assert.equal(isOrderStatus(status), true);
      }
      assert.equal(isOrderStatus("pending"), false);
      assert.equal(isOrderStatus(undefined), false);
    });
  });

  describe("listOrdersByStatus", () => {
    it("returns only orders in that status, oldest first", () => {
      insertOrder(db, order("ord_b"));
      insertOrder(db, order("ord_x", { status: "DONE" }));
      insertOrder(db, order("ord_a"));
      const pending = listOrdersByStatus(db, "PENDING").map((o) => o.id);
      assert.deepEqual(pending, ["ord_b", "ord_a"]);
      assert.deepEqual(
        listOrdersByStatus(db, "DONE").map((o) => o.id),
        ["ord_x"],
      );
      assert.deepEqual(listOrdersByStatus(db, "FAILED"), []);
    });
  });

  describe("setStatus", () => {
    it("updates status and updated_at without a fence", () => {
      insertOrder(db, order("ord_1"));
      assert.equal(setStatus(db, "ord_1", "PROCESSING"), true);
      const updated = getOrder(db, "ord_1");
      assert.equal(updated?.status, "PROCESSING");
      assert.equal(updated?.createdAt, "2026-01-01T00:00:00.000Z");
      assert.equal(updated?.updatedAt, "2026-01-01T00:00:01.000Z");
    });

    it("returns false for an unknown order", () => {
      assert.equal(setStatus(db, "ord_missing", "DONE"), false);
      assert.equal(setStatus(db, "ord_missing", "DONE", { fence: 1 }), false);
    });

    it("accepts the current fence", () => {
      insertOrder(db, order("ord_1"));
      const fence = takeFence(db, "ord_1");
      assert.equal(setStatus(db, "ord_1", "DONE", { fence }), true);
      assert.equal(getOrder(db, "ord_1")?.status, "DONE");
    });

    it("rejects a stale fence and leaves the row untouched", () => {
      insertOrder(db, order("ord_1"));
      const stale = takeFence(db, "ord_1");
      const fresh = takeFence(db, "ord_1");
      assert.equal(setStatus(db, "ord_1", "PROCESSING", { fence: fresh }), true);
      const before = getOrder(db, "ord_1");

      assert.equal(setStatus(db, "ord_1", "FAILED", { fence: stale }), false);
      assert.deepEqual(getOrder(db, "ord_1"), before);
    });

    it("accepts fence 0 on an order nobody has fenced yet", () => {
      insertOrder(db, order("ord_1"));
      assert.equal(setStatus(db, "ord_1", "PROCESSING", { fence: 0 }), true);
    });

    it("rejects fence 0 once a fence has been taken", () => {
      insertOrder(db, order("ord_1"));
      takeFence(db, "ord_1");
      assert.equal(setStatus(db, "ord_1", "DONE", { fence: 0 }), false);
      assert.equal(getOrder(db, "ord_1")?.status, "PENDING");
    });

    it("refuses a write without a fence once a fence has been taken, as a late legacy worker's", () => {
      insertOrder(db, order("ord_1"));
      const fence = takeFence(db, "ord_1");
      assert.equal(setStatus(db, "ord_1", "DONE", { fence }), true);
      const before = getOrder(db, "ord_1");

      assert.equal(setStatus(db, "ord_1", "FAILED"), false);
      assert.deepEqual(getOrder(db, "ord_1"), before);
    });
  });

  describe("takeFence", () => {
    it("increments and returns the order's fence", () => {
      insertOrder(db, order("ord_1"));
      assert.equal(takeFence(db, "ord_1"), 1);
      assert.equal(takeFence(db, "ord_1"), 2);
      assert.equal(getOrder(db, "ord_1")?.fence, 2);
    });

    it("keeps fences separate per order", () => {
      insertOrder(db, order("ord_1"));
      insertOrder(db, order("ord_2"));
      takeFence(db, "ord_1");
      assert.equal(takeFence(db, "ord_2"), 1);
    });

    it("throws for an unknown order", () => {
      assert.throws(() => takeFence(db, "ord_missing"), /order not found: ord_missing/);
    });
  });

  describe("takeFenceWhile", () => {
    it("takes a new fence while the order is in the status", () => {
      insertOrder(db, order("ord_1", { status: "PROCESSING" }));
      assert.equal(takeFenceWhile(db, "ord_1", "PROCESSING"), 1);
      assert.equal(takeFenceWhile(db, "ord_1", "PROCESSING"), 2);
      assert.equal(getOrder(db, "ord_1")?.fence, 2);
    });

    it("takes nothing from an order in another status, or one that does not exist", () => {
      insertOrder(db, order("ord_1"));
      assert.equal(takeFenceWhile(db, "ord_1", "PROCESSING"), undefined);
      assert.equal(getOrder(db, "ord_1")?.fence, 0);
      assert.equal(takeFenceWhile(db, "ord_missing", "PROCESSING"), undefined);
    });
  });

  describe("recordEvent and listEvents", () => {
    it("appends audit events in order with clock timestamps", () => {
      insertOrder(db, order("ord_1"));
      const first = recordEvent(db, {
        orderId: "ord_1",
        actor: "legacy-worker",
        event: "picked",
      });
      const second = recordEvent(db, {
        orderId: "ord_1",
        actor: "resurrector",
        event: "fenced",
        detail: JSON.stringify({ fence: 1 }),
      });
      recordEvent(db, { orderId: "ord_2", actor: "legacy-worker", event: "picked" });

      assert.ok(second > first);
      assert.deepEqual(listEvents(db, "ord_1"), [
        {
          id: first,
          orderId: "ord_1",
          at: "2026-01-01T00:00:01.000Z",
          actor: "legacy-worker",
          event: "picked",
          detail: null,
        },
        {
          id: second,
          orderId: "ord_1",
          at: "2026-01-01T00:00:02.000Z",
          actor: "resurrector",
          event: "fenced",
          detail: '{"fence":1}',
        },
      ]);
    });

    it("returns an empty log for an order with no events", () => {
      assert.deepEqual(listEvents(db, "ord_missing"), []);
    });

    it("lists one kind of event across orders, from a time on", () => {
      recordEvent(db, { orderId: "ord_1", actor: "resurrector", event: "resurrected" });
      recordEvent(db, { orderId: "ord_2", actor: "resurrector", event: "resurrected" });
      recordEvent(db, { orderId: "ord_2", actor: "resurrector", event: "fenced" });
      recordEvent(db, { orderId: "ord_3", actor: "legacy-worker", event: "resurrected" });
      recordEvent(db, { orderId: "ord_3", actor: "resurrector", event: "resurrected" });

      const since = listEventsSince(db, "resurrector", "resurrected", "2026-01-01T00:00:01.000Z");
      assert.deepEqual(
        since.map((event) => [event.orderId, event.at]),
        [
          ["ord_2", "2026-01-01T00:00:01.000Z"],
          ["ord_3", "2026-01-01T00:00:04.000Z"],
        ],
      );
      assert.deepEqual(listEventsSince(db, "resurrector", "resurrected", "2026-01-02T00:00:00.000Z"), []);
    });
  });
});
