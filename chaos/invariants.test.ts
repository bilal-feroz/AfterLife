import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Charge } from "../services/payments/client.ts";
import type { Message, Reservation, Shipment, ShippingClient } from "../shop/clients.ts";
import { insertOrder, type Order, type OrderStatus } from "../shop/db.ts";
import { fulfilOrderLegacy, type LegacyJobContext } from "../shop/jobs/legacy/fulfil-order.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import {
  brokenInvariants,
  checkInvariants,
  INVARIANT_NAMES,
  liveCharges,
  liveReservations,
  liveShipments,
  type InvariantName,
  type InvariantResult,
} from "./invariants.ts";
import { takeSnapshot, type Snapshot } from "./snapshot.ts";

const T = "2026-01-01T00:00:00.000Z";

const ORDER: Order = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
  status: "DONE",
  fence: 0,
  createdAt: T,
  updatedAt: T,
};

function charge(id: string, overrides: Partial<Charge> = {}): Charge {
  return {
    id,
    amount_cents: 9998,
    customer: "cus_ada",
    metadata: { order_id: "ord_1" },
    status: "succeeded",
    created_at: T,
    ...overrides,
  };
}

function reservation(id: string, overrides: Partial<Reservation> = {}): Reservation {
  return {
    id,
    order_id: "ord_1",
    sku: "SKU-LAMP",
    quantity: 2,
    status: "reserved",
    created_at: T,
    released_at: null,
    ...overrides,
  };
}

function shipment(id: string, overrides: Partial<Shipment> = {}): Shipment {
  return {
    id,
    order_id: "ord_1",
    address: ORDER.address,
    status: "created",
    created_at: T,
    cancelled_at: null,
    ...overrides,
  };
}

function message(id: string): Message {
  return { id, to: "cus_ada@example.com", order_id: "ord_1", subject: "s", body: "b", sent_at: T };
}

/** A finished order: one of everything, stock balanced. */
function doneSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    orderId: "ord_1",
    order: ORDER,
    events: [],
    charges: [charge("ch_1")],
    untaggedCharges: [],
    reservations: [reservation("res_1")],
    stock: { sku: "SKU-LAMP", initial: 1000, available: 998, reserved: 2 },
    shipments: [shipment("shp_1")],
    messages: [message("msg_1")],
    ...overrides,
  };
}

function withStatus(status: OrderStatus, overrides: Partial<Snapshot> = {}): Snapshot {
  return doneSnapshot({ order: { ...ORDER, status }, ...overrides });
}

function check(snapshot: Snapshot, name: InvariantName): InvariantResult {
  const result = checkInvariants(snapshot).find((candidate) => candidate.name === name);
  assert.ok(result !== undefined, name);
  return result;
}

describe("checkInvariants", () => {
  it("passes a finished order, reporting all seven in order", () => {
    const results = checkInvariants(doneSnapshot());
    assert.deepEqual(
      results.map((result) => result.name),
      [...INVARIANT_NAMES],
    );
    assert.equal(results.length, 7);
    assert.deepEqual(results, [
      { name: "charge-at-most-once", ok: true, detail: "1 live charge: ch_1" },
      { name: "ship-at-most-once", ok: true, detail: "1 live shipment: shp_1" },
      { name: "paid-implies-reserved", ok: true, detail: "1 live charge and 1 live reservation" },
      { name: "shipped-implies-paid", ok: true, detail: "1 live shipment and 1 live charge" },
      { name: "email-implies-shipped", ok: true, detail: "1 email and 1 live shipment" },
      { name: "no-lost-orders", ok: true, detail: "ended DONE" },
      {
        name: "stock-conserved",
        ok: true,
        detail: "SKU-LAMP: 998 available + 2 reserved, 1000 at the start; the order holds 2 and needs 2",
      },
    ]);
    assert.deepEqual(brokenInvariants(results), []);
  });

  it("finds only a stuck order when nothing has happened yet", () => {
    const untouched = withStatus("PENDING", {
      charges: [],
      reservations: [],
      stock: { sku: "SKU-LAMP", initial: 1000, available: 1000, reserved: 0 },
      shipments: [],
      messages: [],
    });
    const results = checkInvariants(untouched);
    assert.deepEqual(brokenInvariants(results), ["no-lost-orders"]);
    assert.deepEqual(
      results.map((result) => result.detail).slice(0, 5),
      ["no live charge", "no live shipment", "no live charge", "no live shipment", "no email"],
    );
  });
});

