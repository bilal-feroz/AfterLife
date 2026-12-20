import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest } from "../coroner/manifest.ts";
import type { CoronerClass } from "../coroner/rules.ts";
import type { GateRecord } from "../gatekeeper/gate.ts";
import { DEFAULT_NIGHT_AT_MS } from "../night-window.ts";
import {
  assembleFacts,
  billOf,
  checkGateRecord,
  checkManifest,
  checkMatrix,
  checkResurrection,
  costLabelOf,
  cyclesWord,
  eventKey,
  gateProblems,
  gatherFacts,
  isGateRecordName,
  isListedProblem,
  isTroubleEvent,
  jobAutopsies,
  killedOrdersOf,
  nightModeOf,
  nightSweepOf,
  ordersWithWord,
  OUTAGE_RETRY_EVENT,
  outageOutcomesOf,
  parseEventLine,
  parseEventLog,
  problemOfEvent,
  purgatoryOf,
  purgatoryWithCycles,
  rulesFixed,
  surgeryOf,
  timeOfDeathOf,
  triageOf,
  unsweptOf,
  type CrewWord,
  type CycleLog,
  type CycleRecord,
  type EventLog,
  type NightEvent,
  type NightFacts,
  type PurgatoryOrder,
  type ResurrectionFacts,
  type SourceFile,
} from "./facts.ts";
import { coroner } from "./renderers/coroner.ts";
import {
  FIXTURE_NIGHT,
  eventLine,
  fixtureEvents,
  fixtureFacts,
  fixtureGateRecord,
  fixtureManifest,
  fixtureMatrixRows,
  fixtureResurrection,
  writeFixtureNight,
} from "./testing.ts";
import { shortPath } from "./text.ts";

function cutPaths(files: readonly SourceFile[]): SourceFile[] {
  return files.map((file) => ({ ...file, path: shortPath(file.path) }));
}

function withoutSources(facts: NightFacts): NightFacts {
  return { ...facts, sources: [] };
}

describe("gatherFacts", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-clerk-facts-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reads the night's files into the fixture facts", async () => {
    const facts = await gatherFacts(FIXTURE_NIGHT, writeFixtureNight(root));
    const expected = fixtureFacts();
    assert.deepEqual(cutPaths(facts.sources), cutPaths(expected.sources));
    assert.deepEqual(withoutSources(facts), withoutSources(expected));
  });

  it("counts the night's outages and dead workers and finds its first and last line", async () => {
    const facts = await gatherFacts(FIXTURE_NIGHT, writeFixtureNight(root));
    assert.deepEqual(facts.timeOfDeath, {
      startedAt: "2026-12-17T23:55:00.000Z",
      endedAt: "2026-12-18T06:40:00.000Z",
      outages: 2,
      workersDied: 1,
      outcomes: { killed: 1, missed: 0, failed: 1, unknown: 0 },
    });
  });

  it("records every missing file, leaves its section empty and invents nothing", async () => {
    const facts = await gatherFacts(FIXTURE_NIGHT, writeFixtureNight(root, ["manifest", "matrix", "resurrection", "gate", "events"]));
    assert.deepEqual(
      facts.sources.map((file) => [file.source, file.status]),
      [
        ["manifest", "missing"],
        ["matrix", "missing"],
        ["resurrection", "missing"],
        ["gate", "missing"],
        ["events", "missing"],
      ],
    );
    assert.deepEqual(
      facts.wentWrong.map((problem) => `${problem.who}: ${problem.what}`),
      [
        "coroner: morning/manifest-2026-12-18.json is missing: no such file",
        "chaos-lab: morning/matrix-2026-12-18.json is missing: no such file, nor matrix-latest.json",
        "resurrector: morning/resurrect-2026-12-18.json is missing: no such file",
        "gatekeeper: .afterlife/gate is missing: no such folder",
        "night-shift: runs/night-shift.jsonl is missing: no such file",
      ],
    );
    assert.deepEqual(facts.timeOfDeath, { startedAt: null, endedAt: null, outages: null, workersDied: null });
    assert.equal(facts.resurrection, null);
    assert.equal(facts.purgatory, null);
    assert.equal(facts.surgery, null);
    assert.equal(facts.autopsy, null);
    assert.deepEqual(facts.bill, { lines: [], totalUsd: 0 });
    assert.deepEqual(facts.events, []);
  });

  it("falls back to matrix-latest.json, in either of its shapes, when tonight has no matrix", async () => {
    const dirs = writeFixtureNight(root, ["matrix"]);
    writeFileSync(join(dirs.morning, "matrix-latest.json"), JSON.stringify(fixtureMatrixRows().slice(0, 2)));
    const facts = await gatherFacts(FIXTURE_NIGHT, dirs);
    assert.equal(facts.autopsy?.file, "matrix-latest.json");
    assert.equal(facts.autopsy?.latest, true);
    assert.equal(facts.autopsy?.cells, 2);
    assert.equal(shortPath(facts.sources[1]?.path ?? ""), "morning/matrix-latest.json");
    assert.equal(facts.sources[1]?.status, "read");
    assert.ok(facts.wentWrong.every((problem) => problem.source !== "matrix"));
  });

  it("records an unreadable file as unreadable and keeps reading the others", async () => {
    const dirs = writeFixtureNight(root);
    writeFileSync(join(dirs.morning, `manifest-${FIXTURE_NIGHT}.json`), "{not json");
    writeFileSync(join(dirs.morning, `resurrect-${FIXTURE_NIGHT}.json`), JSON.stringify({ resurrected: -1 }));
    writeFileSync(join(dirs.gate, `${FIXTURE_NIGHT}-13.json`), "{}");
    writeFileSync(join(dirs.gate, "2026-12-17-12.json"), "{}");
    writeFileSync(join(dirs.gate, `${FIXTURE_NIGHT}-14.json.123.tmp`), "{}");
    const facts = await gatherFacts(FIXTURE_NIGHT, dirs);
    const status = (source: string): string[] =>
      facts.sources.filter((file) => file.source === source).map((file) => `${shortPath(file.path)} ${file.status}`);
    assert.deepEqual(status("manifest"), ["morning/manifest-2026-12-18.json unreadable"]);
    assert.deepEqual(status("resurrection"), ["morning/resurrect-2026-12-18.json unreadable"]);
    assert.deepEqual(status("gate"), ["gate/2026-12-18-12.json read", "gate/2026-12-18-13.json unreadable"]);
    assert.equal(facts.purgatory, null);
    assert.equal(facts.resurrection, null);
    assert.equal(facts.surgery?.length, 1);
    const whats = facts.wentWrong.map((problem) => problem.what);
    assert.ok(whats.some((what) => what.startsWith("morning/manifest-2026-12-18.json is unreadable: not JSON: ")), whats.join("\n"));
    assert.ok(whats.includes("morning/resurrect-2026-12-18.json is unreadable: not a Resurrector summary"));
    assert.ok(whats.includes("gate/2026-12-18-13.json is unreadable: not a Gatekeeper record"));
  });

  it("records a file or folder it cannot read, but that is there, as unreadable", async () => {
    const dirs = writeFixtureNight(root, ["gate", "manifest"]);
    mkdirSync(join(root, ".afterlife"), { recursive: true });
    writeFileSync(dirs.gate, "not a folder");
    mkdirSync(join(dirs.morning, `manifest-${FIXTURE_NIGHT}.json`));
    const facts = await gatherFacts(FIXTURE_NIGHT, dirs);
    assert.equal(facts.sources.find((file) => file.source === "gate")?.status, "unreadable");
    assert.equal(facts.sources.find((file) => file.source === "manifest")?.status, "unreadable");
    assert.equal(facts.surgery, null);
    assert.equal(facts.purgatory, null);
  });

  it("refuses a night that is not a date", async () => {
    await assert.rejects(gatherFacts("tonight", writeFixtureNight(root)), /night must be YYYY-MM-DD/);
  });
});

