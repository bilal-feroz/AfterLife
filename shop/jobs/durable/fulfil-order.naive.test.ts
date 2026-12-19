import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent, JsonValue } from "@future-agi/omega-core";
import { CRASH_POINT_ENV, type CrashPointName, type CrashpointHooks, type PausePoint } from "../../../chaos/crashpoints.ts";
import { brokenInvariants } from "../../../chaos/invariants.ts";
import { naiveOmegaJob } from "../../../chaos/jobs.ts";
import { redPoints, runMatrix, type MatrixRow } from "../../../chaos/matrix.ts";
import type { CallOptions, ServiceClients } from "../../clients.ts";
import { getOrder, insertOrder, listEvents, setStatus, type NewOrder } from "../../db.ts";
import { startShopFixture, type ShopFixture } from "../../testing.ts";
import {
  checkpointSaver,
  fulfilOrderNaive,
  keyedCall,
  NAIVE_ACTOR,
  NAIVE_STEPS,
  NAIVE_WORKFLOW_ID,
  naiveCheckpointPath,
  naiveTools,
  naiveWorkflow,
  orderIdOf,
  readCheckpoint,
  writeCheckpoint,
} from "./fulfil-order.naive.ts";
import { durableDirFor, type DurableJobContext } from "./kit.ts";

const ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
};

const CHECKPOINT: AgentWorkflowCheckpoint = {
  id: "cp_1",
  phase: "after_superstep",
  superstep: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  completedNodeIds: ["reserve_stock"],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: ["charge_card"],
  state: { input: { orderId: "ord_1" } },
};

type Stop = { hooks: CrashpointHooks; reached: Promise<void> };

/**
 * Crash hooks that stop the job at `point` for good, as a kill would: the
 * step never returns, so nothing after it is checkpointed. `reached` resolves
 * once the job is there.
 */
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

/** A call whose effect lands but whose reply never comes back, as when the job is killed before the ack. */
function lostReply<A extends unknown[]>(
  call: (...args: A) => Promise<unknown>,
  landed: () => void,
): (...args: A) => Promise<never> {
  return async (...args) => {
    await call(...args);
    landed();
    return await new Promise<never>(() => {});
  };
}

type LoseReply = (clients: ServiceClients, landed: () => void) => ServiceClients;

/** Each step's effect call, made to lose its reply. */
const LOST_REPLIES: readonly { step: string; lose: LoseReply }[] = [
  {
    step: "reserve_stock",
    lose: (clients, landed) => ({
      ...clients,
      inventory: { ...clients.inventory, reserve: lostReply(clients.inventory.reserve, landed) },
    }),
  },
  {
    step: "charge_card",
    lose: (clients, landed) => ({
      ...clients,
      payments: { ...clients.payments, createCharge: lostReply(clients.payments.createCharge, landed) },
    }),
  },
  {
    step: "create_shipment",
    lose: (clients, landed) => ({
      ...clients,
      shipping: { ...clients.shipping, createShipment: lostReply(clients.shipping.createShipment, landed) },
    }),
  },
  {
    step: "send_email",
    lose: (clients, landed) => ({
      ...clients,
      mail: { ...clients.mail, sendMessage: lostReply(clients.mail.sendMessage, landed) },
    }),
  },
];

/** `call`, pushing the idempotency key each call sends onto `keys` first. */
function recordingKeys<A extends [unknown, CallOptions?], R>(
  call: (...args: A) => Promise<R>,
  keys: (string | undefined)[],
): (...args: A) => Promise<R> {
  return async (...args) => {
    keys.push(args[1]?.idempotencyKey);
    return await call(...args);
  };
}

/** `clients`, recording the idempotency key of every effect call onto `keys`. */
function keyRecorder(clients: ServiceClients, keys: (string | undefined)[]): ServiceClients {
  const { payments, inventory, shipping, mail } = clients;
  return {
    payments: { ...payments, createCharge: recordingKeys(payments.createCharge, keys) },
    inventory: { ...inventory, reserve: recordingKeys(inventory.reserve, keys) },
    shipping: { ...shipping, createShipment: recordingKeys(shipping.createShipment, keys) },
    mail: { ...mail, sendMessage: recordingKeys(mail.sendMessage, keys) },
  };
}

