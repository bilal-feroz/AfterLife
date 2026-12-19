import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { LIVE_ENV_VARS } from "@future-agi/omega-core/testing";
import { CRASH_POINT_ENV } from "./chaos/crashpoints.ts";
import type { CrashPointKill, CrashPointRun } from "./chaos/harness.ts";
import { INVARIANT_NAMES } from "./chaos/invariants.ts";
import { OUTAGE_JOB_ID, type OutagePlan, type OutageResult } from "./chaos/outage.ts";
import { NIGHT_STEPS, type NightStepId } from "./crew/agents.ts";
import type { NightLogRecord } from "./crew/log.ts";
import { NIGHT_CRASH_ENV, NIGHT_HOLD_ENV } from "./crew/night.ts";
import { execCommand, mustSucceed } from "./crew/surgeon/exec.ts";
import { ROOT } from "./night-shift.ts";
import type { LogEntry } from "./services/kit/http.ts";
import {
  causeStuckOrders,
  chooseHold,
  classifyHeldWait,
  classifyWait,
  CLONE_PREFIX,
  cloneCrash,
  connectionErrorCode,
  countCheckpoints,
  countStepLines,
  COVERAGE_ENV,
  DEFAULT_STUCK_ORDERS,
  DRILL_NAME,
  drillCrewEnv,
  drillOutage,
  drillServicesEnv,
  drillVerdict,
  escapedOutageOf,
  escapeText,
  holdByDefault,
  holdNote,
  isNightStep,
  logLines,
  makeThrowawayClone,
  onStopSignal,
  parseCheckpointLines,
  parseDrillArgs,
  parseNightRecords,
  parseServicesStarted,
  readCheckpointLines,
  readNightRecords,
  removeClone,
  removeLink,
  renderDrillReport,
  requireStep,
  retryRead,
  runDrill,
  setupLines,
  SIGNAL_EXIT_CODE,
  stepEvent,
  stepInside,
  stepLabel,
  stepState,
  stopOnSignal,
  type CheckpointLine,
  type DrillEvidence,
  type DrillReport,
  type EscapedOutage,
  type OrderCheck,
  type OutageTry,
  type ReadRetryNote,
  type SignalStop,
} from "./pull-the-plug.ts";

const NIGHT = "2026-12-19";
const HASH = "0123456789abcdef".repeat(4);

function record(event: string, extra: Record<string, unknown> = {}, role = "crew"): NightLogRecord {
  return { at: `${NIGHT}T03:00:00.000Z`, night: NIGHT, role, event, message: event.replaceAll("_", " "), ...extra };
}

/** The started and finished lines of each step, in order. */
function ran(...steps: NightStepId[]): NightLogRecord[] {
  return steps.flatMap((step) => [record(`${step}_started`), record(`${step}_finished`)]);
}

function resumedAt(step: NightStepId): NightLogRecord {
  const number = NIGHT_STEPS.indexOf(step) + 1;
  return record("night_resumed", { stepId: step, fromStep: number, message: `picked up again from step ${number} of 6` }, "night-shift");
}

function healthy(orderId: string): OrderCheck {
  return { orderId, status: "DONE", results: INVARIANT_NAMES.map((name) => ({ name, ok: true, detail: "holds" })) };
}

function oneEach(): Record<NightStepId, number> {
  return Object.fromEntries(NIGHT_STEPS.map((step) => [step, 1])) as Record<NightStepId, number>;
}

/** A drill that went as it should: killed inside probe, picked up again there, finished. */
function goodEvidence(): DrillEvidence {
  return {
    step: "probe",
    beforeKill: [record("night_started"), ...ran("sweep", "resurrect"), record("probe_started")],
    afterKill: [resumedAt("probe"), ...ran("probe", "operate", "gate", "report"), record("night_finished")],
    checkpoints: oneEach(),
    finishExit: { code: 0, signal: null },
    orders: [healthy("ord-1"), healthy("ord-2")],
  };
}

describe("the drill's arguments", () => {
  it("kills inside probe by default, mid-work, tonight, with three stuck orders, and keeps the clone", () => {
    assert.deepEqual(parseDrillArgs([], `${NIGHT}T23:59:00.000Z`), {
      step: "probe",
      night: NIGHT,
      stuckOrders: DEFAULT_STUCK_ORDERS,
      clean: false,
      hold: false,
    });
  });

  it("reads --step, --night, --stuck and --clean", () => {
    assert.deepEqual(parseDrillArgs(["--step", "gate", "--night", "2026-12-18", "--stuck", "5", "--clean"]), {
      step: "gate",
      night: "2026-12-18",
      stuckOrders: 5,
      clean: true,
      hold: false,
    });
  });

  it("holds the crew at the start of sweep, resurrect and report, and kills probe, operate and gate mid-work, unless told otherwise", () => {
    const held = NIGHT_STEPS.filter((step) => parseDrillArgs(["--step", step]).hold);
    assert.deepEqual(held, ["sweep", "resurrect", "report"]);
    assert.deepEqual(NIGHT_STEPS.filter(holdByDefault), held);
    assert.equal(parseDrillArgs(["--step", "probe", "--hold"]).hold, true);
    assert.equal(parseDrillArgs(["--step", "report", "--no-hold"]).hold, false);
    assert.equal(parseDrillArgs(["--hold"]).step, "probe");
    assert.throws(() => parseDrillArgs(["--hold", "--no-hold"]), /--hold and --no-hold cannot both be given/);
    assert.equal(chooseHold("gate"), false);
    assert.equal(chooseHold("gate", true), true);
    assert.equal(chooseHold("sweep", false, true), false);
    assert.equal(chooseHold("sweep"), true);
  });

  it("refuses a step the night does not have, a night that is not a date, a bad count and anything else", () => {
    assert.throws(() => parseDrillArgs(["--step", "lunch"]), /--step must be one of sweep, resurrect, probe, operate, gate, report/);
    assert.throws(() => parseDrillArgs(["--night", "18/12/2026"]), /night must be YYYY-MM-DD/);
    assert.throws(() => parseDrillArgs(["--stuck", "0"]), RangeError);
    assert.throws(() => parseDrillArgs(["--stuck", "a few"]), RangeError);
    assert.throws(() => parseDrillArgs(["--plug"]));
    assert.throws(() => parseDrillArgs(["probe"]));
    assert.equal(isNightStep("report"), true);
    assert.equal(isNightStep("output"), false);
    assert.equal(requireStep("sweep"), "sweep");
    assert.equal(stepLabel("probe"), "step 3 of 6, probe");
  });
});