describe("checking the files", () => {
  it("takes a manifest only for its own night and only with well-formed entries", () => {
    assert.equal(checkManifest(fixtureManifest(), FIXTURE_NIGHT).ok, true);
    assert.deepEqual(checkManifest({ ...fixtureManifest(), night: "2026-12-17" }, FIXTURE_NIGHT), {
      ok: false,
      reason: "written for the night of 2026-12-17",
    });
    assert.deepEqual(checkManifest({ ...fixtureManifest(), night: 7 }, FIXTURE_NIGHT), { ok: false, reason: "names no night" });
    assert.deepEqual(checkManifest([], FIXTURE_NIGHT), { ok: false, reason: "not a Recovery Manifest" });
    const badEntry = { ...fixtureManifest(), entries: [{ orderId: "ord_1", class: "MAYBE" }] };
    assert.deepEqual(checkManifest(badEntry, FIXTURE_NIGHT), { ok: false, reason: "has an entry that is not a manifest entry" });
  });

  it("takes matrix rows as a list or as a matrix report, and nothing else", () => {
    assert.equal(checkMatrix(fixtureMatrixRows()).ok, true);
    assert.equal(checkMatrix({ rows: fixtureMatrixRows() }).ok, true);
    assert.deepEqual(checkMatrix({ rows: [{ job: "legacy" }] }), { ok: false, reason: "not crash matrix rows" });
    assert.deepEqual(checkMatrix("rows"), { ok: false, reason: "not crash matrix rows" });
  });

  it("keeps only the fields of the Resurrector's summary it reads, and refuses any that are not counts", () => {
    assert.deepEqual(checkResurrection({ ...fixtureResurrection(), extra: "x" }), { ok: true, value: fixtureResurrection() });
    assert.equal(checkResurrection(null).ok, false);
    assert.equal(checkResurrection({ ...fixtureResurrection(), failed: 1.5 }).ok, false);
    assert.equal(checkResurrection({ ...fixtureResurrection(), byClass: { RESUME: -1 } }).ok, false);
    assert.equal(checkResurrection({ ...fixtureResurrection(), byClass: [] }).ok, false);
  });

  it("takes a Gatekeeper record only for its own night and with well-formed rounds", () => {
    const record = fixtureGateRecord();
    assert.equal(checkGateRecord(record, FIXTURE_NIGHT).ok, true);
    assert.deepEqual(checkGateRecord({ ...record, night: "2026-12-19" }, FIXTURE_NIGHT), {
      ok: false,
      reason: "written for the night of 2026-12-19",
    });
    const broken: unknown[] = [
      { ...record, rounds: [{ round: 1, findings: { qualityGate: {}, issues: [], redCells: [] } }] },
      { ...record, rounds: [{ round: 1, findings: { qualityGate: { status: "OK" }, issues: [{}], redCells: [] } }] },
      { ...record, rounds: [{ round: 1, findings: { qualityGate: { status: "OK" }, issues: [], redCells: [], ci: { status: "failed" } } }] },
      { ...record, rounds: [{ round: 1, fix: { tirion: { costUsd: "free" } } }] },
      { ...record, rounds: [{ round: 1, fix: { attempts: "two" } }] },
      { ...record, rounds: [{ round: "one" }] },
      { ...record, outcome: { status: "merged" } },
      { ...record, pr: "12" },
    ];
    for (const json of broken) {
      assert.deepEqual(checkGateRecord(json, FIXTURE_NIGHT), { ok: false, reason: "not a Gatekeeper record" }, JSON.stringify(json));
    }
  });

  it("knows a Gatekeeper record of the night by its name", () => {
    assert.equal(isGateRecordName("2026-12-18-12.json", FIXTURE_NIGHT), true);
    assert.equal(isGateRecordName("2026-12-18-12.json.42.tmp", FIXTURE_NIGHT), false);
    assert.equal(isGateRecordName("2026-12-18-x.json", FIXTURE_NIGHT), false);
    assert.equal(isGateRecordName("2026-12-17-12.json", FIXTURE_NIGHT), false);
  });
});