function event(kind: AgentWorkflowStreamEvent["kind"], checkpoint?: AgentWorkflowCheckpoint): AgentWorkflowStreamEvent {
  return {
    kind,
    timestamp: "2026-01-01T00:00:00.000Z",
    workflowId: NAIVE_WORKFLOW_ID,
    workflowRunId: "run_1",
    traceId: "trace_1",
    ...(checkpoint === undefined ? {} : { checkpoint }),
  };
}

describe("naiveWorkflow", () => {
  it("has one tool step per external call, in the legacy job's order", () => {
    const workflow = naiveWorkflow();
    assert.equal(workflow.id, NAIVE_WORKFLOW_ID);
    assert.deepEqual(
      workflow.nodes.filter((node) => node.kind === "tool").map((node) => node.id),
      ["reserve_stock", "charge_card", "create_shipment", "send_email", "mark_done"],
    );
    assert.deepEqual(
      NAIVE_STEPS.map((step) => step.id),
      ["reserve_stock", "charge_card", "create_shipment", "send_email", "mark_done"],
    );
  });
});

describe("orderIdOf", () => {
  it("reads the order id a tool was called with", () => {
    assert.equal(orderIdOf({ orderId: "ord_1" }), "ord_1");
    assert.throws(() => orderIdOf({}), /orderId must be a non-empty string/);
    assert.throws(() => orderIdOf({ orderId: "" }), /orderId/);
    assert.throws(() => orderIdOf({ orderId: 7 }), /orderId/);
  });
});

describe("keyedCall", () => {
  it("sends the saga's key for the step and the order, keeping the harness's options", () => {
    assert.deepEqual(keyedCall("charge-card", { id: "ord_1" }), { idempotencyKey: "charge-card:ord_1" });
    assert.deepEqual(keyedCall("send-email", { id: "ord_1" }, undefined), { idempotencyKey: "send-email:ord_1" });
    assert.deepEqual(keyedCall("create-shipment", { id: "ord_2" }, { holdReply: "hold-1" }), {
      idempotencyKey: "create-shipment:ord_2",
      holdReply: "hold-1",
    });
  });
});

describe("checkpoints on disk", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-naive-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("keeps one checkpoint file per order under naive/", () => {
    assert.equal(naiveCheckpointPath(dir, "ord/1"), join(dir, "naive", "ord%2F1.checkpoint.json"));
  });

  it("writes through a temp file and reads back what it wrote", async () => {
    const path = naiveCheckpointPath(dir, "ord_1");
    assert.equal(await readCheckpoint(path), undefined);
    await writeCheckpoint(path, CHECKPOINT);
    await writeCheckpoint(path, { ...CHECKPOINT, id: "cp_2" });
    assert.deepEqual(await readCheckpoint(path), { ...CHECKPOINT, id: "cp_2" });
    assert.deepEqual(readdirSync(join(dir, "naive")), ["ord_1.checkpoint.json"]);
  });

  it("refuses a checkpoint file it cannot read", async () => {
    const path = join(dir, "broken.json");
    writeFileSync(path, "not json");
    await assert.rejects(readCheckpoint(path), SyntaxError);
  });

  it("saves only the run's own checkpoints", async () => {
    const path = naiveCheckpointPath(dir, "ord_1");
    const save = checkpointSaver(path);
    await save(event("workflow.started"));
    await save(event("workflow.subgraph.checkpointed", CHECKPOINT));
    assert.equal(existsSync(path), false);
    await save(event("workflow.checkpointed", CHECKPOINT));
    assert.deepEqual(await readCheckpoint(path), CHECKPOINT);
  });
});

