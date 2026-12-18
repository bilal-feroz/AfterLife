import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { waitFor } from "../../../services/kit/testing.ts";
import type { ShippingClient } from "../../clients.ts";
import { resetClock, setClock } from "../../clock.ts";
import {
  getOrder,
  insertOrder,
  listEvents,
  openShopDb,
  setStatus,
  takeFence,
  type NewOrder,
  type Order,
  type OrderStatus,
} from "../../db.ts";
import { startShopFixture, type ShopFixture } from "../../testing.ts";
import { runLegacyWorker } from "../../worker.ts";
import { fulfilOrderLegacy, LEGACY_ACTOR, type LegacyJobContext } from "./fulfil-order.ts";
import { isStuck, RETRY_ACTOR, retryStuckOrders } from "./retry-stuck.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE = 60_000;

function newOrder(id: string): NewOrder {
  return {
    id,
    customer: "cus_ada",
    sku: "SKU-LAMP",
    quantity: 1,
    amountCents: 4999,
    address: "12 St James's Square, London",
  };
}

describe("isStuck", () => {
  const order = { updatedAt: "2026-01-01T00:00:00.000Z" } as Order;

  it("holds only once an order is older than the threshold", () => {
    assert.equal(isStuck(order, 5 * MINUTE, "2026-01-01T00:05:00.001Z"), true);
    assert.equal(isStuck(order, 5 * MINUTE, "2026-01-01T00:05:00.000Z"), false);
    assert.equal(isStuck(order, 0, "2026-01-01T00:00:00.000Z"), false);
  });
});

