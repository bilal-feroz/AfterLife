import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MATRIX_JOBS } from "../chaos/jobs.ts";
import type { MatrixRow } from "../chaos/matrix.ts";
import type { LogEntry } from "../services/kit/http.ts";
import { getOrder, insertOrder } from "../shop/db.ts";
import { ORDER_ID_ENV } from "../shop/jobs/durable/kit.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import {
  branchCrashJob,
  choosePatient,
  couldNotRun,
  couldNotRunCount,
  CREW_JOBS,
  crewJobNamed,
  isRedCell,
  loadPortRun,
  matrixCommandOf,
  noPatientReason,
  redCount,
  surgeonJob,
  surgeonTriage,
  triageReason,
  type CrewJob,
} from "./jobs.ts";

const REPO_ROOT = join(import.meta.dirname, "..");

function row(job: string, point: MatrixRow["point"], ok: boolean): MatrixRow {
  return {
    job,
    point,
    invariants: [{ name: "charge-at-most-once", ok, detail: ok ? "" : "two live charges" }],
    ok,
    killed: true,
    duplicateChargeCents: ok ? 0 : 9998,
    duplicateShipments: 0,
  };
}

/** A cell that never ran, as the matrix writes one: not ok, not killed, no invariants, and the error that stopped it. */
function notRun(job: string, point: MatrixRow["point"], error = "fetch failed"): MatrixRow {
  return { job, point, invariants: [], ok: false, killed: false, duplicateChargeCents: 0, duplicateShipments: 0, error };
}

const ROWS: MatrixRow[] = [
  row("legacy", "after-reserve", false),
  row("naive-omega", "after-reserve", true),
  row("afterlife-omega", "after-reserve", true),
  row("legacy", "after-charge-before-ack", false),
  row("naive-omega", "after-charge-before-ack", false),
  row("afterlife-omega", "after-charge-before-ack", true),
  row("legacy", "after-shipment-before-ack", false),
  row("naive-omega", "after-shipment-before-ack", false),
  row("afterlife-omega", "after-shipment-before-ack", true),
];

