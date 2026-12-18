import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { insertOrder, listOrdersByStatus, openShopDb, type NewOrder, type Order } from "./db.ts";
import {
  CATALOG,
  CUSTOMERS,
  MAX_QUANTITY,
  orderStream,
  placeOrders,
  planOrders,
  seededOrderId,
  seededRandom,
} from "./orders.ts";

/** An order without its timestamps, for comparing orders placed at different times. */
function content(order: Order): NewOrder & { fence: number } {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = order;
  return rest;
}

describe("seededRandom", () => {
  it("repeats the same sequence for the same seed, within [0, 1)", () => {
    const first = seededRandom(42);
    const second = seededRandom(42);
    const values = Array.from({ length: 100 }, () => first());
    assert.deepEqual(
      Array.from({ length: 100 }, () => second()),
      values,
    );
    for (const value of values) {
      assert.ok(value >= 0 && value < 1, String(value));
    }
    assert.notDeepEqual(
      Array.from({ length: 10 }, seededRandom(43)),
      values.slice(0, 10),
    );
  });
});

describe("planOrders", () => {
  it("plans the same orders for the same seed", () => {
    assert.deepEqual(planOrders(20, 7), planOrders(20, 7));
  });

  it("plans different orders for a different seed", () => {
    const withoutIds = (orders: NewOrder[]) => orders.map(({ id: _id, ...rest }) => rest);
    assert.notDeepEqual(withoutIds(planOrders(20, 7)), withoutIds(planOrders(20, 8)));
  });

  it("numbers the ids by seed and position", () => {
    assert.equal(seededOrderId(7, 0), "ord_7_000001");
    assert.deepEqual(
      planOrders(3, 7).map((order) => order.id),
      ["ord_7_000001", "ord_7_000002", "ord_7_000003"],
    );
  });

  it("only plans PENDING orders for catalog items and known customers", () => {
    const orders = planOrders(60, 1);
    for (const order of orders) {
      const item = CATALOG.find((entry) => entry.sku === order.sku);
      const customer = CUSTOMERS.find((entry) => entry.id === order.customer);
      assert.ok(item !== undefined, order.sku);
      assert.ok(customer !== undefined, order.customer);
      assert.equal(order.status, "PENDING");
      assert.ok(order.quantity >= 1 && order.quantity <= MAX_QUANTITY);
      assert.equal(order.amountCents, item.priceCents * order.quantity);
      assert.equal(order.address, customer.address);
    }
    assert.equal(new Set(orders.map((order) => order.sku)).size, CATALOG.length);
    assert.equal(new Set(orders.map((order) => order.quantity)).size, MAX_QUANTITY);
  });

  it("refuses a count or seed that is not a non-negative integer", () => {
    assert.deepEqual(planOrders(0, 1), []);
    assert.throws(() => planOrders(-1, 1), RangeError);
    assert.throws(() => planOrders(1.5, 1), /n must be a non-negative integer/);
    assert.throws(() => planOrders(1, -1), /seed must be a non-negative integer/);
  });
});

describe("orderStream", () => {
  it("gives the same orders as planOrders, one at a time, and carries on past them", () => {
    const next = orderStream(7);
    const streamed = Array.from({ length: 25 }, () => next());
    assert.deepEqual(streamed, planOrders(25, 7));
    assert.equal(next().id, seededOrderId(7, 25));
  });

  it("keeps each stream's place separately", () => {
    const first = orderStream(3);
    const second = orderStream(3);
    first();
    first();
    assert.equal(second().id, "ord_3_000001");
    assert.equal(first().id, "ord_3_000003");
  });

  it("refuses a seed that is not a non-negative integer", () => {
    assert.throws(() => orderStream(-1), /seed must be a non-negative integer/);
    assert.throws(() => orderStream(2.5), RangeError);
  });
});

describe("placeOrders", () => {
  let dir: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-orders-"));
    db = openShopDb(join(dir, "shop.db"));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("inserts n PENDING orders and returns them as stored", () => {
    const placed = placeOrders(db, 5, 3);
    assert.equal(placed.length, 5);
    assert.deepEqual(listOrdersByStatus(db, "PENDING"), placed);
    assert.deepEqual(
      placed.map(content),
      planOrders(5, 3).map((order) => ({ ...order, fence: 0 })),
    );
  });

  it("places the same orders in another database for the same seed", () => {
    const otherDir = mkdtempSync(join(tmpdir(), "afterlife-orders-"));
    const other = openShopDb(join(otherDir, "shop.db"));
    try {
      assert.deepEqual(placeOrders(other, 4, 9).map(content), placeOrders(db, 4, 9).map(content));
    } finally {
      other.close();
      rmSync(otherDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("places nothing for n = 0", () => {
    assert.deepEqual(placeOrders(db, 0, 1), []);
    assert.deepEqual(listOrdersByStatus(db, "PENDING"), []);
  });

  it("places all of the orders or none of them", () => {
    insertOrder(db, { ...(planOrders(3, 1)[2] as NewOrder), status: "DONE" });
    assert.throws(() => placeOrders(db, 3, 1), /UNIQUE constraint failed/);
    assert.deepEqual(listOrdersByStatus(db, "PENDING"), []);
    assert.equal(listOrdersByStatus(db, "DONE").length, 1);
  });
});
