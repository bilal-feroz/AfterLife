import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runWithCrash, type CrashJob } from "../../chaos/harness.ts";
import { brokenInvariants, checkInvariants } from "../../chaos/invariants.ts";
import { shopEnv } from "../../chaos/jobs.ts";
import type { LogEntry } from "../../services/kit/http.ts";
import { getOrder, insertOrder, type NewOrder } from "../../shop/db.ts";
import { DURABLE_DIR_ENV, durableDirFor } from "../../shop/jobs/durable/kit.ts";
import { startShopFixture, type ShopFixture } from "../../shop/testing.ts";
import type { Manifest } from "../coroner/manifest.ts";
import {
  DEFAULT_RETRY_MS,
  drain,
  drainConfigFromEnv,
  drainFromEnv,
  RESURRECTOR_QUEUE_ENV,
  RESURRECTOR_RETRY_ENV,
  summarize,
  type DrainSummary,
} from "./drain.ts";
import {
  DEFAULT_LEASE_MS,
  jobPayload,
  MAX_FAILURES,
  openResurrectorQueue,
  queueManifest,
  readJob,
  resurrectJobKey,
  resurrectorQueuePath,
} from "./queue.ts";
import type { ResurrectEntry } from "./resurrect.ts";

const NIGHT = "2026-12-18";

const DRAIN_SCRIPT = fileURLToPath(new URL("./drain.ts", import.meta.url));

const ORDER: NewOrder = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
};

function manifestOf(...entries: ResurrectEntry[]): Pick<Manifest, "night" | "entries"> {
  return {
    night: NIGHT,
    entries: entries.map((entry) => ({ ...entry, reasons: [], evidence: [], explanation: "" })),
  };
}

describe("the queue's jobs", () => {
  it("keys a job by order and night, and keeps it next to the shop database", () => {
    assert.equal(resurrectJobKey("ord_1", NIGHT), "ord_1:2026-12-18");
    assert.throws(() => resurrectJobKey("ord_1", "18/12"), RangeError);
    assert.equal(resurrectorQueuePath(join("runs", "shop.db")), join("runs", "resurrector", "queue.jsonl"));
  });

  it("writes a payload it can read back, and refuses one it did not write", () => {
    const entry: ResurrectEntry = { orderId: "ord_1", class: "RESUME", confirmedSteps: { charge: ["ch_1"] } };
    assert.deepEqual(readJob(jobPayload(NIGHT, entry)), { night: NIGHT, entry });
    assert.throws(() => readJob({ night: NIGHT, orderId: "ord_1", class: "LATER", confirmedSteps: {} }), TypeError);
    assert.throws(() => readJob({ night: NIGHT, orderId: "ord_1", class: "RESUME" }), /confirmedSteps/);
    assert.throws(
      () => readJob({ night: NIGHT, orderId: "ord_1", class: "RESUME", confirmedSteps: { charge: [1] } }),
      /confirmed charge ids/,
    );
  });

  it("reads its settings from the environment", () => {
    const config = drainConfigFromEnv({ SHOP_DB: "runs/shop.db", [RESURRECTOR_RETRY_ENV]: "5" });
    assert.equal(config.queuePath, resurrectorQueuePath("runs/shop.db"));
    assert.equal(config.dir, durableDirFor("runs/shop.db"));
    assert.equal(config.retryInMs, 5);
    assert.equal(drainConfigFromEnv({}).retryInMs, DEFAULT_RETRY_MS);
  });

  it("sums the reports", () => {
    const summary = summarize([
      { orderId: "a", outcome: "resurrected", attempts: 0, duplicateChargesAvoided: 1, duplicateChargesAvoidedCents: 500 },
      { orderId: "b", outcome: "quarantined", attempts: 3, duplicateChargesAvoided: 0, duplicateChargesAvoidedCents: 0 },
      { orderId: "c", outcome: "skipped", attempts: 1, duplicateChargesAvoided: 0, duplicateChargesAvoidedCents: 0 },
    ]);
    assert.equal(summary.runs, 3);
    assert.equal(summary.resurrected, 1);
    assert.equal(summary.deadLettered, 1);
    assert.deepEqual(summary.quarantined, ["b"]);
    assert.equal(summary.duplicateChargesAvoided, 1);
    assert.equal(summary.duplicateChargesAvoidedCents, 500);
  });
});

