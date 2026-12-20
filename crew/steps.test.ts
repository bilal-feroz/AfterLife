import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CRASH_POINTS } from "../chaos/crashpoints.ts";
import { jobNamed } from "../chaos/jobs.ts";
import type { MatrixRow } from "../chaos/matrix.ts";
import { getOrder, insertOrder, setStatus } from "../shop/db.ts";
import { resetClock, setClock } from "../shop/clock.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import { DEFAULT_SHOP_DB } from "../shop/worker.ts";
import { checkMatrix, checkResurrection, factDirs, gatherFacts, parseCycleLog } from "./clerk/facts.ts";
import { FIXTURE_NIGHT, writeFixtureNight } from "./clerk/testing.ts";
import { coronerModel } from "./coroner/explain.ts";
import { DEFAULT_STUCK_AFTER_MS } from "./coroner/sweep.ts";
import { STAND_IN_CHECK, type GateCi } from "./gatekeeper/ci.ts";
import type { RunMatrix } from "./gatekeeper/gate.ts";
import { gateRecordsDir, keylessHands, keylessPaths, readPullRequests, remoteHead, type Hands } from "./keyless.ts";
import { nightStateDir } from "./night.ts";
import { execCommand, mustSucceed } from "./surgeon/exec.ts";
import {
  couldNotRunByJob,
  gatePlanOf,
  gateStep,
  gateSummary,
  matrixPath,
  nightConfigFromEnv,
  nightPorts,
  operateStep,
  operateSummary,
  pointsOf,
  probeStep,
  probeSummary,
  redByJob,
  reportStep,
  resurrectStep,
  resurrectSummary,
  sweepCycle,
  sweepStep,
  sweepSummary,
  type NightConfig,
} from "./steps.ts";

const NIGHT = "2026-12-19";
const MINUTE = 60_000;
const REPO_ROOT = join(import.meta.dirname, "..");
const NAIVE_FILES = ["shop/jobs/durable/fulfil-order.naive.ts", "shop/jobs/durable/fulfil-order.naive.test.ts"];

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

function configFor(root: string, extra: Partial<NightConfig> = {}): NightConfig {
  return {
    ...nightConfigFromEnv({}, root, () => {}),
    coronerModel: coronerModel({}),
    clerkModel: null,
    ...extra,
  };
}

function writeMatrix(root: string, rows: readonly MatrixRow[]): string {
  const path = matrixPath(join(root, "morning"), NIGHT);
  mkdirSync(join(root, "morning"), { recursive: true });
  writeFileSync(path, JSON.stringify(rows));
  return path;
}

function refusedHands(): Promise<Hands> {
  return Promise.reject(new Error("the hands were not needed"));
}

describe("the night's settings", () => {
  it("reads the shop's, the Coroner's and the matrix's settings, with paths from the root", () => {
    const root = resolve("crew-root");
    const config = nightConfigFromEnv({}, root);
    assert.equal(config.mode, "keyless");
    assert.equal(config.stuckAfterMs, DEFAULT_STUCK_AFTER_MS);
    assert.equal(config.shopDb, resolve(root, DEFAULT_SHOP_DB));
    assert.equal(config.morningDir, join(root, "morning"));
    assert.deepEqual(
      config.matrixJobs.map((job) => job.name),
      ["legacy", "naive-omega", "afterlife-omega"],
    );
    assert.deepEqual(config.matrixPoints, [...CRASH_POINTS]);
    assert.equal(config.connectRetry?.retries, 3, "the crew's clients try a dropped connection again 3 times by default");
    assert.equal(nightConfigFromEnv({ CREW_CONNECT_RETRIES: "0" }, root).connectRetry?.retries, 0);
    assert.throws(() => nightConfigFromEnv({ CREW_CONNECT_RETRIES: "lots" }, root), /CREW_CONNECT_RETRIES must be a non-negative integer/);

    const live = nightConfigFromEnv(
      {
        AFTERLIFE_LIVE: "1",
        CORONER_STUCK_AFTER_MS: "60000",
        MATRIX_JOBS: "naive-omega",
        MATRIX_POINTS: "after-charge",
        SHOP_DB: join("data", "shop.db"),
        RESURRECTOR_RETRY_MS: "5",
      },
      root,
    );
    assert.equal(live.mode, "live");
    assert.equal(live.stuckAfterMs, 60_000);
    assert.deepEqual(
      live.matrixJobs.map((job) => job.name),
      ["naive-omega"],
    );
    assert.deepEqual(live.matrixPoints, ["after-charge"]);
    assert.equal(live.shopDb, resolve(root, "data", "shop.db"));
    assert.equal(live.queuePath, resolve(root, "data", "resurrector", "queue.jsonl"));
    assert.equal(live.durableDir, resolve(root, "data", "durable"));
    assert.equal(live.retryInMs, 5);
    assert.throws(() => nightConfigFromEnv({ AFTERLIFE_LIVE: "maybe" }, root), RangeError);
  });
});