describe("the night's log", () => {
  it("keeps the lines of the night by their night field, else by the night window their time falls in", () => {
    // The night of Dec 18 covers [02:00 UTC Dec 17, 02:00 UTC Dec 18).
    const lines = [
      eventLine({ at: "2026-12-17T23:00:00.000Z", role: "crew", event: "a", detail: { night: FIXTURE_NIGHT } }),
      eventLine({ at: "2026-12-18T01:00:00.000Z", role: "crew", event: "b", detail: {} }),
      eventLine({ at: "2026-12-18T02:00:00.000Z", role: "crew", event: "c", detail: { night: "2026-12-19" } }),
      eventLine({ at: "2026-12-17T01:59:00.000Z", role: "crew", event: "d", detail: {} }),
      eventLine({ at: "2026-12-18T02:00:00.000Z", role: "crew", event: "e", detail: {} }),
      eventLine({ at: "2026-12-17T03:00:00.000Z", role: "chaos", event: "f", detail: {} }),
      eventLine({ at: "2026-12-18T01:00:00.000Z", role: "crew", event: "g", detail: { night: "2026-12-17" } }),
      "",
      "   ",
      "[1, 2]",
      "garbage",
      JSON.stringify({ at: "2026-12-18T04:00:00.000Z", role: 7, event: "e" }),
    ];
    const log = parseEventLog("runs/night-shift.jsonl", lines.join("\r\n"), FIXTURE_NIGHT);
    assert.deepEqual(
      log.events.map((event) => event.event),
      ["a", "b", "f"],
    );
    assert.equal(log.unreadableLines, 3);
    // With NIGHT_AT 00:00 the night of Dec 18 is the whole UTC day of Dec 17.
    const midnight = parseEventLog("runs/night-shift.jsonl", lines.join("\n"), FIXTURE_NIGHT, 0);
    assert.deepEqual(
      midnight.events.map((event) => event.event),
      ["a", "d", "f"],
    );
  });

  it("parses a line into who, what, when and the rest", () => {
    assert.deepEqual(parseEventLine('{"at":"t","role":"crew","event":"x","n":1}'), {
      at: "t",
      role: "crew",
      event: "x",
      detail: { n: 1 },
    });
    assert.equal(parseEventLine('"just text"'), undefined);
  });

  it("names events the same however they are written", () => {
    assert.equal(eventKey("Outage-Started"), "outage_started");
    assert.equal(eventKey("  worker killed "), "worker_killed");
    assert.equal(eventKey(""), "");
  });

  it("knows an event that failed, timed out, was retried or restarted", () => {
    for (const name of ["outage_failed", "measures-unavailable", "crash_point_not_reached", "step-resumed", "request-timed-out", "job-dead-lettered", "Retry", "night-resume"]) {
      assert.equal(isTroubleEvent(name), true, name);
    }
    for (const name of ["outage_started", "worker_killed", "tirion-finished", "night-started", "findings-reused", ""]) {
      assert.equal(isTroubleEvent(name), false, name);
    }
  });

  it("says what a troubled line says happened, from its error, reason, message or detail", () => {
    const line = (event: string, detail: Record<string, unknown>): NightEvent => ({
      at: "2026-12-18T02:00:00.000Z",
      role: "crew",
      event,
      detail,
    });
    const whats = [
      line("resumed", { message: "picked up again from step 3 of 6" }),
      line("outage_failed", { error: " ", detail: "payments did not answer" }),
      line("outage_failed", { detail: { nested: true }, reason: "the switch was down" }),
      line("probe-failed", { error: 503 }),
      line("probe-failed", {}),
    ].map((event) => problemOfEvent(event).what);
    assert.deepEqual(whats, [
      "resumed: picked up again from step 3 of 6",
      "outage_failed: payments did not answer",
      "outage_failed: the switch was down",
      "probe-failed: 503",
      "probe-failed",
    ]);
    assert.deepEqual(problemOfEvent(line("resumed", {})), {
      source: "events",
      at: "2026-12-18T02:00:00.000Z",
      who: "crew",
      what: "resumed",
    });
  });

  it("says which step a resumed night picked up from, and where any other trouble happened", () => {
    const line = (event: string, detail: Record<string, unknown>): NightEvent => ({ at: "t", role: "crew", event, detail });
    const whats = [
      line("resumed", { step: 3, of: 6 }),
      line("night-restarted", { fromStep: "probe" }),
      line("resumed", { step_id: "gate", totalSteps: "6" }),
      line("probe-failed", { step: "probe", detail: "the harness lost its child" }),
      line("resumed", { step: 3, of: 6, message: "picked up again from step 3 of 6" }),
      line("resumed", { step: " ", stepId: -1, message: "picked up again" }),
    ].map((event) => problemOfEvent(event).what);
    assert.deepEqual(whats, [
      "resumed from step 3 of 6",
      "night-restarted from step probe",
      "resumed from step gate of 6",
      "probe-failed at step probe: the harness lost its child",
      "resumed: picked up again from step 3 of 6",
      "resumed: picked up again",
    ]);
  });

  it("gives no time of death without a log, and no hours for a night with no lines", () => {
    assert.deepEqual(timeOfDeathOf(null), { startedAt: null, endedAt: null, outages: null, workersDied: null });
    assert.deepEqual(timeOfDeathOf({ path: "log", events: [], unreadableLines: 0 }), {
      startedAt: null,
      endedAt: null,
      outages: 0,
      workersDied: 0,
      outcomes: { killed: 0, missed: 0, failed: 0, unknown: 0 },
    });
  });

  it("counts an outage whose first order was taken and whose second was killed as one outage that killed, and lists neither the miss nor the retry", () => {
    const outageLines = (hash: string, at: string) => (event: string, detail: Record<string, unknown>): NightEvent => ({
      at,
      role: "chaos",
      event,
      detail: { outage: 0, plan_hash: hash, ...detail },
    });
    const reason = "the worker found the order DONE, not PENDING, and left it alone";
    const taken = (line: ReturnType<typeof outageLines>, orderId: string): NightEvent[] => [
      line("crash_point_not_reached", { order_id: orderId, point: "before-done", exit_code: 0, reason }),
      line("order_escaped", { order_id: orderId, status: "DONE", killed: false, reason }),
    ];
    const first = outageLines("a".repeat(64), "2026-12-18T01:00:00.000Z");
    const killedOnSecond = [
      first("outage_started", { order_id: "ord_1_000899", plan: { point: "before-done" } }),
      ...taken(first, "ord_1_000899"),
      first(OUTAGE_RETRY_EVENT, { attempt: 2, taken_order_id: "ord_1_000899", order_id: "ord_1_000900" }),
      first("worker_killed", { order_id: "ord_1_000900", point: "before-done", pid: 4242 }),
      first("order_stuck", { order_id: "ord_1_000900", status: "PROCESSING", killed: true }),
    ];
    assert.deepEqual(outageOutcomesOf(killedOnSecond), { killed: 1, missed: 0, failed: 0, unknown: 0 });
    const time = timeOfDeathOf({ path: "log", events: killedOnSecond, unreadableLines: 0 });
    assert.deepEqual([time.outages, time.workersDied], [1, 1], "a retry opens no new outage");
    assert.equal(isTroubleEvent(OUTAGE_RETRY_EVENT), true, "its name says retried...");
    assert.deepEqual(killedOnSecond.filter(isListedProblem), [], "...but a taken order is the shop working as usual");

    // An outage whose every order was taken ends missed, and one whose retry found no order says so in What went wrong.
    const second = outageLines("b".repeat(64), "2026-12-18T01:30:00.000Z");
    const allTaken = [
      second("outage_started", { order_id: "ord_1_000950" }),
      ...taken(second, "ord_1_000950"),
      second(OUTAGE_RETRY_EVENT, { attempt: 2, taken_order_id: "ord_1_000950", order_id: "ord_1_000951" }),
      ...taken(second, "ord_1_000951"),
      second("outage_failed", { attempt: 3, taken_order_id: "ord_1_000951", error: "no PENDING order within 300000 ms" }),
    ];
    assert.deepEqual(outageOutcomesOf([...killedOnSecond, ...allTaken]), { killed: 1, missed: 1, failed: 0, unknown: 0 });
    assert.deepEqual(
      allTaken.filter(isListedProblem).map((event) => problemOfEvent(event).what),
      ["outage_failed: no PENDING order within 300000 ms"],
    );
  });
});

