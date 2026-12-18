import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { CRASH_POINT_ENV, encodePlan, holdToken, type CrashPlan } from "../../../chaos/crashpoints.ts";
import { waitFor } from "../../../services/kit/testing.ts";
import type { ShippingClient } from "../../clients.ts";
import { getOrder, insertOrder, listEvents, type NewOrder, type Order } from "../../db.ts";
import { startShopFixture, type ShopFixture } from "../../testing.ts";
import {
  confirmationEmail,
  customerEmail,
  fulfilOrderLegacy,
  LEGACY_ACTOR,
  legacyChargeRequest,
  type LegacyJobContext,
} from "./fulfil-order.ts";

const ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
};

describe("legacy charge and email", () => {
  const order: Order = {
    ...ORDER,
    status: "PENDING",
    fence: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("tags the charge with the order id only when the flag says so", () => {
    assert.deepEqual(legacyChargeRequest(order, { tagCharges: true }), {
      amount_cents: 9998,
      customer: "cus_ada",
      metadata: { order_id: "ord_1" },
    });
    assert.deepEqual(legacyChargeRequest(order, { tagCharges: false }), {
      amount_cents: 9998,
      customer: "cus_ada",
    });
  });

  it("addresses the confirmation to the customer", () => {
    assert.equal(customerEmail("cus_ada"), "cus_ada@example.com");
    assert.deepEqual(confirmationEmail(order), {
      to: "cus_ada@example.com",
      order_id: "ord_1",
      subject: "Your order ord_1 is on its way",
      body: "We charged $99.98 for 2 x SKU-LAMP, shipping to 12 St James's Square, London.",
    });
  });
});

describe("fulfilOrderLegacy", () => {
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

  it("takes an order to DONE with one charge, one reservation, one shipment and one email", async () => {
    assert.deepEqual(await fulfilOrderLegacy(ctx, "ord_1"), { orderId: "ord_1", status: "DONE" });

    assert.equal(getOrder(fixture.db, "ord_1")?.status, "DONE");
    const charges = await fixture.clients.payments.listCharges({ order_id: "ord_1" });
    assert.equal(charges.length, 1);
    assert.equal(charges[0]?.status, "succeeded");
    assert.equal(charges[0]?.amount_cents, 9998);
    assert.equal(charges[0]?.customer, "cus_ada");

    const reservations = await fixture.clients.inventory.listReservations("ord_1");
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0]?.status, "reserved");
    assert.equal(reservations[0]?.quantity, 2);
    assert.equal((await fixture.clients.inventory.getStock("SKU-LAMP")).available, 998);

    const shipments = await fixture.clients.shipping.listShipments("ord_1");
    assert.equal(shipments.length, 1);
    assert.equal(shipments[0]?.address, ORDER.address);

    const messages = await fixture.clients.mail.listMessages("ord_1");
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.to, "cus_ada@example.com");

    const events = listEvents(fixture.db, "ord_1");
    assert.deepEqual(
      events.map(({ actor, event, detail }) => ({ actor, event, detail })),
      [{ actor: LEGACY_ACTOR, event: "fulfilled", detail: null }],
    );
  });

  it("sends an untagged charge on the older code path", async () => {
    ctx.legacyFlags = { tagCharges: false };
    assert.equal((await fulfilOrderLegacy(ctx, "ord_1")).status, "DONE");
    assert.deepEqual(await fixture.clients.payments.listCharges({ order_id: "ord_1" }), []);
    const byCustomer = await fixture.clients.payments.listCharges({ customer: "cus_ada" });
    assert.equal(byCustomer.length, 1);
    assert.deepEqual(byCustomer[0]?.metadata, {});
  });

  it("killed between charge and shipment, leaves the order FAILED, charged and not compensated", async () => {
    const carrierDown: ShippingClient = {
      ...fixture.clients.shipping,
      createShipment: async () => {
        throw new Error("killed between charge and shipment");
      },
    };
    ctx.clients = { ...fixture.clients, shipping: carrierDown };

    assert.deepEqual(await fulfilOrderLegacy(ctx, "ord_1"), {
      orderId: "ord_1",
      status: "FAILED",
      error: "killed between charge and shipment",
    });

    assert.equal(getOrder(fixture.db, "ord_1")?.status, "FAILED");
    const charges = await fixture.clients.payments.listCharges({ order_id: "ord_1" });
    assert.equal(charges.length, 1);
    assert.equal(charges[0]?.status, "succeeded", "the charge is never refunded");
    const reservations = await fixture.clients.inventory.listReservations("ord_1");
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0]?.status, "reserved", "the stock is never released");
    assert.equal((await fixture.clients.inventory.getStock("SKU-LAMP")).available, 998);
    assert.deepEqual(await fixture.clients.shipping.listShipments("ord_1"), []);
    assert.deepEqual(await fixture.clients.mail.listMessages("ord_1"), []);

    assert.deepEqual(
      listEvents(fixture.db, "ord_1").map(({ actor, event, detail }) => ({ actor, event, detail })),
      [{ actor: LEGACY_ACTOR, event: "failed", detail: "killed between charge and shipment" }],
    );
  });

  it("fails an order the inventory cannot fill, before charging anything", async () => {
    insertOrder(fixture.db, { ...ORDER, id: "ord_big", quantity: 5000 });
    const outcome = await fulfilOrderLegacy(ctx, "ord_big");
    assert.deepEqual(outcome, {
      orderId: "ord_big",
      status: "FAILED",
      error: "inventory service replied 409 out_of_stock",
    });
    assert.equal(getOrder(fixture.db, "ord_big")?.status, "FAILED");
    assert.deepEqual(await fixture.clients.payments.listCharges({ order_id: "ord_big" }), []);
  });

  it("has the payment service hold its reply when the crash plan names after-charge-before-ack", async () => {
    const plan: CrashPlan = { jobId: "legacy", point: "after-charge-before-ack", seed: 1 };
    const payments = fixture.clients.payments;
    process.env[CRASH_POINT_ENV] = encodePlan(plan);
    try {
      const running = fulfilOrderLegacy(ctx, "ord_1");
      await waitFor(async () => (await payments.heldTokens()).includes(holdToken(plan)));
      assert.equal((await payments.listCharges({ order_id: "ord_1" })).length, 1, "charged");
      assert.deepEqual(await fixture.clients.shipping.listShipments("ord_1"), [], "but not told so");
      assert.equal(await payments.release(holdToken(plan)), true);
      assert.deepEqual(await running, { orderId: "ord_1", status: "DONE" });
    } finally {
      delete process.env[CRASH_POINT_ENV];
    }
    assert.equal((await payments.listCharges({ order_id: "ord_1" })).length, 1);
  });

  it("refuses an order that does not exist and calls nothing", async () => {
    await assert.rejects(fulfilOrderLegacy(ctx, "ord_missing"), /order not found: ord_missing/);
    assert.deepEqual(await fixture.clients.inventory.listReservations(), []);
    assert.deepEqual(await fixture.clients.payments.listCharges(), []);
  });
});