describe("the steps' log lines", () => {
  it("says what each step did", () => {
    assert.equal(
      sweepSummary({ entries: [], counts: { RESUME: 0, SAFE_EXECUTE: 0, WAIT_RECHECK: 0, RECONCILE: 0, QUARANTINE: 0 } }),
      "swept the shop: no order is stuck",
    );
    const counts = { RESUME: 1, SAFE_EXECUTE: 0, WAIT_RECHECK: 0, RECONCILE: 0, QUARANTINE: 1 };
    const entry = { orderId: "a", class: "RESUME" as const, reasons: [], confirmedSteps: {}, evidence: [], explanation: "" };
    assert.equal(
      sweepSummary({ entries: [entry, { ...entry, class: "QUARANTINE" }], counts }),
      "swept the shop: 2 orders in the Recovery Manifest (RESUME 1, QUARANTINE 1)",
    );
    assert.equal(
      resurrectSummary({ resurrected: 2, byClass: { RESUME: 2 }, skipped: 1, failed: 0, deadLettered: 0, moneyProtectedCents: 9998 }),
      "resurrected 2 orders (RESUME 2); skipped 1, failed 0, dead-lettered 0; $99.98 of duplicate charges avoided",
    );
    assert.equal(
      resurrectSummary({ resurrected: 0, byClass: {}, skipped: 0, failed: 0, deadLettered: 0, moneyProtectedCents: 0 }),
      "resurrected 0 orders; skipped 0, failed 0, dead-lettered 0; $0.00 of duplicate charges avoided",
    );
    assert.deepEqual(redByJob(ROWS), { legacy: 3, "naive-omega": 2, "afterlife-omega": 0 });
    assert.equal(
      probeSummary(ROWS),
      "ran 9 crash cells: legacy red at 3 crash points, naive-omega red at 2 crash points, afterlife-omega green",
    );
    assert.equal(probeSummary([]), "ran 0 crash cells");
    // Cells that could not run, as the night of 2026-12-20 had: named apart from the red ones, and never counted red.
    const notRun = (job: string, point: MatrixRow["point"]): MatrixRow => ({
      job,
      point,
      invariants: [],
      ok: false,
      killed: false,
      duplicateChargeCents: 0,
      duplicateShipments: 0,
      error: "fetch failed",
    });
    const withNotRun = [...ROWS, notRun("legacy", "before-done"), notRun("afterlife-omega", "after-email")];
    assert.equal(
      probeSummary(withNotRun),
      "ran 11 crash cells: legacy red at 3 crash points and 1 could not run, naive-omega red at 2 crash points, afterlife-omega green and 1 could not run",
    );
    assert.deepEqual(redByJob(withNotRun), { legacy: 3, "naive-omega": 2, "afterlife-omega": 0 });
    assert.deepEqual(couldNotRunByJob(withNotRun), { legacy: 1, "naive-omega": 0, "afterlife-omega": 1 });
    assert.deepEqual(couldNotRunByJob(ROWS), { legacy: 0, "naive-omega": 0, "afterlife-omega": 0 });
    assert.equal(probeSummary([notRun("legacy", "before-done")]), "ran 1 crash cell: legacy green and 1 could not run");
    assert.equal(
      operateSummary("naive-omega", 1, { branch: "night/x/naive-omega", prNumber: 4, outcome: { status: "completed" } }),
      "handed naive-omega (red at 1 crash point) to Tirion, who ended completed; opened pull request #4 from night/x/naive-omega",
    );
    assert.match(
      operateSummary("naive-omega", 2, { branch: "b", prNumber: null, outcome: { status: "failed" } }),
      /changed nothing, so no pull request was opened$/,
    );
    assert.equal(
      gateSummary({ status: "merged", pr: 4, round: 1, reason: "all green" }),
      "pull request #4 merged in round 1: all green",
    );
    const red = "CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues";
    const green = "CI passed (test), quality gate OK, crash matrix green, no blocking new issues";
    assert.equal(
      gateSummary({
        status: "ready-for-human",
        pr: 9,
        round: 2,
        reason: `${green}; AFTERLIFE_MERGE=human leaves the merge to a person (label ready-for-human)`,
        verdicts: [`red in round 1: ${red}`, `green in round 2: ${green}`],
      }),
      `pull request #9 ready-for-human in round 2: ${green}; AFTERLIFE_MERGE=human leaves the merge to a person (label ready-for-human); before that, red in round 1: ${red}`,
    );
  });
});

