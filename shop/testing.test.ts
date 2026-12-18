import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { getOrder, insertOrder } from "./db.ts";
import { startShopFixture } from "./testing.ts";

describe("startShopFixture", () => {
  it("starts every service and a fresh shop database, and cleans up once closed", async () => {
    const fixture = await startShopFixture();
    try {
      assert.deepEqual(await fixture.clients.payments.health(), { ok: true, service: "payments" });
      assert.deepEqual(await fixture.clients.inventory.listReservations(), []);
      assert.deepEqual(await fixture.clients.shipping.listShipments(), []);
      assert.deepEqual(await fixture.clients.mail.listMessages(), []);
      insertOrder(fixture.db, {
        id: "ord_1",
        customer: "cus_ada",
        sku: "SKU-LAMP",
        quantity: 1,
        amountCents: 4999,
        address: "London",
      });
      assert.equal(getOrder(fixture.db, "ord_1")?.status, "PENDING");
      assert.ok(existsSync(fixture.dbPath));
    } finally {
      await fixture.close();
    }
    await fixture.close();
    assert.equal(existsSync(fixture.dir), false);
  });
});
