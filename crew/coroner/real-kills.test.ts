// End to end: the real legacy worker, killed with a real SIGKILL at a crash
// point by the chaos harness, leaves an order stuck in PROCESSING, and the
// Coroner classifies it from the evidence that kill left. Nothing restarts the
// job, so every order is still stuck when the sweep runs.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CrashPointName } from "../../chaos/crashpoints.ts";
import { runWithCrash, type CrashJob } from "../../chaos/harness.ts";
import { LEGACY_WORKER_SCRIPT, legacyWorkerEnv } from "../../chaos/jobs.ts";
import type { Snapshot } from "../../chaos/snapshot.ts";
import { insertOrder } from "../../shop/db.ts";
import { retryStuckOrders } from "../../shop/jobs/legacy/retry-stuck.ts";
import { startShopFixture, type ShopFixture } from "../../shop/testing.ts";
import { coronerModel } from "./explain.ts";
import { writeManifest, type Manifest, type ManifestEntry } from "./manifest.ts";
import type { ConfirmedSteps, CoronerClass, ProvenStep } from "./rules.ts";
import { sweep } from "./sweep.ts";

const NIGHT = "2026-12-18";

/** What a kill left behind for the order, as the harness's own snapshot counts it. */
type Left = { reservations: number; charges: number; untagged: number; shipments: number };

type KillCase = {
  orderId: string;
  /** Whether the legacy job tags its charge with the order id (`LEGACY_TAG_CHARGES`). */
  tagCharges: boolean;
  /** One kill per point, in order. Between kills the legacy retry requeues the order. */
  points: readonly CrashPointName[];
  left: Left;
  class: CoronerClass;
  confirmed: readonly ProvenStep[];
  /** Text one of the Coroner's reasons must contain, built from what the kill left. */
  reason(atKill: Snapshot): string;
};

function idAt(records: readonly { id: string }[], index: number): string {
  const record = records[index];
  assert.ok(record !== undefined, `the kill left no record at index ${index}`);
  return record.id;
}

function ids(records: readonly { id: string }[]): string[] {
  return records.map((record) => record.id);
}

const CASES: readonly KillCase[] = [
  {
    // First, while it is the only order in the database: the legacy retry
    // requeues every stuck order, and the worker then takes the oldest.
    orderId: "ord_double",
    tagCharges: true,
    points: ["after-charge", "after-charge"],
    left: { reservations: 2, charges: 2, untagged: 0, shipments: 0 },
    class: "RECONCILE",
    confirmed: ["reserve", "charge"],
    reason: (atKill) => `keep ${idAt(atKill.charges, 0)}, the first; propose refunding ${idAt(atKill.charges, 1)}`,
  },
  {
    orderId: "ord_tagged_after_reserve",
    tagCharges: true,
    points: ["after-reserve"],
    left: { reservations: 1, charges: 0, untagged: 0, shipments: 0 },
    class: "SAFE_EXECUTE",
    confirmed: ["reserve"],
    reason: () => "the consistent list API shows no charge for the order",
  },
  {
    orderId: "ord_tagged_after_charge_before_ack",
    tagCharges: true,
    points: ["after-charge-before-ack"],
    left: { reservations: 1, charges: 1, untagged: 0, shipments: 0 },
    class: "RESUME",
    confirmed: ["reserve", "charge"],
    reason: (atKill) => `confirms exactly one charge for the order: ${idAt(atKill.charges, 0)}`,
  },
  {
    orderId: "ord_tagged_after_shipment",
    tagCharges: true,
    points: ["after-shipment"],
    left: { reservations: 1, charges: 1, untagged: 0, shipments: 1 },
    class: "RESUME",
    confirmed: ["reserve", "charge", "shipment"],
    reason: (atKill) => `shipment ${idAt(atKill.shipments, 0)} is already booked`,
  },
  {
    orderId: "ord_untagged_after_charge",
    tagCharges: false,
    points: ["after-charge"],
    left: { reservations: 1, charges: 0, untagged: 1, shipments: 0 },
    class: "QUARANTINE",
    confirmed: ["reserve"],
    reason: (atKill) => `untagged charge ${idAt(atKill.untaggedCharges, 0)}`,
  },
];

/** The real legacy worker, charges tagged or not. Nothing restarts it, so its order stays stuck. */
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

function leftBy(snapshot: Snapshot): Left {
  return {
    reservations: snapshot.reservations.length,
    charges: snapshot.charges.length,
    untagged: snapshot.untaggedCharges.length,
    shipments: snapshot.shipments.length,
  };
}

/** The confirmed steps `steps`, proved by the ids the kill's snapshot holds. */
function provenBy(snapshot: Snapshot, steps: readonly ProvenStep[]): ConfirmedSteps {
  const records: Readonly<Record<ProvenStep, readonly { id: string }[]>> = {
    reserve: snapshot.reservations,
    charge: snapshot.charges,
    shipment: snapshot.shipments,
    email: snapshot.messages,
  };
  const proven: ConfirmedSteps = {};
  for (const step of steps) {
    proven[step] = ids(records[step]);
  }
  return proven;
}