describe("from the files to the facts", () => {
  it("asks a human to pick the charge to keep even when the manifest names none", () => {
    const manifest = fixtureManifest();
    const reconcile = manifest.entries[1];
    assert.ok(reconcile !== undefined);
    const orders = purgatoryOf({ ...manifest, entries: [{ ...reconcile, confirmedSteps: {}, reasons: [] }] });
    assert.deepEqual(orders, [
      {
        orderId: "ord_7",
        class: "RECONCILE",
        evidence: "Order ord_7 was charged twice.",
        check: "decide which charge to keep and approve refunding the others",
      },
    ]);
  });

  it("reports a pull request still in surgery, and ignores rounds SonarQube gave no gate for", () => {
    const record = fixtureGateRecord();
    const [first] = record.rounds;
    assert.ok(first !== undefined);
    const unjudged = {
      round: 2,
      findings: { qualityGate: { status: "NONE" as const, conditions: [] }, issues: [], rules: {}, redCells: [], measures: {} },
    };
    const open: GateRecord = { ...record, rounds: [first, unjudged], outcome: undefined };
    assert.deepEqual(surgeryOf(open), {
      pr: 12,
      job: "naive-omega",
      branch: "night/2026-12-18/naive-omega",
      rounds: 2,
      status: "in-progress",
      reason: null,
      qualityGate: "ERROR",
      ci: null,
      rulesFixed: [],
    });
    assert.deepEqual(surgeryOf({ ...record, rounds: [] }).qualityGate, null);
    assert.deepEqual(rulesFixed([]), []);
  });

  it("says what CI found on the last round SonarQube judged", () => {
    const record = fixtureGateRecord();
    const [first, second] = record.rounds;
    const firstFindings = first?.findings;
    const secondFindings = second?.findings;
    assert.ok(first !== undefined && second !== undefined && firstFindings !== undefined && secondFindings !== undefined);
    const failed = {
      status: "failed" as const,
      headSha: "a1",
      checks: [{ name: "test", state: "FAILURE", bucket: "fail", link: "" }],
      blocking: [],
      summary: "CI failed (test: 1 failing test)",
    };
    const passed = { ...failed, status: "passed" as const, summary: "CI passed (test)" };
    const withCi: GateRecord = {
      ...record,
      rounds: [
        { ...first, findings: { ...firstFindings, ci: failed } },
        { ...second, findings: { ...secondFindings, ci: passed } },
      ],
    };
    assert.equal(checkGateRecord(withCi, FIXTURE_NIGHT).ok, true);
    assert.equal(surgeryOf(withCi).ci, "CI passed (test)");
    assert.equal(surgeryOf({ ...withCi, rounds: [withCi.rounds[0]] }).ci, "CI failed (test: 1 failing test)");
    assert.equal(surgeryOf(record).ci, null);
  });

  it("takes the red cells after from each pull request's last judged round, or none without one", () => {
    const record = fixtureGateRecord();
    const [first] = record.rounds;
    assert.ok(first !== undefined);
    const matrix = { file: "matrix-2026-12-18.json", latest: false, rows: fixtureMatrixRows() };
    const inputs = {
      manifest: { files: [], value: null },
      matrix: { files: [], value: matrix },
      resurrection: { files: [], value: null },
      gate: { files: [], value: [{ ...record, rounds: [first] }] },
      events: { files: [], value: null },
    };
    assert.deepEqual(assembleFacts(FIXTURE_NIGHT, inputs).autopsy?.redAfter, [
      { job: "naive-omega", point: "after-shipment-before-ack" },
    ]);
    const noRounds = { ...inputs, gate: { files: [], value: [{ ...record, rounds: [] }] } };
    assert.equal(assembleFacts(FIXTURE_NIGHT, noRounds).autopsy?.redAfter, null);
  });

  it("reports a pull request left to a human and a Tirion run that did not finish", () => {
    const record = fixtureGateRecord();
    const [first] = record.rounds;
    assert.ok(first !== undefined && first.fix?.tirion !== undefined);
    const stuck: GateRecord = {
      ...record,
      rounds: [
        {
          ...first,
          fix: {
            ...first.fix,
            attempts: 1,
            tirion: { ...first.fix.tirion, outcome: { status: "incomplete", reason: "provider_connection_lost" } },
          },
        },
        { round: 2, fix: { promptFile: "p", tirion: { ...first.fix.tirion, outcome: { status: "failed" } } } },
      ],
      outcome: { status: "needs-human", round: 3, reason: "still red after 3 rounds" },
    };
    assert.deepEqual(
      gateProblems([stuck]).map((problem) => problem.what),
      [
        "pull request #12 needs a human: still red after 3 rounds",
        "Tirion ended round 1 of pull request #12 incomplete (provider_connection_lost)",
        "Tirion ended round 2 of pull request #12 failed",
      ],
    );
  });

  it("bills the Gatekeeper's Tirion runs from the log when its records could not be read", () => {
    const events = fixtureEvents();
    assert.deepEqual(billOf(null, events), {
      lines: [
        { what: "Tirion, the Gatekeeper", usd: 0.4213 },
        { what: "Tirion, the Surgeon", usd: 0.25 },
      ],
      totalUsd: 0.6713,
    });
    const odd: NightEvent[] = [
      { at: "t", role: "crew", event: "model-call", detail: { cost_usd: 0.000049 } },
      { at: "t", role: "crew", event: "model-call", detail: { costUsd: -1 } },
      { at: "t", role: "crew", event: "model-call", detail: { costUsd: "0.1" } },
    ];
    assert.deepEqual(billOf([], odd), { lines: [{ what: "Crew: model call", usd: 0.000049 }], totalUsd: 0.000049 });
  });

  it("names every cost line for people: the line's own label, else who ran what, on which job", () => {
    const line = (role: string, event: string, detail: Record<string, unknown> = {}): NightEvent => ({ at: "t", role, event, detail });
    assert.equal(
      costLabelOf(line("surgeon", "operate_finished", { costLabel: "Tirion, the Surgeon on naive-omega", job: "x" })),
      "Tirion, the Surgeon on naive-omega",
    );
    assert.equal(costLabelOf(line("surgeon", "tirion-finished", { cost_label: " Tirion, round 2 " })), "Tirion, round 2");
    assert.equal(costLabelOf(line("surgeon", "tirion-finished", { job: "naive-omega" })), "Tirion, the Surgeon on naive-omega");
    assert.equal(costLabelOf(line("night-clerk", "voice")), "The Night Clerk: voice");
    assert.equal(costLabelOf(line("Chaos Lab", "model-call")), "The Chaos Lab: model call");
    assert.equal(costLabelOf(line("constructor", "model-call")), "Constructor: model call");
    const events = [line("surgeon", "operate_finished", { costUsd: 1.234567, job: "naive-omega" })];
    assert.deepEqual(billOf([], events).lines, [{ what: "The Surgeon: operate finished on naive-omega", usd: 1.234567 }]);
  });

  it("reads how the night ran from its log: keyless when any line says so", () => {
    const line = (mode?: unknown): NightEvent => ({ at: "t", role: "night-shift", event: "night_started", detail: mode === undefined ? {} : { mode } });
    assert.equal(nightModeOf([]), null);
    assert.equal(nightModeOf([line(), line("sometimes")]), null);
    assert.equal(nightModeOf([line("live")]), "live");
    assert.equal(nightModeOf([line("live"), line("keyless"), line("live")]), "keyless");
  });

  it("reads the Surgeon's last triage, and keeps only entries it can read", () => {
    const entry = (job: string, operated: boolean, reason: string) => ({ job, red: 1, operated, reason });
    const events: NightEvent[] = [
      { at: "t1", role: "surgeon", event: "operate_finished", detail: { triage: [entry("legacy", true, "old")] } },
      { at: "t2", role: "gatekeeper", event: "gate_finished", detail: { triage: [entry("legacy", true, "not the Surgeon's")] } },
      {
        at: "t3",
        role: "surgeon",
        event: "operate_skipped",
        detail: { triage: [entry("legacy", false, "it is replaced by the AFTERLIFE port, not patched"), { job: "odd", red: -1 }] },
      },
    ];
    assert.deepEqual([...triageOf(events).entries()], [
      ["legacy", entry("legacy", false, "it is replaced by the AFTERLIFE port, not patched")],
    ]);
    assert.equal(triageOf([]).size, 0);
  });

  it("gives each job of the matrix its own before and after, and says why a red job was not operated", () => {
    const rows = fixtureMatrixRows();
    const record = fixtureGateRecord();
    const [first] = record.rounds;
    assert.ok(first !== undefined);
    const triage: NightEvent = {
      at: "2026-12-18T04:00:00.000Z",
      role: "surgeon",
      event: "operate_finished",
      detail: {
        triage: [
          { job: "legacy", red: 2, operated: false, reason: "it is replaced by the AFTERLIFE port, not patched" },
          { job: "naive-omega", red: 1, operated: true, reason: "it is the operable job with the most red cells" },
          { job: "afterlife-omega", red: 1, operated: false, reason: "it is the reference port" },
        ],
      },
    };
    const [legacy, naive, afterlife] = jobAutopsies(rows, [{ ...record, rounds: [first] }], [triage]);
    assert.deepEqual(legacy, {
      job: "legacy",
      cells: 2,
      redBefore: 2,
      redPoints: ["after-charge-before-ack", "after-charge"],
      operated: false,
      redAfter: null,
      reason: "it is replaced by the AFTERLIFE port, not patched",
    });
    assert.deepEqual(naive, {
      job: "naive-omega",
      cells: 1,
      redBefore: 1,
      redPoints: ["after-shipment-before-ack"],
      operated: true,
      redAfter: 1,
      reason: null,
    });
    assert.equal(afterlife?.reason, "it is the reference port");

    // The Surgeon operated, but the Gatekeeper judged nothing yet: no after picture for that job.
    const [, notJudged] = jobAutopsies(rows, [], [triage]);
    assert.equal(notJudged?.operated, true);
    assert.equal(notJudged?.redAfter, null);
    // Without a triage the Gatekeeper's records alone say which job was operated.
    assert.deepEqual(
      jobAutopsies(rows, [record]).map((job) => [job.job, job.operated, job.redAfter, job.reason]),
      [
        ["legacy", false, null, null],
        ["naive-omega", true, 0, null],
        ["afterlife-omega", false, null, null],
      ],
    );
  });
});

