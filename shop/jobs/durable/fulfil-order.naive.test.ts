import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "@future-agi/omega-core";
import {
  CRASH_POINT_ENV,
  parseCrashPlan,
  type CrashpointHooks,
  type HoldPoint,
  type PausePoint,
} from "../../../chaos/crashpoints.ts";
import { heldReplyFor, heldTokens, releaseHeld } from "../../../chaos/harness.ts";
import { brokenInvariants, checkInvariants } from "../../../chaos/invariants.ts";
import { takeSnapshot } from "../../../chaos/snapshot.ts";
import { waitFor } from "../../../services/kit/testing.ts";
import type { ServiceClients } from "../../clients.ts";
import { getOrder, insertOrder, listEvents, setStatus, type NewOrder } from "../../db.ts";
import { startShopFixture, type ShopFixture } from "../../testing.ts";
import { legacyChargeRequest } from "../legacy/fulfil-order.ts";
import {
  checkpointSaver,
  fulfilOrderNaive,
  lookThenAct,
  NAIVE_ACTOR,
  NAIVE_STEPS,
  NAIVE_WORKFLOW_ID,
  naiveCheckpointPath,
  naiveIdempotencyKey,
  naiveWorkflow,
  orderIdOf,
  readCheckpoint,
  writeCheckpoint,
} from "./fulfil-order.naive.ts";
import { durableDirFor, type DurableJobContext, type DurableOutcome } from "./kit.ts";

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

const DONE: DurableOutcome = { orderId: "ord_1", status: "DONE" };

type Stop = { hooks: CrashpointHooks; reached: Promise<void> };

/** An effect call the job made, and the Idempotency-Key it sent. */
type Call = [call: string, idempotencyKey: string | undefined];

/** `clients`, recording every effect call into `calls` before passing it on. */
function recordingCalls(clients: ServiceClients, calls: Call[]): ServiceClients {
  const { inventory, payments, shipping, mail } = clients;
  return {
    inventory: {
      ...inventory,
      reserve: (input, options) => {
        calls.push(["reserve", options?.idempotencyKey]);
        return inventory.reserve(input, options);
      },
    },
    payments: {
      ...payments,
      createCharge: (input, options) => {
        calls.push(["createCharge", options?.idempotencyKey]);
        return payments.createCharge(input, options);
      },
    },
    shipping: {
      ...shipping,
      createShipment: (input, options) => {
        calls.push(["createShipment", options?.idempotencyKey]);
        return shipping.createShipment(input, options);
      },
    },
    mail: {
      ...mail,
      sendMessage: (input, options) => {
        calls.push(["sendMessage", options?.idempotencyKey]);
        return mail.sendMessage(input, options);
      },
    },
  };
}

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

describe("naiveIdempotencyKey", () => {
  it("derives the key from the step and the order id only", () => {
    assert.equal(naiveIdempotencyKey("charge_card", "ord_1"), "charge_card:ord_1");
    assert.equal(naiveIdempotencyKey("charge_card", "ord_1"), naiveIdempotencyKey("charge_card", "ord_1"));
    assert.notEqual(naiveIdempotencyKey("charge_card", "ord_1"), naiveIdempotencyKey("charge_card", "ord_2"));
  });
});

describe("lookThenAct", () => {
  it("reuses what the look finds and does not act", async () => {
    let acted = 0;
    const effect = await lookThenAct(
      async () => "found",
      async () => {
        acted++;
        return "made";
      },
    );
    assert.deepEqual(effect, { record: "found", reused: true });
    assert.equal(acted, 0);
  });

  it("acts when the look finds nothing", async () => {
    const effect = await lookThenAct(
      async () => undefined,
      async () => "made",
    );
    assert.deepEqual(effect, { record: "made", reused: false });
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

  async function broken(orderId: string): Promise<string[]> {
    return brokenInvariants(checkInvariants(await takeSnapshot(orderId, fixture.db, fixture.clients)));
  }

  /**
   * Start the job with the service holding its reply at `point`, as a kill
   * there leaves it: the effect landed and the job never heard back. Then
   * restart it the way the crash matrix does and check that nothing happened
   * twice. Last, let the stalled first attempt hear back: it repeats nothing
   * either.
   */
  async function loseReplyThenResume(point: HoldPoint): Promise<void> {
    insertOrder(fixture.db, ORDER);
    const held = heldReplyFor(parseCrashPlan(point), fixture.urls);
    assert.ok(held !== undefined);
    const first = fulfilOrderNaive(ctx({ env: { [CRASH_POINT_ENV]: point } }), ORDER.id);
    first.catch(() => {});
    await waitFor(async () => (await heldTokens(held.url)).includes(held.token));

    assert.deepEqual(await fulfilOrderNaive(ctx(), ORDER.id), DONE);
    assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
    assert.deepEqual(await broken(ORDER.id), []);

    assert.equal(await releaseHeld(held.url, held.token), true);
    assert.deepEqual(await first, DONE);
    assert.deepEqual(await counts(ORDER.id), [1, 1, 1, 1]);
    assert.deepEqual(await broken(ORDER.id), []);
    assert.deepEqual(
      listEvents(fixture.db, ORDER.id).map((entry) => entry.event),
      ["started", "fulfilled"],
    );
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

  it("charges once when the charge's reply is lost and the step runs again on resume", async () => {
    await loseReplyThenResume("after-charge-before-ack");
  });

  it("ships once when the shipment's reply is lost and the step runs again on resume", async () => {
    await loseReplyThenResume("after-shipment-before-ack");
  });

  it("sends every effect call an idempotency key derived from its step and the order id", async () => {
    insertOrder(fixture.db, ORDER);
    const calls: Call[] = [];

    const outcome = await fulfilOrderNaive({ ...ctx(), clients: recordingCalls(fixture.clients, calls) }, ORDER.id);

    assert.deepEqual(outcome, DONE);
    assert.deepEqual(calls, [
      ["reserve", "reserve_stock:ord_1"],
      ["createCharge", "charge_card:ord_1"],
      ["createShipment", "create_shipment:ord_1"],
      ["sendMessage", "send_email:ord_1"],
    ]);
  });

  it("looks before it charges, and reuses a charge it finds", async () => {
    const order = insertOrder(fixture.db, ORDER);
    // The card was charged by an attempt whose reply was lost.
    const { charge: earlier } = await fixture.clients.payments.createCharge(
      legacyChargeRequest(order, { tagCharges: true }),
    );
    const calls: Call[] = [];

    const outcome = await fulfilOrderNaive({ ...ctx(), clients: recordingCalls(fixture.clients, calls) }, ORDER.id);

    assert.deepEqual(outcome, DONE);
    assert.deepEqual(
      calls.map(([call]) => call),
      ["reserve", "createShipment", "sendMessage"],
    );
    assert.deepEqual(
      (await fixture.clients.payments.listCharges({ order_id: ORDER.id })).map((charge) => charge.id),
      [earlier.id],
    );
    assert.deepEqual(await broken(ORDER.id), []);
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