describe("drain", () => {
  let fixture: ShopFixture;
  let queuePath: string;
  let logs: LogEntry[];

  beforeEach(async () => {
    fixture = await startShopFixture();
    queuePath = join(fixture.dir, "resurrector", "queue.jsonl");
    logs = [];
  });

  afterEach(async () => {
    await fixture.close();
  });

  async function drainOnce(now?: () => number, retryInMs = 0): Promise<DrainSummary> {
    const queue = openResurrectorQueue(queuePath, now === undefined ? {} : { now });
    try {
      return await drain({
        db: fixture.db,
        clients: fixture.clients,
        dir: durableDirFor(fixture.dbPath),
        queue,
        retryInMs,
        crash: { env: {} },
        log: (entry) => logs.push(entry),
      });
    } finally {
      queue.close?.();
    }
  }

  function queue(...entries: ResurrectEntry[]): ReturnType<typeof queueManifest> {
    const opened = openResurrectorQueue(queuePath);
    try {
      return queueManifest(opened, manifestOf(...entries));
    } finally {
      opened.close?.();
    }
  }

  it("runs an entry queued twice only once, and never queues it again tonight once it acted", async () => {
    insertOrder(fixture.db, { ...ORDER, status: "PROCESSING" });
    const entry: ResurrectEntry = { orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} };
    assert.deepEqual(queue(entry), { queued: ["ord_1"], alreadyQueued: [] });
    assert.deepEqual(queue(entry), { queued: [], alreadyQueued: ["ord_1"] });

    const summary = await drainOnce();

    assert.equal(summary.runs, 1);
    assert.equal(summary.resurrected, 1);
    assert.equal(getOrder(fixture.db, "ord_1")?.status, "DONE");
    assert.equal((await fixture.clients.payments.listCharges({ order_id: "ord_1" })).length, 1);
    assert.deepEqual(queue(entry), { queued: [], alreadyQueued: ["ord_1"] });
    assert.equal((await drainOnce()).runs, 0);
  });

  it("skips what waits for a sweep or a person, and lets the next sweep queue it again", async () => {
    insertOrder(fixture.db, { ...ORDER, status: "PROCESSING" });
    queue({ orderId: "ord_1", class: "WAIT_RECHECK", confirmedSteps: {} });

    const summary = await drainOnce();

    assert.equal(summary.skipped, 1);
    assert.equal(getOrder(fixture.db, "ord_1")?.status, "PROCESSING");
    // The next sweep sees the charge after all: the order is queued again, and resumed.
    assert.deepEqual(queue({ orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} }).queued, ["ord_1"]);
    assert.equal((await drainOnce()).resurrected, 1);
  });

  it("dead-letters a job that fails three times and reports it as quarantined", async () => {
    queue({ orderId: "ord_missing", class: "RESUME", confirmedSteps: {} });

    const summary = await drainOnce();

    assert.equal(summary.runs, MAX_FAILURES);
    assert.equal(summary.failed, MAX_FAILURES - 1);
    assert.equal(summary.deadLettered, 1);
    assert.deepEqual(summary.quarantined, ["ord_missing"]);
    assert.match(summary.reports.at(-1)?.error ?? "", /order not found: ord_missing/);
    const opened = openResurrectorQueue(queuePath);
    try {
      assert.deepEqual(
        opened.listDead().map((item) => item.idempotencyKey),
        ["ord_missing:2026-12-18"],
      );
    } finally {
      opened.close?.();
    }
  });

  it("waits to retry a failed job until its backoff has passed", async () => {
    queue({ orderId: "ord_missing", class: "RESUME", confirmedSteps: {} });
    const first = await drainOnce(undefined, 60_000);
    assert.deepEqual([first.runs, first.failed, first.deadLettered], [1, 1, 0]);
  });

  it("drains from environment settings", async () => {
    insertOrder(fixture.db, { ...ORDER, status: "PROCESSING" });
    queue({ orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} });
    const summary = await drainFromEnv(
      { ...shopEnv({ services: fixture.urls, dbPath: fixture.dbPath }), [RESURRECTOR_QUEUE_ENV]: queuePath },
      (entry) => logs.push(entry),
    );
    assert.equal(summary.resurrected, 1);
    assert.ok(logs.some((entry) => entry.event === "drain_finished"));
  });

  it("reads CREW_CONNECT_RETRIES from the environment before it opens anything, and refuses a bad one", async () => {
    await assert.rejects(
      drainFromEnv(
        { ...shopEnv({ services: fixture.urls, dbPath: fixture.dbPath }), [RESURRECTOR_QUEUE_ENV]: queuePath, CREW_CONNECT_RETRIES: "lots" },
        (entry) => logs.push(entry),
      ),
      /CREW_CONNECT_RETRIES must be a non-negative integer/,
    );
    assert.equal(logs.length, 0, "nothing was drained");
  });

  it("SAFE_EXECUTE charges once even when the drain is killed mid-charge and drained again", async () => {
    insertOrder(fixture.db, { ...ORDER, status: "PROCESSING" });
    queue({ orderId: "ord_1", class: "SAFE_EXECUTE", confirmedSteps: {} });
    let summary: DrainSummary | undefined;
    const job: CrashJob = {
      name: "resurrector",
      command: (run) => ({
        args: [DRAIN_SCRIPT],
        env: { ...shopEnv(run), [RESURRECTOR_QUEUE_ENV]: queuePath, [DURABLE_DIR_ENV]: durableDirFor(run.dbPath) },
      }),
      restart: async (run) => {
        // The dead drain's lease has to run out before another drain takes the job.
        const later = (): number => Date.now() + DEFAULT_LEASE_MS + 1000;
        const opened = openResurrectorQueue(queuePath, { now: later });
        try {
          summary = await drain({
            db: run.db,
            clients: run.clients,
            dir: durableDirFor(run.dbPath),
            queue: opened,
            crash: { env: {} },
            log: run.log,
          });
        } finally {
          opened.close?.();
        }
      },
    };

    const run = await runWithCrash({
      job,
      orderId: "ord_1",
      plan: { jobId: "resurrector", point: "after-charge-before-ack", seed: 1 },
      services: fixture.urls,
      dbPath: fixture.dbPath,
      log: () => {},
    });

    assert.equal(run.killed, true, run.stderr);
    assert.equal(run.atKill.charges.length, 1, "the charge happened, but the drain never heard back");
    assert.equal(run.atKill.order?.status, "PROCESSING");
    assert.equal(run.snapshot.order?.status, "DONE");
    assert.deepEqual(
      run.snapshot.charges.map((charge) => charge.id),
      run.atKill.charges.map((charge) => charge.id),
    );
    assert.deepEqual(brokenInvariants(checkInvariants(run.snapshot)), []);
    assert.equal(summary?.resurrected, 1);
    assert.equal(summary?.duplicateChargesAvoided, 1);
    assert.equal(summary?.duplicateChargesAvoidedCents, ORDER.amountCents, "the charge the old fix would have made again");
    assert.equal(summary?.reports[0]?.attempts, 1, "the killed run counts as one failed attempt");
  });
});
