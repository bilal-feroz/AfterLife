import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { keyTtlOption } from "../../services/kit/service.ts";
import type { ServiceClients } from "../../shop/clients.ts";
import { fixedClock, resetClock, setClock } from "../../shop/clock.ts";
import { insertOrder, recordEvent, type NewOrder, type Order } from "../../shop/db.ts";
import { startShopFixture, type ShopFixture } from "../../shop/testing.ts";
import {
  EVIDENCE_SYSTEMS,
  PAYMENTS_ENV_PREFIX,
  SOURCES,
  describeError,
  gatherEvidence,
  isUntaggedCandidate,
  reachableEvidence,
  unreachableEvidence,
  withTimeout,
  type Charge,
} from "./evidence.ts";

const START = "2020-01-01T00:00:00.000Z";

const NEW_ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 1,
  amountCents: 4999,
  address: "12 St James's Square, London",
  status: "PROCESSING",
};

function ids(records: readonly { id: string | number }[]): string[] {
  return records.map((record) => String(record.id));
}

describe("gatherEvidence", () => {
  let fixture: ShopFixture;
  let order: Order;

  beforeEach(async () => {
    setClock(fixedClock(START));
    fixture = await startShopFixture();
    order = insertOrder(fixture.db, NEW_ORDER);
  });

  afterEach(async () => {
    await fixture.close();
    resetClock();
  });

  it("reads every system about the order, and nothing about other orders", async () => {
    const { payments, inventory } = fixture.clients;
    const reservation = await inventory.reserve({ order_id: "ord_1", sku: "SKU-LAMP", quantity: 1 });
    await inventory.reserve({ order_id: "ord_other", sku: "SKU-LAMP", quantity: 1 });
    const tagged = (await payments.createCharge({ amount_cents: 4999, customer: "cus_ada", metadata: { order_id: "ord_1" } }))
      .charge;
    await payments.createCharge({ amount_cents: 4999, customer: "cus_ada", metadata: { order_id: "ord_other" } });
    const legacy = (await payments.createCharge({ amount_cents: 4999, customer: "cus_ada" })).charge;
    await payments.createCharge({ amount_cents: 1299, customer: "cus_ada" });
    await payments.createCharge({ amount_cents: 4999, customer: "cus_grace" });
    recordEvent(fixture.db, { orderId: "ord_1", actor: "legacy-worker", event: "picked" });
    recordEvent(fixture.db, { orderId: "ord_other", actor: "legacy-worker", event: "picked" });

    const evidence = await gatherEvidence(order, fixture.clients, { db: fixture.db, keyTtlMs: 60_000 });

    assert.equal(evidence.orderId, "ord_1");
    assert.equal(evidence.gatheredAt, START);
    assert.equal(evidence.keyTtlMs, 60_000);
    for (const system of EVIDENCE_SYSTEMS) {
      assert.equal(evidence[system].reachable, true, system);
      assert.equal(evidence[system].source, SOURCES[system].source);
      assert.equal(evidence[system].consistent, SOURCES[system].consistent);
      assert.equal("error" in evidence[system], false, system);
    }
    assert.equal(evidence.paymentsSearch.consistent, false, "the search API lags");
    assert.deepEqual(evidence.payments.records, [tagged]);
    assert.deepEqual(ids(evidence.untaggedCharges.records), [legacy.id]);
    assert.deepEqual(ids(evidence.inventory.records), [reservation.id]);
    assert.deepEqual(evidence.shipping.records, []);
    assert.deepEqual(evidence.mail.records, []);
    assert.deepEqual(
      evidence.auditLog.records.map(({ orderId, actor, event, at }) => ({ orderId, actor, event, at })),
      [{ orderId: "ord_1", actor: "legacy-worker", event: "picked", at: START }],
    );
  });

  it("records a payments outage as evidence instead of throwing", async () => {
    await fixture.clients.payments.setOutage({ down: true });

    const evidence = await gatherEvidence(order, fixture.clients, { db: fixture.db });

    for (const system of ["payments", "paymentsSearch", "untaggedCharges"] as const) {
      assert.equal(evidence[system].reachable, false, system);
      assert.deepEqual(evidence[system].records, []);
      assert.match(evidence[system].error ?? "", /503 service_unavailable/);
    }
    for (const system of ["inventory", "shipping", "mail", "auditLog"] as const) {
      assert.equal(evidence[system].reachable, true, system);
    }
    assert.equal(evidence.keyTtlMs, keyTtlOption(PAYMENTS_ENV_PREFIX, undefined));
  });

  it("records a source that fails, hangs or is closed as unreachable, and still reads the rest", async () => {
    const closedDb = new DatabaseSync(":memory:");
    closedDb.close();
    const clients: ServiceClients = {
      ...fixture.clients,
      payments: { ...fixture.clients.payments, listCharges: async () => [], searchCharges: async () => [] },
      inventory: {
        ...fixture.clients.inventory,
        listReservations: async () => {
          throw new Error("inventory exploded", { cause: { code: "ECONNRESET" } });
        },
      },
      shipping: { ...fixture.clients.shipping, listShipments: () => new Promise(() => {}) },
      mail: {
        ...fixture.clients.mail,
        listMessages: async () => {
          throw new Error("mail is down", { cause: new Error("socket hang up") });
        },
      },
    };

    const evidence = await gatherEvidence(order, clients, { db: closedDb, timeoutMs: 50 });

    assert.deepEqual(evidence.inventory, unreachableEvidence("inventory", "inventory exploded (ECONNRESET)"));
    assert.deepEqual(evidence.shipping, unreachableEvidence("shipping", "no answer within 50 ms"));
    assert.deepEqual(evidence.mail, unreachableEvidence("mail", "mail is down (socket hang up)"));
    assert.equal(evidence.auditLog.reachable, false);
    assert.ok((evidence.auditLog.error ?? "").length > 0, "the audit log says why");
    assert.deepEqual(evidence.payments, reachableEvidence("payments", []));
    assert.deepEqual(evidence.untaggedCharges, reachableEvidence("untaggedCharges", []));
  });

  it("ignores untagged charges made before the order was placed", async () => {
    await fixture.clients.payments.createCharge({ amount_cents: 4999, customer: "cus_ada" });
    setClock(fixedClock("2999-01-01T00:00:00.000Z"));
    const later = insertOrder(fixture.db, { ...NEW_ORDER, id: "ord_later" });

    const evidence = await gatherEvidence(later, fixture.clients, { db: fixture.db });

    assert.equal(evidence.gatheredAt, "2999-01-01T00:00:00.000Z");
    assert.deepEqual(evidence.untaggedCharges.records, []);
  });

  it("refuses a negative timeout before reading anything", async () => {
    await assert.rejects(gatherEvidence(order, fixture.clients, { db: fixture.db, timeoutMs: -1 }), RangeError);
  });
});

