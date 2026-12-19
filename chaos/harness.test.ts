import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { LogEntry } from "../services/kit/http.ts";
import { waitFor } from "../services/kit/testing.ts";
import type { ServiceUrls } from "../services/start-all.ts";
import { insertOrder, setStatus, type NewOrder } from "../shop/db.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import {
  CRASH_POINT_ENV,
  CRASH_POINTS,
  encodePlan,
  holdToken,
  isHoldPoint,
  planHash,
  type CrashPlan,
  type CrashPointName,
} from "./crashpoints.ts";
import {
  childEnv,
  heldReplyFor,
  heldTokens,
  parseOutcomeLine,
  releaseHeld,
  runToCrashPoint,
  runWithCrash,
  type CrashJob,
  type CrashRun,
} from "./harness.ts";
import { brokenInvariants, checkInvariants } from "./invariants.ts";
import { legacyJob } from "./jobs.ts";
import type { Snapshot } from "./snapshot.ts";

const ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
};

const NOWHERE: ServiceUrls = {
  payments: "http://127.0.0.1:9",
  inventory: "http://127.0.0.1:9",
  shipping: "http://127.0.0.1:9",
  mail: "http://127.0.0.1:9",
};

type Counts = { reservations: number; charges: number; shipments: number; messages: number };

/** What the legacy job has done by the time it is killed at each point. */
const DONE_AT: Readonly<Record<CrashPointName, Counts>> = {
  "after-reserve": { reservations: 1, charges: 0, shipments: 0, messages: 0 },
  "after-charge-before-ack": { reservations: 1, charges: 1, shipments: 0, messages: 0 },
  "after-charge": { reservations: 1, charges: 1, shipments: 0, messages: 0 },
  "after-shipment-before-ack": { reservations: 1, charges: 1, shipments: 1, messages: 0 },
  "after-shipment": { reservations: 1, charges: 1, shipments: 1, messages: 0 },
  "after-email": { reservations: 1, charges: 1, shipments: 1, messages: 1 },
  "before-done": { reservations: 1, charges: 1, shipments: 1, messages: 1 },
};

function counts(snapshot: Snapshot): Counts {
  return {
    reservations: snapshot.reservations.length,
    charges: snapshot.charges.length,
    shipments: snapshot.shipments.length,
    messages: snapshot.messages.length,
  };
}

/** The legacy restart runs the whole job again, so it does everything once more. */
function onceMore(done: Counts): Counts {
  return {
    reservations: done.reservations + 1,
    charges: done.charges + 1,
    shipments: done.shipments + 1,
    messages: done.messages + 1,
  };
}

/**
 * What the legacy rerun breaks: it reserves stock again every time, and
 * charges and ships again whatever the killed run had already charged or shipped.
 */
function brokenByRerun(done: Counts): string[] {
  return [
    ...(done.charges > 0 ? ["charge-at-most-once"] : []),
    ...(done.shipments > 0 ? ["ship-at-most-once"] : []),
    "stock-conserved",
  ];
}

function planAt(point: CrashPointName): CrashPlan {
  return { jobId: "legacy", point, seed: 1 };
}

function fakeJob(script: string, restart: CrashJob["restart"] = async () => {}): CrashJob {
  return { name: "fake", command: () => ({ args: ["-e", script], env: {} }), restart };
}

describe("childEnv", () => {
  it("passes the plan and the job's settings, and drops the test runner's context", () => {
    const plan = planAt("after-charge");
    const env = childEnv(
      { PATH: "/bin", SHOP_DB: "old.db", NODE_TEST_CONTEXT: "child-v8" },
      { args: [], env: { SHOP_DB: "new.db" } },
      plan,
    );
    assert.deepEqual(env, { PATH: "/bin", SHOP_DB: "new.db", [CRASH_POINT_ENV]: encodePlan(plan) });
  });
});

describe("heldReplyFor", () => {
  it("names the service holding the reply and the token at the before-ack points only", () => {
    const urls: ServiceUrls = {
      payments: "http://pay",
      inventory: "http://inv",
      shipping: "http://ship",
      mail: "http://mail",
    };
    const charge = planAt("after-charge-before-ack");
    const shipment = planAt("after-shipment-before-ack");
    assert.deepEqual(heldReplyFor(charge, urls), { url: "http://pay", token: holdToken(charge) });
    assert.deepEqual(heldReplyFor(shipment, urls), { url: "http://ship", token: holdToken(shipment) });
    for (const point of CRASH_POINTS.filter((name) => !isHoldPoint(name))) {
      assert.equal(heldReplyFor(planAt(point), urls), undefined, point);
    }
  });
});