describe("what the Gatekeeper takes from the Surgeon", () => {
  it("judges an operation's pull request, skips with the reason when there is none, and refuses anything else", () => {
    assert.deepEqual(gatePlanOf({ status: "skipped", reason: "no operable job has a red cell" }), {
      status: "skip",
      reason: "the Surgeon did not operate: no operable job has a red cell",
    });
    assert.deepEqual(gatePlanOf({ status: "operated", prNumber: null, outcome: "failed" }), {
      status: "skip",
      reason: "the Surgeon opened no pull request: Tirion ended failed and changed nothing",
    });
    assert.deepEqual(
      gatePlanOf({ status: "operated", prNumber: 3, sessionId: "sess_1", job: "naive-omega", matrix: "m.json", costUsd: 1 }),
      { status: "gate", pr: 3, sessionId: "sess_1", job: "naive-omega", matrix: "m.json" },
    );
    assert.throws(() => gatePlanOf({ status: "operated", prNumber: 0, sessionId: "s", job: "j", matrix: "m" }), TypeError);
    assert.throws(() => gatePlanOf({ summary: "?" }), TypeError);
  });

  it("re-runs the job at the points it was probed at tonight, in crash-point order", () => {
    assert.deepEqual(pointsOf(ROWS, "naive-omega", CRASH_POINTS), [
      "after-reserve",
      "after-charge-before-ack",
      "after-shipment-before-ack",
    ]);
    assert.deepEqual(pointsOf(ROWS, "cron", ["after-email"]), ["after-email"]);
  });
});