describe("retryStuckOrders", () => {
  let dir: string;
  let db: DatabaseSync;
  let nowMs: number;

  /** Insert an order and leave it in `status`, last written `ageMs` before START. */
  function orderAged(id: string, status: OrderStatus, ageMs: number): void {
    nowMs = START - ageMs;
    insertOrder(db, newOrder(id));
    setStatus(db, id, status);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-retry-"));
    nowMs = START;
    setClock(() => new Date(nowMs));
    db = openShopDb(join(dir, "shop.db"));
  });

  afterEach(() => {
    db.close();
    resetClock();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("puts PROCESSING orders older than the threshold back to PENDING, oldest first", () => {
    orderAged("ord_old", "PROCESSING", 30 * MINUTE);
    orderAged("ord_older", "PROCESSING", 60 * MINUTE);
    orderAged("ord_recent", "PROCESSING", 2 * MINUTE);
    orderAged("ord_edge", "PROCESSING", 5 * MINUTE);
    orderAged("ord_pending", "PENDING", 60 * MINUTE);
    orderAged("ord_done", "DONE", 60 * MINUTE);
    orderAged("ord_failed", "FAILED", 60 * MINUTE);
    nowMs = START;

    assert.deepEqual(retryStuckOrders({ db }, 5 * MINUTE), ["ord_older", "ord_old"]);

    assert.equal(getOrder(db, "ord_old")?.status, "PENDING");
    assert.equal(getOrder(db, "ord_older")?.status, "PENDING");
    assert.equal(getOrder(db, "ord_recent")?.status, "PROCESSING");
    assert.equal(getOrder(db, "ord_edge")?.status, "PROCESSING");
    assert.equal(getOrder(db, "ord_done")?.status, "DONE");
    assert.equal(getOrder(db, "ord_failed")?.status, "FAILED");
    assert.deepEqual(
      listEvents(db, "ord_old").map(({ at, actor, event, detail }) => ({ at, actor, event, detail })),
      [
        {
          at: "2026-01-01T00:00:00.000Z",
          actor: RETRY_ACTOR,
          event: "requeued",
          detail: '{"stuck_since":"2025-12-31T23:30:00.000Z"}',
        },
      ],
    );
    assert.deepEqual(listEvents(db, "ord_recent"), []);
  });

  it("leaves alone an order a recovery has fenced: the shop refuses the write", () => {
    orderAged("ord_fenced", "PROCESSING", 60 * MINUTE);
    orderAged("ord_old", "PROCESSING", 30 * MINUTE);
    takeFence(db, "ord_fenced");
    nowMs = START;
    const before = getOrder(db, "ord_fenced");

    assert.deepEqual(retryStuckOrders({ db }, 5 * MINUTE), ["ord_old"]);

    assert.deepEqual(getOrder(db, "ord_fenced"), before);
    assert.deepEqual(listEvents(db, "ord_fenced"), []);
    assert.equal(getOrder(db, "ord_old")?.status, "PENDING");
  });

  it("finds nothing to do when no order is stuck", () => {
    orderAged("ord_recent", "PROCESSING", MINUTE);
    nowMs = START;
    assert.deepEqual(retryStuckOrders({ db }, 5 * MINUTE), []);
    assert.equal(getOrder(db, "ord_recent")?.status, "PROCESSING");
  });

  it("refuses a threshold that is not a non-negative integer, changing nothing", () => {
    orderAged("ord_old", "PROCESSING", 60 * MINUTE);
    nowMs = START;
    assert.throws(() => retryStuckOrders({ db }, -1), RangeError);
    assert.throws(() => retryStuckOrders({ db }, 1.5), /olderThanMs must be a non-negative integer/);
    assert.equal(getOrder(db, "ord_old")?.status, "PROCESSING");
  });
});

describe("retryStuckOrders and a second run (documents the double charge)", () => {
  let fixture: ShopFixture;
  let nowMs: number;

  beforeEach(async () => {
    nowMs = START;
    setClock(() => new Date(nowMs));
    fixture = await startShopFixture();
    insertOrder(fixture.db, newOrder("ord_1"));
  });

  afterEach(async () => {
    await fixture.close();
    resetClock();
  });

  it("charges the order twice", async () => {
    // The first run's process dies after the charge: the shipment call never
    // comes back, so the job never finishes and the order stays PROCESSING.
    const diesAtShipment: ShippingClient = {
      ...fixture.clients.shipping,
      createShipment: () => new Promise(() => {}),
    };
    const firstCtx: LegacyJobContext = {
      db: fixture.db,
      clients: { ...fixture.clients, shipping: diesAtShipment },
      legacyFlags: { tagCharges: true },
    };
    const firstRun = fulfilOrderLegacy(firstCtx, "ord_1");
    const payments = fixture.clients.payments;
    await waitFor(async () => (await payments.listCharges({ order_id: "ord_1" })).length === 1);
    assert.equal(getOrder(fixture.db, "ord_1")?.status, "PROCESSING");

    // The team's fix runs later, finds the order stuck and requeues it.
    nowMs = START + 10 * MINUTE;
    assert.deepEqual(retryStuckOrders({ db: fixture.db }, 5 * MINUTE), ["ord_1"]);
    assert.equal(getOrder(fixture.db, "ord_1")?.status, "PENDING");

    // The worker runs the whole job again, charge included.
    const ctx: LegacyJobContext = { ...firstCtx, clients: fixture.clients };
    const summary = await runLegacyWorker(ctx, { pollMs: 10, once: true, log: () => {} });
    assert.deepEqual(summary, { processed: 1, done: 1, failed: 0 });
    assert.equal(getOrder(fixture.db, "ord_1")?.status, "DONE");

    const charges = await payments.listCharges({ order_id: "ord_1" });
    assert.equal(charges.length, 2, "one order, two charges: the bug this test documents");
    assert.deepEqual(
      charges.map((charge) => [charge.status, charge.amount_cents]),
      [
        ["succeeded", 4999],
        ["succeeded", 4999],
      ],
    );
    assert.equal((await fixture.clients.inventory.listReservations("ord_1")).length, 2);
    assert.equal((await fixture.clients.shipping.listShipments("ord_1")).length, 1);
    assert.equal((await fixture.clients.mail.listMessages("ord_1")).length, 1);
    assert.deepEqual(
      listEvents(fixture.db, "ord_1").map(({ actor, event }) => [actor, event]),
      [
        [RETRY_ACTOR, "requeued"],
        [LEGACY_ACTOR, "fulfilled"],
      ],
    );
    assert.equal(await Promise.race([firstRun, Promise.resolve("still waiting")]), "still waiting");
  });

  it("leaves untagged charges that only the customer and amount tie to the order", async () => {
    insertOrder(fixture.db, { ...newOrder("ord_2"), customer: "cus_grace" });
    const stuck: LegacyJobContext = {
      db: fixture.db,
      clients: {
        ...fixture.clients,
        shipping: { ...fixture.clients.shipping, createShipment: () => new Promise(() => {}) },
      },
      legacyFlags: { tagCharges: false },
    };
    const firstRun = fulfilOrderLegacy(stuck, "ord_2");
    const payments = fixture.clients.payments;
    await waitFor(async () => (await payments.listCharges({ customer: "cus_grace" })).length === 1);

    nowMs = START + 10 * MINUTE;
    retryStuckOrders({ db: fixture.db }, 5 * MINUTE);
    await fulfilOrderLegacy({ ...stuck, clients: fixture.clients }, "ord_2");

    assert.deepEqual(await payments.listCharges({ order_id: "ord_2" }), []);
    const charges = await payments.listCharges({ customer: "cus_grace" });
    assert.equal(charges.length, 2);
    assert.deepEqual(
      charges.map((charge) => charge.metadata),
      [{}, {}],
    );
    assert.equal(await Promise.race([firstRun, Promise.resolve("still waiting")]), "still waiting");
  });
});
