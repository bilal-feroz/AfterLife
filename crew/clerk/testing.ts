// Fixtures for the Night Clerk's tests: one night's files, written the way the
// crew writes them, and the facts they hold. The night has a bit of everything:
// a reconcile and a quarantine, a failed resurrection and a dead letter, a
// pull request merged on its second round, a matrix cell that could not run,
// failures in the log, and two log lines that cannot be read.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MatrixRow } from "../../chaos/matrix.ts";
import type { Manifest } from "../coroner/manifest.ts";
import type { GateRecord } from "../gatekeeper/gate.ts";
import {
  factDirs,
  type FactDirs,
  type NightEvent,
  type NightFacts,
  type ResurrectionFacts,
  type SourceName,
} from "./facts.ts";

export const FIXTURE_NIGHT = "2026-12-18";

export function fixtureManifest(): Manifest {
  return {
    night: FIXTURE_NIGHT,
    generatedAt: "2026-12-18T00:20:00.000Z",
    counts: { RESUME: 1, SAFE_EXECUTE: 0, WAIT_RECHECK: 1, RECONCILE: 1, QUARANTINE: 1 },
    entries: [
      {
        orderId: "ord_1",
        class: "RESUME",
        reasons: ["the consistent list API confirms a single charge for the order: ch_1"],
        confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
        evidence: [],
        explanation: "Order ord_1 resumes after its charge.",
      },
      {
        orderId: "ord_7",
        class: "RECONCILE",
        reasons: ["the consistent list API confirms 2 charges for the order: ch_7a, ch_7b", "stock reservation res_7 is live"],
        confirmedSteps: { charge: ["ch_7a", "ch_7b"] },
        evidence: [],
        explanation: "Order ord_7 was charged twice.",
      },
      {
        orderId: "ord_9",
        class: "QUARANTINE",
        reasons: ["untagged charge ch_u9 for $99.98 could be this order's"],
        confirmedSteps: {},
        evidence: [],
        explanation: "The evidence for ord_9 is contradictory.",
      },
      {
        orderId: "ord_4",
        class: "WAIT_RECHECK",
        reasons: ["only the lagging search API answered"],
        confirmedSteps: {},
        evidence: [],
        explanation: "Order ord_4 is checked again on the next sweep.",
      },
    ],
  };
}

export function fixtureMatrixRows(): MatrixRow[] {
  const cell = { invariants: [], killed: true, duplicateChargeCents: 0, duplicateShipments: 0 };
  return [
    { ...cell, job: "legacy", point: "after-charge-before-ack", ok: false, duplicateChargeCents: 9998 },
    { ...cell, job: "legacy", point: "after-charge", ok: false, duplicateChargeCents: 9998 },
    { ...cell, job: "naive-omega", point: "after-shipment-before-ack", ok: false, duplicateShipments: 1 },
    { ...cell, job: "afterlife-omega", point: "after-charge", ok: true },
    {
      ...cell,
      job: "afterlife-omega",
      point: "after-email",
      ok: false,
      killed: false,
      error: "the job never reached its crash point",
    },
  ];
}

export function fixtureGateRecord(): GateRecord {
  return {
    night: FIXTURE_NIGHT,
    pr: 12,
    job: "naive-omega",
    sessionId: "surgeon-2026-12-18-naive-omega",
    sessionName: "surgeon-2026-12-18-naive-omega",
    branch: "night/2026-12-18/naive-omega",
    rounds: [
      {
        round: 1,
        headSha: "a1",
        findings: {
          qualityGate: { status: "ERROR", conditions: [] },
          issues: [
            {
              key: "AX1",
              rule: "typescript:S1854",
              severity: "MAJOR",
              impacts: [],
              file: "shop/jobs/naive.ts",
              line: 3,
              message: "Remove this useless assignment.",
            },
          ],
          rules: {},
          redCells: [{ job: "naive-omega", point: "after-shipment-before-ack", invariants: [], ok: false }],
          measures: {},
        },
        verdict: "red",
        fix: {
          promptFile: ".afterlife/gate-12-round-1.md",
          tirion: { sessionId: "tirion-1", finalText: "Fixed.", outcome: { status: "completed" }, costUsd: 0.4213 },
          attempts: 2,
          commit: "c1",
          pushedSha: "a2",
        },
      },
      {
        round: 2,
        headSha: "a2",
        findings: { qualityGate: { status: "OK", conditions: [] }, issues: [], rules: {}, redCells: [], measures: {} },
        verdict: "green",
      },
    ],
    outcome: { status: "merged", round: 2, reason: "quality gate OK, crash matrix green and no blocking new issues" },
  };
}