describe("runWithCrash without services", () => {
  it("kills a job that never reaches its crash point and throws, without restarting it", async () => {
    let restarted = false;
    const sleeper = fakeJob("setInterval(() => {}, 1000)", async () => {
      restarted = true;
    });
    const logs: LogEntry[] = [];
    await assert.rejects(
      runWithCrash({
        job: sleeper,
        orderId: "ord_1",
        plan: planAt("after-reserve"),
        services: NOWHERE,
        dbPath: "unused.db",
        timeoutMs: 500,
        log: (entry) => logs.push(entry),
      }),
      /the job did not reach its crash point within 500 ms/,
    );
    assert.equal(restarted, false);
    assert.deepEqual(
      logs.map((entry) => entry.event),
      ["crash_planned"],
    );
  });

  it("puts the job's stderr in the error", async () => {
    const complainer = fakeJob("console.error('stuck on purpose'); setInterval(() => {}, 1000)");
    await assert.rejects(
      runWithCrash({
        job: complainer,
        orderId: "ord_1",
        plan: planAt("after-reserve"),
        services: NOWHERE,
        dbPath: "unused.db",
        timeoutMs: 3000,
        log: () => {},
      }),
      /within 3000 ms; stderr: stuck on purpose/,
    );
  });
});

describe("runToCrashPoint", () => {
  it("kills a job at its marker and restarts nothing", async () => {
    const marker = "console.log(JSON.stringify({ crashpoint: 'after-email', pid: process.pid }));";
    const result = await runToCrashPoint({
      command: { args: ["-e", `${marker} setInterval(() => {}, 1000)`], env: {} },
      plan: planAt("after-email"),
      services: NOWHERE,
      timeoutMs: 10_000,
    });

    assert.equal(result.killed, true, result.stderr);
    assert.equal(typeof result.pid, "number");
    assert.notEqual(result.exit.code, 0);
  });

  it("reports a job that exited before its crash point, with its stderr", async () => {
    const result = await runToCrashPoint({
      command: { args: ["-e", "console.error('gave up'); process.exit(3)"], env: {} },
      plan: planAt("after-email"),
      services: NOWHERE,
    });

    assert.equal(result.killed, false);
    assert.deepEqual(result.exit, { code: 3, signal: null });
    assert.match(result.stderr, /gave up/);
    assert.equal(result.outcome, undefined, "it printed no outcome line");
  });

  it("keeps the last outcome line of a job that finished its order before its crash point, with the job's error", async () => {
    const said = [
      { service: "legacy-worker", event: "order_finished", order_id: "ord_0", status: "DONE" },
      { service: "legacy-worker", event: "something_else" },
      { service: "legacy-worker", event: "order_finished", order_id: "ord_1", status: "FAILED", error: "fetch failed" },
    ];
    const print = said.map((line) => `console.log(${JSON.stringify(JSON.stringify(line))});`).join(" ");
    const result = await runToCrashPoint({
      command: { args: ["-e", print], env: {} },
      plan: planAt("after-charge"),
      services: NOWHERE,
      timeoutMs: 10_000,
    });
    assert.equal(result.killed, false);
    assert.deepEqual(result.outcome, { event: "order_finished", status: "FAILED", error: "fetch failed" });
  });

  it("reads an outcome line, and nothing from any other line", () => {
    assert.deepEqual(parseOutcomeLine('{"event":"order_finished","order_id":"o","status":"DONE"}'), { event: "order_finished", status: "DONE" });
    assert.deepEqual(parseOutcomeLine('{"event":"order_skipped","order_id":"o","status":null}'), { event: "order_skipped", status: null });
    assert.deepEqual(parseOutcomeLine('{"event":"order_finished","status":"FAILED","error":""}'), { event: "order_finished", status: "FAILED" });
    for (const line of ['{"event":"order_placed"}', '{"crashpoint":"after-charge","pid":1}', "[1]", "null", "Warning: x"]) {
      assert.equal(parseOutcomeLine(line), undefined, line);
    }
  });

  it("kills a job that never gets there, and throws", async () => {
    await assert.rejects(
      runToCrashPoint({
        command: { args: ["-e", "setInterval(() => {}, 1000)"], env: {} },
        plan: planAt("before-done"),
        services: NOWHERE,
        timeoutMs: 300,
      }),
      /the job did not reach its crash point within 300 ms/,
    );
  });
});