describe("reading the night's log back", () => {
  it("keeps the night's records and skips every other line", () => {
    const text = [
      JSON.stringify(record("probe_started")),
      "",
      "not JSON",
      JSON.stringify({ event: "probe_started" }),
      JSON.stringify({ ...record("sweep_started"), night: "2026-12-18" }),
      JSON.stringify(record("probe_finished")),
    ].join("\r\n");
    assert.deepEqual(
      parseNightRecords(text, NIGHT).map((line) => line.event),
      ["probe_started", "probe_finished"],
    );
    assert.equal(parseNightRecords(text).length, 3);
    assert.deepEqual(readNightRecords(join(tmpdir(), "afterlife-no-such-log", "night-shift.jsonl")), []);
  });

  it("knows a step's lines from every other event", () => {
    assert.deepEqual(stepEvent("probe_started"), { step: "probe", kind: "started" });
    assert.deepEqual(stepEvent("gate_skipped"), { step: "gate", kind: "skipped" });
    assert.deepEqual(stepEvent("report_failed"), { step: "report", kind: "failed" });
    for (const other of ["sweep_cycle_started", "night_started", "probe", "probe_exploded", "_started"]) {
      assert.equal(stepEvent(other), undefined, other);
    }
  });

  it("says whether a step is running, over or still to come, and which step the crew is inside", () => {
    assert.equal(stepState([], "probe"), "not-started");
    assert.equal(stepState([record("probe_started")], "probe"), "running");
    assert.equal(stepState([record("probe_started"), record("probe_skipped")], "probe"), "ended");
    assert.equal(
      stepState([record("probe_started"), record("probe_failed"), resumedAt("probe"), record("probe_started")], "probe"),
      "running",
    );
    assert.equal(stepInside([...ran("sweep"), record("resurrect_started")]), "resurrect");
    assert.equal(stepInside([...ran("sweep"), record("resurrect_started"), record("worker_killed", {}, "chaos")]), "resurrect");
    assert.equal(stepInside(ran("sweep", "resurrect")), undefined);
    assert.equal(stepInside([]), undefined);
  });

  it("counts each step's started, finished and failed lines", () => {
    const counts = countStepLines([
      ...ran("sweep"),
      record("resurrect_started"),
      record("resurrect_failed"),
      resumedAt("resurrect"),
      ...ran("resurrect"),
      record("probe_started"),
      record("probe_skipped"),
    ]);
    assert.deepEqual(counts.sweep, { started: 1, finished: 1, failed: 0 });
    assert.deepEqual(counts.resurrect, { started: 2, finished: 1, failed: 1 });
    assert.deepEqual(counts.probe, { started: 1, finished: 1, failed: 0 });
    assert.deepEqual(counts.report, { started: 0, finished: 0, failed: 0 });
  });

  it("waits, with the crew held, until the hold's marker is printed, and then calls it inside", () => {
    const inside = [...ran("sweep", "resurrect", "probe", "operate", "gate"), record("report_started")];
    assert.equal(classifyHeldWait(inside, "report", false, false), undefined, "started, but not yet held");
    assert.equal(classifyHeldWait(inside, "report", false, true), "inside");
    assert.equal(classifyHeldWait(inside, "report", true, true), "crew-exited");
    assert.equal(classifyHeldWait(ran("sweep", "resurrect", "probe", "operate", "gate", "report"), "report", false, false), "ended");
    assert.equal(classifyHeldWait([...ran("sweep"), record("night_failed")], "report", false, false), "night-ended");
    assert.equal(classifyHeldWait(ran("sweep"), "report", false, false), undefined);
  });

  it("tells when the wait for the step is over, and how", () => {
    assert.equal(classifyWait([record("probe_started")], "probe", true), "crew-exited");
    assert.equal(classifyWait([...ran("sweep"), record("probe_started")], "probe", false), "inside");
    assert.equal(classifyWait(ran("sweep", "resurrect", "probe"), "probe", false), "ended");
    assert.equal(classifyWait([...ran("sweep"), record("night_failed")], "probe", false), "night-ended");
    assert.equal(classifyWait(ran("sweep"), "probe", false), undefined);
  });

  it("counts the checkpoints written right after each step", () => {
    const after = (next: string): CheckpointLine => ({ phase: "after_superstep", nextNodeIds: [next] });
    const lines = [
      after("sweep"),
      after("resurrect"),
      after("probe"),
      after("operate"),
      after("gate"),
      after("report"),
      after("output"),
      { phase: "after_superstep", nextNodeIds: [] },
      { phase: "finished", nextNodeIds: [] },
    ];
    const text = [...lines.map((line) => JSON.stringify(line)), "not JSON", JSON.stringify({ phase: "waiting" })].join("\n");
    const parsed = parseCheckpointLines(text);
    assert.equal(parsed.length, lines.length);
    assert.deepEqual(countCheckpoints(parsed), oneEach());
    assert.equal(countCheckpoints([...parsed, after("operate")]).probe, 2, "a probe checkpointed twice counts twice");
    assert.deepEqual(readCheckpointLines(join(tmpdir(), "afterlife-no-such-night", "checkpoints.jsonl")), []);
  });
});