export function fixtureResurrection(): ResurrectionFacts {
  return {
    resurrected: 3,
    byClass: { RESUME: 1, SAFE_EXECUTE: 2 },
    skipped: 3,
    failed: 1,
    deadLettered: 1,
    moneyProtectedCents: 9998,
  };
}

/** Tonight's lines of the log, as gatherFacts keeps them. The first names tonight but was written before midnight. */
export function fixtureEvents(): NightEvent[] {
  const night = { night: FIXTURE_NIGHT };
  return [
    { at: "2026-12-17T23:55:00.000Z", role: "crew", event: "night-started", detail: night },
    { at: "2026-12-18T00:30:00.000Z", role: "outage-generator", event: "outage_started", detail: { outage: 0 } },
    {
      at: "2026-12-18T00:31:00.000Z",
      role: "outage-generator",
      event: "worker_killed",
      detail: { outage: 0, point: "after-charge-before-ack" },
    },
    { at: "2026-12-18T01:15:00.000Z", role: "outage-generator", event: "outage_started", detail: { outage: 1 } },
    {
      at: "2026-12-18T01:16:00.000Z",
      role: "outage-generator",
      event: "outage_failed",
      detail: { outage: 1, error: "payments did not answer" },
    },
    {
      at: "2026-12-18T02:00:00.000Z",
      role: "crew",
      event: "resumed",
      detail: { ...night, message: "picked up again from step 3 of 6" },
    },
    {
      at: "2026-12-18T03:12:00.000Z",
      role: "gatekeeper",
      event: "measures-unavailable",
      detail: { ...night, error: "SonarQube timed out" },
    },
    { at: "2026-12-18T03:20:00.000Z", role: "gatekeeper", event: "tirion-finished", detail: { ...night, costUsd: 0.4213 } },
    { at: "2026-12-18T04:00:00.000Z", role: "surgeon", event: "tirion-finished", detail: { ...night, costUsd: 0.25 } },
    { at: "2026-12-18T06:40:00.000Z", role: "crew", event: "night-finished", detail: night },
  ];
}

/** One line of the log for `event`. */
export function eventLine(event: NightEvent): string {
  return JSON.stringify({ at: event.at, role: event.role, event: event.event, ...event.detail });
}

/** The whole log: tonight's lines among other nights', a blank line, and two lines that cannot be read. */
export function fixtureLogText(): string {
  const tonight = fixtureEvents().map(eventLine);
  const lines = [
    // Before 02:00 UTC on Dec 17: the night of Dec 17's window, not tonight's.
    JSON.stringify({ at: "2026-12-17T01:00:00.000Z", role: "crew", event: "night-finished" }),
    JSON.stringify({ at: "2026-12-18T07:00:00.000Z", role: "crew", event: "night-started", night: "2026-12-19" }),
    ...tonight.slice(0, 6),
    "{not json",
    ...tonight.slice(6, 9),
    JSON.stringify({ at: "2026-12-18T02:30:00.000Z", event: "no-role" }),
    "",
    ...tonight.slice(9),
  ];
  return `${lines.join("\n")}\n`;
}

function writeText(dir: string, name: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text);
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Write the fixture night's files under `root`, except the sources in `omit`. Returns the folders. */
export function writeFixtureNight(root: string, omit: readonly SourceName[] = []): FactDirs {
  const dirs = factDirs(root);
  if (!omit.includes("manifest")) {
    writeText(dirs.morning, `manifest-${FIXTURE_NIGHT}.json`, jsonText(fixtureManifest()));
  }
  if (!omit.includes("matrix")) {
    const report = { generatedAt: "2026-12-18T01:00:00.000Z", rows: fixtureMatrixRows() };
    writeText(dirs.morning, `matrix-${FIXTURE_NIGHT}.json`, jsonText(report));
  }
  if (!omit.includes("resurrection")) {
    writeText(dirs.morning, `resurrect-${FIXTURE_NIGHT}.json`, jsonText(fixtureResurrection()));
  }
  if (!omit.includes("gate")) {
    writeText(dirs.gate, `${FIXTURE_NIGHT}-12.json`, jsonText(fixtureGateRecord()));
  }
  if (!omit.includes("events")) {
    writeText(dirs.runs, "night-shift.jsonl", fixtureLogText());
  }
  return dirs;
}

