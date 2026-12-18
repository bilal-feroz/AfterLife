import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { LogEntry } from "../services/kit/http.ts";
import { fixedClock, resetClock, setClock } from "../shop/clock.ts";
import { getOrder, insertOrder, listEvents, setStatus } from "../shop/db.ts";
import { SAGA_ACTOR } from "../shop/jobs/durable/fulfil-order.ts";
import { NAIVE_ACTOR } from "../shop/jobs/durable/fulfil-order.naive.ts";
import { durableDirFor, durableJobConfigFromEnv } from "../shop/jobs/durable/kit.ts";
import { RETRY_ACTOR } from "../shop/jobs/legacy/retry-stuck.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import { DEFAULT_POLL_MS, workerConfigFromEnv } from "../shop/worker.ts";
import type { RestartRun } from "./harness.ts";
import {
  AFTERLIFE_OMEGA_SCRIPT,
  afterlifeOmegaJob,
  durableJobEnv,
  jobNamed,
  legacyJob,
  legacyWorkerEnv,
  LEGACY_WORKER_SCRIPT,
  MATRIX_JOBS,
  NAIVE_OMEGA_SCRIPT,
  naiveOmegaJob,
  restartContext,
  shopEnv,
} from "./jobs.ts";

const URLS = {
  payments: "http://127.0.0.1:5100",
  inventory: "http://127.0.0.1:5101",
  shipping: "http://127.0.0.1:5102",
  mail: "http://127.0.0.1:5103",
};

describe("legacyJob.command", () => {
  const run = { orderId: "ord_1", services: URLS, dbPath: "runs/shop.db" };

  it("runs the real legacy worker script", () => {
    assert.match(LEGACY_WORKER_SCRIPT, /shop[\\/]worker\.ts$/);
    assert.ok(existsSync(LEGACY_WORKER_SCRIPT));
    assert.deepEqual(legacyJob.command(run), { args: [LEGACY_WORKER_SCRIPT], env: legacyWorkerEnv(run) });
  });

  it("points the worker at this run's database and services, for one pass with tagged charges", () => {
    assert.deepEqual(workerConfigFromEnv(legacyWorkerEnv(run)), {
      dbPath: "runs/shop.db",
      urls: URLS,
      pollMs: DEFAULT_POLL_MS,
      once: true,
      tagCharges: true,
    });
  });
});

describe("legacyJob.restart", () => {
  let fixture: ShopFixture;

  beforeEach(async () => {
    fixture = await startShopFixture();
  });

  afterEach(async () => {
    resetClock();
    await fixture.close();
  });

  it("requeues the stuck order and runs the whole job again", async () => {
    // The job's process died after reserving stock, long ago.
    setClock(fixedClock("2020-01-01T00:00:00.000Z"));
    insertOrder(fixture.db, {
      id: "ord_1",
      customer: "cus_ada",
      sku: "SKU-MUG",
      quantity: 1,
      amountCents: 1299,
      address: "London",
    });
    setStatus(fixture.db, "ord_1", "PROCESSING");
    resetClock();
    await fixture.clients.inventory.reserve({ order_id: "ord_1", sku: "SKU-MUG", quantity: 1 });

    const logs: LogEntry[] = [];
    await legacyJob.restart({
      orderId: "ord_1",
      services: fixture.urls,
      dbPath: fixture.dbPath,
      plan: { jobId: "legacy", point: "after-reserve", seed: 1 },
      db: fixture.db,
      clients: fixture.clients,
      log: (entry) => logs.push(entry),
    });

    assert.equal(getOrder(fixture.db, "ord_1")?.status, "DONE");
    assert.equal(listEvents(fixture.db, "ord_1")[0]?.actor, RETRY_ACTOR);
    assert.equal((await fixture.clients.inventory.listReservations("ord_1")).length, 2);
    assert.equal((await fixture.clients.payments.listCharges({ order_id: "ord_1" })).length, 1);
    assert.deepEqual(
      logs.map((entry) => [entry.event, entry.order_id, entry.status]),
      [["order_finished", "ord_1", "DONE"]],
    );
  });
});