describe("the drill's verdict", () => {
  it("passes a drill killed inside its step that came back there and finished", () => {
    const verdict = drillVerdict(goodEvidence());
    assert.equal(verdict.ok, true, JSON.stringify(verdict.checks));
    assert.deepEqual(
      verdict.checks.map((check) => check.text),
      [
        "the kill landed inside step 3 of 6, probe",
        'the restarted crew said "picked up again from step 3 of 6"',
        "probe was running when it was killed, and ran again after the restart: started twice, finished once",
        "every step before probe ran once: sweep, resurrect",
        "no finished step ran twice: no step has more than one finished line or more than one checkpoint",
        "the night finished: all 6 steps, and the restarted crew exited 0",
        "the seven invariants hold on all 2 resurrected orders (14 checks)",
      ],
    );
  });

  it("fails a kill that landed after the step had finished", () => {
    const evidence: DrillEvidence = {
      ...goodEvidence(),
      beforeKill: [record("night_started"), ...ran("sweep", "resurrect", "probe"), record("operate_started")],
      afterKill: [resumedAt("operate"), ...ran("operate", "gate", "report"), record("night_finished")],
    };
    const verdict = drillVerdict(evidence);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.checks[0].text, "the kill landed inside step 4 of 6, operate, not inside probe");
    assert.equal(verdict.checks[1].ok, false);
    assert.equal(verdict.checks[2].text, "probe started once before the kill and 0 times after it, and finished once");
    const between = drillVerdict({ ...evidence, beforeKill: [...ran("sweep", "resurrect", "probe")] });
    assert.equal(between.checks[0].text, "the kill landed between steps, not inside probe");
  });

  it("fails a night where a finished step ran again", () => {
    const good = goodEvidence();
    const verdict = drillVerdict({
      ...good,
      afterKill: [resumedAt("probe"), ...ran("sweep", "probe", "operate", "gate", "report"), record("night_finished")],
      checkpoints: { ...oneEach(), sweep: 2 },
    });
    assert.equal(verdict.ok, false);
    const failed = verdict.checks.filter((check) => !check.ok).map((check) => check.text);
    assert.deepEqual(failed, [
      "not every step before probe ran once: sweep",
      "a finished step ran again: sweep finished twice with 2 checkpoints",
    ]);
  });

  it("fails without a resume line, or with one at another step", () => {
    const good = goodEvidence();
    const silent = drillVerdict({ ...good, afterKill: good.afterKill.slice(1) });
    assert.deepEqual(silent.checks[1], { ok: false, text: "the restarted crew wrote no resume line" });
    const elsewhere = drillVerdict({ ...good, afterKill: [resumedAt("operate"), ...good.afterKill.slice(1)] });
    assert.equal(elsewhere.checks[1].ok, false);
    assert.match(elsewhere.checks[1].text, /^the restarted crew picked up at operate, not at probe/);
  });

  it("fails a night that did not finish", () => {
    const good = goodEvidence();
    const verdict = drillVerdict({
      ...good,
      afterKill: [resumedAt("probe"), ...ran("probe", "operate", "gate"), record("report_started"), record("report_failed"), record("night_failed")],
      checkpoints: { ...oneEach(), report: 0 },
      finishExit: { code: 1, signal: null },
    });
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.checks[5], {
      ok: false,
      text: 'the night did not finish (the crew ended with exit code 1; its last line: "night failed")',
    });
  });

  it("fails when an invariant is broken on a resurrected order, or when there was nothing to resurrect", () => {
    const good = goodEvidence();
    const broken: OrderCheck = {
      orderId: "ord-2",
      status: "DONE",
      results: INVARIANT_NAMES.map((name) =>
        name === "charge-at-most-once" ? { name, ok: false, detail: "2 live charges: ch_1, ch_2" } : { name, ok: true, detail: "holds" },
      ),
    };
    const verdict = drillVerdict({ ...good, orders: [healthy("ord-1"), broken] });
    assert.deepEqual(verdict.checks[6], {
      ok: false,
      text: "invariants broken: ord-2 charge-at-most-once: 2 live charges: ch_1, ch_2",
    });
    assert.equal(drillVerdict({ ...good, orders: [] }).checks[6].ok, false);
  });

  it("passes a kill inside the first step, which has nothing before it", () => {
    const verdict = drillVerdict({
      ...goodEvidence(),
      step: "sweep",
      beforeKill: [record("night_started"), record("sweep_started")],
      afterKill: [resumedAt("sweep"), ...ran(...NIGHT_STEPS), record("night_finished")],
    });
    assert.equal(verdict.ok, true, JSON.stringify(verdict.checks));
    assert.equal(verdict.checks[3].text, "sweep is the first step: nothing ran before it");
  });
});

