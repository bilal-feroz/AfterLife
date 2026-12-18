import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceUrls } from "../services/start-all.ts";
import type { Charge } from "../services/payments/client.ts";
import type { Shipment } from "../shop/clients.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import type { CrashPointName } from "./crashpoints.ts";
import type { CrashJob } from "./harness.ts";
import { brokenInvariants } from "./invariants.ts";
import { afterlifeOmegaJob, legacyJob, naiveOmegaJob } from "./jobs.ts";
import {
  cellName,
  cellOrder,
  duplicateChargeCents,
  duplicateShipments,
  MATRIX_ORDER,
  redPoints,
  runCell,
  runMatrix,
  type MatrixRow,
} from "./matrix.ts";
import type { Snapshot } from "./snapshot.ts";

const NOWHERE: ServiceUrls = {
  payments: "http://127.0.0.1:9",
  inventory: "http://127.0.0.1:9",
  shipping: "http://127.0.0.1:9",
  mail: "http://127.0.0.1:9",
};

function charge(id: string, status: Charge["status"], amountCents: number): Charge {
  return {
    id,
    amount_cents: amountCents,
    customer: "cus_ada",
    metadata: { order_id: "ord_1" },
    status,
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

function shipment(id: string, status: Shipment["status"]): Shipment {
  return {
    id,
    order_id: "ord_1",
    address: "London",
    status,
    created_at: "2026-01-01T00:00:00.000Z",
    cancelled_at: null,
  };
}

function snapshotWith(charges: Charge[], shipments: Shipment[] = []): Snapshot {
  return {
    orderId: "ord_1",
    order: null,
    events: [],
    charges,
    untaggedCharges: [],
    reservations: [],
    stock: null,
    shipments,
    messages: [],
  };
}

function row(job: string, point: CrashPointName, ok: boolean): MatrixRow {
  return { job, point, invariants: [], ok, killed: true, duplicateChargeCents: 0, duplicateShipments: 0 };
}

function killedWithoutDuplicates(cell: MatrixRow): boolean {
  return cell.killed && cell.duplicateChargeCents === 0 && cell.duplicateShipments === 0;
}

/** Every cell's point, whether it was green, and why it was red, for a readable failure. */
function summary(rows: readonly MatrixRow[]): string {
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

describe("matrix cells", () => {
  it("names each cell after its job and point, safe as a folder name", () => {
    assert.equal(cellName("naive-omega", "after-charge"), "naive-omega--after-charge");
    assert.equal(cellName("a b/c", "before-done"), "a_b_c--before-done");
  });

  it("gives each cell the same purchase under its own order id and customer", () => {
    assert.deepEqual(cellOrder("legacy", "after-email"), {
      id: "ord-legacy--after-email",
      customer: "cus-legacy--after-email",
      ...MATRIX_ORDER,
    });
    assert.notEqual(cellOrder("legacy", "after-email").id, cellOrder("naive-omega", "after-email").id);
  });

  it("counts what the live charges beyond the first cost", () => {
    assert.equal(duplicateChargeCents(snapshotWith([])), 0);
    assert.equal(duplicateChargeCents(snapshotWith([charge("ch_1", "succeeded", 9998)])), 0);
    assert.equal(
      duplicateChargeCents(
        snapshotWith([
          charge("ch_1", "succeeded", 9998),
          charge("ch_2", "refunded", 9998),
          charge("ch_3", "succeeded", 9998),
          charge("ch_4", "succeeded", 500),
        ]),
      ),
      10498,
    );
  });

  it("counts the live shipments beyond the first", () => {
    assert.equal(duplicateShipments(snapshotWith([])), 0);
    assert.equal(duplicateShipments(snapshotWith([], [shipment("shp_1", "created")])), 0);
    assert.equal(
      duplicateShipments(
        snapshotWith(
          [],
          [shipment("shp_1", "created"), shipment("shp_2", "cancelled"), shipment("shp_3", "created")],
        ),
      ),
      1,
    );
  });

  it("lists the points at which a job is red", () => {
    const rows = [
      row("legacy", "after-reserve", false),
      row("naive-omega", "after-reserve", true),
      row("legacy", "after-charge", false),
      row("naive-omega", "after-charge", false),
    ];
    assert.deepEqual(redPoints(rows, "legacy"), ["after-reserve", "after-charge"]);
    assert.deepEqual(redPoints(rows, "naive-omega"), ["after-charge"]);
    assert.deepEqual(redPoints(rows, "afterlife-omega"), []);
  });

  it("turns a cell that cannot run into a red row with the reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "afterlife-matrix-"));
    try {
      const sleeper: CrashJob = {
        name: "sleeper",
        command: () => ({ args: ["-e", "setInterval(() => {}, 1000)"], env: {} }),
        restart: async () => {},
      };
      const cell = await runCell(
        { jobs: [sleeper], points: ["after-reserve"], services: NOWHERE, dir, timeoutMs: 300, log: () => {} },
        sleeper,
        "after-reserve",
      );
      assert.deepEqual(
        { ...cell, error: undefined },
        { ...row("sleeper", "after-reserve", false), killed: false, error: undefined },
      );
      assert.match(cell.error ?? "", /did not reach its crash point within 300 ms/);
      assert.ok(existsSync(join(dir, "sleeper--after-reserve", "shop.db")));
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

// Real kills. The full matrix (every job at every point) is `node chaos/matrix-cli.ts`;
// here each job runs at the points that show its column's shape, to keep CI fast.
// The legacy job is also killed at every point in harness.test.ts.
describe("runMatrix with real kills", () => {
  let fixture: ShopFixture;

  before(async () => {
    fixture = await startShopFixture();
  });

  after(async () => {
    await fixture.close();
  });

  function run(job: CrashJob, points: readonly CrashPointName[]): Promise<MatrixRow[]> {
    return runMatrix({ jobs: [job], points, services: fixture.urls, dir: join(fixture.dir, "cells"), log: () => {} });
  }

  it("legacy is red at several points, and double-charges when the charge's reply is lost", async () => {
    const rows = await run(legacyJob, ["after-reserve", "after-charge-before-ack"]);

    assert.deepEqual(redPoints(rows, "legacy"), ["after-reserve", "after-charge-before-ack"], summary(rows));
    assert.ok(rows.every((cell) => cell.killed), summary(rows));
    assert.deepEqual(brokenInvariants(rows[0]?.invariants ?? []), ["stock-conserved"]);
    assert.deepEqual(brokenInvariants(rows[1]?.invariants ?? []), ["charge-at-most-once", "stock-conserved"]);
    assert.equal(rows[1]?.duplicateChargeCents, MATRIX_ORDER.amountCents);
    assert.deepEqual(
      rows.map((cell) => cell.duplicateShipments),
      [0, 0],
    );
  });

  it("naive-omega is red only where an effect lands before its checkpoint: it charges or ships twice", async () => {
    const rows = await run(naiveOmegaJob, [
      "after-reserve",
      "after-charge-before-ack",
      "after-charge",
      "after-shipment-before-ack",
    ]);

    assert.deepEqual(
      redPoints(rows, "naive-omega"),
      ["after-charge-before-ack", "after-shipment-before-ack"],
      summary(rows),
    );
    assert.ok(rows.every((cell) => cell.killed), summary(rows));
    assert.deepEqual(brokenInvariants(rows[1]?.invariants ?? []), ["charge-at-most-once"]);
    assert.deepEqual(brokenInvariants(rows[3]?.invariants ?? []), ["ship-at-most-once"]);
    assert.deepEqual(
      rows.map((cell) => cell.duplicateChargeCents),
      [0, MATRIX_ORDER.amountCents, 0, 0],
    );
    assert.deepEqual(
      rows.map((cell) => cell.duplicateShipments),
      [0, 0, 0, 1],
    );
  });

  it("afterlife-omega is green up to the shipment, lost replies included", async () => {
    const rows = await run(afterlifeOmegaJob, [
      "after-reserve",
      "after-charge-before-ack",
      "after-charge",
      "after-shipment-before-ack",
    ]);

    assert.deepEqual(redPoints(rows, "afterlife-omega"), [], summary(rows));
    assert.ok(rows.every(killedWithoutDuplicates), summary(rows));
  });

  it("afterlife-omega is green from the shipment to the end", async () => {
    const rows = await run(afterlifeOmegaJob, ["after-shipment", "after-email", "before-done"]);

    assert.deepEqual(redPoints(rows, "afterlife-omega"), [], summary(rows));
    assert.ok(rows.every(killedWithoutDuplicates), summary(rows));
  });
});
