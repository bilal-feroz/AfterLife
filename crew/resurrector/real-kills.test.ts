// End to end: the real legacy worker, killed with a real SIGKILL at a crash
// point by the chaos harness, leaves orders stuck in PROCESSING. The Coroner
// sweeps them, the Resurrector queues and drains its manifest, and the seven
// invariants are checked afterwards.
//
// One more legacy worker is not killed but left hanging, waiting for the reply
// to its charge, while the Resurrector finishes its order. It then wakes up
// with every service up, and this test asserts what really happens:
// - its status write is refused, because the Resurrector fenced the order, so
//   the order stays DONE under the Resurrector's fence; the legacy retry is
//   refused too;
// - it still books a second shipment and sends a second email, because the
//   fence guards only the shop's own row: the legacy job sends no idempotency
//   key and never looks. That breaks ship-at-most-once, and the test says so;
// - the crew catches it: the Coroner's next sweep looks again at every order
//   the Resurrector finished, and quarantines this one with the second
//   shipment named. The Resurrector never acts on that entry.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { holdToken, type CrashPlan, type CrashPointName } from "../../chaos/crashpoints.ts";
import { childEnv, runWithCrash, type CrashJob } from "../../chaos/harness.ts";
import { brokenInvariants, checkInvariants } from "../../chaos/invariants.ts";
import { LEGACY_WORKER_SCRIPT, legacyWorkerEnv } from "../../chaos/jobs.ts";
import { takeSnapshot, type Snapshot } from "../../chaos/snapshot.ts";
import type { LogEntry } from "../../services/kit/http.ts";
import { waitFor } from "../../services/kit/testing.ts";
import { getOrder, insertOrder, listEvents, setStatus } from "../../shop/db.ts";
import { durableDirFor } from "../../shop/jobs/durable/kit.ts";
import { LEGACY_ACTOR } from "../../shop/jobs/legacy/fulfil-order.ts";
import { retryStuckOrders } from "../../shop/jobs/legacy/retry-stuck.ts";
import { startShopFixture, type ShopFixture } from "../../shop/testing.ts";
import { RESURRECTED_EVENT, RESURRECTOR_ACTOR } from "../actors.ts";
import { coronerModel } from "../coroner/explain.ts";
import type { Manifest, ManifestEntry } from "../coroner/manifest.ts";
import type { CoronerClass } from "../coroner/rules.ts";
import { sweep } from "../coroner/sweep.ts";
import { drain, type DrainSummary } from "./drain.ts";
import { openResurrectorQueue, queueManifest } from "./queue.ts";
import { resurrect, type ResurrectContext } from "./resurrect.ts";

const NIGHT = "2026-12-18";
const AMOUNT_CENTS = 9998;

type KillCase = { orderId: string; tagCharges: boolean; point: CrashPointName; class: CoronerClass };

const KILLED: readonly KillCase[] = [
  { orderId: "ord_after_reserve", tagCharges: true, point: "after-reserve", class: "SAFE_EXECUTE" },
  { orderId: "ord_before_ack", tagCharges: true, point: "after-charge-before-ack", class: "RESUME" },
  { orderId: "ord_after_shipment", tagCharges: true, point: "after-shipment", class: "RESUME" },
  { orderId: "ord_untagged", tagCharges: false, point: "after-charge", class: "QUARANTINE" },
];

const LATE = "ord_late";
const LATE_PLAN: CrashPlan = { jobId: "legacy-late", point: "after-charge-before-ack", seed: 99 };

function legacyWorker(tagCharges: boolean): CrashJob {
  return {
    name: tagCharges ? "legacy" : "legacy-untagged",
    command: (run) => ({
      args: [LEGACY_WORKER_SCRIPT],
      env: { ...legacyWorkerEnv(run), LEGACY_TAG_CHARGES: String(tagCharges) },
    }),
    restart: async () => {},
  };
}

function ids(records: readonly { id: string }[]): string[] {
  return records.map((record) => record.id);
}