describe("isUntaggedCandidate", () => {
  const order = { customer: "cus_ada", amountCents: 4999, createdAt: "2026-01-01T00:00:00.000Z" } as Order;
  const charge: Charge = {
    id: "ch_1",
    amount_cents: 4999,
    customer: "cus_ada",
    metadata: {},
    status: "succeeded",
    created_at: "2026-01-01T00:00:00.000Z",
  };

  it("holds for an untagged charge with the order's customer and amount, made since the order", () => {
    assert.equal(isUntaggedCandidate(charge, order), true);
    assert.equal(isUntaggedCandidate({ ...charge, status: "refunded" }, order), true);
  });

  it("does not hold for a tagged, older, other customer's or other amount's charge", () => {
    assert.equal(isUntaggedCandidate({ ...charge, metadata: { order_id: "ord_1" } }, order), false);
    assert.equal(isUntaggedCandidate({ ...charge, created_at: "2025-12-31T23:59:59.999Z" }, order), false);
    assert.equal(isUntaggedCandidate({ ...charge, customer: "cus_grace" }, order), false);
    assert.equal(isUntaggedCandidate({ ...charge, amount_cents: 4998 }, order), false);
  });
});

describe("evidence helpers", () => {
  it("builds reachable and unreachable evidence for a source", () => {
    assert.deepEqual(reachableEvidence("paymentsSearch", ["x"]), {
      source: SOURCES.paymentsSearch.source,
      reachable: true,
      records: ["x"],
      consistent: false,
    });
    assert.deepEqual(unreachableEvidence("mail", "down"), {
      source: SOURCES.mail.source,
      reachable: false,
      records: [],
      consistent: true,
      error: "down",
    });
  });

  it("describes an error with its cause", () => {
    assert.equal(describeError(new Error("boom")), "boom");
    assert.equal(describeError(new Error("fetch failed", { cause: { code: "ECONNREFUSED" } })), "fetch failed (ECONNREFUSED)");
    assert.equal(describeError(new Error("fetch failed", { cause: new Error("other side closed") })), "fetch failed (other side closed)");
    assert.equal(describeError("plain"), "plain");
  });

  it("times out a read that does not answer, and passes through one that does", async () => {
    assert.equal(await withTimeout(Promise.resolve(7), 1000), 7);
    await assert.rejects(withTimeout(Promise.reject(new Error("nope")), 1000), /nope/);
    await assert.rejects(withTimeout(new Promise(() => {}), 10), /no answer within 10 ms/);
  });
});