describe("charge-at-most-once", () => {
  it("breaks on a second live charge", () => {
    assert.deepEqual(check(doneSnapshot({ charges: [charge("ch_1"), charge("ch_2")] }), "charge-at-most-once"), {
      name: "charge-at-most-once",
      ok: false,
      detail: "2 live charges: ch_1, ch_2",
    });
  });

  it("holds when the extra charge was refunded", () => {
    const refunded = doneSnapshot({ charges: [charge("ch_1", { status: "refunded" }), charge("ch_2")] });
    assert.equal(check(refunded, "charge-at-most-once").ok, true);
    assert.deepEqual(
      liveCharges(refunded).map((live) => live.id),
      ["ch_2"],
    );
  });

  it("counts untagged charges that match the customer and amount, and says so", () => {
    const untagged = doneSnapshot({ untaggedCharges: [charge("ch_9", { metadata: {} })] });
    assert.deepEqual(check(untagged, "charge-at-most-once"), {
      name: "charge-at-most-once",
      ok: false,
      detail: "2 live charges: ch_1, ch_9 (1 untagged, matched by customer and amount)",
    });
  });
});

describe("ship-at-most-once", () => {
  it("breaks on a second live shipment, naming both", () => {
    const twice = doneSnapshot({ shipments: [shipment("shp_1"), shipment("shp_2")] });
    assert.deepEqual(check(twice, "ship-at-most-once"), {
      name: "ship-at-most-once",
      ok: false,
      detail: "2 live shipments: shp_1, shp_2",
    });
  });

  it("holds when the extra shipment was cancelled", () => {
    const cancelled = doneSnapshot({
      shipments: [shipment("shp_1", { status: "cancelled", cancelled_at: T }), shipment("shp_2")],
    });
    assert.deepEqual(check(cancelled, "ship-at-most-once"), {
      name: "ship-at-most-once",
      ok: true,
      detail: "1 live shipment: shp_2",
    });
  });

  it("holds with no live shipment at all", () => {
    const none = doneSnapshot({ shipments: [shipment("shp_1", { status: "cancelled", cancelled_at: T })] });
    assert.deepEqual(check(none, "ship-at-most-once"), {
      name: "ship-at-most-once",
      ok: true,
      detail: "no live shipment",
    });
  });
});

describe("paid-implies-reserved", () => {
  it("breaks on a charge with no live reservation", () => {
    const expected = { name: "paid-implies-reserved", ok: false, detail: "1 live charge but no live reservation" };
    assert.deepEqual(check(doneSnapshot({ reservations: [] }), "paid-implies-reserved"), expected);
    const released = doneSnapshot({ reservations: [reservation("res_1", { status: "released", released_at: T })] });
    assert.deepEqual(check(released, "paid-implies-reserved"), expected);
    assert.deepEqual(liveReservations(released), []);
  });
});

describe("shipped-implies-paid", () => {
  it("breaks on a shipment with no live charge", () => {
    assert.deepEqual(check(doneSnapshot({ charges: [] }), "shipped-implies-paid"), {
      name: "shipped-implies-paid",
      ok: false,
      detail: "1 live shipment but no live charge",
    });
  });

  it("ignores a cancelled shipment", () => {
    const cancelled = doneSnapshot({
      charges: [],
      shipments: [shipment("shp_1", { status: "cancelled", cancelled_at: T })],
    });
    assert.deepEqual(check(cancelled, "shipped-implies-paid"), {
      name: "shipped-implies-paid",
      ok: true,
      detail: "no live shipment",
    });
    assert.deepEqual(liveShipments(cancelled), []);
  });
});

describe("email-implies-shipped", () => {
  it("breaks on a confirmation email with no live shipment", () => {
    assert.deepEqual(check(doneSnapshot({ shipments: [] }), "email-implies-shipped"), {
      name: "email-implies-shipped",
      ok: false,
      detail: "1 email but no live shipment",
    });
  });
});