describe("the drill's report", () => {
  function reportOf(evidence: DrillEvidence): DrillReport {
    return {
      clone: join(tmpdir(), `${CLONE_PREFIX}abc`),
      commit: "f1eca92",
      night: NIGHT,
      step: evidence.step,
      held: false,
      timeZone: "UTC",
      stuck: [
        { orderId: "ord-1", point: "after-reserve", planHash: HASH },
        { orderId: "ord-2", point: "after-charge", planHash: HASH },
      ],
      escaped: [],
      kill: { pid: 4242, at: `${NIGHT}T03:12:00.000Z`, checkpointsOnDisk: 3 },
      restartPid: 4343,
      beforeKill: [...evidence.beforeKill],
      afterKill: [...evidence.afterKill],
      counts: countStepLines([...evidence.beforeKill, ...evidence.afterKill]),
      checkpoints: { ...evidence.checkpoints },
      orders: [...evidence.orders],
      verdict: drillVerdict(evidence),
    };
  }

  it("shows the lines around the kill, the resume line, the counts, the orders and the verdict", () => {
    const text = renderDrillReport(reportOf(goodEvidence()));
    assert.ok(text.includes("03:00:00  crew  probe started\n  >>> 03:12:00  SIGKILL to the crew's process tree (pid 4242), inside step 3 of 6, probe; 3 checkpoints were on disk"), text);
    assert.ok(text.includes("After the restart (pid 4343):\n  03:00:00  night-shift  picked up again from step 3 of 6"), text);
    assert.ok(text.includes("The resume line:\n  03:00:00  night-shift  picked up again from step 3 of 6"), text);
    assert.match(text, /probe\s+2\s+1\s+1 {3}<- killed inside it, so it ran again/);
    assert.match(text, /sweep\s+1\s+1\s+1\n/);
    assert.ok(text.includes("ord-1 (killed at after-reserve, plan 0123456789ab): now DONE, 7 of 7 invariants hold"), text);
    assert.ok(text.includes("PASS: no finished step ran twice, and the killed step ran again."), text);
    assert.ok(text.includes("[ok]   the kill landed inside step 3 of 6, probe"), text);
    assert.ok(
      text.includes("3 checkpoints were on disk\n      the crew was not held: the kill came as soon as probe's started line was in the log, with the step at work"),
      text,
    );
    assert.doesNotMatch(text, /escaped/, "no outage escaped");
  });

  it("says plainly when the crew was held at the start of the step, and lists the outages that escaped during setup", () => {
    const evidence: DrillEvidence = {
      ...goodEvidence(),
      step: "report",
      beforeKill: [record("night_started"), ...ran("sweep", "resurrect", "probe", "operate", "gate"), record("report_started")],
      afterKill: [resumedAt("report"), ...ran("report"), record("night_finished")],
    };
    const escaped: EscapedOutage = {
      outage: 2,
      point: "after-shipment",
      planHash: HASH,
      orderId: "ord_13_000003",
      status: "FAILED",
      outcome: "order_escaped",
      reason: "fetch failed",
      attempts: 1,
    };
    const text = renderDrillReport({ ...reportOf(evidence), held: true, escaped: [escaped] });
    assert.ok(
      text.includes("the crew was held at the start of report, so the kill lands inside it; the step had done none of its work"),
      text,
    );
    assert.match(text, /report\s+2\s+1\s+1 {3}<- held at its start and killed there, so it ran again/);
    assert.ok(
      text.includes(
        "Outages that escaped during setup, each followed by another at the same crash point:\n  outage 2 escaped: order ord_13_000003 ended FAILED before after-shipment: fetch failed",
      ),
      text,
    );
    assert.ok(text.includes("PASS: no finished step ran twice, and the killed step ran again."), text);
    assert.equal(holdNote("sweep", true), "the crew was held at the start of sweep, so the kill lands inside it; the step had done none of its work");
  });

  it("says FAIL, and which check failed", () => {
    const good = goodEvidence();
    const text = renderDrillReport(reportOf({ ...good, afterKill: good.afterKill.slice(1) }));
    assert.ok(text.includes("\nFAIL:\n"), text);
    assert.ok(text.includes("[FAIL] the restarted crew wrote no resume line"), text);
    assert.ok(text.includes("(none: the restarted crew wrote no resume line)"), text);
  });

  it("writes records as lines of the text log, in the zone it is given", () => {
    assert.deepEqual(logLines([record("probe_started")], "Asia/Kolkata"), ["08:30:00  crew  probe started"]);
  });
});