describe("sweep and resurrect against a shop", () => {
  const START = Date.UTC(2026, 11, 19, 3, 0, 0);
  let fixture: ShopFixture;
  let root: string;
  let nowMs: number;
  let config: NightConfig;

  beforeEach(async () => {
    nowMs = START;
    setClock(() => new Date(nowMs));
    fixture = await startShopFixture();
    root = mkdtempSync(join(tmpdir(), "afterlife-steps-shop-"));
    config = configFor(root, {
      shopDb: fixture.dbPath,
      urls: fixture.urls,
      durableDir: join(fixture.dir, "durable"),
      queuePath: join(fixture.dir, "resurrector", "queue.jsonl"),
      retryInMs: 0,
      stuckAfterMs: 5 * MINUTE,
    });
  });

  afterEach(async () => {
    await fixture.close();
    resetClock();
    rmSync(root, { recursive: true, force: true });
  });

  it("writes the manifest, resurrects what it lists, writes the Night Clerk's summary, and does nothing twice", async () => {
    nowMs = START - 10 * MINUTE;
    insertOrder(fixture.db, {
      id: "ord_safe",
      customer: "cus_alan",
      sku: "SKU-LAMP",
      quantity: 1,
      amountCents: 4999,
      address: "1 Main Street",
    });
    setStatus(fixture.db, "ord_safe", "PROCESSING");
    nowMs = START;
    await fixture.clients.inventory.reserve({ order_id: "ord_safe", sku: "SKU-LAMP", quantity: 1 });

    const swept = await sweepStep(config, NIGHT);
    assert.equal(swept.manifest, join(root, "morning", `manifest-${NIGHT}.json`));
    assert.ok(existsSync(String(swept.markdown)));
    assert.equal(swept.entries, 1);
    assert.equal(swept.summary, "swept the shop: 1 order in the Recovery Manifest (SAFE_EXECUTE 1)");
    assert.equal(swept.stuckAfterMs, 5 * MINUTE, "the sweep's line says when an order counts as stuck");

    const resurrected = await resurrectStep(config, NIGHT, String(swept.manifest));
    assert.equal(resurrected.queued, 1);
    assert.equal(resurrected.resurrected, 1);
    assert.deepEqual(resurrected.byClass, { SAFE_EXECUTE: 1 });
    assert.equal(getOrder(fixture.db, "ord_safe")?.status, "DONE");
    const facts = JSON.parse(readFileSync(String(resurrected.facts), "utf8")) as unknown;
    assert.equal(resurrected.facts, join(root, "morning", `resurrect-${NIGHT}.json`));
    assert.equal(checkResurrection(facts).ok, true);

    const again = await resurrectStep(config, NIGHT, String(swept.manifest));
    assert.equal(again.queued, 0);
    assert.equal(again.alreadyQueued, 1);
    assert.equal(again.resurrected, 0);
    assert.equal((await fixture.clients.payments.listCharges({ order_id: "ord_safe" })).length, 1);
  });

  it("runs the scheduler's sweep-and-resurrect cycle on an empty shop", async () => {
    const cycle = await sweepCycle(config, NIGHT);
    assert.equal(cycle.sweep.summary, "swept the shop: no order is stuck");
    assert.equal(cycle.resurrect.resurrected, 0);
    assert.equal(cycle.resurrect.queued, 0);
    assert.equal(cycle.resurrect.cycles, join(root, "morning", `resurrect-cycles-${NIGHT}.jsonl`));
  });

  it("records each cycle as a line of the night's cycles, leaves the night's own summary alone, and keeps its quarantines for the report", async () => {
    const order = { sku: "SKU-LAMP", quantity: 1, amountCents: 4999, address: "1 Main Street" };
    // Placed long ago: the payment service stamps its charge with the real clock, which must not be older than the order.
    nowMs = Date.UTC(2020, 0, 1);
    insertOrder(fixture.db, { id: "ord_doubt", customer: "cus_grace", ...order });
    setStatus(fixture.db, "ord_doubt", "PROCESSING");
    nowMs = START - 10 * MINUTE;
    insertOrder(fixture.db, { id: "ord_safe", customer: "cus_alan", ...order });
    setStatus(fixture.db, "ord_safe", "PROCESSING");
    nowMs = START;
    await fixture.clients.inventory.reserve({ order_id: "ord_safe", sku: "SKU-LAMP", quantity: 1 });
    // A charge with the right customer and amount but no order id: nobody can prove whose it is.
    await fixture.clients.payments.createCharge({ amount_cents: 4999, customer: "cus_grace" });

    const first = await sweepCycle(config, NIGHT, () => "2026-12-18T23:30:00.000Z");
    assert.equal(first.resurrect.resurrected, 1);
    assert.equal(first.resurrect.purgatory, 1);
    const second = await sweepCycle(config, NIGHT, () => "2026-12-19T00:30:00.000Z");
    assert.equal(second.resurrect.resurrected, 0);
    assert.equal(existsSync(join(root, "morning", `resurrect-${NIGHT}.json`)), false, "the night's own summary is its resurrect step's");

    const path = String(first.resurrect.cycles);
    const cycles = parseCycleLog(path, readFileSync(path, "utf8"));
    assert.equal(cycles.unreadableLines, 0);
    assert.deepEqual(
      cycles.records.map((record) => [record.at, record.resurrected, record.byClass, record.purgatory.map((entry) => [entry.orderId, entry.class])]),
      [
        ["2026-12-18T23:30:00.000Z", 1, { SAFE_EXECUTE: 1 }, [["ord_doubt", "QUARANTINE"]]],
        ["2026-12-19T00:30:00.000Z", 0, {}, [["ord_doubt", "QUARANTINE"]]],
      ],
    );
    // Both cycles left ord_doubt alone: each records it by id.
    assert.deepEqual(
      cycles.records.map((record) => [record.skipped, record.orders?.skipped, record.orders?.resurrected]),
      [
        [1, ["ord_doubt"], ["ord_safe"]],
        [1, ["ord_doubt"], []],
      ],
    );

    // A person takes the order in hand before the night's own sweep, so its manifest no longer lists it.
    setStatus(fixture.db, "ord_doubt", "QUARANTINED");
    const swept = await sweepStep(config, NIGHT);
    await resurrectStep(config, NIGHT, String(swept.manifest));
    const facts = await gatherFacts(NIGHT, factDirs(root), 2 * 60 * MINUTE);
    assert.deepEqual(
      facts.purgatory?.map((entry) => [entry.orderId, entry.class]),
      [["ord_doubt", "QUARANTINE"]],
      "an order a cycle quarantined still reaches Purgatory",
    );
    assert.equal(facts.resurrection?.resurrected, 1);
    assert.equal(facts.resurrection?.skipped, 1, "one order left alone, though two cycles left it alone");
    assert.deepEqual(facts.resurrection?.orders?.skipped, ["ord_doubt"]);
    assert.deepEqual(facts.resurrection?.parts?.cycleCount, 2);
    assert.equal(facts.resurrection?.parts?.ownSweep?.resurrected, 0);
  });

  it("refuses a manifest written for another night", async () => {
    const swept = await sweepStep(config, NIGHT);
    await assert.rejects(resurrectStep(config, "2026-12-20", String(swept.manifest)), /written for the night of 2026-12-19/);
  });
});