describe("runWithCrash", () => {
  let fixture: ShopFixture;
  let logs: LogEntry[];

  beforeEach(async () => {
    fixture = await startShopFixture();
    logs = [];
    insertOrder(fixture.db, ORDER);
  });

  afterEach(async () => {
    await fixture.close();
  });

  function run(job: CrashJob, plan: CrashPlan): Promise<CrashRun> {
    return runWithCrash({
      job,
      orderId: ORDER.id,
      plan,
      services: fixture.urls,
      dbPath: fixture.dbPath,
      log: (entry) => logs.push(entry),
    });
  }

  for (const point of CRASH_POINTS) {
    it(`kills the legacy job at ${point}, then restarts it the old way`, async () => {
      const plan = planAt(point);
      const result = await run(legacyJob, plan);

      assert.equal(result.killed, true, result.stderr);
      assert.notEqual(result.exit.code, 0);
      assert.deepEqual(result.plan, plan);
      assert.equal(result.planHash, planHash(plan));

      assert.equal(result.atKill.order?.status, "PROCESSING");
      assert.deepEqual(counts(result.atKill), DONE_AT[point]);
      assert.deepEqual(brokenInvariants(checkInvariants(result.atKill)), ["no-lost-orders"]);

      assert.equal(result.snapshot.order?.status, "DONE");
      assert.deepEqual(counts(result.snapshot), onceMore(DONE_AT[point]));
      assert.deepEqual(brokenInvariants(checkInvariants(result.snapshot)), brokenByRerun(DONE_AT[point]));

      const killed = logs.find((entry) => entry.event === "crash_killed");
      assert.equal(logs[0]?.event, "crash_planned");
      assert.deepEqual(logs[0]?.plan, plan);
      assert.equal(logs[0]?.plan_hash, planHash(plan));
      assert.equal(killed?.plan_hash, planHash(plan));
      assert.equal(typeof killed?.pid, "number");
      assert.ok(logs.some((entry) => entry.event === "order_finished" && entry.status === "DONE"));
    });
  }

  it("legacy killed at after-charge-before-ack, then restarted the old way, breaks charge-at-most-once", async () => {
    const result = await run(legacyJob, planAt("after-charge-before-ack"));

    assert.equal(result.killed, true, result.stderr);
    // The charge committed although the job never heard back.
    assert.equal(result.atKill.charges.length, 1);
    assert.deepEqual(result.atKill.shipments, []);
    assert.deepEqual(await heldTokens(fixture.urls.payments), [], "no reply is left held");

    const charge = checkInvariants(result.snapshot).find((check) => check.name === "charge-at-most-once");
    assert.equal(charge?.ok, false);
    assert.match(charge?.detail ?? "", /^2 live charges: /);
    assert.deepEqual(
      result.snapshot.charges.map((live) => [live.status, live.amount_cents]),
      [
        ["succeeded", 9998],
        ["succeeded", 9998],
      ],
    );
  });

  it("reports a crash point the job never reached, and still runs the restart path", async () => {
    insertOrder(fixture.db, { ...ORDER, id: "ord_big", quantity: 5000 });
    // ord_1 is older, so the worker would take it first: finish it out of the way.
    setStatus(fixture.db, ORDER.id, "DONE");
    const plan = planAt("after-charge-before-ack");
    const result = await runWithCrash({
      job: legacyJob,
      orderId: "ord_big",
      plan,
      services: fixture.urls,
      dbPath: fixture.dbPath,
      log: (entry) => logs.push(entry),
    });

    assert.equal(result.killed, false);
    assert.equal(result.exit.code, 0, result.stderr);
    assert.equal(result.atKill.order?.status, "FAILED");
    assert.deepEqual(result.snapshot.charges, []);
    assert.deepEqual(brokenInvariants(checkInvariants(result.snapshot)), []);
    assert.ok(logs.some((entry) => entry.event === "crash_point_not_reached" && entry.exit_code === 0));
  });

  it("returns how a job that exited by itself ended, with its stderr", async () => {
    let restartedWith: string | undefined;
    const quitter = fakeJob("console.error('gave up'); process.exit(3)", async ({ orderId, plan }) => {
      restartedWith = `${orderId} ${plan.point}`;
    });
    const result = await run(quitter, planAt("after-email"));

    assert.equal(result.killed, false);
    assert.deepEqual(result.exit, { code: 3, signal: null });
    assert.match(result.stderr, /gave up/);
    assert.equal(restartedWith, "ord_1 after-email");
    assert.equal(result.snapshot.order?.status, "PENDING");
  });
});

describe("held replies", () => {
  let fixture: ShopFixture;

  beforeEach(async () => {
    fixture = await startShopFixture();
  });

  afterEach(async () => {
    await fixture.close();
  });

  it("lists and releases a reply a service is holding", async () => {
    const url = fixture.urls.shipping;
    const shipment = fixture.clients.shipping.createShipment(
      { order_id: "ord_1", address: "London" },
      { holdReply: "t1" },
    );
    await waitFor(async () => (await heldTokens(url)).includes("t1"));
    assert.equal(await releaseHeld(url, "t1"), true);
    assert.equal((await shipment).order_id, "ord_1");
    assert.equal(await releaseHeld(url, "t1"), false);
    assert.deepEqual(await heldTokens(url), []);
  });

  it("fails on a reply that is not a success", async () => {
    await assert.rejects(heldTokens(`${fixture.urls.mail}/nowhere`), /\/admin\/held on .* answered 404/);
  });
});
