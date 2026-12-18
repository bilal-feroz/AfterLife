import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ServiceApiError, type InventoryClient } from "../shop/clients.ts";
import { getOrder, insertOrder, type NewOrder } from "../shop/db.ts";
import { fulfilOrderLegacy, LEGACY_ACTOR, type LegacyJobContext } from "../shop/jobs/legacy/fulfil-order.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import { stockOf, takeSnapshot, untaggedChargesFor } from "./snapshot.ts";

const ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
};

describe("takeSnapshot", () => {
  let fixture: ShopFixture;
  let ctx: LegacyJobContext;

  beforeEach(async () => {
    fixture = await startShopFixture();
    ctx = { db: fixture.db, clients: fixture.clients, legacyFlags: { tagCharges: true } };
    insertOrder(fixture.db, ORDER);
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("holds the shop's row and audit log and every service's records for the order", async () => {
    await fulfilOrderLegacy(ctx, "ord_1");
    const snapshot = await takeSnapshot("ord_1", fixture.db, fixture.clients);

    assert.equal(snapshot.orderId, "ord_1");
    assert.deepEqual(snapshot.order, getOrder(fixture.db, "ord_1"));
    assert.equal(snapshot.order?.status, "DONE");
    assert.deepEqual(
      snapshot.events.map(({ actor, event }) => [actor, event]),
      [[LEGACY_ACTOR, "fulfilled"]],
    );
    assert.deepEqual(
      snapshot.charges.map((charge) => [charge.status, charge.amount_cents, charge.metadata.order_id]),
      [["succeeded", 9998, "ord_1"]],
    );
    assert.deepEqual(snapshot.untaggedCharges, []);
    assert.deepEqual(
      snapshot.reservations.map((reservation) => [reservation.status, reservation.quantity]),
      [["reserved", 2]],
    );
    assert.deepEqual(snapshot.stock, { sku: "SKU-LAMP", initial: 1000, available: 998, reserved: 2 });
    assert.deepEqual(
      snapshot.shipments.map((shipment) => [shipment.status, shipment.address]),
      [["created", ORDER.address]],
    );
    assert.deepEqual(
      snapshot.messages.map((message) => message.to),
      ["cus_ada@example.com"],
    );
  });

  it("finds an untagged legacy charge by customer and amount, and nothing else", async () => {
    ctx.legacyFlags = { tagCharges: false };
    await fulfilOrderLegacy(ctx, "ord_1");
    const payments = fixture.clients.payments;
    await payments.createCharge({ amount_cents: 1, customer: "cus_ada" });
    await payments.createCharge({ amount_cents: 9998, customer: "cus_grace" });
    await payments.createCharge({ amount_cents: 9998, customer: "cus_ada", metadata: { order_id: "ord_2" } });

    const snapshot = await takeSnapshot("ord_1", fixture.db, fixture.clients);

    assert.deepEqual(snapshot.charges, []);
    assert.equal(snapshot.untaggedCharges.length, 1);
    assert.deepEqual(snapshot.untaggedCharges[0]?.metadata, {});
    assert.equal(snapshot.untaggedCharges[0]?.amount_cents, 9998);
    const order = getOrder(fixture.db, "ord_1");
    assert.ok(order !== undefined);
    assert.deepEqual(await untaggedChargesFor(order, payments), snapshot.untaggedCharges);
  });

  it("records an order the shop does not have as missing, with nothing anywhere", async () => {
    assert.deepEqual(await takeSnapshot("ord_missing", fixture.db, fixture.clients), {
      orderId: "ord_missing",
      order: null,
      events: [],
      charges: [],
      untaggedCharges: [],
      reservations: [],
      stock: null,
      shipments: [],
      messages: [],
    });
  });

  it("has no stock for a SKU the inventory does not know", async () => {
    insertOrder(fixture.db, { ...ORDER, id: "ord_odd", sku: "SKU-NOPE" });
    const snapshot = await takeSnapshot("ord_odd", fixture.db, fixture.clients);
    assert.equal(snapshot.order?.sku, "SKU-NOPE");
    assert.equal(snapshot.stock, null);
  });

  it("lets every other inventory failure through", async () => {
    const failing = (error: Error): InventoryClient => ({
      ...fixture.clients.inventory,
      getStock: async () => {
        throw error;
      },
    });
    const outage = new ServiceApiError("inventory", 503, "service_unavailable", {});
    await assert.rejects(stockOf("SKU-LAMP", failing(outage)), outage);
    await assert.rejects(stockOf("SKU-LAMP", failing(new Error("socket hang up"))), /socket hang up/);
    await assert.rejects(
      takeSnapshot("ord_1", fixture.db, { ...fixture.clients, inventory: failing(outage) }),
      outage,
    );
    assert.deepEqual(await stockOf("SKU-LAMP", fixture.clients.inventory), {
      sku: "SKU-LAMP",
      initial: 1000,
      available: 1000,
      reserved: 0,
    });
  });
});