describe("probe", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-steps-probe-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it("runs the matrix on fresh services, writes tonight's matrix, and reuses it once written", async () => {
    const config = configFor(root, { matrixJobs: [jobNamed("afterlife-omega")], matrixPoints: ["after-charge"] });
    const probed = await probeStep(config, NIGHT);
    assert.equal(probed.matrix, matrixPath(join(root, "morning"), NIGHT));
    assert.equal(probed.cells, 1);
    assert.equal(probed.reused, false);
    assert.deepEqual(probed.red, { "afterlife-omega": 0 });
    const written = checkMatrix(JSON.parse(readFileSync(String(probed.matrix), "utf8")));
    assert.equal(written.ok && written.value[0].point, "after-charge");
    assert.ok(existsSync(join(nightStateDir(root, NIGHT), "matrix", "cells")));

    const again = await probeStep(config, NIGHT);
    assert.equal(again.reused, true);
    assert.equal(again.summary, probed.summary);
  });
});

describe("operate and gate on a keyless night", () => {
  let root: string;
  const git = (cwd: string, args: readonly string[]): Promise<string> => mustSucceed(execCommand, "git", args, { cwd });

  /** A repository holding the naive port as this checkout has it, standing in for the real checkout. */
  async function seedRoot(): Promise<void> {
    await git(root, ["init", "--quiet", "-b", "main"]);
    for (const [key, value] of [
      ["core.autocrlf", "false"],
      ["commit.gpgsign", "false"],
      ["user.name", "Seed"],
      ["user.email", "seed@example.invalid"],
    ]) {
      await git(root, ["config", key, value]);
    }
    for (const file of NAIVE_FILES) {
      mkdirSync(join(root, "shop", "jobs", "durable"), { recursive: true });
      copyFileSync(join(REPO_ROOT, file), join(root, file));
    }
    writeFileSync(join(root, ".gitignore"), ".afterlife/\nmorning/\n");
    await git(root, ["add", "-A"]);
    await git(root, ["commit", "--quiet", "-m", "seed"]);
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "afterlife-steps-keyless-"));
    await seedRoot();
  });

  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it("skips both with the reason when no operable job is red, without making any hands", async () => {
    const config = configFor(root);
    const matrix = writeMatrix(
      root,
      ROWS.filter((candidate) => candidate.job !== "naive-omega"),
    );
    const operated = await operateStep(config, NIGHT, matrix, refusedHands);
    assert.equal(operated.status, "skipped");
    assert.match(String(operated.reason), /legacy is red but not operable: it is replaced by the AFTERLIFE port, not patched/);
    assert.deepEqual(operated.triage, [
      { job: "legacy", red: 3, operated: false, reason: "it is replaced by the AFTERLIFE port, not patched" },
      { job: "afterlife-omega", red: 0, operated: false, reason: "it is the reference port" },
    ]);
    const gated = await gateStep(config, NIGHT, operated, refusedHands);
    assert.equal(gated.status, "skipped");
    assert.match(gated.summary, /^skipped: the Surgeon did not operate: no operable job has a red cell/);
    assert.equal(existsSync(keylessPaths(root, NIGHT).repo), false);
  });

  it("operates in a throwaway clone, opens a pull request on the fake GitHub, and the Gatekeeper merges it", async () => {
    const config = configFor(root);
    const matrix = writeMatrix(root, ROWS);
    const hands = await keylessHands(root, { FAKE_TIRION_COST_MICROS: "250000" }, NIGHT);
    const paths = keylessPaths(root, NIGHT);
    assert.equal(hands.repo, paths.repo);

    const operated = await operateStep(config, NIGHT, matrix, async () => hands);
    const branch = `night/${NIGHT}/naive-omega`;
    assert.equal(operated.status, "operated");
    assert.equal(operated.job, "naive-omega");
    assert.equal(operated.red, 2);
    assert.equal(operated.prNumber, 1);
    assert.equal(operated.outcome, "completed");
    assert.equal(operated.branch, branch);
    assert.equal(operated.costUsd, 0.25);
    assert.equal(operated.costLabel, "Tirion, the Surgeon on naive-omega");
    assert.deepEqual(operated.triage, [
      { job: "legacy", red: 3, operated: false, reason: "it is replaced by the AFTERLIFE port, not patched" },
      { job: "naive-omega", red: 2, operated: true, reason: "it is the operable job with the most red cells" },
      { job: "afterlife-omega", red: 0, operated: false, reason: "it is the reference port" },
    ]);
    assert.deepEqual(
      readPullRequests(paths.github).map((pull) => [pull.number, pull.branch, pull.state]),
      [[1, branch, "OPEN"]],
    );
    assert.notEqual(await remoteHead(execCommand, paths.remote, branch), null);
    for (const file of NAIVE_FILES) {
      assert.equal(readFileSync(join(root, file), "utf8"), readFileSync(join(REPO_ROOT, file), "utf8"), "the real checkout is untouched");
    }
    assert.equal(await git(root, ["branch", "--list", branch]), "", "no branch in the real checkout");

    const runs: string[] = [];
    const greenMatrix: RunMatrix = async (job, branchName) => {
      runs.push(`${job.id}@${branchName}`);
      return [{ job: job.id, point: "after-charge-before-ack", invariants: [], ok: true }];
    };
    // The keyless night's stand-in CI runs the job's tests and the typecheck in the worktree; this seed has neither, so a passing CI stands in.
    assert.ok(hands.ci !== undefined, "a keyless night has a stand-in CI");
    const passingCi: GateCi = {
      look: async (target) => ({ headSha: target.headSha, checks: [{ name: STAND_IN_CHECK, state: "SUCCESS", bucket: "pass", link: "" }] }),
      failedLog: async () => "",
    };
    const gated = await gateStep(config, NIGHT, operated, async () => ({ ...hands, ci: passingCi }), greenMatrix);
    assert.equal(gated.status, "merged");
    assert.equal(gated.ci, `CI passed (${STAND_IN_CHECK})`);
    assert.match(gated.summary, /^pull request #1 merged in round 1: CI passed \(test \(local stand-in\)\), quality gate OK, crash matrix green/);
    assert.equal(gated.pr, 1);
    assert.equal(gated.round, 1);
    assert.deepEqual(runs, [`naive-omega@${branch}`]);
    assert.equal(readPullRequests(paths.github)[0].state, "MERGED");
    assert.ok(existsSync(join(gateRecordsDir(paths.repo), `${NIGHT}-1.json`)));
  });
});

describe("report", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-steps-report-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("gathers the night's facts and writes the Morning Report", async () => {
    writeFixtureNight(root);
    const config = configFor(root, { mode: "live" });
    const reported = await reportStep(config, FIXTURE_NIGHT);
    assert.equal(reported.markdown, join(root, "morning", `${FIXTURE_NIGHT}.md`));
    assert.ok(existsSync(String(reported.markdown)));
    assert.ok(existsSync(String(reported.html)));
    assert.equal(reported.discord, "not-configured");
    assert.match(reported.summary, /^wrote the Morning Report to morning[\\/]2026-12-18\.md$/);
  });

  it("is one of the six ports", () => {
    const ports = nightPorts(configFor(root));
    assert.deepEqual(Object.keys(ports), ["sweep", "resurrect", "probe", "operate", "gate", "report"]);
  });
});