describe("fulfilOrderNaive", () => {
  let fixture: ShopFixture;

  beforeEach(async () => {
    fixture = await startShopFixture();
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
      log: () => {},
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

  /** Run the step `name` once on `orderId`, outside any workflow, as a resume runs it again. */
  async function runStep(context: DurableJobContext, name: string, orderId: string): Promise<JsonValue> {
    const definition = naiveTools(context).find((candidate) => candidate.name === name);
    assert.ok(definition, `no step ${name}`);
    return await definition.execute({ orderId }, {} as Parameters<typeof definition.execute>[1]);
  }

  it("fulfils an order, checkpointing as it goes", async () => {
    insertOrder(fixture.db, ORDER);
    const outcome = await fulfilOrderNaive(ctx(), ORDER.id);

    assert.deepEqual(outcome, { orderId: "ord_1", status: "DONE" });
    assert.equal(getOrder(fixture.db, ORDER.id)?.status, "DONE");
    assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
    const [charge] = await fixture.clients.payments.listCharges({ order_id: ORDER.id });
    assert.equal(charge?.amount_cents, 9998);
    assert.deepEqual(
      listEvents(fixture.db, ORDER.id).map((entry) => [entry.actor, entry.event]),
      [
        [NAIVE_ACTOR, "started"],
        [NAIVE_ACTOR, "fulfilled"],
      ],
    );
    const dir = durableDirFor(fixture.dbPath);
    assert.ok(await readCheckpoint(naiveCheckpointPath(dir, ORDER.id)));
    assert.deepEqual(readdirSync(join(dir, "naive")), ["ord_1.checkpoint.json"]);
  });

  it("resumes from the last checkpoint after a stop, without repeating finished steps", async () => {
    insertOrder(fixture.db, ORDER);
    const stop = stopAt("after-charge");
    fulfilOrderNaive(ctx(stop.hooks), ORDER.id).catch(() => {});
    await stop.reached;
    assert.equal(getOrder(fixture.db, ORDER.id)?.status, "PROCESSING");
    assert.deepEqual(await counts(ORDER.id), [1, 1, 0, 0]);

    const outcome = await fulfilOrderNaive(ctx(), ORDER.id);

    assert.deepEqual(outcome, { orderId: "ord_1", status: "DONE" });
    assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
    assert.deepEqual(
      listEvents(fixture.db, ORDER.id).map((entry) => entry.event),
      ["started", "fulfilled"],
    );
  });

  for (const { step, lose } of LOST_REPLIES) {
    it(`takes over ${step} after its reply was lost, reusing its effect instead of repeating it`, async () => {
      insertOrder(fixture.db, ORDER);
      let landed: () => void = () => {};
      const effect = new Promise<void>((resolve) => {
        landed = resolve;
      });
      fulfilOrderNaive({ ...ctx(), clients: lose(fixture.clients, landed) }, ORDER.id).catch(() => {});
      await effect;

      const outcome = await fulfilOrderNaive(ctx(), ORDER.id);

      assert.deepEqual(outcome, { orderId: "ord_1", status: "DONE" });
      assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
      assert.deepEqual(
        listEvents(fixture.db, ORDER.id).map((entry) => entry.event),
        ["started", "fulfilled"],
      );
    });
  }

  it("sends every effect with an idempotency key derived from the order id", async () => {
    insertOrder(fixture.db, ORDER);
    const keys: (string | undefined)[] = [];

    await fulfilOrderNaive({ ...ctx(), clients: keyRecorder(fixture.clients, keys) }, ORDER.id);

    assert.deepEqual(keys, ["reserve-stock:ord_1", "charge-card:ord_1", "create-shipment:ord_1", "send-email:ord_1"]);
  });

  it("looks before every step: run again, each step finds what it did and repeats nothing", async () => {
    insertOrder(fixture.db, ORDER);
    await fulfilOrderNaive(ctx(), ORDER.id);
    const { inventory, payments, shipping, mail } = fixture.clients;
    const [reservation] = await inventory.listReservations(ORDER.id);
    const [charge] = await payments.listCharges({ order_id: ORDER.id });
    const [shipment] = await shipping.listShipments(ORDER.id);
    const [message] = await mail.listMessages(ORDER.id);

    const again: JsonValue[] = [];
    for (const step of NAIVE_STEPS) {
      again.push(await runStep(ctx(), step.id, ORDER.id));
    }

    assert.deepEqual(again, [
      { reservationId: reservation?.id, reused: true },
      { chargeId: charge?.id, reused: true },
      { shipmentId: shipment?.id, reused: true },
      { messageId: message?.id, reused: true },
      { status: "DONE" },
    ]);
    assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
    assert.deepEqual(
      listEvents(fixture.db, ORDER.id).map((entry) => entry.event),
      ["started", "fulfilled"],
    );
  });

  it("marks the order FAILED and undoes nothing when a step fails", async () => {
    insertOrder(fixture.db, { ...ORDER, address: "" });
    const outcome = await fulfilOrderNaive(ctx(), ORDER.id);

    assert.equal(outcome.status, "FAILED");
    assert.match(outcome.error ?? "", /^create_shipment: /);
    assert.equal(getOrder(fixture.db, ORDER.id)?.status, "FAILED");
    // NAIVE: the charge and the reservation are left behind.
    assert.deepEqual(await counts(ORDER.id), [1, 1, 0, 0]);
    const [charge] = await fixture.clients.payments.listCharges({ order_id: ORDER.id });
    assert.equal(charge?.status, "succeeded");
    assert.deepEqual(
      listEvents(fixture.db, ORDER.id).map((entry) => [entry.event, entry.detail]),
      [
        ["started", null],
        ["failed", outcome.error],
      ],
    );
  });

  it("leaves a settled order alone", async () => {
    insertOrder(fixture.db, ORDER);
    setStatus(fixture.db, ORDER.id, "DONE");
    assert.deepEqual(await fulfilOrderNaive(ctx(), ORDER.id), { orderId: "ord_1", status: "DONE" });
    assert.deepEqual(await counts(ORDER.id), [0, 0, 0, 0]);
  });

  it("throws for an order the shop does not have", async () => {
    await assert.rejects(fulfilOrderNaive(ctx(), "ord_404"), /order not found: ord_404/);
  });
});

/** Every cell's point, whether it was green, and why it was red, for a readable failure. */
function matrixSummary(rows: readonly MatrixRow[]): string {
  return JSON.stringify(
    rows.map((cell) => ({
      point: cell.point,
      ok: cell.ok,
      killed: cell.killed,
      broken: brokenInvariants(cell.invariants),
      error: cell.error,
    })),
  );
}

/** A cell whose job was really killed and left no second charge or shipment. */
function killedWithoutDuplicates(cell: MatrixRow): boolean {
  return cell.killed && cell.duplicateChargeCents === 0 && cell.duplicateShipments === 0;
}

// The job's own column of the crash matrix, with real kills. It lives with the
// job, in a file the Surgeon may change, so a surgery that fixes the port updates
// this expectation in the same pull request. The port used to be red at
// after-charge-before-ack (two charges) and after-shipment-before-ack (two
// shipments), where an effect lands before its checkpoint. Every step now looks
// before it acts and sends an idempotency key, so the column is green.
describe("the naive port in the crash matrix", () => {
  let fixture: ShopFixture;

  before(async () => {
    fixture = await startShopFixture();
  });

  after(async () => {
    await fixture.close();
  });

  function run(points: readonly CrashPointName[]): Promise<MatrixRow[]> {
    return runMatrix({ jobs: [naiveOmegaJob], points, services: fixture.urls, dir: join(fixture.dir, "cells"), log: () => {} });
  }

  it("naive-omega is green up to the shipment, lost replies included: it charges and ships once", async () => {
    const rows = await run(["after-reserve", "after-charge-before-ack", "after-charge", "after-shipment-before-ack"]);

    assert.deepEqual(redPoints(rows, "naive-omega"), [], matrixSummary(rows));
    assert.ok(rows.every(killedWithoutDuplicates), matrixSummary(rows));
    assert.deepEqual(brokenInvariants(rows[1]?.invariants ?? []), []);
    assert.deepEqual(brokenInvariants(rows[3]?.invariants ?? []), []);
  });

  it("naive-omega is green from the shipment to the end", async () => {
    const rows = await run(["after-shipment", "after-email", "before-done"]);

    assert.deepEqual(redPoints(rows, "naive-omega"), [], matrixSummary(rows));
    assert.ok(rows.every(killedWithoutDuplicates), matrixSummary(rows));
  });
});