describe("no-lost-orders", () => {
  const undone: Partial<Snapshot> = {
    charges: [charge("ch_1", { status: "refunded" })],
    reservations: [reservation("res_1", { status: "released", released_at: T })],
    shipments: [shipment("shp_1", { status: "cancelled", cancelled_at: T })],
    messages: [],
  };

  const cases: { title: string; snapshot: Snapshot; ok: boolean; detail: string }[] = [
    { title: "DONE", snapshot: doneSnapshot(), ok: true, detail: "ended DONE" },
    { title: "QUARANTINED", snapshot: withStatus("QUARANTINED"), ok: true, detail: "ended QUARANTINED" },
    { title: "PROCESSING", snapshot: withStatus("PROCESSING"), ok: false, detail: "stuck in PROCESSING" },
    { title: "PENDING", snapshot: withStatus("PENDING"), ok: false, detail: "stuck in PENDING" },
    {
      title: "FAILED with everything undone",
      snapshot: withStatus("FAILED", undone),
      ok: true,
      detail: "ended FAILED with everything undone",
    },
    {
      title: "FAILED and still charged",
      snapshot: withStatus("FAILED", { shipments: [], messages: [] }),
      ok: false,
      detail: "ended FAILED without compensation: 1 live charge, 1 live reservation left",
    },
    {
      title: "missing from the shop",
      snapshot: doneSnapshot({ order: null }),
      ok: false,
      detail: "the shop has no order ord_1",
    },
  ];

  for (const { title, snapshot, ok, detail } of cases) {
    it(`judges an order ${title}`, () => {
      assert.deepEqual(check(snapshot, "no-lost-orders"), { name: "no-lost-orders", ok, detail });
    });
  }
});

describe("stock-conserved", () => {
  it("breaks when the SKU's counters do not add up", () => {
    const leaked = doneSnapshot({ stock: { sku: "SKU-LAMP", initial: 1000, available: 990, reserved: 2 } });
    assert.deepEqual(check(leaked, "stock-conserved"), {
      name: "stock-conserved",
      ok: false,
      detail: "SKU-LAMP: 990 available + 2 reserved, 1000 at the start do not add up",
    });
  });

  it("breaks when a rerun reserved the order's stock twice", () => {
    const twice = doneSnapshot({
      reservations: [reservation("res_1"), reservation("res_2")],
      stock: { sku: "SKU-LAMP", initial: 1000, available: 996, reserved: 4 },
    });
    assert.deepEqual(check(twice, "stock-conserved"), {
      name: "stock-conserved",
      ok: false,
      detail: "SKU-LAMP: 996 available + 4 reserved, 1000 at the start; the order holds 4 and needs 2",
    });
  });

  it("has nothing to check without a stock record", () => {
    assert.deepEqual(check(doneSnapshot({ order: null, stock: null }), "stock-conserved"), {
      name: "stock-conserved",
      ok: true,
      detail: "no stock record to check",
    });
  });
});

describe("invariants on a real run of the legacy job", () => {
  let fixture: ShopFixture;
  let ctx: LegacyJobContext;

  beforeEach(async () => {
    fixture = await startShopFixture();
    ctx = { db: fixture.db, clients: fixture.clients, legacyFlags: { tagCharges: true } };
    insertOrder(fixture.db, { ...ORDER, status: "PENDING" });
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("a clean run passes every invariant", async () => {
    assert.equal((await fulfilOrderLegacy(ctx, "ord_1")).status, "DONE");
    const results = checkInvariants(await takeSnapshot("ord_1", fixture.db, fixture.clients));
    assert.deepEqual(brokenInvariants(results), [], JSON.stringify(results));
    assert.equal(results.length, INVARIANT_NAMES.length);
  });

  it("a run that fails after the charge leaves an order FAILED without compensation", async () => {
    const carrierDown: ShippingClient = {
      ...fixture.clients.shipping,
      createShipment: async () => {
        throw new Error("carrier down");
      },
    };
    ctx.clients = { ...fixture.clients, shipping: carrierDown };
    assert.equal((await fulfilOrderLegacy(ctx, "ord_1")).status, "FAILED");
    const results = checkInvariants(await takeSnapshot("ord_1", fixture.db, fixture.clients));
    assert.deepEqual(brokenInvariants(results), ["no-lost-orders"]);
  });
});