describe("the job registry", () => {
  it("registers every job of the crash matrix, and only naive-omega is operable", () => {
    assert.deepEqual(
      CREW_JOBS.map((job) => job.id),
      MATRIX_JOBS.map((job) => job.name),
    );
    assert.deepEqual(
      CREW_JOBS.filter((job) => job.operable).map((job) => job.id),
      ["naive-omega"],
    );
    for (const job of CREW_JOBS) {
      assert.equal(job.port !== undefined, job.operable, `${job.id}: an operable job, and only one, names its code`);
      assert.equal(job.files.length > 0, job.operable, `${job.id}: an operable job, and only one, names its files`);
      for (const file of job.files) {
        assert.ok(existsSync(join(REPO_ROOT, file)), `${job.id} names ${file}, which does not exist`);
      }
    }
    assert.match(crewJobNamed("legacy").note, /replaced by the AFTERLIFE port, not patched/);
    assert.throws(() => crewJobNamed("cron"), /no registered job is called cron/);
  });

  it("takes the operable job with the most red cells", () => {
    assert.equal(redCount(ROWS, "legacy"), 3);
    assert.equal(redCount(ROWS, "naive-omega"), 2);
    const choice = choosePatient(ROWS);
    assert.equal(choice.status, "chosen");
    assert.equal(choice.status === "chosen" ? choice.job.id : "", "naive-omega");
    assert.equal(choice.status === "chosen" ? choice.red : 0, 2);
  });

  it("counts a cell that could not run apart from a red one", () => {
    const rows = [...ROWS, notRun("legacy", "before-done"), notRun("afterlife-omega", "after-email")];
    assert.equal(redCount(rows, "legacy"), 3, "a cell that could not run is not red");
    assert.equal(couldNotRunCount(rows, "legacy"), 1);
    assert.equal(redCount(rows, "afterlife-omega"), 0);
    assert.equal(couldNotRunCount(rows, "afterlife-omega"), 1);
    assert.equal(couldNotRunCount(rows, "naive-omega"), 0);
    assert.equal(isRedCell(notRun("legacy", "before-done")), false);
    assert.equal(isRedCell(row("legacy", "after-reserve", false)), true);
    assert.equal(isRedCell(row("legacy", "after-reserve", true)), false);
    assert.equal(couldNotRun(notRun("legacy", "before-done")), true);
    assert.equal(couldNotRun(row("legacy", "after-reserve", false)), false);
  });

  it("never hands Tirion a job whose only non-green cells could not run", () => {
    const jobs: CrewJob[] = [
      { id: "a-job", operable: true, note: "", files: ["a.ts"] },
      { id: "b-job", operable: true, note: "", files: ["b.ts"] },
    ];
    // a-job has two cells that could not run and no red one; b-job has one red cell.
    const rows = [notRun("a-job", "after-reserve"), notRun("a-job", "after-email"), row("a-job", "after-charge", true), row("b-job", "after-reserve", false)];
    const choice = choosePatient(rows, jobs);
    assert.equal(choice.status === "chosen" ? choice.job.id : "", "b-job");
    assert.equal(choice.status === "chosen" ? choice.red : 0, 1);

    const onlyNotRun = rows.filter((candidate) => candidate.job === "a-job");
    assert.deepEqual(choosePatient(onlyNotRun, jobs), { status: "none", reason: "no operable job has a red cell" });
    const naiveNotRun = [...ROWS.filter((candidate) => candidate.job !== "naive-omega"), notRun("naive-omega", "after-email")];
    assert.deepEqual(choosePatient(naiveNotRun), {
      status: "none",
      reason: "no operable job has a red cell; legacy is red but not operable: it is replaced by the AFTERLIFE port, not patched",
    });
    const afterlifeNotRun = [notRun("afterlife-omega", "after-email")];
    assert.equal(noPatientReason(afterlifeNotRun), "no operable job has a red cell", "a job that could not run is not called red");
  });

  it("says why an operable job whose only non-green cells could not run was left alone", () => {
    const naive = crewJobNamed("naive-omega");
    assert.equal(triageReason(naive, 0, false, 1), "none of its cells that ran is red; 1 could not run");
    assert.equal(triageReason(naive, 0, false, 2), "none of its cells that ran is red; 2 could not run");
    assert.equal(triageReason(naive, 0, false), "it is green");
    assert.equal(triageReason(naive, 1, false, 1), "another operable job had more red cells");
    assert.equal(triageReason(crewJobNamed("afterlife-omega"), 0, false, 1), "it is the reference port");
    const rows = [
      ...ROWS.filter((candidate) => candidate.job !== "naive-omega"),
      row("naive-omega", "after-reserve", true),
      notRun("naive-omega", "after-email"),
      notRun("afterlife-omega", "after-email"),
    ];
    assert.deepEqual(surgeonTriage(rows), [
      { job: "legacy", red: 3, operated: false, reason: "it is replaced by the AFTERLIFE port, not patched" },
      { job: "afterlife-omega", red: 0, operated: false, reason: "it is the reference port" },
      { job: "naive-omega", red: 0, operated: false, reason: "none of its cells that ran is red; 1 could not run" },
    ]);
  });

  it("gives a tie to the job registered first", () => {
    const jobs: CrewJob[] = [
      { id: "b-job", operable: true, note: "", files: ["b.ts"] },
      { id: "a-job", operable: true, note: "", files: ["a.ts"] },
    ];
    const rows = [row("a-job", "after-reserve", false), row("b-job", "after-reserve", false)];
    const choice = choosePatient(rows, jobs);
    assert.equal(choice.status === "chosen" ? choice.job.id : "", "b-job");
  });

  it("says why there is nobody to operate on", () => {
    const onlyLegacy = ROWS.filter((candidate) => candidate.job !== "naive-omega");
    assert.deepEqual(choosePatient(onlyLegacy), {
      status: "none",
      reason: "no operable job has a red cell; legacy is red but not operable: it is replaced by the AFTERLIFE port, not patched",
    });
    assert.equal(noPatientReason([]), "no operable job has a red cell");
    assert.equal(choosePatient([]).status, "none");
  });

  it("says what the Surgeon decided about every job of the matrix, and why", () => {
    assert.deepEqual(surgeonTriage(ROWS), [
      { job: "legacy", red: 3, operated: false, reason: "it is replaced by the AFTERLIFE port, not patched" },
      { job: "naive-omega", red: 2, operated: true, reason: "it is the operable job with the most red cells" },
      { job: "afterlife-omega", red: 0, operated: false, reason: "it is the reference port" },
    ]);
    const greenNaive = ROWS.map((candidate) => (candidate.job === "naive-omega" ? { ...candidate, ok: true } : candidate));
    assert.deepEqual(surgeonTriage([...greenNaive, row("cron", "after-email", false)]), [
      { job: "legacy", red: 3, operated: false, reason: "it is replaced by the AFTERLIFE port, not patched" },
      { job: "naive-omega", red: 0, operated: false, reason: "it is green" },
      { job: "afterlife-omega", red: 0, operated: false, reason: "it is the reference port" },
      { job: "cron", red: 1, operated: false, reason: "it is not in the crew's job registry" },
    ]);
    const jobs: CrewJob[] = [
      { id: "b-job", operable: true, note: "", files: ["b.ts"] },
      { id: "a-job", operable: true, note: "", files: ["a.ts"] },
    ];
    const rows = [row("a-job", "after-reserve", false), row("b-job", "after-reserve", false), row("b-job", "after-email", false)];
    assert.deepEqual(
      surgeonTriage(rows, jobs).map((entry) => [entry.job, entry.operated, entry.reason]),
      [
        ["a-job", false, "another operable job had more red cells"],
        ["b-job", true, "it is the operable job with the most red cells"],
      ],
    );
  });

  it("hands the Surgeon the job's own rows, its files and how to re-run them", () => {
    const job = surgeonJob(crewJobNamed("naive-omega"), ROWS);
    assert.equal(job.id, "naive-omega");
    assert.deepEqual(job.files, crewJobNamed("naive-omega").files);
    assert.equal(job.rows.length, 3);
    assert.ok(job.rows.every((candidate) => candidate.job === "naive-omega"));
    assert.equal(job.matrixCommand, "MATRIX_JOBS=naive-omega node chaos/matrix-cli.ts");
    assert.equal(matrixCommandOf(crewJobNamed("legacy")), "MATRIX_JOBS=legacy node chaos/matrix-cli.ts");
  });
});

