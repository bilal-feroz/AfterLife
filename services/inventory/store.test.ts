import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "../kit/db.ts";
import {
  deliverIfLow,
  getStock,
  listReservations,
  listStock,
  newReservationId,
  openInventoryDb,
  releaseReservation,
  reserveStock,
  seedStock,
  type ReserveOutcome,
  type RestockPolicy,
  type Stock,
} from "./store.ts";

const POLICY: RestockPolicy = { below: 10, units: 100 };
const AT = "2026-12-19T08:00:00.000Z";

/** A small seeded generator, so the mixed run below is the same every time. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function holds(stock: Stock): boolean {
  return stock.available + stock.reserved === stock.initial;
}

describe("the inventory store", () => {
  let dir: string;
  let db: DatabaseSync;
  let orders = 0;

  /** Reserve `quantity` of `sku` for a new order, in one transaction, as the service does. */
  function reserve(sku: string, quantity: number, restock?: RestockPolicy): ReserveOutcome {
    orders += 1;
    const reservation = { id: newReservationId(), orderId: `ord_${orders}`, sku, quantity, createdAt: AT };
    return inTransaction(db, () => reserveStock(db, reservation, restock));
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-inventory-store-"));
    db = openInventoryDb(join(dir, "inventory.db"));
    seedStock(db, { "SKU-LAMP": 12, "SKU-MUG": 3 });
    orders = 0;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("delivers before a reservation when the available stock is below the mark, and not at or above it", () => {
    const above = reserve("SKU-LAMP", 2, POLICY);
    assert.equal(above.ok, true);
    assert.equal(Object.hasOwn(above, "delivery"), false, "12 is above the mark of 10");
    const at = reserve("SKU-LAMP", 1, POLICY);
    assert.equal(Object.hasOwn(at, "delivery"), false, "10 is not below the mark of 10");
    assert.equal(getStock(db, "SKU-LAMP")?.available, 9);

    const below = reserve("SKU-LAMP", 1, POLICY);
    assert.equal(below.ok, true);
    assert.deepEqual(below.delivery, { sku: "SKU-LAMP", units: 100, available: 109 }, "9 is below the mark: 100 more before the reservation");
    assert.deepEqual(getStock(db, "SKU-LAMP"), { sku: "SKU-LAMP", initial: 112, available: 108, reserved: 4 });
    assert.equal(deliverIfLow(db, "SKU-LAMP", POLICY), undefined, "108 needs no delivery");
    assert.deepEqual(deliverIfLow(db, "SKU-MUG", POLICY), { sku: "SKU-MUG", units: 100, available: 103 });
    assert.deepEqual(getStock(db, "SKU-MUG"), { sku: "SKU-MUG", initial: 103, available: 103, reserved: 0 });
  });

  it("keeps available + reserved = initial through any mix of reservations, deliveries and releases", () => {
    const random = seeded(19);
    const skus = ["SKU-LAMP", "SKU-MUG"];
    let deliveries = 0;
    let refused = 0;
    for (let step = 0; step < 300; step += 1) {
      const live = listReservations(db).filter((reservation) => reservation.status === "reserved");
      if (live.length > 0 && random() < 0.3) {
        const chosen = live[Math.floor(random() * live.length)];
        assert.ok(chosen !== undefined);
        inTransaction(db, () => releaseReservation(db, chosen.id, AT));
      } else {
        const sku = skus[Math.floor(random() * skus.length)] ?? "SKU-LAMP";
        const outcome = reserve(sku, 1 + Math.floor(random() * 40), POLICY);
        deliveries += outcome.delivery === undefined ? 0 : 1;
        refused += outcome.ok ? 0 : 1;
      }
      for (const stock of listStock(db)) {
        assert.ok(holds(stock), `step ${step}: ${JSON.stringify(stock)}`);
      }
    }
    assert.ok(deliveries > 0, "the run had deliveries");
    assert.ok(refused > 0, "and reservations bigger than the stock");
  });

  it("delivers nothing for an unknown SKU", () => {
    const outcome = reserve("SKU-NONE", 1, POLICY);
    assert.deepEqual(outcome, { ok: false, reason: "unknown_sku" });
    assert.equal(deliverIfLow(db, "SKU-NONE", POLICY), undefined);
    assert.deepEqual(
      listStock(db).map((stock) => stock.sku),
      ["SKU-LAMP", "SKU-MUG"],
      "no SKU is made up",
    );
  });

  it("still refuses a reservation bigger than the stock after a delivery, and keeps the delivery", () => {
    const outcome = reserve("SKU-MUG", 150, POLICY);
    assert.deepEqual(outcome, { ok: false, reason: "out_of_stock", delivery: { sku: "SKU-MUG", units: 100, available: 103 } });
    assert.deepEqual(getStock(db, "SKU-MUG"), { sku: "SKU-MUG", initial: 103, available: 103, reserved: 0 });
    assert.deepEqual(reserve("SKU-MUG", 150, POLICY), { ok: false, reason: "out_of_stock" }, "103 is above the mark: no second delivery");
    assert.deepEqual(listReservations(db), []);
  });

  it("changes nothing without a policy: the stock runs out and stays out", () => {
    const first = reserve("SKU-MUG", 3);
    assert.equal(first.ok, true);
    assert.equal(Object.hasOwn(first, "delivery"), false);
    assert.deepEqual(reserve("SKU-MUG", 1), { ok: false, reason: "out_of_stock" });
    assert.deepEqual(getStock(db, "SKU-MUG"), { sku: "SKU-MUG", initial: 3, available: 0, reserved: 3 });
  });
});