describe("the Resurrector on orders left stuck by real kills", () => {
  let fixture: ShopFixture | undefined;
  let queuePath = "";
  let late: ChildProcess | undefined;
  let lateStdout = "";
  let lateExit: number | null = null;
  let manifest: Manifest;
  let summary: DrainSummary;
  /** The late worker's order as the Resurrector left it, before the late worker woke up. */
  let resurrectedLate: Snapshot;
  /** The Coroner's next sweep, after the late worker finished. */
  let aftercareManifest: Manifest;
  const aftercareLogs: LogEntry[] = [];
  const atKill = new Map<string, Snapshot>();
  const afterwards = new Map<string, Snapshot>();

  function placeOrder(shop: ShopFixture, orderId: string): void {
    insertOrder(shop.db, {
      id: orderId,
      customer: `cus_${orderId}`,
      sku: "SKU-LAMP",
      quantity: 2,
      amountCents: AMOUNT_CENTS,
      address: "1 Test Street",
    });
  }

  async function kill(shop: ShopFixture, testCase: KillCase, seed: number): Promise<void> {
    placeOrder(shop, testCase.orderId);
    const job = legacyWorker(testCase.tagCharges);
    const run = await runWithCrash({
      job,
      orderId: testCase.orderId,
      plan: { jobId: job.name, point: testCase.point, seed },
      services: shop.urls,
      dbPath: shop.dbPath,
      log: () => {},
    });
    assert.equal(run.killed, true, `${testCase.orderId} was not killed at ${testCase.point}: ${run.stderr}`);
    atKill.set(testCase.orderId, run.atKill);
  }

  /** A real legacy worker left hanging: payments committed its charge and holds the reply. */
  async function hangLateWorker(shop: ShopFixture): Promise<void> {
    placeOrder(shop, LATE);
    const run = { orderId: LATE, services: shop.urls, dbPath: shop.dbPath };
    const command = { args: [LEGACY_WORKER_SCRIPT], env: legacyWorkerEnv(run) };
    late = spawn(process.execPath, command.args, {
      env: childEnv(process.env, command, LATE_PLAN),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    late.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      lateStdout += chunk;
    });
    late.stderr?.resume();
    await waitFor(async () => (await shop.clients.payments.heldTokens()).includes(holdToken(LATE_PLAN)), 30_000);
    atKill.set(LATE, await takeSnapshot(LATE, shop.db, shop.clients));
  }

  /** Let the late worker hear about its charge, with every service up, and wait for it to finish. */
  async function wakeLateWorker(shop: ShopFixture): Promise<void> {
    assert.ok(late !== undefined);
    const exited = once(late, "close");
    assert.equal(await shop.clients.payments.release(holdToken(LATE_PLAN)), true);
    const [code] = (await exited) as [number | null];
    lateExit = code;
  }

  async function drainManifest(shop: ShopFixture, night: Manifest): Promise<DrainSummary> {
    const queue = openResurrectorQueue(queuePath);
    try {
      queueManifest(queue, night);
      return await drain({
        db: shop.db,
        clients: shop.clients,
        dir: durableDirFor(shop.dbPath),
        queue,
        crash: { env: {} },
        log: () => {},
      });
    } finally {
      queue.close?.();
    }
  }

  before(async () => {
    const shop = await startShopFixture();
    fixture = shop;
    queuePath = join(shop.dir, "resurrector", "queue.jsonl");
    for (const [index, testCase] of KILLED.entries()) {
      await kill(shop, testCase, index + 1);
    }
    await hangLateWorker(shop);
    const sweepOptions = { db: shop.db, clients: shop.clients, olderThanMs: 0, night: NIGHT, model: coronerModel({}) };
    manifest = await sweep({ ...sweepOptions, log: () => {} });
    summary = await drainManifest(shop, manifest);
    resurrectedLate = await takeSnapshot(LATE, shop.db, shop.clients);
    await wakeLateWorker(shop);
    for (const orderId of [...KILLED.map((testCase) => testCase.orderId), LATE]) {
      afterwards.set(orderId, await takeSnapshot(orderId, shop.db, shop.clients));
    }
    aftercareManifest = await sweep({ ...sweepOptions, log: (entry) => aftercareLogs.push(entry) });
  });

  after(async () => {
    late?.kill("SIGKILL");
    await fixture?.close();
  });

  function snapshots(orderId: string): { before: Snapshot; after: Snapshot } {
    const before = atKill.get(orderId);
    const after = afterwards.get(orderId);
    assert.ok(before !== undefined && after !== undefined, `no snapshots for ${orderId}`);
    return { before, after };
  }

  function classOf(orderId: string): CoronerClass | undefined {
    return manifest.entries.find((entry) => entry.orderId === orderId)?.class;
  }

  function aftercareEntry(orderId: string): ManifestEntry {
    const entry = aftercareManifest.entries.find((candidate) => candidate.orderId === orderId);
    assert.ok(entry !== undefined, `the next sweep lists no ${orderId}`);
    return entry;
  }

  function shop(): ShopFixture {
    assert.ok(fixture !== undefined);
    return fixture;
  }

  /** The records `after` holds that `before` did not. */
  function added<T extends { id: string }>(before: readonly T[], after: readonly T[]): T[] {
    const known = new Set(ids(before));
    return after.filter((record) => !known.has(record.id));
  }

  for (const testCase of KILLED.filter((candidate) => candidate.class !== "QUARANTINE")) {
    it(`${testCase.orderId}, killed at ${testCase.point}, is ${testCase.class} and ends DONE with every invariant holding`, () => {
      assert.equal(classOf(testCase.orderId), testCase.class);
      const { before, after } = snapshots(testCase.orderId);
      assert.equal(after.order?.status, "DONE");
      assert.deepEqual(brokenInvariants(checkInvariants(after)), []);
      assert.deepEqual(ids(after.reservations), ids(before.reservations), "the stock already held is reused");
      if (testCase.class === "RESUME") {
        assert.deepEqual(ids(after.charges), ids(before.charges), "no new charge");
      } else {
        assert.equal(after.charges.length, 1);
      }
    });
  }

  it("leaves the quarantined order exactly as the kill left it, for a person", () => {
    assert.equal(classOf("ord_untagged"), "QUARANTINE");
    const { before, after } = snapshots("ord_untagged");
    assert.equal(after.order?.status, "PROCESSING");
    assert.equal(after.order?.fence, 0, "never fenced");
    assert.deepEqual(ids(after.untaggedCharges), ids(before.untaggedCharges));
    assert.deepEqual(ids(after.reservations), ids(before.reservations));
    assert.deepEqual(after.shipments, []);
    assert.deepEqual(brokenInvariants(checkInvariants(after)), ["no-lost-orders"]);
  });

  it("refuses the late legacy worker's status write: the order stays DONE under the Resurrector's fence", () => {
    assert.equal(classOf(LATE), "RESUME");
    const { after } = snapshots(LATE);
    assert.equal(lateExit, 0, lateStdout);
    assert.match(lateStdout, /"order_id":"ord_late","status":"DONE"/, "the late worker believes it finished the order");
    // The legacy job writes DONE just before it records `fulfilled`. Its event is
    // there, and the row is exactly as the Resurrector left it: the write was refused.
    assert.deepEqual(after.order, resurrectedLate.order);
    assert.equal(after.order?.status, "DONE");
    assert.equal(after.order?.fence, 1, "the Resurrector's fence, the only one taken");
    assert.deepEqual(
      listEvents(shop().db, LATE).map((event) => [event.actor, event.event]),
      [
        [RESURRECTOR_ACTOR, "fenced"],
        ["afterlife-omega", "fulfilled"],
        [RESURRECTOR_ACTOR, RESURRECTED_EVENT],
        [LEGACY_ACTOR, "fulfilled"],
      ],
    );
  });

  it("refuses the legacy retry on the fenced order too", () => {
    const { db } = shop();
    const before = getOrder(db, LATE);
    // The write the legacy retry makes, refused under the Resurrector's fence.
    assert.equal(setStatus(db, LATE, "PENDING"), false);
    // The retry itself requeues only the one order nobody fenced: the quarantined
    // one, left for a person. That is the team's old fix, still at work.
    assert.deepEqual(retryStuckOrders({ db }, 0), ["ord_untagged"]);
    assert.deepEqual(getOrder(db, LATE), before);
  });

  it("does not stop the late worker's calls: it books a second shipment and sends a second email", () => {
    const { after } = snapshots(LATE);
    assert.deepEqual(brokenInvariants(checkInvariants(resurrectedLate)), [], "all seven held until it woke up");
    assert.deepEqual(ids(after.charges), ids(resurrectedLate.charges), "no new charge: the Resurrector reused its charge");
    assert.equal(added(resurrectedLate.shipments, after.shipments).length, 1);
    assert.equal(added(resurrectedLate.messages, after.messages).length, 1);
    assert.equal(after.shipments.filter((shipment) => shipment.status === "created").length, 2);
    assert.equal(after.messages.length, 2);
    assert.deepEqual(brokenInvariants(checkInvariants(after)), ["ship-at-most-once"]);
  });

  it("is caught by the Coroner's next sweep: quarantined, with the second shipment and email named", () => {
    const { after } = snapshots(LATE);
    const [shipment] = added(resurrectedLate.shipments, after.shipments);
    const [email] = added(resurrectedLate.messages, after.messages);
    const resurrectedAt = listEvents(shop().db, LATE).find((event) => event.event === RESURRECTED_EVENT)?.at;
    assert.ok(shipment !== undefined && email !== undefined && resurrectedAt !== undefined);

    const entry = aftercareEntry(LATE);
    assert.equal(entry.class, "QUARANTINE");
    assert.deepEqual(entry.aftercare, { resurrectedAt });
    assert.deepEqual(entry.reasons, [
      `a late worker acted after recovery: shipment ${shipment.id} booked at ${shipment.created_at}, after the Resurrector finished at ${resurrectedAt}`,
      `a late worker acted after recovery: email ${email.id} sent at ${email.sent_at}, after the Resurrector finished at ${resurrectedAt}`,
    ]);
    assert.deepEqual(
      aftercareManifest.entries.map((item) => [item.orderId, item.class, item.aftercare !== undefined]),
      [
        ["ord_untagged", "QUARANTINE", false],
        [LATE, "QUARANTINE", true],
      ],
    );
    assert.deepEqual(
      aftercareLogs.filter((line) => line.event === "aftercare_ok").map((line) => line.order_id),
      ["ord_after_reserve", "ord_before_ack", "ord_after_shipment"],
      "the orders no late worker touched pass aftercare",
    );
  });

  it("never acts on an aftercare entry: the night's key is taken, and resurrect skips it", async () => {
    const { db, clients, dbPath } = shop();
    const before = await takeSnapshot(LATE, db, clients);
    const queue = openResurrectorQueue(queuePath);
    try {
      assert.deepEqual(queueManifest(queue, aftercareManifest), { queued: ["ord_untagged"], alreadyQueued: [LATE] });
      const again = await drain({ db, clients, dir: durableDirFor(dbPath), queue, crash: { env: {} }, log: () => {} });
      assert.deepEqual([again.runs, again.skipped, again.resurrected], [1, 1, 0]);
    } finally {
      queue.close?.();
    }
    const ctx: ResurrectContext = { db, clients, dir: durableDirFor(dbPath), night: NIGHT, crash: { env: {} }, log: () => {} };
    const entry = aftercareEntry(LATE);
    assert.equal((await resurrect(entry, ctx)).skipped, true);
    assert.equal((await resurrect({ ...entry, class: "RESUME" }, ctx)).skipped, true, "not PROCESSING: never fenced");
    assert.deepEqual(await takeSnapshot(LATE, db, clients), before);
  });

  it("sums up the drain: four resurrected, one skipped, three duplicate charges avoided", () => {
    assert.equal(summary.runs, 5);
    assert.equal(summary.resurrected, 4);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.deadLettered, 0);
    assert.equal(summary.duplicateChargesAvoided, 3);
    assert.equal(summary.duplicateChargesAvoidedCents, 3 * AMOUNT_CENTS);
  });
});
