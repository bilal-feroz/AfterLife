import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { CRASH_POINT_ENV, type CrashpointHooks, type PausePoint } from "../../chaos/crashpoints.ts";
import { brokenInvariants, checkInvariants } from "../../chaos/invariants.ts";
import { takeSnapshot } from "../../chaos/snapshot.ts";
import type { LogEntry } from "../../services/kit/http.ts";
import type { ServiceClients } from "../../shop/clients.ts";
import { getOrder, insertOrder, listEvents, setStatus, takeFence, type NewOrder } from "../../shop/db.ts";
import { FULFIL_TASK_ID, openSagaJournal, provenResult } from "../../shop/jobs/durable/fulfil-order.ts";
import { durableDirFor } from "../../shop/jobs/durable/kit.ts";
import { retryStuckOrders } from "../../shop/jobs/legacy/retry-stuck.ts";
import { startShopFixture, type ShopFixture } from "../../shop/testing.ts";
import { RESURRECTED_EVENT, RESURRECTOR_ACTOR } from "../actors.ts";
import {
  isActingClass,
  provenFromConfirmed,
  resurrect,
  resurrectEpochId,
  runDetail,
  sagaOptionsFor,
  type Driven,
  type ResurrectContext,
  type ResurrectEntry,
} from "./resurrect.ts";

const NIGHT = "2026-12-18";

const ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
};

function driven(result: Awaited<ReturnType<typeof resurrect>>): Driven {
  assert.equal(result.skipped, false, JSON.stringify(result));
  return result as Driven;
}

describe("resurrect helpers", () => {
  it("acts on RESUME and SAFE_EXECUTE only", () => {
    assert.deepEqual(
      (["RESUME", "SAFE_EXECUTE", "WAIT_RECHECK", "RECONCILE", "QUARANTINE"] as const).filter(isActingClass),
      ["RESUME", "SAFE_EXECUTE"],
    );
  });

  it("names a new epoch per order and night, and refuses a bad night", () => {
    assert.equal(resurrectEpochId("ord_1", NIGHT), "resurrect-ord_1-2026-12-18");
    assert.throws(() => resurrectEpochId("ord_1", "tonight"), RangeError);
  });

  it("turns confirmed steps into proven saga results from their first id", () => {
    assert.deepEqual(provenFromConfirmed({ reserve: ["res_1"], charge: ["ch_1"], email: ["msg_1", "msg_2"] }), {
      "reserve-stock": provenResult("reserve-stock", "res_1"),
      "charge-card": provenResult("charge-card", "ch_1"),
      "send-email": provenResult("send-email", "msg_1"),
    });
    assert.deepEqual(provenResult("charge-card", "ch_1"), {
      result: { chargeId: "ch_1", reused: true, proven: true },
      rollbackRefs: { rollbackBundleId: "refund:ch_1" },
    });
    assert.deepEqual(provenResult("send-email", "msg_1"), { result: { messageId: "msg_1", reused: true, proven: true } });
  });

  it("resumes with the order's own keys and runs SAFE_EXECUTE with fresh keys", () => {
    const confirmedSteps = { reserve: ["res_1"] };
    const resume = sagaOptionsFor({ orderId: "ord_1", class: "RESUME", confirmedSteps }, NIGHT, 3);
    assert.deepEqual(resume, {
      epochId: "resurrect-ord_1-2026-12-18",
      keyScope: "ord_1",
      fence: 3,
      proven: provenFromConfirmed(confirmedSteps),
      doneEvent: {
        actor: RESURRECTOR_ACTOR,
        event: RESURRECTED_EVENT,
        detail: '{"fence":3,"epoch_id":"resurrect-ord_1-2026-12-18","class":"RESUME"}',
      },
    });
    const fresh = sagaOptionsFor({ orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps }, NIGHT, 3);
    assert.deepEqual(fresh, {
      epochId: "resurrect-ord_1-2026-12-18",
      keyScope: "resurrect-ord_1-2026-12-18",
      fence: 3,
      proven: {},
      doneEvent: {
        actor: RESURRECTOR_ACTOR,
        event: RESURRECTED_EVENT,
        detail: runDetail(3, "resurrect-ord_1-2026-12-18", "SAFE_EXECUTE"),
      },
    });
  });
});