describe("the drill's children", () => {
  const urls = {
    payments: "http://127.0.0.1:5001",
    inventory: "http://127.0.0.1:5002",
    shipping: "http://127.0.0.1:5003",
    mail: "http://127.0.0.1:5004",
  };

  it("runs a keyless crew on the clone's shop, whatever the judge's environment says", () => {
    const judge: Record<string, string> = {
      AFTERLIFE_LIVE: "1",
      DISCORD_WEBHOOK_URL: "https://discord.example/hook",
      [CRASH_POINT_ENV]: "after-charge",
      [NIGHT_CRASH_ENV]: "after-sweep",
      [NIGHT_HOLD_ENV]: "gate",
      NODE_TEST_CONTEXT: "child-v8",
      [COVERAGE_ENV]: "/tmp/coverage",
      SHOP_DB: "/srv/afterlife/shop.db",
      DURABLE_DIR: "/srv/afterlife/durable",
      RESURRECTOR_QUEUE: "/srv/afterlife/queue.jsonl",
      SERVICES_DATA_DIR: "/srv/afterlife/services",
      MATRIX_OUT_DIR: "/srv/afterlife/morning",
      CORONER_STUCK_AFTER_MS: "1800000",
      MATRIX_POINTS: "after-charge",
      AFTERLIFE_TZ: "Asia/Kolkata",
    };
    for (const name of LIVE_ENV_VARS) {
      judge[name] = "live";
    }
    const env = drillCrewEnv(judge, { dbPath: join("clone", "shop.db"), urls });
    assert.equal(env.AFTERLIFE_LIVE, "0");
    assert.equal(env.CORONER_STUCK_AFTER_MS, "0", "every killed worker is known to be dead");
    assert.equal(env.SHOP_DB, join("clone", "shop.db"));
    assert.equal(env.PAYMENTS_URL, urls.payments);
    assert.equal(env.MAIL_URL, urls.mail);
    assert.equal(env.MATRIX_POINTS, "after-charge");
    assert.equal(env.AFTERLIFE_TZ, "Asia/Kolkata");
    const gone = [
      ...LIVE_ENV_VARS,
      "DISCORD_WEBHOOK_URL",
      CRASH_POINT_ENV,
      NIGHT_CRASH_ENV,
      NIGHT_HOLD_ENV,
      "NODE_TEST_CONTEXT",
      COVERAGE_ENV,
      "DURABLE_DIR",
      "RESURRECTOR_QUEUE",
      "SERVICES_DATA_DIR",
      "MATRIX_OUT_DIR",
    ];
    for (const name of gone.filter((variable) => variable !== "AFTERLIFE_LIVE")) {
      assert.equal(Object.hasOwn(env, name), false, `${name} is not passed on`);
    }
    const held = drillCrewEnv(judge, { dbPath: join("clone", "shop.db"), urls }, "report");
    assert.equal(held[NIGHT_HOLD_ENV], "report", "the drill's own hold, on the crew's first run");
    assert.equal(held.SHOP_DB, join("clone", "shop.db"));
    const services = drillServicesEnv(judge, join("tmp", "clone"));
    assert.equal(Object.hasOwn(services, NIGHT_HOLD_ENV), false);
    assert.equal(services.SERVICES_BASE_PORT, "0");
    assert.equal(services.SERVICES_DATA_DIR, join("tmp", "clone", ".afterlife", "services"));
    assert.equal(Object.hasOwn(services, "SHOP_DB"), false);
  });

  it("reads the services' URLs from their first line, and nothing from any other", () => {
    const line = JSON.stringify({ at: `${NIGHT}T03:00:00.000Z`, event: "services_started", data_dir: "x", services: urls });
    assert.deepEqual(parseServicesStarted(line), urls);
    assert.equal(parseServicesStarted(JSON.stringify({ event: "services_started", services: { ...urls, mail: "" } })), undefined);
    assert.equal(parseServicesStarted(JSON.stringify({ event: "listening", services: urls })), undefined);
    assert.equal(parseServicesStarted("listening on 4100"), undefined);
  });

  it("kills each outage's worker at the next drill point, with nothing else going wrong", () => {
    const plans = [0, 1, 2, 3].map((index) => drillOutage(index));
    assert.deepEqual(
      plans.map((plan) => [plan.index, plan.crash.point, plan.crash.jobId, plan.waitMs, plan.disruption.kind]),
      [
        [0, "after-reserve", OUTAGE_JOB_ID, 0, "none"],
        [1, "after-charge", OUTAGE_JOB_ID, 0, "none"],
        [2, "after-shipment", OUTAGE_JOB_ID, 0, "none"],
        [3, "after-reserve", OUTAGE_JOB_ID, 0, "none"],
      ],
    );
    assert.deepEqual(drillOutage(1), plans[1], "the same index always gives the same plan");
    assert.notEqual(plans[0].crash.seed, plans[3].crash.seed);
    const retry = drillOutage(4, 2);
    assert.deepEqual([retry.index, retry.crash.point], [4, "after-shipment"], "an outage for stuck order 3 kills at its point");
    assert.notEqual(retry.crash.seed, plans[2].crash.seed, "with a plan of its own");
  });

  it("makes the clone's legacy worker the victim, writing no coverage", async () => {
    const runs: CrashPointRun[] = [];
    const killed: CrashPointKill = { killed: true, exit: { code: null, signal: "SIGKILL" }, pid: 7, stderr: "" };
    const crash = cloneCrash(join("tmp", "clone"), async (run) => {
      runs.push(run);
      return killed;
    });
    const plan = drillOutage(0).crash;
    const result = await crash({
      command: { args: [join(ROOT, "shop", "worker.ts"), "--extra"], env: { WORKER_ORDER_ID: "ord-1" } },
      plan,
      services: urls,
      timeoutMs: 1000,
    });
    assert.equal(result, killed);
    assert.deepEqual(runs[0].command.args, [join("tmp", "clone", "shop", "worker.ts"), "--extra"]);
    assert.equal(runs[0].command.env.WORKER_ORDER_ID, "ord-1");
    assert.equal(runs[0].command.env[COVERAGE_ENV], undefined);
    assert.ok(Object.hasOwn(runs[0].command.env, COVERAGE_ENV), "set to undefined, so the harness's own environment cannot fill it in");
    assert.equal(runs[0].plan, plan);
  });
});

