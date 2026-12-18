import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runOmegaDurableTaskEpoch } from "@future-agi/omega-core";
import { CRASH_POINT_ENV, type CrashpointHooks, type PausePoint } from "../../../chaos/crashpoints.ts";
import { brokenInvariants, checkInvariants } from "../../../chaos/invariants.ts";
import { takeSnapshot } from "../../../chaos/snapshot.ts";
import type { LogEntry } from "../../../services/kit/http.ts";
import { getOrder, insertOrder, listEvents, setStatus, type NewOrder, type Order } from "../../db.ts";
import { startShopFixture, type ShopFixture } from "../../testing.ts";
import {
  FULFIL_TASK_ID,
  fulfilOrder,
  idempotencyKeyFor,
  JOURNAL_FILE,
  openSagaJournal,
  recoverOrder,
  resultField,
  SAGA_ACTOR,
  SAGA_STEP_IDS,
  sagaChargeRequest,
  sagaJournalPath,
  sagaSteps,
} from "./fulfil-order.ts";
import { durableDirFor, type DurableJobContext } from "./kit.ts";

const ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
};

type Stop = { hooks: CrashpointHooks; reached: Promise<void> };

/** Crash hooks that stop the job at `point` for good, as a kill would. `reached` resolves once it is there. */
function stopAt(point: PausePoint): Stop {
  let arrive: () => void = () => {};
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  return {
    hooks: { env: { [CRASH_POINT_ENV]: point }, write: () => arrive(), hold: () => new Promise<void>(() => {}) },
    reached,
  };
}

describe("saga helpers", () => {
  it("derives every idempotency key from the step and the order id", () => {
    assert.equal(idempotencyKeyFor("charge-card", "ord_1"), "charge-card:ord_1");
  });

  it("always tags the charge with the order id", () => {
    const order = { ...ORDER, status: "PENDING", fence: 0, createdAt: "", updatedAt: "" } satisfies Order;
    assert.deepEqual(sagaChargeRequest(order), {
      amount_cents: 9998,
      customer: "cus_ada",
      metadata: { order_id: "ord_1" },
    });
  });

  it("reads a field of a journaled result, or throws", () => {
    assert.equal(resultField({ chargeId: "ch_1" }, "chargeId"), "ch_1");
    assert.throws(() => resultField({ chargeId: "" }, "chargeId"), /no chargeId/);
    assert.throws(() => resultField("ch_1", "chargeId"), /no chargeId/);
    assert.throws(() => resultField(undefined, "chargeId"), /no chargeId/);
  });

  it("keeps one journal file in the durable folder", () => {
    assert.equal(sagaJournalPath("state"), join("state", JOURNAL_FILE));
  });
});