describe("resurrect", () => {
  let fixture: ShopFixture;
  let logs: LogEntry[];

  beforeEach(async () => {
    fixture = await startShopFixture();
    logs = [];
  });

  afterEach(async () => {
    await fixture.close();
  });

  function ctx(clients: ServiceClients = fixture.clients, crash: CrashpointHooks = { env: {} }): ResurrectContext {
    return {
      db: fixture.db,
      clients,
      dir: durableDirFor(fixture.dbPath),
      night: NIGHT,
      crash,
      log: (entry) => logs.push(entry),
    };
  }

  /** Hooks that, at `point`, let another driver take a newer fence, then carry on. */
  function newerFenceAt(point: PausePoint, orderId: string): CrashpointHooks {
    return { env: { [CRASH_POINT_ENV]: point }, write: () => {}, hold: async () => void takeFence(fixture.db, orderId) };
  }

  function stuck(order: NewOrder = ORDER): void {
    insertOrder(fixture.db, { ...order, status: "PROCESSING" });
  }

  async function broken(orderId: string): Promise<string[]> {
    return brokenInvariants(checkInvariants(await takeSnapshot(orderId, fixture.db, fixture.clients)));
  }

  async function chargeIds(orderId: string): Promise<string[]> {
    return (await fixture.clients.payments.listCharges({ order_id: orderId })).map((charge) => charge.id);
  }

  async function journalOf(orderId: string): Promise<Record<string, string>> {
    const records = await openSagaJournal(durableDirFor(fixture.dbPath)).list({
      taskId: FULFIL_TASK_ID,
      epochId: resurrectEpochId(orderId, NIGHT),
    });
    return Object.fromEntries(records.map((record) => [record.stepId, record.status]));
  }

  it("RESUME completes the order with no new charge, never calling reserve or charge again", async () => {
    stuck();
    const reservation = await fixture.clients.inventory.reserve({ order_id: "ord_1", sku: "SKU-LAMP", quantity: 2 });
    const { charge } = await fixture.clients.payments.createCharge({
      amount_cents: 9998,
      customer: "cus_ada",
      metadata: { order_id: "ord_1" },
    });
    const refuse = async (): Promise<never> => {
      throw new Error("a proven step must not be called again");
    };
    const clients: ServiceClients = {
      ...fixture.clients,
      payments: { ...fixture.clients.payments, createCharge: refuse },
      inventory: { ...fixture.clients.inventory, reserve: refuse },
    };
    const entry: ResurrectEntry = {
      orderId: "ord_1",
      class: "RESUME",
      confirmedSteps: { reserve: [reservation.id], charge: [charge.id] },
    };

    const result = driven(await resurrect(entry, ctx(clients)));

    assert.deepEqual(result, {
      orderId: "ord_1",
      class: "RESUME",
      skipped: false,
      epochId: "resurrect-ord_1-2026-12-18",
      fence: 1,
      status: "DONE",
      staleFence: false,
      duplicateChargesAvoided: 1,
      duplicateChargesAvoidedCents: 9998,
    });
    assert.equal(getOrder(fixture.db, "ord_1")?.status, "DONE");
    assert.deepEqual(await chargeIds("ord_1"), [charge.id]);
    assert.equal((await fixture.clients.inventory.listReservations("ord_1")).length, 1);
    assert.deepEqual(await journalOf("ord_1"), {
      "reserve-stock": "succeeded",
      "charge-card": "succeeded",
      "create-shipment": "succeeded",
      "send-email": "succeeded",
      "mark-done": "succeeded",
    });
    const events = listEvents(fixture.db, "ord_1");
    assert.deepEqual(
      events.map((event) => [event.actor, event.event]),
      [
        [RESURRECTOR_ACTOR, "fenced"],
        ["afterlife-omega", "fulfilled"],
        [RESURRECTOR_ACTOR, RESURRECTED_EVENT],
      ],
    );
    assert.equal(events[2]?.detail, runDetail(1, "resurrect-ord_1-2026-12-18", "RESUME"));
    assert.deepEqual(await broken("ord_1"), []);
  });

  it("SAFE_EXECUTE runs from the start with fresh keys, reusing the stock already held", async () => {
    stuck();
    const reservation = await fixture.clients.inventory.reserve({ order_id: "ord_1", sku: "SKU-LAMP", quantity: 2 });
    const entry: ResurrectEntry = { orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: { reserve: [reservation.id] } };

    const result = driven(await resurrect(entry, ctx()));

    assert.equal(result.status, "DONE");
    assert.equal(result.duplicateChargesAvoided, 0);
    assert.equal((await chargeIds("ord_1")).length, 1);
    assert.deepEqual(
      (await fixture.clients.inventory.listReservations("ord_1")).map((held) => held.id),
      [reservation.id],
    );
    assert.deepEqual(await broken("ord_1"), []);
  });

  it("skips the classes that wait for a sweep or a person, touching nothing", async () => {
    stuck();
    for (const decided of ["WAIT_RECHECK", "RECONCILE", "QUARANTINE"] as const) {
      const result = await resurrect({ orderId: "ord_1", class: decided, confirmedSteps: {} }, ctx());
      assert.equal(result.skipped, true, decided);
    }
    assert.equal(getOrder(fixture.db, "ord_1")?.fence, 0);
    assert.deepEqual(listEvents(fixture.db, "ord_1"), []);
    assert.deepEqual(
      logs.map((entry) => [entry.event, entry.class]),
      [
        ["order_skipped", "WAIT_RECHECK"],
        ["order_skipped", "RECONCILE"],
        ["order_skipped", "QUARANTINE"],
      ],
    );
  });

  it("skips an order that is no longer PROCESSING, and fences nothing", async () => {
    insertOrder(fixture.db, ORDER);
    const result = await resurrect({ orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} }, ctx());
    assert.deepEqual(result, {
      orderId: "ord_1",
      class: "SAFE_EXECUTE",
      skipped: true,
      reason: "the order is PENDING now, not PROCESSING as the Coroner saw it",
    });
    assert.equal(getOrder(fixture.db, "ord_1")?.fence, 0);
    await assert.rejects(
      resurrect({ orderId: "ord_404", class: "RESUME", confirmedSteps: {} }, ctx()),
      /order not found: ord_404/,
    );
  });

  it("rejects a write under a stale fence: the run stops, reports it and undoes nothing", async () => {
    stuck();
    const entry: ResurrectEntry = { orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} };

    const result = driven(await resurrect(entry, ctx(fixture.clients, newerFenceAt("before-done", "ord_1"))));

    assert.equal(result.staleFence, true);
    assert.equal(result.status, "PROCESSING");
    assert.match(result.error ?? "", /^stale fence 1 on order ord_1: /);
    assert.equal(getOrder(fixture.db, "ord_1")?.status, "PROCESSING");
    assert.deepEqual(
      listEvents(fixture.db, "ord_1").map((event) => event.event),
      ["fenced"],
      "the refused DONE write took its events with it",
    );
    const [charge] = await fixture.clients.payments.listCharges({ order_id: "ord_1" });
    assert.equal(charge?.status, "succeeded", "nothing was refunded");
    // Neither a claim nor a failure was journaled for the step, so the newer driver can take it over.
    assert.equal((await journalOf("ord_1"))["mark-done"], "started");
    assert.ok(logs.some((entry) => entry.event === "stale_fence"));

    const newer = driven(await resurrect(entry, ctx()));
    assert.equal(newer.status, "DONE");
    assert.equal(newer.fence, 3);
    assert.equal((await chargeIds("ord_1")).length, 1);
    assert.deepEqual(await broken("ord_1"), []);
  });

  it("stops a run fenced out mid-step before it claims the next step", async () => {
    stuck();
    const entry: ResurrectEntry = { orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} };

    const result = driven(await resurrect(entry, ctx(fixture.clients, newerFenceAt("after-reserve", "ord_1"))));

    assert.equal(result.staleFence, true);
    assert.match(result.error ?? "", /journaling step create-shipment as started refused/);
    assert.deepEqual(await journalOf("ord_1"), { "reserve-stock": "succeeded", "charge-card": "succeeded" });
    assert.deepEqual(await fixture.clients.shipping.listShipments("ord_1"), []);

    const newer = driven(await resurrect(entry, ctx()));
    assert.equal(newer.status, "DONE");
    assert.equal((await chargeIds("ord_1")).length, 1);
    assert.deepEqual(await broken("ord_1"), []);
  });

  it("refuses an unfenced write over a resurrected order, as a late legacy worker's", async () => {
    stuck();
    driven(await resurrect({ orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} }, ctx()));
    assert.equal(setStatus(fixture.db, "ord_1", "FAILED"), false);
    assert.equal(getOrder(fixture.db, "ord_1")?.status, "DONE");
  });

  it("refuses the legacy retry while it drives the order: nothing is requeued", async () => {
    stuck();
    let requeued: string[] | undefined;
    const retryMidRun: CrashpointHooks = {
      env: { [CRASH_POINT_ENV]: "after-charge" },
      write: () => {},
      hold: async () => {
        requeued = retryStuckOrders({ db: fixture.db }, 0);
      },
    };
    const entry: ResurrectEntry = { orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} };

    const result = driven(await resurrect(entry, ctx(fixture.clients, retryMidRun)));

    assert.deepEqual(requeued, [], "the order was PROCESSING and stuck, but fenced");
    assert.equal(result.status, "DONE");
    assert.ok(!listEvents(fixture.db, "ord_1").some((event) => event.event === "requeued"));
    assert.equal((await chargeIds("ord_1")).length, 1);
    assert.deepEqual(await broken("ord_1"), []);
  });

  it("never acts on an aftercare entry for an order it finished", async () => {
    stuck();
    driven(await resurrect({ orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} }, ctx()));
    const finished = getOrder(fixture.db, "ord_1");
    const events = listEvents(fixture.db, "ord_1");

    for (const decided of ["RECONCILE", "QUARANTINE", "RESUME", "SAFE_EXECUTE"] as const) {
      const result = await resurrect({ orderId: "ord_1", class: decided, confirmedSteps: {} }, ctx());
      assert.equal(result.skipped, true, decided);
    }

    assert.deepEqual(getOrder(fixture.db, "ord_1"), finished, "no new fence and no write");
    assert.deepEqual(listEvents(fixture.db, "ord_1"), events);
    assert.equal((await chargeIds("ord_1")).length, 1);
    assert.equal((await fixture.clients.shipping.listShipments("ord_1")).length, 1);
  });
});