/** The facts of the fixture night, as gatherFacts reads them (with the files' paths cut short). */
export function fixtureFacts(): NightFacts {
  return {
    night: FIXTURE_NIGHT,
    mode: null,
    sources: [
      { source: "manifest", path: "morning/manifest-2026-12-18.json", status: "read" },
      { source: "matrix", path: "morning/matrix-2026-12-18.json", status: "read" },
      { source: "resurrection", path: "morning/resurrect-2026-12-18.json", status: "read" },
      { source: "gate", path: ".afterlife/gate/2026-12-18-12.json", status: "read" },
      { source: "events", path: "runs/night-shift.jsonl", status: "read" },
    ],
    timeOfDeath: {
      startedAt: "2026-12-17T23:55:00.000Z",
      endedAt: "2026-12-18T06:40:00.000Z",
      outages: 2,
      workersDied: 1,
      outcomes: { killed: 1, missed: 0, failed: 1, unknown: 0 },
    },
    resurrection: fixtureResurrection(),
    purgatory: [
      {
        orderId: "ord_7",
        class: "RECONCILE",
        evidence: "the consistent list API confirms 2 charges for the order: ch_7a, ch_7b",
        check: "decide which of ch_7a, ch_7b to keep and approve refunding the others",
      },
      {
        orderId: "ord_9",
        class: "QUARANTINE",
        evidence: "untagged charge ch_u9 for $99.98 could be this order's",
        check: "look up the order's charges, stock and shipment by hand; the crew will not touch it",
      },
    ],
    // The fixture's log names no stuck order, and holds no sweep line.
    unswept: [],
    nightSweep: null,
    surgery: [
      {
        pr: 12,
        job: "naive-omega",
        branch: "night/2026-12-18/naive-omega",
        rounds: 2,
        status: "merged",
        reason: "quality gate OK, crash matrix green and no blocking new issues",
        qualityGate: "OK",
        ci: null,
        rulesFixed: ["typescript:S1854"],
      },
    ],
    autopsy: {
      file: "matrix-2026-12-18.json",
      latest: false,
      cells: 5,
      // afterlife-omega at after-email could not run: it is not red.
      redBefore: [
        { job: "legacy", point: "after-charge-before-ack" },
        { job: "legacy", point: "after-charge" },
        { job: "naive-omega", point: "after-shipment-before-ack" },
      ],
      couldNotRun: [{ job: "afterlife-omega", point: "after-email", error: "the job never reached its crash point" }],
      redAfter: [],
      jobs: [
        {
          job: "legacy",
          cells: 2,
          redBefore: 2,
          redPoints: ["after-charge-before-ack", "after-charge"],
          operated: false,
          redAfter: null,
          reason: null,
        },
        {
          job: "naive-omega",
          cells: 1,
          redBefore: 1,
          redPoints: ["after-shipment-before-ack"],
          operated: true,
          redAfter: 0,
          reason: null,
        },
        {
          job: "afterlife-omega",
          cells: 2,
          redBefore: 0,
          redPoints: [],
          couldNotRun: [{ point: "after-email", error: "the job never reached its crash point" }],
          cellsRan: 1,
          operated: false,
          redAfter: null,
          reason: null,
        },
      ],
      duplicateChargeCents: 19996,
      duplicateShipments: 1,
    },
    wentWrong: [
      {
        source: "matrix",
        at: null,
        who: "chaos-lab",
        what: "afterlife-omega at after-email could not run: the job never reached its crash point",
      },
      { source: "resurrection", at: null, who: "resurrector", what: "1 order failed to resurrect" },
      { source: "resurrection", at: null, who: "resurrector", what: "1 recovery job landed on the dead-letter list" },
      { source: "gate", at: null, who: "gatekeeper", what: "Tirion needed 2 attempts in round 1 of pull request #12" },
      {
        source: "events",
        at: "2026-12-18T01:16:00.000Z",
        who: "outage-generator",
        what: "outage_failed: payments did not answer",
      },
      { source: "events", at: "2026-12-18T02:00:00.000Z", who: "crew", what: "resumed: picked up again from step 3 of 6" },
      {
        source: "events",
        at: "2026-12-18T03:12:00.000Z",
        who: "gatekeeper",
        what: "measures-unavailable: SonarQube timed out",
      },
      { source: "events", at: null, who: "night-shift", what: "2 lines of runs/night-shift.jsonl could not be read" },
    ],
    bill: {
      lines: [
        { what: "Tirion, pull request #12 round 1", usd: 0.4213 },
        { what: "Tirion, the Surgeon", usd: 0.25 },
      ],
      totalUsd: 0.6713,
    },
    events: fixtureEvents(),
  };
}