describe("the saga", () => {
  let fixture: ShopFixture;
  let logs: LogEntry[];

  beforeEach(async () => {
    fixture = await startShopFixture();
    logs = [];
  });

  afterEach(async () => {
    await fixture.close();
  });

  function ctx(crash: CrashpointHooks = { env: {} }): DurableJobContext {
    return {
      db: fixture.db,
      clients: fixture.clients,
      dir: durableDirFor(fixture.dbPath),
      crash,
      log: (entry) => logs.push(entry),
    };
  }

  async function counts(orderId: string): Promise<number[]> {
    const { inventory, payments, shipping, mail } = fixture.clients;
    return [
      (await inventory.listReservations(orderId)).length,
      (await payments.listCharges({ order_id: orderId })).length,
      (await shipping.listShipments(orderId)).length,
      (await mail.listMessages(orderId)).length,
    ];
  }

  async function journalOf(orderId: string): Promise<Record<string, string>> {
    const records = await openSagaJournal(durableDirFor(fixture.dbPath)).list({
      taskId: FULFIL_TASK_ID,
      epochId: orderId,
    });
    return Object.fromEntries(records.map((record) => [record.stepId, record.status]));
  }

  async function broken(orderId: string): Promise<string[]> {
    return brokenInvariants(checkInvariants(await takeSnapshot(orderId, fixture.db, fixture.clients)));
  }

  it("fulfils an order, journaling every step", async () => {
    insertOrder(fixture.db, ORDER);
    const outcome = await fulfilOrder(ctx(), ORDER.id);

    assert.deepEqual(outcome, { orderId: "ord_1", status: "DONE" });
    assert.equal(getOrder(fixture.db, ORDER.id)?.status, "DONE");
    assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
    const [charge] = await fixture.clients.payments.listCharges({ order_id: ORDER.id });
    assert.deepEqual(charge?.metadata, { order_id: "ord_1" });
    assert.deepEqual(
      await journalOf(ORDER.id),
      Object.fromEntries(SAGA_STEP_IDS.map((stepId) => [stepId, "succeeded"])),
    );
    assert.deepEqual(
      listEvents(fixture.db, ORDER.id).map((entry) => [entry.actor, entry.event]),
      [
        [SAGA_ACTOR, "started"],
        [SAGA_ACTOR, "fulfilled"],
      ],
    );
    assert.deepEqual(await broken(ORDER.id), []);
  });

  it("leaves a settled order alone", async () => {
    insertOrder(fixture.db, ORDER);
    await fulfilOrder(ctx(), ORDER.id);
    assert.deepEqual(await fulfilOrder(ctx(), ORDER.id), { orderId: "ord_1", status: "DONE" });
    assert.deepEqual(await recoverOrder(ctx(), ORDER.id), { orderId: "ord_1", status: "DONE" });
    assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
    assert.deepEqual(logs, []);
  });

  it("looks before it charges, and reuses a charge it finds", async () => {
    const order = insertOrder(fixture.db, ORDER);
    // The card was charged by an attempt whose reply was lost.
    const { charge: earlier } = await fixture.clients.payments.createCharge(sagaChargeRequest(order));

    assert.equal((await fulfilOrder(ctx(), ORDER.id)).status, "DONE");

    const charges = await fixture.clients.payments.listCharges({ order_id: ORDER.id });
    assert.deepEqual(
      charges.map((charge) => charge.id),
      [earlier.id],
    );
    const [record] = await openSagaJournal(durableDirFor(fixture.dbPath)).list({
      taskId: FULFIL_TASK_ID,
      epochId: ORDER.id,
      stepId: "charge-card",
    });
    assert.deepEqual(record?.result, { chargeId: earlier.id, reused: true });
  });

  it("recovers an order whose process stopped mid-step, taking the step over", async () => {
    insertOrder(fixture.db, ORDER);
    const stop = stopAt("after-charge");
    fulfilOrder(ctx(stop.hooks), ORDER.id).catch(() => {});
    await stop.reached;
    assert.deepEqual(await journalOf(ORDER.id), {
      "reserve-stock": "succeeded",
      "charge-card": "succeeded",
      "create-shipment": "started",
    });

    const outcome = await recoverOrder(ctx(), ORDER.id);

    assert.deepEqual(outcome, { orderId: "ord_1", status: "DONE" });
    assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
    const planned = logs.find((entry) => entry.event === "recovery_planned");
    assert.deepEqual(planned?.started, ["create-shipment"]);
    assert.deepEqual(planned?.completed, ["reserve-stock", "charge-card"]);
    assert.ok(["needs_review", "resume"].includes(String(planned?.decision)), String(planned?.decision));
    assert.deepEqual(await broken(ORDER.id), []);
  });

  it("leaves the order PROCESSING while another live driver holds a step", async () => {
    insertOrder(fixture.db, ORDER);
    const stop = stopAt("after-charge");
    fulfilOrder(ctx(stop.hooks), ORDER.id).catch(() => {});
    await stop.reached;

    const outcome = await fulfilOrder(ctx(), ORDER.id);

    assert.equal(outcome.status, "PROCESSING");
    assert.match(outcome.error ?? "", /^create-shipment: .*claimed by another driver/);
    assert.equal(getOrder(fixture.db, ORDER.id)?.status, "PROCESSING");
    assert.deepEqual(await counts(ORDER.id), [1, 1, 0, 0]);
  });

  it("compensates newest first and ends FAILED when a step fails for good", async () => {
    insertOrder(fixture.db, { ...ORDER, address: "" });
    const outcome = await fulfilOrder(ctx(), ORDER.id);

    assert.equal(outcome.status, "FAILED");
    assert.match(outcome.error ?? "", /^create-shipment: /);
    assert.equal(getOrder(fixture.db, ORDER.id)?.status, "FAILED");
    const [charge] = await fixture.clients.payments.listCharges({ order_id: ORDER.id });
    const [reservation] = await fixture.clients.inventory.listReservations(ORDER.id);
    assert.equal(charge?.status, "refunded");
    assert.equal(reservation?.status, "released");
    assert.deepEqual(await counts(ORDER.id), [1, 1, 0, 0]);
    assert.deepEqual(await journalOf(ORDER.id), {
      "reserve-stock": "compensated",
      "charge-card": "compensated",
      "create-shipment": "failed",
    });
    const failed = listEvents(fixture.db, ORDER.id).find((entry) => entry.event === "failed");
    assert.deepEqual(JSON.parse(failed?.detail ?? "{}"), {
      error: outcome.error,
      compensated: ["charge-card", "reserve-stock"],
    });
    assert.deepEqual(await broken(ORDER.id), []);
  });

  it("ends FAILED with nothing to undo when the stock is not there", async () => {
    insertOrder(fixture.db, { ...ORDER, quantity: 5000 });
    const outcome = await fulfilOrder(ctx(), ORDER.id);

    assert.equal(outcome.status, "FAILED");
    assert.match(outcome.error ?? "", /^reserve-stock: /);
    assert.deepEqual(await counts(ORDER.id), [0, 0, 0, 0]);
    assert.deepEqual(await broken(ORDER.id), []);
  });

  it("recovery compensates an epoch that failed before it was undone", async () => {
    const order = insertOrder(fixture.db, { ...ORDER, address: "" });
    setStatus(fixture.db, ORDER.id, "PROCESSING");
    // The process failed a step, then died before compensating.
    const receipt = await runOmegaDurableTaskEpoch({
      taskId: FULFIL_TASK_ID,
      epochId: ORDER.id,
      journal: openSagaJournal(durableDirFor(fixture.dbPath)),
      steps: sagaSteps(ctx(), order),
    });
    assert.equal(receipt.status, "failed");

    const outcome = await recoverOrder(ctx(), ORDER.id);

    assert.equal(outcome.status, "FAILED");
    assert.equal(logs.find((entry) => entry.event === "recovery_planned")?.decision, "needs_compensation");
    const [charge] = await fixture.clients.payments.listCharges({ order_id: ORDER.id });
    assert.equal(charge?.status, "refunded");
    assert.deepEqual(await broken(ORDER.id), []);
  });

  it("throws for an order the shop does not have", async () => {
    await assert.rejects(fulfilOrder(ctx(), "ord_404"), /order not found: ord_404/);
    await assert.rejects(recoverOrder(ctx(), "ord_404"), /order not found: ord_404/);
  });
});