describe("a job's code on a branch", () => {
  let fixture: ShopFixture;

  beforeEach(async () => {
    fixture = await startShopFixture();
  });

  afterEach(() => fixture.close());

  it("loads the port's export from the worktree, and refuses an export that is not there", async () => {
    const script = join(REPO_ROOT, "shop", "jobs", "durable", "fulfil-order.naive.ts");
    assert.equal(typeof (await loadPortRun(script, "fulfilOrderNaive", "1")), "function");
    await assert.rejects(loadPortRun(script, "noSuchExport", "1"), TypeError);
  });

  it("runs the branch's script in a cell, and restarts the order with the branch's export", async () => {
    const job = branchCrashJob(crewJobNamed("naive-omega"), REPO_ROOT, "test-1");
    assert.equal(job.name, "naive-omega");
    const order = {
      id: "ord-branch-1",
      customer: "cus-branch",
      sku: "SKU-LAMP",
      quantity: 2,
      amountCents: 9998,
      address: "12 St James's Square, London",
    };
    const command = job.command({ orderId: order.id, services: fixture.urls, dbPath: fixture.dbPath });
    assert.deepEqual(command.args, [join(REPO_ROOT, "shop", "jobs", "durable", "fulfil-order.naive.ts")]);
    assert.equal(command.env[ORDER_ID_ENV], order.id);
    assert.equal(command.env.SHOP_DB, fixture.dbPath);

    insertOrder(fixture.db, order);
    const logs: LogEntry[] = [];
    await job.restart({
      orderId: order.id,
      services: fixture.urls,
      dbPath: fixture.dbPath,
      plan: { jobId: "naive-omega", point: "after-charge", seed: 1 },
      db: fixture.db,
      clients: fixture.clients,
      log: (entry) => {
        logs.push(entry);
      },
    });
    assert.equal(getOrder(fixture.db, order.id)?.status, "DONE");
    assert.deepEqual(logs.at(-1), { service: "naive-omega", event: "order_finished", order_id: order.id, status: "DONE" });
  });

  it("refuses a job that names no code", () => {
    assert.throws(() => branchCrashJob(crewJobNamed("legacy"), REPO_ROOT, "1"), RangeError);
  });
});
