import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { LogEntry } from "../services/kit/http.ts";
import { fixedClock, resetClock, setClock } from "../shop/clock.ts";
import { getOrder, insertOrder, listEvents, setStatus } from "../shop/db.ts";
import { RETRY_ACTOR } from "../shop/jobs/legacy/retry-stuck.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import { DEFAULT_POLL_MS, workerConfigFromEnv } from "../shop/worker.ts";
import { legacyJob, legacyWorkerEnv, LEGACY_WORKER_SCRIPT } from "./jobs.ts";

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
