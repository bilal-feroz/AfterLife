import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { functionModel } from "@future-agi/omega-core/testing";
import type { LogEntry } from "../../services/kit/http.ts";
import type { ServiceClients } from "../../shop/clients.ts";
import { resetClock, setClock } from "../../shop/clock.ts";
import { getOrder, insertOrder, listEvents, setStatus, type NewOrder } from "../../shop/db.ts";
import { startShopFixture, type ShopFixture } from "../../shop/testing.ts";
import { coronerModel, fallbackExplanation } from "./explain.ts";
import type { ManifestEntry } from "./manifest.ts";
import { CORONER_NAME, findStuckOrders, nightOf, sweep } from "./sweep.ts";

const START = Date.parse("2020-01-01T00:00:00.000Z");
const MINUTE = 60_000;
const NIGHT = "2026-12-18";

function newOrder(id: string, customer: string): NewOrder {
  return { id, customer, sku: "SKU-LAMP", quantity: 1, amountCents: 4999, address: "1 Main Street" };
}

function explainedByRules(entry: ManifestEntry | undefined): void {
  assert.ok(entry !== undefined);
  const { explanation, ...decision } = entry;
  assert.equal(explanation, fallbackExplanation(decision));
}

describe("sweep", () => {
  let fixture: ShopFixture;
  let nowMs: number;
  let logs: LogEntry[];
  const log = (entry: LogEntry): void => {
    logs.push(entry);
  };

  /** Insert an order left PROCESSING, last written `ageMs` before START. */
  function stuckOrder(id: string, customer: string, ageMs = 30 * MINUTE): void {
    nowMs = START - ageMs;
    insertOrder(fixture.db, newOrder(id, customer));
    setStatus(fixture.db, id, "PROCESSING");
    nowMs = START;
  }

  async function reserve(orderId: string): Promise<string> {
    return (await fixture.clients.inventory.reserve({ order_id: orderId, sku: "SKU-LAMP", quantity: 1 })).id;
  }

  async function charge(customer: string, orderId?: string): Promise<string> {
    const metadata = orderId === undefined ? undefined : { order_id: orderId };
    return (await fixture.clients.payments.createCharge({ amount_cents: 4999, customer, metadata })).charge.id;
  }

  async function worldState(orderIds: readonly string[]): Promise<unknown> {
    const { payments, inventory, shipping, mail } = fixture.clients;
    return {
      orders: orderIds.map((id) => getOrder(fixture.db, id)),
      events: orderIds.map((id) => listEvents(fixture.db, id)),
      charges: await payments.listCharges(),
      reservations: await inventory.listReservations(),
      shipments: await shipping.listShipments(),
      messages: await mail.listMessages(),
    };
  }

  beforeEach(async () => {
    nowMs = START;
    setClock(() => new Date(nowMs));
    fixture = await startShopFixture();
    logs = [];
  });

  afterEach(async () => {
    await fixture.close();
    resetClock();
  });

  it("classifies every stuck order from its evidence, oldest first, and changes nothing", async () => {
    stuckOrder("ord_resume", "cus_ada");
    const reservationId = await reserve("ord_resume");
    const chargeId = await charge("cus_ada", "ord_resume");
    stuckOrder("ord_safe", "cus_alan");
    await reserve("ord_safe");
    stuckOrder("ord_twice", "cus_edsger");
    await reserve("ord_twice");
    const first = await charge("cus_edsger", "ord_twice");
    const second = await charge("cus_edsger", "ord_twice");
    stuckOrder("ord_untagged", "cus_grace");
    await reserve("ord_untagged");
    const untagged = await charge("cus_grace");
    stuckOrder("ord_recent", "cus_barbara", 2 * MINUTE);
    insertOrder(fixture.db, { ...newOrder("ord_done", "cus_barbara"), status: "DONE" });
    const ids = ["ord_resume", "ord_safe", "ord_twice", "ord_untagged", "ord_recent", "ord_done"];
    const before = await worldState(ids);

    const manifest = await sweep({
      db: fixture.db,
      clients: fixture.clients,
      olderThanMs: 5 * MINUTE,
      night: NIGHT,
      model: coronerModel({}),
      log,
    });

    assert.equal(manifest.night, NIGHT);
    assert.equal(manifest.generatedAt, new Date(START).toISOString());
    assert.deepEqual(
      manifest.entries.map((entry) => [entry.orderId, entry.class]),
      [
        ["ord_resume", "RESUME"],
        ["ord_safe", "SAFE_EXECUTE"],
        ["ord_twice", "RECONCILE"],
        ["ord_untagged", "QUARANTINE"],
      ],
    );
    assert.deepEqual(manifest.counts, { RESUME: 1, SAFE_EXECUTE: 1, WAIT_RECHECK: 0, RECONCILE: 1, QUARANTINE: 1 });
    const [resume, , twice, quarantined] = manifest.entries;
    assert.deepEqual(resume?.confirmedSteps, { reserve: [reservationId], charge: [chargeId] });
    assert.deepEqual(twice?.confirmedSteps.charge, [first, second]);
    assert.ok(quarantined?.reasons.some((reason) => reason.includes(`untagged charge ${untagged}`)));
    for (const entry of manifest.entries) {
      explainedByRules(entry);
      assert.equal(entry.evidence.length, 7);
    }
    assert.deepEqual(
      logs.map((line) => [line.service, line.event, line.order_id ?? line.stuck]),
      [
        [CORONER_NAME, "order_classified", "ord_resume"],
        [CORONER_NAME, "order_classified", "ord_safe"],
        [CORONER_NAME, "order_classified", "ord_twice"],
        [CORONER_NAME, "order_classified", "ord_untagged"],
        [CORONER_NAME, "sweep_finished", 4],
      ],
    );
    assert.deepEqual(await worldState(ids), before, "the Coroner only looks");
  });

  it("waits to recheck when only the lagging search API answers, and quarantines when payments is down", async () => {
    stuckOrder("ord_1", "cus_ada");
    await reserve("ord_1");
    const listDown: ServiceClients = {
      ...fixture.clients,
      payments: {
        ...fixture.clients.payments,
        listCharges: async () => {
          throw new Error("list API timed out");
        },
      },
    };
    const options = { db: fixture.db, olderThanMs: 5 * MINUTE, night: NIGHT, model: coronerModel({}), log };

    const lagging = await sweep({ ...options, clients: listDown });
    assert.equal(lagging.entries[0]?.class, "WAIT_RECHECK");
    explainedByRules(lagging.entries[0]);

    await fixture.clients.payments.setOutage({ down: true });
    const down = await sweep({ ...options, clients: fixture.clients });
    assert.equal(down.entries[0]?.class, "QUARANTINE");
    assert.ok(down.entries[0]?.reasons.some((reason) => reason.includes("unreachable too")));
  });

  it("falls back to the rule-based explanation when the model fails, and logs why", async () => {
    stuckOrder("ord_1", "cus_ada");
    const manifest = await sweep({
      db: fixture.db,
      clients: fixture.clients,
      olderThanMs: 5 * MINUTE,
      night: NIGHT,
      model: functionModel({ respond: () => new Error("model down") }),
      log,
    });
    assert.equal(manifest.entries.length, 1);
    explainedByRules(manifest.entries[0]);
    assert.ok(logs.some((line) => line.event === "explanation_failed" && line.order_id === "ord_1"));
  });

  it("returns an empty manifest when nothing is stuck, for tonight on the shop's clock", async () => {
    stuckOrder("ord_recent", "cus_ada", MINUTE);
    const manifest = await sweep({ db: fixture.db, clients: fixture.clients, olderThanMs: 5 * MINUTE, log });
    assert.equal(manifest.night, "2020-01-01");
    assert.deepEqual(manifest.entries, []);
    assert.deepEqual(manifest.counts, { RESUME: 0, SAFE_EXECUTE: 0, WAIT_RECHECK: 0, RECONCILE: 0, QUARANTINE: 0 });
  });

  it("refuses a bad threshold or night before reading anything", async () => {
    const options = { db: fixture.db, clients: fixture.clients, model: coronerModel({}), log };
    await assert.rejects(sweep({ ...options, olderThanMs: -1 }), RangeError);
    await assert.rejects(sweep({ ...options, olderThanMs: 0, night: "tonight" }), /night must be YYYY-MM-DD/);
    assert.deepEqual(logs, []);
  });
});

describe("findStuckOrders and nightOf", () => {
  it("takes the UTC date of an ISO time as the night", () => {
    assert.equal(nightOf("2026-12-18T23:59:59.999Z"), "2026-12-18");
  });

  it("refuses a threshold that is not a non-negative integer", () => {
    assert.throws(() => findStuckOrders({} as never, 1.5, "2026-01-01T00:00:00.000Z"), RangeError);
  });
});