describe("the Coroner on orders left stuck by real kills", () => {
  let fixture: ShopFixture | undefined;
  let manifest: Manifest;
  const atKill = new Map<string, Snapshot>();
  let seed = 0;

  async function killAt(shop: ShopFixture, testCase: KillCase, point: CrashPointName): Promise<Snapshot> {
    const job = legacyWorker(testCase.tagCharges);
    seed += 1;
    const run = await runWithCrash({
      job,
      orderId: testCase.orderId,
      plan: { jobId: job.name, point, seed },
      services: shop.urls,
      dbPath: shop.dbPath,
      log: () => {},
    });
    assert.equal(run.killed, true, `${testCase.orderId} was not killed at ${point}: ${run.stderr}`);
    return run.atKill;
  }

  async function leaveStuck(shop: ShopFixture, testCase: KillCase): Promise<void> {
    insertOrder(shop.db, {
      id: testCase.orderId,
      customer: `cus_${testCase.orderId}`,
      sku: "SKU-LAMP",
      quantity: 2,
      amountCents: 9998,
      address: "1 Test Street",
    });
    let snapshot: Snapshot | undefined;
    for (const [index, point] of testCase.points.entries()) {
      if (index > 0) {
        // The team's old fix requeues the stuck order, so the next worker charges it again.
        assert.deepEqual(
          retryStuckOrders({ db: shop.db }, 0),
          [testCase.orderId],
          "the legacy retry must find only this order stuck, or it re-runs the others too",
        );
      }
      snapshot = await killAt(shop, testCase, point);
    }
    assert.ok(snapshot !== undefined, `${testCase.orderId} has no crash point`);
    atKill.set(testCase.orderId, snapshot);
  }

  function entryFor(orderId: string): ManifestEntry {
    const entry = manifest.entries.find((candidate) => candidate.orderId === orderId);
    assert.ok(entry !== undefined, `the manifest has no entry for ${orderId}`);
    return entry;
  }

  before(async () => {
    const shop = await startShopFixture();
    fixture = shop;
    for (const testCase of CASES) {
      await leaveStuck(shop, testCase);
    }
    manifest = await sweep({
      db: shop.db,
      clients: shop.clients,
      olderThanMs: 0,
      night: NIGHT,
      model: coronerModel({}),
      log: () => {},
    });
  });

  after(async () => {
    await fixture?.close();
  });

  for (const testCase of CASES) {
    it(`${testCase.orderId}, killed at ${testCase.points.join(" then ")}, is ${testCase.class}`, () => {
      const snapshot = atKill.get(testCase.orderId);
      assert.ok(snapshot !== undefined);
      assert.equal(snapshot.order?.status, "PROCESSING", "the kill left the order stuck");
      assert.deepEqual(leftBy(snapshot), testCase.left);

      const entry = entryFor(testCase.orderId);
      assert.equal(entry.class, testCase.class, entry.reasons.join("\n"));
      assert.deepEqual(entry.confirmedSteps, provenBy(snapshot, testCase.confirmed));
      const expected = testCase.reason(snapshot);
      assert.ok(
        entry.reasons.some((reason) => reason.includes(expected)),
        `no reason contains "${expected}":\n${entry.reasons.join("\n")}`,
      );
    });
  }

  it("lists every stuck order, oldest first, and counts each class", () => {
    assert.deepEqual(
      manifest.entries.map((entry) => entry.orderId),
      CASES.map((testCase) => testCase.orderId),
    );
    assert.deepEqual(manifest.counts, { RESUME: 2, SAFE_EXECUTE: 1, WAIT_RECHECK: 0, RECONCILE: 1, QUARANTINE: 1 });
  });

  it("writes both files of the manifest, with those counts in the Markdown summary", async () => {
    assert.ok(fixture !== undefined);
    const out = join(fixture.dir, "morning");
    const paths = await writeManifest(out, manifest);

    assert.deepEqual(paths, {
      json: join(out, `manifest-${NIGHT}.json`),
      markdown: join(out, `manifest-${NIGHT}.md`),
    });
    assert.deepEqual(JSON.parse(readFileSync(paths.json, "utf8")), manifest);
    const lines = readFileSync(paths.markdown, "utf8").split("\n");
    const summary = `Written by the Coroner at ${manifest.generatedAt}. 5 stuck orders: RESUME 2, SAFE_EXECUTE 1, WAIT_RECHECK 0, RECONCILE 1, QUARANTINE 1.`;
    assert.ok(lines.includes(summary), `no summary line "${summary}" in:\n${lines.join("\n")}`);
    for (const testCase of CASES) {
      assert.ok(lines.includes(`## ${testCase.orderId}: ${testCase.class}`), testCase.orderId);
    }
  });
});