describe("the drill's setup: outages until enough orders are stuck", () => {
  type Plan = { order?: OutageResult["order"]; error?: string; attempts?: number };

  /** Answers each outage with the next of `plans`, and records every outage it was asked for. */
  function scripted(plans: readonly Plan[]): { tried: OutagePlan[]; tryOutage: OutageTry } {
    const tried: OutagePlan[] = [];
    const tryOutage: OutageTry = async (outage) => {
      const plan = plans[tried.length] ?? {};
      tried.push(outage);
      return {
        outage,
        planHash: `hash-${outage.index}`,
        killed: plan.order?.outcome === "order_stuck",
        ...(plan.order === undefined ? {} : { order: plan.order }),
        ...(plan.error === undefined ? {} : { error: plan.error }),
        attempts: plan.attempts ?? (plan.order === undefined ? 0 : 1),
      };
    };
    return { tried, tryOutage };
  }

  const stuckAs = (id: string): Plan => ({ order: { id, status: "PROCESSING", outcome: "order_stuck" } });
  const failedFirst: Plan = { order: { id: "ord_13_000003", status: "FAILED", outcome: "order_escaped", reason: "fetch failed" } };

  it("follows an escaped outage with another at the same crash point, and setup still passes", async () => {
    const { tried, tryOutage } = scripted([stuckAs("ord_a"), failedFirst, stuckAs("ord_b"), stuckAs("ord_c")]);
    const setup = await causeStuckOrders(3, tryOutage);
    assert.deepEqual(
      tried.map((outage) => [outage.index, outage.crash.point]),
      [
        [0, "after-reserve"],
        [1, "after-charge"],
        [2, "after-charge"],
        [3, "after-shipment"],
      ],
    );
    assert.deepEqual(setup.stuck, [
      { orderId: "ord_a", point: "after-reserve", planHash: "hash-0" },
      { orderId: "ord_b", point: "after-charge", planHash: "hash-2" },
      { orderId: "ord_c", point: "after-shipment", planHash: "hash-3" },
    ]);
    assert.deepEqual(setup.escaped, [
      {
        outage: 1,
        point: "after-charge",
        planHash: "hash-1",
        orderId: "ord_13_000003",
        status: "FAILED",
        outcome: "order_escaped",
        reason: "fetch failed",
        attempts: 1,
      },
    ]);
    assert.equal(
      setupLines(setup),
      [
        "Left 3 stuck orders the honest way, each by a real outage (chaos/outage.ts):",
        "  ord_a: its legacy worker was SIGKILLed at after-reserve (plan hash-0)",
        "  ord_b: its legacy worker was SIGKILLed at after-charge (plan hash-2)",
        "  ord_c: its legacy worker was SIGKILLed at after-shipment (plan hash-3)",
        "1 outage escaped, each followed by another at the same crash point:",
        "  outage 1 escaped: order ord_13_000003 ended FAILED before after-charge: fetch failed",
        "",
      ].join("\n"),
    );
  });

  it("fails setup only when every try at one crash point escaped, and says how each did", async () => {
    const noOrder: Plan = { error: "no PENDING order within 60000 ms" };
    const { tried, tryOutage } = scripted([failedFirst, noOrder, failedFirst, failedFirst, stuckAs("ord_never")]);
    await assert.rejects(
      causeStuckOrders(2, tryOutage),
      /^Error: could not leave stuck order 1 of 2: all 4 outages at after-reserve escaped \(outage 0 escaped: order ord_13_000003 ended FAILED before after-reserve: fetch failed; outage 1 escaped: it found no order to kill a worker on: no PENDING order within 60000 ms; outage 2 escaped/,
    );
    assert.equal(tried.length, 4, "one outage and three more, then it gives up");
    const { tryOutage: once } = scripted([failedFirst, stuckAs("ord_a")]);
    await assert.rejects(causeStuckOrders(1, once, 0), /all 1 outages at after-reserve escaped/);
  });

  it("says how each outage escaped", () => {
    const base: EscapedOutage = {
      outage: 5,
      point: "after-shipment",
      planHash: "hash-5",
      orderId: "ord_x",
      status: "DONE",
      outcome: "order_escaped",
      reason: null,
      attempts: 1,
    };
    assert.equal(escapeText(base), "outage 5 escaped: order ord_x ended DONE before after-shipment");
    assert.equal(
      escapeText({ ...base, attempts: 10, reason: "the worker found the order DONE, not PENDING, and left it alone" }),
      "outage 5 escaped after trying 10 orders: order ord_x ended DONE before after-shipment: the worker found the order DONE, not PENDING, and left it alone",
    );
    assert.equal(
      escapeText({ ...base, outcome: "double_picked" }),
      "outage 5 escaped: two legacy workers ran order ord_x, which ended DONE",
    );
    assert.equal(escapeText({ ...base, status: "PENDING" }), "outage 5 escaped: order ord_x is PENDING, not stuck, after after-shipment");
    assert.equal(escapeText({ ...base, status: null }), "outage 5 escaped: order ord_x is gone, not stuck, after after-shipment");
    const plan = { index: 7, waitMs: 0, crash: { jobId: OUTAGE_JOB_ID, point: "after-reserve" as const, seed: 1 }, disruption: { kind: "none" as const } };
    assert.deepEqual(escapedOutageOf({ outage: plan, planHash: "h", killed: false, error: "the job did not reach its crash point", attempts: 0 }), {
      outage: 7,
      point: "after-reserve",
      planHash: "h",
      orderId: null,
      status: null,
      outcome: null,
      reason: "the job did not reach its crash point",
      attempts: 0,
    });
    const taken = { id: "ord_y", status: "DONE" as const, outcome: "order_escaped" as const, reason: "the worker found the order DONE, not PENDING, and left it alone" };
    const retried = escapedOutageOf({ outage: plan, planHash: "h", killed: false, order: taken, error: "no PENDING order within 60000 ms", attempts: 3 });
    assert.equal(retried.attempts, 3);
    assert.equal(retried.reason, taken.reason, "the last order's own reason comes before why no next order turned up");
    assert.equal(
      escapeText(retried),
      "outage 7 escaped after trying 3 orders: order ord_y ended DONE before after-reserve: the worker found the order DONE, not PENDING, and left it alone",
    );
  });
});

describe("the drill's reads, tried again after a connection error", () => {
  /** An error as fetch throws it when the connection fails with `code`. */
  function fetchFailed(code: string): TypeError {
    return new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code} 127.0.0.1:4100`), { code }) });
  }

  it("finds the connection error behind fetch's error, its causes and an AggregateError's errors", () => {
    assert.equal(connectionErrorCode(fetchFailed("ETIMEDOUT")), "ETIMEDOUT");
    assert.equal(connectionErrorCode(fetchFailed("ECONNREFUSED")), "ECONNREFUSED");
    const reset = new AggregateError([new Error("x"), Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })], "");
    assert.equal(connectionErrorCode(new TypeError("fetch failed", { cause: reset })), "ECONNRESET");
    assert.equal(connectionErrorCode(new Error("connect ETIMEDOUT 127.0.0.1:4100")), "ETIMEDOUT", "by its message, when it has no code");
    assert.equal(connectionErrorCode(fetchFailed("ENOTFOUND")), undefined);
    assert.equal(connectionErrorCode(new Error("payments service replied 503 service_unavailable")), undefined);
    assert.equal(connectionErrorCode("ETIMEDOUT"), undefined);
    const loop = new Error("loop") as Error & { cause?: unknown };
    loop.cause = loop;
    assert.equal(connectionErrorCode(loop), undefined, "a cause that loops ends the search");
  });

  it("tries a read again after ETIMEDOUT, after a short wait, and returns what it read", async () => {
    const waits: number[] = [];
    const notes: ReadRetryNote[] = [];
    let calls = 0;
    const read = async (): Promise<string> => {
      calls += 1;
      if (calls === 1) {
        throw fetchFailed("ETIMEDOUT");
      }
      return "the snapshot";
    };
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
    };
    assert.equal(await retryRead(read, { backoffMs: 10, sleep, onRetry: (note) => notes.push(note) }), "the snapshot");
    assert.equal(calls, 2);
    assert.deepEqual(waits, [10]);
    assert.deepEqual(notes, [{ attempt: 1, code: "ETIMEDOUT", error: "fetch failed", waitMs: 10 }]);
  });

  it("gives up after three more tries, waiting twice as long each time, and throws the last error", async () => {
    const waits: number[] = [];
    let calls = 0;
    const error = fetchFailed("ECONNREFUSED");
    const read = async (): Promise<string> => {
      calls += 1;
      throw error;
    };
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
    };
    await assert.rejects(retryRead(read, { backoffMs: 10, sleep }), (thrown) => thrown === error);
    assert.equal(calls, 4);
    assert.deepEqual(waits, [10, 20, 40]);
  });

  it("throws any other error at once", async () => {
    let calls = 0;
    const read = async (): Promise<string> => {
      calls += 1;
      throw new Error("no such order");
    };
    await assert.rejects(retryRead(read, { sleep: async () => assert.fail("no wait") }), /no such order/);
    assert.equal(calls, 1);
  });
});

describe("the throwaway clone", () => {
  let base: string;
  let source: string;
  let parent: string;
  const git = (cwd: string, args: readonly string[]): Promise<string> => mustSucceed(execCommand, "git", args, { cwd });

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), "afterlife-clone-test-"));
    source = join(base, "source");
    parent = join(base, "clones");
    mkdirSync(join(source, "node_modules", "pkg"), { recursive: true });
    mkdirSync(parent);
    await git(source, ["init", "--quiet", "-b", "main"]);
    for (const [key, value] of [
      ["core.autocrlf", "false"],
      ["commit.gpgsign", "false"],
      ["user.name", "Seed"],
      ["user.email", "seed@example.invalid"],
    ]) {
      await git(source, ["config", key, value]);
    }
    writeFileSync(join(source, ".gitignore"), "node_modules/\n");
    writeFileSync(join(source, "README.txt"), "the shop\n");
    writeFileSync(join(source, "node_modules", "pkg", "marker.txt"), "installed\n");
    await git(source, ["add", "-A"]);
    await git(source, ["commit", "--quiet", "-m", "seed"]);
  });

  afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  it("clones the committed files, links node_modules, takes away origin, and deletes only itself", async () => {
    const clone = await makeThrowawayClone(source, parent);
    assert.ok(clone.dir.startsWith(join(parent, CLONE_PREFIX)), clone.dir);
    // trimEnd: a global core.autocrlf may check the file out with CRLF.
    assert.equal(readFileSync(join(clone.dir, "README.txt"), "utf8").trimEnd(), "the shop");
    assert.equal(lstatSync(join(clone.dir, "node_modules")).isSymbolicLink(), true);
    assert.equal(readFileSync(join(clone.dir, "node_modules", "pkg", "marker.txt"), "utf8"), "installed\n");
    assert.equal((await git(clone.dir, ["remote"])).trim(), "", "nothing in the clone can push to the checkout");
    assert.equal(clone.commit, (await git(source, ["rev-parse", "--short", "HEAD"])).trim());

    removeClone(clone.dir);
    assert.equal(existsSync(clone.dir), false);
    assert.equal(readFileSync(join(source, "node_modules", "pkg", "marker.txt"), "utf8"), "installed\n", "the checkout's node_modules is untouched");
  });

  it("refuses a checkout without node_modules, and leaves nothing behind when the clone fails", async () => {
    rmSync(join(source, "node_modules"), { recursive: true, force: true });
    await assert.rejects(makeThrowawayClone(source, parent), /run npm ci first/);
    assert.deepEqual(readdirSync(parent), []);

    const notGit = join(base, "not-git");
    mkdirSync(join(notGit, "node_modules"), { recursive: true });
    await assert.rejects(makeThrowawayClone(notGit, parent));
    assert.deepEqual(readdirSync(parent), []);
  });

  it("removes a link and never what it points at, and refuses to remove anything else", () => {
    assert.doesNotThrow(() => removeLink(join(base, "nothing-here")));
    assert.throws(() => removeLink(join(source, "node_modules")), /is not a link/);
    assert.ok(existsSync(join(source, "node_modules", "pkg", "marker.txt")));
  });
});

describe("Ctrl+C during the drill", () => {
  type Recording = { stop: SignalStop<string>; events: string[]; logs: LogEntry[]; exited: Promise<number> };

  /**
   * A stop that records every kill, its end, and every exit, in order. A child
   * named in `failing` will not die; `exit` refuses `exitRefusals` times before
   * it goes through, and `exited` resolves with the code it went through with.
   */
  function recordingStop(failing: ReadonlySet<string> = new Set(), exitRefusals = 0): Recording {
    const events: string[] = [];
    const logs: LogEntry[] = [];
    let refusals = exitRefusals;
    let resolveExit: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const stop: SignalStop<string> = {
      kill: async (child) => {
        events.push(`kill ${child}`);
        await nextTurn();
        if (failing.has(child)) {
          throw new Error(`${child} would not die`);
        }
        events.push(`killed ${child}`);
      },
      exit: (code) => {
        events.push(`exit ${code}`);
        if (refusals > 0) {
          refusals -= 1;
          throw new Error("exit refused");
        }
        resolveExit(code);
      },
      log: (entry) => {
        logs.push(entry);
      },
    };
    return { stop, events, logs, exited };
  }

  it("kills every child at once, waits until every kill is over, then exits 130", async () => {
    const { stop, events, logs } = recordingStop();
    await stopOnSignal(["services", "crew"], stop);
    assert.equal(SIGNAL_EXIT_CODE, 130);
    assert.deepEqual(events, ["kill services", "kill crew", "killed services", "killed crew", "exit 130"]);
    assert.deepEqual(logs, []);
  });

  it("logs a kill that fails, kills the others anyway, and still exits", async () => {
    const { stop, events, logs } = recordingStop(new Set(["crew"]));
    await stopOnSignal(["services", "crew", "traffic"], stop);
    assert.deepEqual(events, ["kill services", "kill crew", "kill traffic", "killed services", "killed traffic", "exit 130"]);
    assert.deepEqual(logs, [{ service: DRILL_NAME, event: "child_kill_failed", error: "crew would not die" }]);
  });

  it("exits at once when no child is running", async () => {
    const { stop, events } = recordingStop();
    await stopOnSignal([], stop);
    assert.deepEqual(events, ["exit 130"]);
  });

  it("kills the children running when the signal comes, those started after the handler was set up included", async () => {
    const children = new Set<string>(["services"]);
    const { stop, events, exited } = recordingStop();
    const handler = onStopSignal(children, stop);
    children.add("crew");
    handler();
    assert.equal(await exited, SIGNAL_EXIT_CODE);
    assert.deepEqual(events, ["kill services", "kill crew", "killed services", "killed crew", "exit 130"]);
  });

  it("still exits when stopping itself fails, and says why", async () => {
    const { stop, events, logs, exited } = recordingStop(new Set(), 1);
    onStopSignal([], stop)();
    assert.equal(await exited, SIGNAL_EXIT_CODE);
    assert.deepEqual(events, ["exit 130", "exit 130"]);
    assert.deepEqual(logs, [{ service: DRILL_NAME, event: "signal_stop_failed", error: "exit refused" }]);
  });
});

/** The non-blank lines of a command's output. */
function pathsIn(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * A git repository under `parent` whose HEAD is this working tree's code: a
 * clone of this checkout with every changed tracked file and every untracked
 * `.ts` file copied in and committed, and node_modules linked. The drill
 * clones HEAD, so without it the drill would run the last commit's crew, not
 * the code under test.
 */
async function workingTreeSource(parent: string): Promise<string> {
  const git = (cwd: string, args: readonly string[]): Promise<string> => mustSucceed(execCommand, "git", args, { cwd });
  const source = join(parent, "source");
  await git(parent, ["clone", "--quiet", ROOT, source]);
  const changed = pathsIn(await git(ROOT, ["diff", "--name-only", "HEAD"]));
  const untracked = pathsIn(await git(ROOT, ["ls-files", "--others", "--exclude-standard"])).filter((path) => path.endsWith(".ts"));
  for (const path of [...changed, ...untracked]) {
    const from = join(ROOT, path);
    const to = join(source, path);
    if (existsSync(from)) {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    } else {
      rmSync(to, { force: true });
    }
  }
  await git(source, ["add", "-A"]);
  const identity = ["-c", "user.name=Drill", "-c", "user.email=drill@example.invalid", "-c", "commit.gpgsign=false"];
  await git(source, [...identity, "commit", "--quiet", "--allow-empty", "-m", "the working tree, for the drill"]);
  // Linked after the commit, so the link is never committed.
  symlinkSync(join(ROOT, "node_modules"), join(source, "node_modules"), "junction");
  return source;
}

describe("the drill, end to end", () => {
  let parent: string;
  let source: string;

  before(async () => {
    parent = mkdtempSync(join(tmpdir(), "afterlife-drill-source-"));
    source = await workingTreeSource(parent);
  }, { timeout: 120_000 });

  after(() => {
    if (parent === undefined) {
      return;
    }
    // The link first, so this checkout's node_modules is never followed.
    removeClone(join(parent, "source"));
    rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
  });

  it("kills the crew inside probe, brings the night back, and proves no finished step ran twice", { timeout: 240_000 }, async () => {
    const printed: string[] = [];
    const report = await runDrill({
      source,
      step: "probe",
      night: NIGHT,
      stuckOrders: 2,
      clean: true,
      env: { ...process.env, MATRIX_POINTS: "after-charge" },
      timeouts: { stepMs: 120_000, finishMs: 180_000 },
      print: (text) => printed.push(text),
      log: () => undefined,
    });
    const output = printed.join("");
    assert.equal(report.verdict.ok, true, output);
    assert.equal(report.stuck.length, 2);
    assert.deepEqual(report.counts.probe, { started: 2, finished: 1, failed: 0 });
    for (const step of NIGHT_STEPS) {
      assert.equal(report.checkpoints[step], 1, `${step} has one checkpoint`);
      if (step !== "probe") {
        assert.deepEqual(report.counts[step], { started: 1, finished: 1, failed: 0 }, step);
      }
    }
    assert.equal(report.orders.length, 2);
    assert.ok(report.orders.every((order) => order.results.length === INVARIANT_NAMES.length));
    assert.match(output, /picked up again from step 3 of 6/);
    assert.match(output, /SIGKILL to the crew's process tree/);
    assert.match(output, /PASS: no finished step ran twice/);
    assert.match(output, /Deleted the clone \(--clean\)/);
    assert.equal(existsSync(report.clone), false, "--clean deleted the clone");
    assert.ok(existsSync(join(ROOT, "node_modules", "@future-agi", "omega-core")), "this checkout's node_modules is untouched");
    assert.equal(report.held, false, "probe is killed mid-work");
    assert.match(output, /the crew was not held: the kill came as soon as probe's started line was in the log/);
  });

  it("holds the crew at the start of report, kills it there, and the restarted crew runs report again, and only report", { timeout: 240_000 }, async () => {
    const printed: string[] = [];
    const report = await runDrill({
      source,
      step: "report",
      night: NIGHT,
      stuckOrders: 1,
      clean: true,
      env: { ...process.env, MATRIX_POINTS: "after-charge" },
      timeouts: { stepMs: 180_000, finishMs: 120_000 },
      print: (text) => printed.push(text),
      log: () => undefined,
    });
    const output = printed.join("");
    assert.equal(report.held, true, "report is held by default");
    assert.equal(report.verdict.ok, true, output);
    assert.deepEqual(report.counts.report, { started: 2, finished: 1, failed: 0 });
    for (const step of NIGHT_STEPS.slice(0, -1)) {
      assert.deepEqual(report.counts[step], { started: 1, finished: 1, failed: 0 }, step);
      assert.equal(report.checkpoints[step], 1, `${step} has one checkpoint`);
    }
    assert.equal(report.beforeKill.at(-1)?.event, "report_started", "the kill landed with report started and nothing after it");
    assert.match(output, /the crew was held at the start of report, so the kill lands inside it; the step had done none of its work/);
    assert.match(output, /picked up again from step 6 of 6/);
    assert.match(output, /PASS: no finished step ran twice/);
    assert.equal(existsSync(report.clone), false, "--clean deleted the clone");
  });
});