describe("Purgatory after the shift's sweep cycles", () => {
  /** An order a sweep cycle left for a person. */
  function waiting(orderId: string, evidence = "payments list API unreachable: payments service replied 503"): PurgatoryOrder {
    return { orderId, class: "QUARANTINE", evidence, check: "look up the order's charges, stock and shipment by hand" };
  }

  /** One sweep cycle at `at`: what its sweep left in Purgatory, and what its drain brought back. */
  function cycleAt(at: string, purgatory: PurgatoryOrder[], resurrected: string[] = []): CycleRecord {
    return {
      at,
      resurrected: resurrected.length,
      byClass: resurrected.length === 0 ? {} : { RESUME: resurrected.length },
      skipped: 0,
      failed: 0,
      deadLettered: 0,
      moneyProtectedCents: 0,
      orders: { resurrected, skipped: [], failed: [], deadLettered: [] },
      purgatory,
    };
  }

  function cyclesOf(...records: CycleRecord[]): CycleLog {
    return { path: "morning/resurrect-cycles-2026-12-18.jsonl", records, unreadableLines: 0 };
  }

  /** The night's own resurrect step, bringing back `orderIds`. */
  function ownBack(...orderIds: string[]): ResurrectionFacts {
    return {
      resurrected: orderIds.length,
      byClass: { RESUME: orderIds.length },
      skipped: 0,
      failed: 0,
      deadLettered: 0,
      moneyProtectedCents: 0,
      orders: { resurrected: orderIds, skipped: [], failed: [], deadLettered: [] },
    };
  }

  /** The night's manifest, classing each order as given. */
  function manifestOf(...entries: [string, CoronerClass][]): Manifest {
    return {
      night: FIXTURE_NIGHT,
      generatedAt: "2026-12-18T02:01:00.000Z",
      counts: { RESUME: 0, SAFE_EXECUTE: 0, WAIT_RECHECK: 0, RECONCILE: 0, QUARANTINE: 0 },
      entries: entries.map(([orderId, kind]) => ({
        orderId,
        class: kind,
        reasons: [`the night's sweep classed ${orderId} ${kind}`],
        confirmedSteps: {},
        evidence: [],
        explanation: `Order ${orderId} is ${kind}.`,
      })),
    };
  }

  const ids = (orders: readonly PurgatoryOrder[] | null): string[] | null => orders?.map((order) => order.orderId) ?? null;

  it("comes out empty for the 2026-12-19 shift, whose quarantined order the night's own sweep brought back, and still counts 2 brought back", async () => {
    // Copied unchanged from runs/2026-12-19-keyless-shift/morning/.
    const morning = join(import.meta.dirname, "fixtures", "keyless-shift-2026-12-19");
    const empty = mkdtempSync(join(tmpdir(), "afterlife-clerk-shift-1219-"));
    try {
      const facts = await gatherFacts("2026-12-19", { morning, gate: join(empty, "gate"), runs: join(empty, "runs") }, DEFAULT_NIGHT_AT_MS);
      assert.deepEqual(facts.purgatory, []);
      assert.equal(facts.resurrection?.resurrected, 2);
      assert.deepEqual(facts.resurrection?.orders?.resurrected, ["ord_1_001242", "ord_1_000449"]);
      assert.equal(facts.resurrection?.skipped, 0, "left alone by a cycle, then brought back");
      assert.equal(facts.resurrection?.parts?.cycleCount, 13);
      const markdown = coroner.render(facts, { timeZone: "Asia/Kolkata" }).markdown;
      const start = markdown.indexOf("## Purgatory: needs you\n");
      const end = markdown.indexOf("\n## ", start + 1);
      const purgatory = markdown.slice(start, end === -1 ? undefined : end);
      assert.ok(start !== -1, markdown);
      assert.match(purgatory, /Nobody in purgatory/);
      assert.doesNotMatch(purgatory, /ord_1_001242/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("lets an order a later cycle brought back leave Purgatory, by the cycles' times and not their order in the file", () => {
    const quarantined = cycleAt("2026-12-17T08:20:00.000Z", [waiting("ord_a")]);
    const broughtBack = cycleAt("2026-12-17T08:50:00.000Z", [], ["ord_a"]);
    assert.deepEqual(purgatoryWithCycles(manifestOf(), cyclesOf(quarantined, broughtBack)), []);
    assert.deepEqual(purgatoryWithCycles(manifestOf(), cyclesOf(broughtBack, quarantined)), [], "the later cycle by its time");
    assert.deepEqual(
      ids(purgatoryWithCycles(manifestOf(), cyclesOf(cycleAt("2026-12-17T07:00:00.000Z", [], ["ord_a"]), quarantined))),
      ["ord_a"],
      "brought back before the cycle that quarantined it is no help",
    );
  });

  it("lets an order the night's own resurrect step brought back leave Purgatory, as it runs after every cycle", () => {
    const cycles = cyclesOf(cycleAt("2026-12-17T08:20:00.000Z", [waiting("ord_a"), waiting("ord_b")]));
    assert.deepEqual(ids(purgatoryWithCycles(manifestOf(), cycles, ownBack("ord_a"))), ["ord_b"]);
    assert.equal(purgatoryWithCycles(null, cyclesOf(cycleAt("2026-12-17T08:20:00.000Z", [waiting("ord_a")])), ownBack("ord_a")), null, "nothing left, and no manifest to say who else waits");
    const unnamed: ResurrectionFacts = { ...ownBack(), resurrected: 1, orders: undefined };
    assert.deepEqual(ids(purgatoryWithCycles(manifestOf(), cycles, unnamed)), ["ord_a", "ord_b"], "a summary without ids settles nothing");
  });

  it("lets an order the manifest classes as one the crew can bring back leave Purgatory, and lists the manifest's own Purgatory once", () => {
    const cycles = cyclesOf(cycleAt("2026-12-17T08:20:00.000Z", [waiting("ord_a"), waiting("ord_b"), waiting("ord_c"), waiting("ord_q")]));
    const manifest = manifestOf(["ord_a", "RESUME"], ["ord_b", "SAFE_EXECUTE"], ["ord_c", "WAIT_RECHECK"], ["ord_q", "QUARANTINE"]);
    const orders = purgatoryWithCycles(manifest, cycles);
    assert.deepEqual(ids(orders), ["ord_q"]);
    assert.equal(orders?.[0]?.evidence, "the night's sweep classed ord_q QUARANTINE", "the manifest's own word on it");
  });

  it("keeps an order quarantined, brought back, then quarantined again by a later cycle, with its latest entry", () => {
    const cycles = cyclesOf(
      cycleAt("2026-12-17T05:20:00.000Z", [waiting("ord_a", "the first outage")]),
      cycleAt("2026-12-17T05:50:00.000Z", [], ["ord_a"]),
      cycleAt("2026-12-17T06:20:00.000Z", [waiting("ord_a", "the second outage")]),
    );
    const orders = purgatoryWithCycles(manifestOf(), cycles);
    assert.deepEqual(ids(orders), ["ord_a"]);
    assert.equal(orders?.[0]?.evidence, "the second outage");
  });

  it("keeps an order a cycle quarantined that nothing later mentions, as before, with or without a manifest", () => {
    const cycles = cyclesOf(
      cycleAt("2026-12-17T05:20:00.000Z", [waiting("ord_a")]),
      cycleAt("2026-12-17T05:50:00.000Z", [], ["ord_other"]),
    );
    assert.deepEqual(ids(purgatoryWithCycles(manifestOf(["ord_other", "RESUME"]), cycles, ownBack("ord_other"))), ["ord_a"]);
    assert.deepEqual(ids(purgatoryWithCycles(null, cycles)), ["ord_a"]);
    assert.equal(purgatoryWithCycles(null, null), null);
    assert.deepEqual(purgatoryWithCycles(manifestOf(), null), []);
  });

  it("reads a cycle's Purgatory before what its own drain brought back", () => {
    const word = cyclesWord([cycleAt("2026-12-17T05:20:00.000Z", [waiting("ord_a")], ["ord_a"])]);
    assert.deepEqual([...word], [["ord_a", null]]);
  });
});

describe("stuck orders no sweep has judged yet", () => {
  const NIGHT = "2026-12-20";
  /** NIGHT_AT 00:34 UTC, as the night of 2026-12-20 ran. */
  const NIGHT_AT_0034 = 34 * 60_000;

  function line(at: string, event: string, detail: Record<string, unknown> = {}, role = "chaos"): NightEvent {
    return { at, role, event, detail: { night: NIGHT, ...detail } };
  }

  function stuck(at: string, orderId: string, point = "after-email"): NightEvent {
    return line(at, "order_stuck", { order_id: orderId, status: "PROCESSING", killed: true, point });
  }

  function logOf(...events: NightEvent[]): EventLog {
    return { path: "runs/night-shift.jsonl", events, unreadableLines: 0 };
  }

  type Ids = { resurrected?: string[]; skipped?: string[]; failed?: string[]; deadLettered?: string[] };

  /** A summary as the Resurrector writes it: its orders by id, and its counts from them. */
  function recorded(ids: Ids): ResurrectionFacts {
    const orders = { resurrected: ids.resurrected ?? [], skipped: ids.skipped ?? [], failed: ids.failed ?? [], deadLettered: ids.deadLettered ?? [] };
    return {
      resurrected: orders.resurrected.length,
      byClass: orders.resurrected.length === 0 ? {} : { RESUME: orders.resurrected.length },
      skipped: orders.skipped.length,
      failed: orders.failed.length,
      deadLettered: orders.deadLettered.length,
      moneyProtectedCents: 0,
      orders,
    };
  }

  function waitingOrder(orderId: string): PurgatoryOrder {
    return { orderId, class: "QUARANTINE", evidence: "payments unreachable", check: "look by hand" };
  }

  function cyclesOf(...records: CycleRecord[]): CycleLog {
    return { path: "morning/resurrect-cycles-2026-12-20.jsonl", records, unreadableLines: 0 };
  }

  function cycleWith(at: string, ids: Ids, purgatory: PurgatoryOrder[] = []): CycleRecord {
    return { at, ...recorded(ids), purgatory };
  }

  function manifestListing(orderId: string): Manifest {
    return {
      night: NIGHT,
      generatedAt: "2026-12-20T00:34:40.000Z",
      counts: { RESUME: 0, SAFE_EXECUTE: 0, WAIT_RECHECK: 1, RECONCILE: 0, QUARANTINE: 0 },
      entries: [{ orderId, class: "WAIT_RECHECK", reasons: ["only the lagging search API answered"], confirmedSteps: {}, evidence: [], explanation: "" }],
    };
  }

  const NO_WORD: CrewWord = { manifest: null, own: null, cycles: null, purgatory: null };

  it("names the stuck orders the crew has no word on, minus every kind of word, each once, in the order they got stuck", () => {
    const log = logOf(
      stuck("2026-12-19T19:00:00.000Z", "ord_back_by_cycle"),
      stuck("2026-12-19T19:10:00.000Z", "ord_back_by_night"),
      stuck("2026-12-19T19:20:00.000Z", "ord_skipped"),
      stuck("2026-12-19T19:30:00.000Z", "ord_failed"),
      stuck("2026-12-19T19:40:00.000Z", "ord_dead"),
      stuck("2026-12-19T19:50:00.000Z", "ord_in_purgatory"),
      stuck("2026-12-19T20:00:00.000Z", "ord_in_cycle_purgatory"),
      stuck("2026-12-19T20:10:00.000Z", "ord_in_manifest"),
      stuck("2026-12-20T00:14:17.891Z", "ord_left", "after-email"),
      stuck("2026-12-20T00:14:17.891Z", "ord_left", "before-done"),
      // Written later, but stuck earlier: the list is in the order they got stuck.
      stuck("2026-12-19T23:00:00.000Z", "ord_early", "after-charge"),
    );
    const word: CrewWord = {
      manifest: manifestListing("ord_in_manifest"),
      own: recorded({ resurrected: ["ord_back_by_night"], failed: ["ord_failed"] }),
      cycles: cyclesOf(
        cycleWith("2026-12-19T19:50:00.000Z", { resurrected: ["ord_back_by_cycle"], skipped: ["ord_skipped"], deadLettered: ["ord_dead"] }, [
          waitingOrder("ord_in_cycle_purgatory"),
        ]),
      ),
      purgatory: [waitingOrder("ord_in_purgatory")],
    };
    assert.deepEqual(unsweptOf(log, word, null), [
      { orderId: "ord_early", stuckAt: "2026-12-19T23:00:00.000Z", point: "after-charge" },
      { orderId: "ord_left", stuckAt: "2026-12-20T00:14:17.891Z", point: "after-email" },
    ]);
    assert.equal(unsweptOf(log, NO_WORD, null)?.length, 10, "with no word on anything, every stuck order is listed once");
  });

  it("leaves out an order brought back by a cycle, one in Purgatory, and one a cycle skipped", () => {
    const log = logOf(stuck("2026-12-19T19:00:00.000Z", "ord_a"), stuck("2026-12-19T19:10:00.000Z", "ord_q"), stuck("2026-12-19T19:20:00.000Z", "ord_w"));
    const word: CrewWord = {
      ...NO_WORD,
      cycles: cyclesOf(cycleWith("2026-12-19T19:50:00.000Z", { resurrected: ["ord_a"], skipped: ["ord_w"] })),
      purgatory: [waitingOrder("ord_q")],
    };
    assert.deepEqual(unsweptOf(log, word, null), []);
    assert.deepEqual([...(ordersWithWord(word) ?? [])].sort(), ["ord_a", "ord_q", "ord_w"]);
  });

  it("never lists a double-picked order: a second worker finished it", () => {
    const doublePicked = line("2026-12-19T23:00:57.819Z", "double_picked", { order_id: "ord_1_001127", status: "DONE", killed: true, point: "after-charge" });
    assert.deepEqual(unsweptOf(logOf(doublePicked), NO_WORD, null), []);
    assert.deepEqual(
      unsweptOf(logOf(doublePicked, stuck("2026-12-20T00:14:17.891Z", "ord_1_001420")), NO_WORD, null)?.map((order) => order.orderId),
      ["ord_1_001420"],
    );
  });

  it("does not count a stuck line of the next night", () => {
    const text = [
      JSON.stringify({ at: "2026-12-20T00:14:17.891Z", night: NIGHT, role: "chaos", event: "order_stuck", order_id: "ord_1_001420" }),
      JSON.stringify({ at: "2026-12-20T00:43:17.955Z", night: "2026-12-21", role: "chaos", event: "order_stuck", order_id: "ord_1_001536" }),
      // No night named, after NIGHT_AT: the next night's window.
      JSON.stringify({ at: "2026-12-20T00:50:00.000Z", role: "chaos", event: "order_stuck", order_id: "ord_1_001600" }),
    ].join("\n");
    const log = parseEventLog("runs/night-shift.jsonl", text, NIGHT, NIGHT_AT_0034);
    assert.deepEqual(unsweptOf(log, NO_WORD, null)?.map((order) => order.orderId), ["ord_1_001420"]);
    assert.deepEqual(killedOrdersOf(log.events), { stuck: 1, doublePicked: 0 });
  });

  it("is null without a log, empty when the log names no stuck order, and null when a summary that did something names no order ids", () => {
    assert.equal(unsweptOf(null, NO_WORD, null), null);
    const unnamed = { ...recorded({}), resurrected: 1, byClass: { RESUME: 1 }, orders: undefined };
    const old: CrewWord = { ...NO_WORD, own: unnamed };
    assert.deepEqual(unsweptOf(logOf(line("2026-12-19T19:00:00.000Z", "outage_started")), old, null), [], "nothing stuck, nothing to tell");
    assert.equal(unsweptOf(logOf(stuck("2026-12-19T19:00:00.000Z", "ord_a")), old, null), null, "nobody can tell which orders it brought back");
    assert.equal(ordersWithWord(old), null);
    const idle = { ...recorded({}), orders: undefined };
    assert.deepEqual(unsweptOf(logOf(stuck("2026-12-19T19:00:00.000Z", "ord_a")), { ...NO_WORD, own: idle }, null)?.length, 1, "a summary that did nothing settles nothing");
  });

  it("reads the night's sweep from its sweep_finished line, else its sweep_started line, and the threshold only when sweep_finished carries it", () => {
    const started = line("2026-12-20T00:34:40.520Z", "sweep_started", { stuckAfterMs: 60_000, step: 1 }, "coroner");
    const finished = line("2026-12-20T00:34:40.641Z", "sweep_finished", { entries: 1, stuckAfterMs: 1_800_000 }, "coroner");
    const cycle = line("2026-12-20T00:20:00.000Z", "sweep_cycle_swept", { stuckAfterMs: 1_800_000 }, "coroner");
    assert.deepEqual(nightSweepOf([cycle, started, finished]), { at: "2026-12-20T00:34:40.641Z", stuckAfterMs: 1_800_000, stuckAfterMinutes: 30 });
    const { stuckAfterMs: _threshold, ...lastNight } = finished.detail;
    assert.deepEqual(nightSweepOf([started, { ...finished, detail: lastNight }]), { at: "2026-12-20T00:34:40.641Z" }, "last night's line has no threshold");
    assert.deepEqual(nightSweepOf([started]), { at: "2026-12-20T00:34:40.520Z" }, "a sweep_started line carries no threshold");
    assert.equal(nightSweepOf([cycle]), null, "a sweep cycle is not the night's sweep");
    assert.equal(nightSweepOf([]), null);
    assert.deepEqual(nightSweepOf([{ ...finished, detail: { stuckAfterMs: 90_000 } }])?.stuckAfterMinutes, 1.5);
    assert.deepEqual(nightSweepOf([{ ...finished, detail: { stuckAfterMs: "soon" } }]), { at: finished.at });

    const sweep = nightSweepOf([started, finished]);
    const log = logOf(
      stuck("2026-12-20T00:14:17.891Z", "ord_1_001420"),
      stuck("2026-12-20T00:34:10.000Z", "ord_just_before"),
      stuck("2026-12-20T00:34:50.000Z", "ord_after"),
    );
    assert.deepEqual(unsweptOf(log, NO_WORD, sweep), [
      { orderId: "ord_1_001420", stuckAt: "2026-12-20T00:14:17.891Z", point: "after-email", minutesBeforeSweep: 20 },
      { orderId: "ord_just_before", stuckAt: "2026-12-20T00:34:10.000Z", point: "after-email", minutesBeforeSweep: 0 },
      { orderId: "ord_after", stuckAt: "2026-12-20T00:34:50.000Z", point: "after-email" },
    ]);
  });

  it("counts the order_stuck and double_picked lines for Time of death, and adds nothing to a log without them", () => {
    const events = [
      stuck("2026-12-19T19:00:00.000Z", "ord_a"),
      stuck("2026-12-19T19:10:00.000Z", "ord_b"),
      line("2026-12-19T19:20:00.000Z", "double_picked", { order_id: "ord_c" }),
    ];
    assert.deepEqual(killedOrdersOf(events), { stuck: 2, doublePicked: 1 });
    assert.deepEqual(timeOfDeathOf(logOf(...events)).killedOrders, { stuck: 2, doublePicked: 1 });
    assert.equal(killedOrdersOf([line("2026-12-19T19:00:00.000Z", "worker_killed")]), undefined);
    assert.equal(Object.hasOwn(timeOfDeathOf(logOf()), "killedOrders"), false, "older logs keep today's wording");
  });
});

describe("the night of 2026-12-20, from its own files", () => {
  /** Copied byte for byte from runs/2026-12-20-live-shift/. */
  const folder = join(import.meta.dirname, "fixtures", "live-shift-2026-12-20");
  const dirs = { morning: join(folder, "morning"), gate: join(folder, "gate"), runs: join(folder, "runs") };
  /** The night's NIGHT_AT was 00:34 UTC. */
  const nightAtMs = 34 * 60_000;

  it("names ord_1_001420 as the one stuck order no sweep has judged yet, and accounts for every outage", async () => {
    const facts = await gatherFacts("2026-12-20", dirs, nightAtMs);
    assert.deepEqual(facts.unswept, [
      { orderId: "ord_1_001420", stuckAt: "2026-12-20T00:14:17.891Z", point: "after-email", minutesBeforeSweep: 20 },
    ]);
    assert.deepEqual(facts.nightSweep, { at: "2026-12-20T00:34:40.641Z" }, "that night's sweep line carries no threshold yet");
    assert.equal(facts.timeOfDeath.outages, 15);
    assert.deepEqual(facts.timeOfDeath.outcomes, { killed: 15, missed: 0, failed: 0, unknown: 0 });
    assert.deepEqual(facts.timeOfDeath.killedOrders, { stuck: 14, doublePicked: 1 }, "14 + 1 = 15");
    assert.equal(facts.resurrection?.resurrected, 13);
    assert.deepEqual(facts.purgatory, []);
  });

  it("counts 8 red cells and 2 that could not run: afterlife-omega has no red cell, and legacy has 6", async () => {
    const facts = await gatherFacts("2026-12-20", dirs, nightAtMs);
    const autopsy = facts.autopsy;
    assert.ok(autopsy !== null);
    assert.equal(autopsy.cells, 21);
    assert.equal(autopsy.redBefore.length, 8);
    assert.deepEqual(autopsy.couldNotRun, [
      { job: "afterlife-omega", point: "after-email", error: "fetch failed" },
      { job: "legacy", point: "before-done", error: "fetch failed" },
    ]);
    const byJob = new Map(autopsy.jobs.map((job) => [job.job, job]));
    const legacy = byJob.get("legacy");
    assert.equal(legacy?.redBefore, 6);
    assert.deepEqual(legacy?.redPoints, ["after-reserve", "after-charge-before-ack", "after-charge", "after-shipment-before-ack", "after-shipment", "after-email"]);
    assert.deepEqual(legacy?.couldNotRun, [{ point: "before-done", error: "fetch failed" }]);
    const afterlife = byJob.get("afterlife-omega");
    assert.equal(afterlife?.redBefore, 0);
    assert.deepEqual(afterlife?.redPoints, []);
    assert.deepEqual(afterlife?.couldNotRun, [{ point: "after-email", error: "fetch failed" }]);
    assert.equal(afterlife?.cellsRan, 6);
    const naive = byJob.get("naive-omega");
    assert.equal(naive?.redBefore, 2);
    assert.equal(naive?.redAfter, 0, "the Gatekeeper's after count is as it counts it");
    assert.equal(Object.hasOwn(naive ?? {}, "couldNotRun"), false);
    assert.deepEqual(
      facts.wentWrong.filter((problem) => problem.source === "matrix").map((problem) => problem.what),
      ["afterlife-omega at after-email could not run: fetch failed", "legacy at before-done could not run: fetch failed"],
      "What went wrong still lists both cells",
    );
  });
});