describe("the Omega jobs' commands", () => {
  const run = { orderId: "ord_1", services: URLS, dbPath: "runs/shop.db" };

  it("runs each port's own script on the one order", () => {
    assert.match(NAIVE_OMEGA_SCRIPT, /shop[\\/]jobs[\\/]durable[\\/]fulfil-order\.naive\.ts$/);
    assert.match(AFTERLIFE_OMEGA_SCRIPT, /shop[\\/]jobs[\\/]durable[\\/]fulfil-order\.ts$/);
    assert.ok(existsSync(NAIVE_OMEGA_SCRIPT));
    assert.ok(existsSync(AFTERLIFE_OMEGA_SCRIPT));
    assert.deepEqual(naiveOmegaJob.command(run), { args: [NAIVE_OMEGA_SCRIPT], env: durableJobEnv(run) });
    assert.deepEqual(afterlifeOmegaJob.command(run), { args: [AFTERLIFE_OMEGA_SCRIPT], env: durableJobEnv(run) });
  });

  it("points a port at this run's database, services, order and durable folder", () => {
    assert.deepEqual(durableJobConfigFromEnv(durableJobEnv(run)), {
      dbPath: "runs/shop.db",
      urls: URLS,
      orderId: "ord_1",
      dir: durableDirFor("runs/shop.db"),
    });
    assert.deepEqual(legacyWorkerEnv(run), { ...shopEnv(run), WORKER_ONCE: "true", LEGACY_TAG_CHARGES: "true" });
  });
});

describe("MATRIX_JOBS and jobNamed", () => {
  it("lists the three columns in order and finds each by name", () => {
    assert.deepEqual(
      MATRIX_JOBS.map((job) => job.name),
      ["legacy", "naive-omega", "afterlife-omega"],
    );
    for (const job of MATRIX_JOBS) {
      assert.equal(jobNamed(job.name), job);
    }
    assert.throws(() => jobNamed("cron"), /unknown job cron; known jobs: legacy, naive-omega, afterlife-omega/);
  });
});

describe("the Omega jobs' restart paths", () => {
  let fixture: ShopFixture;
  let logs: LogEntry[];

  beforeEach(async () => {
    fixture = await startShopFixture();
    logs = [];
    // The process died before it recorded anything.
    insertOrder(fixture.db, {
      id: "ord_1",
      customer: "cus_ada",
      sku: "SKU-MUG",
      quantity: 1,
      amountCents: 1299,
      address: "London",
      status: "PROCESSING",
    });
  });

  afterEach(async () => {
    await fixture.close();
  });

  function restartRun(): RestartRun {
    return {
      orderId: "ord_1",
      services: fixture.urls,
      dbPath: fixture.dbPath,
      plan: { jobId: "test", point: "after-reserve", seed: 1 },
      db: fixture.db,
      clients: fixture.clients,
      log: (entry) => logs.push(entry),
    };
  }

  it("restarts in the killed process's durable folder, with no crash plan", () => {
    const run = restartRun();
    const ctx = restartContext(run);
    assert.equal(ctx.dir, durableDirFor(fixture.dbPath));
    assert.deepEqual(ctx.crash, { env: {} });
    assert.equal(ctx.db, fixture.db);
    assert.equal(ctx.log, run.log);
  });

  it("naive-omega runs the workflow from the start when no checkpoint was saved", async () => {
    await naiveOmegaJob.restart(restartRun());

    assert.equal(getOrder(fixture.db, "ord_1")?.status, "DONE");
    assert.equal((await fixture.clients.payments.listCharges({ order_id: "ord_1" })).length, 1);
    assert.deepEqual(
      logs.map((entry) => [entry.service, entry.event, entry.status]),
      [[NAIVE_ACTOR, "order_finished", "DONE"]],
    );
  });

  it("afterlife-omega plans from the empty journal, then drives the epoch", async () => {
    await afterlifeOmegaJob.restart(restartRun());

    assert.equal(getOrder(fixture.db, "ord_1")?.status, "DONE");
    assert.equal((await fixture.clients.payments.listCharges({ order_id: "ord_1" })).length, 1);
    assert.deepEqual(
      logs.map((entry) => [entry.service, entry.event, entry.decision ?? entry.status]),
      [
        [SAGA_ACTOR, "recovery_planned", "start"],
        [SAGA_ACTOR, "order_finished", "DONE"],
      ],
    );
  });
});
