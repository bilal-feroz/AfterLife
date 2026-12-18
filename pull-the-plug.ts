// `node pull-the-plug.ts [--step <name>] [--night YYYY-MM-DD] [--stuck <n>] [--clean]`:
// the pull-the-plug drill, one command for a judge.
//
// It never touches this checkout or tonight's state. It makes a throwaway
// clone of this repository (`git clone` of the committed HEAD) in a fresh
// folder under the OS temp folder, links the clone's node_modules to this
// checkout's (a junction on Windows, a symlink elsewhere), removes the clone's
// `origin` so nothing in it can push here, and runs everything in the clone:
//
//   1. starts the four services (services/start-all.ts, on free ports);
//   2. leaves a few stuck orders (--stuck, default 3) the honest way: for each,
//      it places one order and causes an outage with chaos/outage.ts, which
//      starts a real legacy worker (the clone's shop/worker.ts) on it and
//      SIGKILLs it mid-job at a crash point. No row is ever written by hand;
//   3. starts a keyless night with crew/run-night.ts as a child process;
//   4. watches runs/night-shift.jsonl until the crew is inside the step
//      (`probe` unless --step names another) and kills the crew's process tree
//      with SIGKILL (on Windows `taskkill /T /F`, which is what Node's SIGKILL
//      is there), as a pulled plug would;
//   5. starts the crew again, which resumes from its last checkpoint, and
//      waits for the night to finish;
//   6. prints the log lines just before and after the kill, the resume line,
//      and the proof: every step's started and finished lines in the log, the
//      checkpoints in checkpoints.jsonl, and the seven invariants on every
//      order it left stuck.
//
// The exit code is 0 only when the night finished, the killed step ran again,
// every step before it ran once, no finished step ran twice, and every
// invariant holds on the resurrected orders. The clone is kept for inspection
// and its path printed; --clean deletes it at the end.
//
// The kill lands as soon as the step's `started` line is in the log. A step
// that is over in milliseconds (sweep, resurrect or report on a small shop)
// can finish before the kill lands; the drill then says where the kill landed
// and exits 1. More stuck orders (--stuck) give the sweep and the resurrection
// more to do.
//
// The report goes to stdout; the modules' JSON log lines go to stderr.

import { existsSync, lstatSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { LIVE_ENV_VARS } from "@future-agi/omega-core/testing";
import { CRASH_POINT_ENV, type CrashPointName } from "./chaos/crashpoints.ts";
import { runToCrashPoint, type ChildExit, type CrashPointKill, type CrashPointRun } from "./chaos/harness.ts";
import { checkInvariants, type InvariantResult } from "./chaos/invariants.ts";
import { shopEnv } from "./chaos/jobs.ts";
import { requirePositiveInteger, systemLoopClock } from "./chaos/loop.ts";
import { stderrLog } from "./chaos/matrix-cli.ts";
import { causeOutage, OUTAGE_JOB_ID, outageSeed, type OutagePlan } from "./chaos/outage.ts";
import { takeSnapshot } from "./chaos/snapshot.ts";
import { placeNextOrder } from "./chaos/traffic.ts";
import { NIGHT_STEPS, type NightStepId } from "./crew/agents.ts";
import { WEBHOOK_ENV } from "./crew/clerk/report.ts";
import { afterlifeTimeZone } from "./crew/clerk/time.ts";
import { requireNight } from "./crew/coroner/manifest.ts";
import { STUCK_AFTER_ENV } from "./crew/coroner/sweep.ts";
import { LIVE_ENV } from "./crew/keyless.ts";
import { clockTime, nightLog, nightLogPaths, RUNS_DIR, textLine, type NightLogRecord } from "./crew/log.ts";
import { NIGHT_CRASH_ENV, nightPaths, STEP_COUNT, stepBefore } from "./crew/night.ts";
import { RESURRECTOR_QUEUE_ENV } from "./crew/resurrector/drain.ts";
import { execCommand, mustSucceed, type Exec } from "./crew/surgeon/exec.ts";
import { CREW_STATE_DIR } from "./crew/surgeon/git.ts";
import {
  CHAOS_ROLE,
  chaosRouter,
  childLogPath,
  durationText,
  exitText,
  killProcessTree,
  parseJsonLine,
  ROOT,
  startChild,
  type ChildSpec,
  type RunningChild,
} from "./night-shift.ts";
import { errorMessage, isRecord, type LogEntry, type Logger } from "./services/kit/http.ts";
import { ensureParentDir, isMainModule, type Env } from "./services/kit/service.ts";
import { DEFAULT_SEARCH_LAG_MS } from "./services/payments/server.ts";
import { SERVICE_NAMES, type ServiceName, type ServiceUrls } from "./services/start-all.ts";
import { createServiceClients } from "./shop/clients.ts";
import { now as shopNow } from "./shop/clock.ts";
import { openShopDb, type OrderStatus } from "./shop/db.ts";
import { DURABLE_DIR_ENV } from "./shop/jobs/durable/kit.ts";
import { orderStream } from "./shop/orders.ts";
import { DEFAULT_SHOP_DB } from "./shop/worker.ts";

/** Names the drill in its JSON lines. */
export const DRILL_NAME = "pull-the-plug";
export const DEFAULT_DRILL_STEP: NightStepId = "probe";
export const DEFAULT_STUCK_ORDERS = 3;
/** The crash points the drill's outages kill their workers at, in turn: never charged, charged, shipped. */
export const DRILL_POINTS: readonly CrashPointName[] = ["after-reserve", "after-charge", "after-shipment"];
/** Seeds the drill's orders and its outages' plans. */
export const DRILL_SEED = 13;
/** The clone's folder name starts with this. */
export const CLONE_PREFIX = "afterlife-pull-the-plug-";
/** How many log lines the report shows on each side of the kill. */
export const CONTEXT_LINES = 4;
/** How often the drill reads the night's log while it waits for the step. */
const POLL_MS = 5;

/** Where V8 writes coverage. The clone's processes write none: their files are not this checkout's, and go with the clone. */
export const COVERAGE_ENV = "NODE_V8_COVERAGE";

/**
 * Variables the drill never passes on: live models and the Discord webhook
 * (the drill is keyless and posts nothing), crash plans, the test runner's
 * context and coverage, and every path that could point at tonight's real state.
 */
export const DRILL_DROPPED_ENV: readonly string[] = [
  ...LIVE_ENV_VARS,
  WEBHOOK_ENV,
  NIGHT_CRASH_ENV,
  CRASH_POINT_ENV,
  "NODE_TEST_CONTEXT",
  COVERAGE_ENV,
  "SHOP_DB",
  DURABLE_DIR_ENV,
  RESURRECTOR_QUEUE_ENV,
  "SERVICES_DATA_DIR",
  "MATRIX_OUT_DIR",
];

export type DrillTimeouts = {
  /** For the services to say where they listen. */
  servicesMs: number;
  /** For each outage's worker to reach its crash point. */
  reachMs: number;
  /** For the crew to be inside the step. */
  stepMs: number;
  /** For the restarted crew to finish the night. */
  finishMs: number;
};

export const DEFAULT_DRILL_TIMEOUTS: DrillTimeouts = {
  servicesMs: 30_000,
  reachMs: 60_000,
  stepMs: 15 * 60_000,
  finishMs: 30 * 60_000,
};

// ---------------------------------------------------------------------------
// Arguments

export type DrillArgs = { step: NightStepId; night: string; stuckOrders: number; clean: boolean };

export function isNightStep(value: string): value is NightStepId {
  return (NIGHT_STEPS as readonly string[]).includes(value);
}

/** `name` when it names a step of the night; otherwise a RangeError listing them. */
export function requireStep(name: string): NightStepId {
  if (!isNightStep(name)) {
    throw new RangeError(`--step must be one of ${NIGHT_STEPS.join(", ")}, got ${name}`);
  }
  return name;
}

/**
 * `--step` (default probe), `--night` (default: the UTC date of `at`, the
 * shop's clock), `--stuck` (default 3) and `--clean`. Anything else throws.
 */
export function parseDrillArgs(args: readonly string[], at: string = shopNow()): DrillArgs {
  const { values } = parseArgs({
    args: [...args],
    options: {
      step: { type: "string" },
      night: { type: "string" },
      stuck: { type: "string" },
      clean: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  return {
    step: requireStep(values.step ?? DEFAULT_DRILL_STEP),
    night: requireNight(values.night ?? at.slice(0, 10)),
    stuckOrders: values.stuck === undefined ? DEFAULT_STUCK_ORDERS : requirePositiveInteger("--stuck", Number(values.stuck)),
    clean: values.clean ?? false,
  };
}

// ---------------------------------------------------------------------------
// The night's log and checkpoints, read back

/** What a step's line says: `<step>_started`, `_finished`, `_skipped` or `_failed`. */
export const STEP_LINE_KINDS = ["started", "finished", "skipped", "failed"] as const;

export type StepLineKind = (typeof STEP_LINE_KINDS)[number];

/** The lines that end one run of the night. */
export const NIGHT_END_EVENTS: ReadonlySet<string> = new Set(["night_finished", "night_failed", "night_already_finished"]);

function readIfThere(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

function isLogRecord(entry: LogEntry): entry is NightLogRecord {
  return (
    typeof entry.at === "string" &&
    typeof entry.night === "string" &&
    typeof entry.role === "string" &&
    typeof entry.event === "string" &&
    typeof entry.message === "string"
  );
}

/** The records in the text of `night-shift.jsonl`, only those of `night` when it is given. Other lines are skipped. */
export function parseNightRecords(text: string, night?: string): NightLogRecord[] {
  return text
    .split(/\r?\n/)
    .map(parseJsonLine)
    .filter((entry): entry is NightLogRecord => entry !== undefined && isLogRecord(entry))
    .filter((record) => night === undefined || record.night === night);
}

/** The records of `night-shift.jsonl` at `path`; none when it is not there yet. */
export function readNightRecords(path: string, night?: string): NightLogRecord[] {
  return parseNightRecords(readIfThere(path), night);
}

/** The step and the kind of a step's line, or undefined for any other event (`sweep_cycle_started` included). */
export function stepEvent(event: string): { step: NightStepId; kind: StepLineKind } | undefined {
  const cut = event.lastIndexOf("_");
  const step = event.slice(0, cut);
  const kind = event.slice(cut + 1);
  return cut > 0 && isNightStep(step) && (STEP_LINE_KINDS as readonly string[]).includes(kind)
    ? { step, kind: kind as StepLineKind }
    : undefined;
}

/** Where `step` is by its last line: running (it started), ended (finished, skipped or failed), or not started. */
export type StepState = "not-started" | "running" | "ended";

export function stepState(records: readonly Pick<NightLogRecord, "event">[], step: NightStepId): StepState {
  let state: StepState = "not-started";
  for (const record of records) {
    const line = stepEvent(record.event);
    if (line?.step === step) {
      state = line.kind === "started" ? "running" : "ended";
    }
  }
  return state;
}

/** The step the crew was inside at the end of `records`: the one whose start is the last step line. Undefined between steps. */
export function stepInside(records: readonly Pick<NightLogRecord, "event">[]): NightStepId | undefined {
  const last = records.map((record) => stepEvent(record.event)).findLast((line) => line !== undefined);
  return last?.kind === "started" ? last.step : undefined;
}

/** How many times a step's lines say it started, finished (or skipped) and failed. */
export type StepCount = { started: number; finished: number; failed: number };

function perStep<T>(make: () => T): Record<NightStepId, T> {
  return Object.fromEntries(NIGHT_STEPS.map((step) => [step, make()])) as Record<NightStepId, T>;
}

export function countStepLines(records: readonly Pick<NightLogRecord, "event">[]): Record<NightStepId, StepCount> {
  const counts = perStep<StepCount>(() => ({ started: 0, finished: 0, failed: 0 }));
  for (const record of records) {
    const line = stepEvent(record.event);
    if (line === undefined) {
      continue;
    }
    const count = counts[line.step];
    if (line.kind === "started") {
      count.started += 1;
    } else if (line.kind === "failed") {
      count.failed += 1;
    } else {
      count.finished += 1;
    }
  }
  return counts;
}

/** What the drill reads of a checkpoint. */
export type CheckpointLine = Pick<AgentWorkflowCheckpoint, "phase" | "nextNodeIds">;

function isCheckpointLine(entry: LogEntry): boolean {
  return typeof entry.phase === "string" && Array.isArray(entry.nextNodeIds);
}

/** The checkpoints in the text of `checkpoints.jsonl`, in the order they were written. */
export function parseCheckpointLines(text: string): CheckpointLine[] {
  return text
    .split(/\r?\n/)
    .map(parseJsonLine)
    .filter((entry): entry is LogEntry => entry !== undefined && isCheckpointLine(entry))
    .map((entry) => entry as unknown as CheckpointLine);
}

export function readCheckpointLines(path: string): CheckpointLine[] {
  return parseCheckpointLines(readIfThere(path));
}

/** For every step, how many checkpoints were written right after it: one each, for a night where no finished step ran twice. */
export function countCheckpoints(checkpoints: readonly CheckpointLine[]): Record<NightStepId, number> {
  const counts = perStep(() => 0);
  for (const checkpoint of checkpoints) {
    const step = checkpoint.phase === "after_superstep" ? stepBefore(checkpoint) : undefined;
    if (step !== undefined) {
      counts[step] += 1;
    }
  }
  return counts;
}

/** What the drill saw while it waited for the step. */
export type WaitStatus = "inside" | "ended" | "night-ended" | "crew-exited";

/**
 * Whether the wait for `step` is over, and how: the crew exited by itself, it
 * is inside the step, the step is already over, or the night ended before the
 * step began. Undefined while the step is still to come.
 */
export function classifyWait(records: readonly Pick<NightLogRecord, "event">[], step: NightStepId, crewExited: boolean): WaitStatus | undefined {
  if (crewExited) {
    return "crew-exited";
  }
  const state = stepState(records, step);
  if (state === "running") {
    return "inside";
  }
  if (state === "ended") {
    return "ended";
  }
  return records.some((record) => NIGHT_END_EVENTS.has(record.event)) ? "night-ended" : undefined;
}

// ---------------------------------------------------------------------------
// The verdict

/** One order the drill left stuck. */
export type StuckOrder = { orderId: string; point: CrashPointName; planHash: string };

/** One resurrected order after the night: its status and the seven invariants. */
export type OrderCheck = { orderId: string; status: OrderStatus | null; results: InvariantResult[] };

/** Everything the verdict is drawn from. */
export type DrillEvidence = {
  step: NightStepId;
  /** The night's log up to the kill. */
  beforeKill: readonly NightLogRecord[];
  /** The night's log after the kill: the restarted crew's lines. */
  afterKill: readonly NightLogRecord[];
  /** Checkpoints written right after each step (countCheckpoints). */
  checkpoints: Readonly<Record<NightStepId, number>>;
  /** How the restarted crew exited. */
  finishExit: ChildExit;
  orders: readonly OrderCheck[];
};

export type DrillCheck = { ok: boolean; text: string };

export type DrillVerdict = { ok: boolean; checks: DrillCheck[] };

/** `step 3 of 6, probe`. */
export function stepLabel(step: NightStepId): string {
  return `step ${NIGHT_STEPS.indexOf(step) + 1} of ${STEP_COUNT}, ${step}`;
}

function times(count: number): string {
  if (count === 1) {
    return "once";
  }
  return count === 2 ? "twice" : `${count} times`;
}

function killCheck(evidence: DrillEvidence): DrillCheck {
  const inside = stepInside(evidence.beforeKill);
  if (inside === evidence.step) {
    return { ok: true, text: `the kill landed inside ${stepLabel(inside)}` };
  }
  const where = inside === undefined ? "between steps" : `inside ${stepLabel(inside)}`;
  return { ok: false, text: `the kill landed ${where}, not inside ${evidence.step}` };
}

function resumeCheck(evidence: DrillEvidence): DrillCheck {
  const resume = evidence.afterKill.find((record) => record.event === "night_resumed");
  if (resume === undefined) {
    return { ok: false, text: "the restarted crew wrote no resume line" };
  }
  return resume.stepId === evidence.step
    ? { ok: true, text: `the restarted crew said "${resume.message}"` }
    : { ok: false, text: `the restarted crew picked up at ${String(resume.stepId)}, not at ${evidence.step}: "${resume.message}"` };
}

function rerunCheck(evidence: DrillEvidence): DrillCheck {
  const before = countStepLines(evidence.beforeKill)[evidence.step];
  const after = countStepLines(evidence.afterKill)[evidence.step];
  const ok = before.started === 1 && before.finished === 0 && after.started === 1 && after.finished === 1;
  return ok
    ? { ok, text: `${evidence.step} was running when it was killed, and ran again after the restart: started twice, finished once` }
    : {
        ok,
        text: `${evidence.step} started ${times(before.started)} before the kill and ${times(after.started)} after it, and finished ${times(before.finished + after.finished)}`,
      };
}

function ranOnce(count: StepCount, checkpoints: number): boolean {
  return count.started === 1 && count.finished === 1 && checkpoints === 1;
}

function stepsBefore(step: NightStepId): NightStepId[] {
  return NIGHT_STEPS.slice(0, NIGHT_STEPS.indexOf(step));
}

function earlierStepsCheck(evidence: DrillEvidence): DrillCheck {
  const earlier = stepsBefore(evidence.step);
  if (earlier.length === 0) {
    return { ok: true, text: `${evidence.step} is the first step: nothing ran before it` };
  }
  const counts = countStepLines([...evidence.beforeKill, ...evidence.afterKill]);
  const twice = earlier.filter((step) => !ranOnce(counts[step], evidence.checkpoints[step]));
  return twice.length === 0
    ? { ok: true, text: `every step before ${evidence.step} ran once: ${earlier.join(", ")}` }
    : { ok: false, text: `not every step before ${evidence.step} ran once: ${twice.join(", ")}` };
}

function noTwiceCheck(evidence: DrillEvidence): DrillCheck {
  const counts = countStepLines([...evidence.beforeKill, ...evidence.afterKill]);
  const repeated = NIGHT_STEPS.filter((step) => counts[step].finished > 1 || evidence.checkpoints[step] > 1).map(
    (step) => `${step} finished ${times(counts[step].finished)} with ${evidence.checkpoints[step]} checkpoints`,
  );
  return repeated.length === 0
    ? { ok: true, text: "no finished step ran twice: no step has more than one finished line or more than one checkpoint" }
    : { ok: false, text: `a finished step ran again: ${repeated.join("; ")}` };
}

function finishedCheck(evidence: DrillEvidence): DrillCheck {
  const counts = countStepLines([...evidence.beforeKill, ...evidence.afterKill]);
  const unfinished = NIGHT_STEPS.filter((step) => counts[step].finished === 0);
  const finished = evidence.afterKill.some((record) => record.event === "night_finished");
  if (finished && evidence.finishExit.code === 0 && unfinished.length === 0) {
    return { ok: true, text: `the night finished: all ${STEP_COUNT} steps, and the restarted crew exited 0` };
  }
  const last = evidence.afterKill.at(-1);
  const said = last === undefined ? "it wrote nothing" : `its last line: "${last.message}"`;
  return { ok: false, text: `the night did not finish (the crew ended with ${exitText(evidence.finishExit)}; ${said})` };
}

function brokenText(check: OrderCheck): string {
  return check.results
    .filter((result) => !result.ok)
    .map((result) => `${check.orderId} ${result.name}: ${result.detail}`)
    .join("; ");
}

function invariantsCheck(evidence: DrillEvidence): DrillCheck {
  const { orders } = evidence;
  if (orders.length === 0) {
    return { ok: false, text: "no order was left stuck, so nothing was resurrected to check" };
  }
  const broken = orders.map(brokenText).filter((text) => text !== "");
  const total = orders.reduce((sum, order) => sum + order.results.length, 0);
  return broken.length === 0
    ? { ok: true, text: `the seven invariants hold on all ${orders.length} resurrected orders (${total} checks)` }
    : { ok: false, text: `invariants broken: ${broken.join("; ")}` };
}

/**
 * The drill passes when the kill landed inside the step, the restarted crew
 * said it picked up there, the step ran again, every step before it ran once,
 * no finished step ran twice (by its lines and by its checkpoints), the night
 * finished, and every invariant holds on every order the drill left stuck.
 */
export function drillVerdict(evidence: DrillEvidence): DrillVerdict {
  const checks = [
    killCheck(evidence),
    resumeCheck(evidence),
    rerunCheck(evidence),
    earlierStepsCheck(evidence),
    noTwiceCheck(evidence),
    finishedCheck(evidence),
    invariantsCheck(evidence),
  ];
  return { ok: checks.every((check) => check.ok), checks };
}

// ---------------------------------------------------------------------------
// The report

export type DrillReport = {
  clone: string;
  commit: string;
  night: string;
  step: NightStepId;
  /** AFTERLIFE_TZ: the zone the log's clock is shown in. */
  timeZone: string;
  stuck: StuckOrder[];
  kill: { pid: number | undefined; at: string; checkpointsOnDisk: number };
  restartPid: number | undefined;
  beforeKill: NightLogRecord[];
  afterKill: NightLogRecord[];
  counts: Record<NightStepId, StepCount>;
  checkpoints: Record<NightStepId, number>;
  orders: OrderCheck[];
  verdict: DrillVerdict;
};

/** The records as lines of `runs/night-shift.log`. */
export function logLines(records: readonly NightLogRecord[], timeZone: string): string[] {
  return records.map((record) => textLine(record.at, record.role, record.message, record.event, timeZone).trimEnd());
}

function section(title: string, lines: readonly string[]): string[] {
  return ["", title, ...lines.map((line) => `  ${line}`)];
}

function killLine(report: DrillReport): string {
  const inside = stepInside(report.beforeKill);
  const where = inside === undefined ? "between steps" : `inside ${stepLabel(inside)}`;
  const pid = report.kill.pid ?? "unknown";
  return `>>> ${clockTime(report.kill.at, report.timeZone)}  SIGKILL to the crew's process tree (pid ${pid}), ${where}; ${report.kill.checkpointsOnDisk} checkpoints were on disk`;
}

function resumeLines(report: DrillReport): string[] {
  const resume = report.afterKill.filter((record) => record.event === "night_resumed");
  return resume.length === 0 ? ["(none: the restarted crew wrote no resume line)"] : logLines(resume, report.timeZone);
}

function countTable(report: DrillReport): string[] {
  const header = `${"step".padEnd(10)}${"started".padStart(8)}${"finished".padStart(10)}${"checkpoints".padStart(13)}`;
  const rows = NIGHT_STEPS.map((step) => {
    const count = report.counts[step];
    const note = step === report.step ? "   <- killed inside it, so it ran again" : "";
    return `${step.padEnd(10)}${String(count.started).padStart(8)}${String(count.finished).padStart(10)}${String(report.checkpoints[step]).padStart(13)}${note}`;
  });
  return [header, ...rows];
}

function orderLines(report: DrillReport): string[] {
  return report.orders.map((check) => {
    const stuck = report.stuck.find((order) => order.orderId === check.orderId);
    const how = stuck === undefined ? "" : ` (killed at ${stuck.point}, plan ${stuck.planHash.slice(0, 12)})`;
    const held = check.results.filter((result) => result.ok).length;
    const broken = brokenText(check);
    const state = `${check.status ?? "missing"}, ${held} of ${check.results.length} invariants hold`;
    return `${check.orderId}${how}: now ${state}${broken === "" ? "" : `; broken: ${broken}`}`;
  });
}

/** The drill's findings, as the judge reads them. */
export function renderDrillReport(report: DrillReport): string {
  const lines = [
    ...section("Before the kill, the end of runs/night-shift.log:", [...logLines(report.beforeKill.slice(-CONTEXT_LINES), report.timeZone), killLine(report)]),
    ...section(`After the restart (pid ${report.restartPid ?? "unknown"}):`, logLines(report.afterKill.slice(0, CONTEXT_LINES), report.timeZone)),
    ...section("The resume line:", resumeLines(report)),
    ...section("Each step's lines in runs/night-shift.jsonl and its checkpoints in checkpoints.jsonl:", countTable(report)),
    ...section("The orders the outages left stuck, after the night:", orderLines(report)),
    ...section(
      report.verdict.ok ? "PASS: no finished step ran twice, and the killed step ran again." : "FAIL:",
      report.verdict.checks.map((check) => `${check.ok ? "[ok]  " : "[FAIL]"} ${check.text}`),
    ),
  ];
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Environments

/** Every child's environment: `env` without DRILL_DROPPED_ENV. */
export function drillBaseEnv(env: Env): Env {
  const base: Env = { ...env };
  for (const name of DRILL_DROPPED_ENV) {
    delete base[name];
  }
  return base;
}

/**
 * The crew's environment: keyless whatever `env` says, the clone's shop
 * database and the drill's services, and CORONER_STUCK_AFTER_MS=0, because
 * every worker the outages killed is known to be dead.
 */
export function drillCrewEnv(env: Env, shop: { dbPath: string; urls: ServiceUrls }): Env {
  return {
    ...drillBaseEnv(env),
    ...shopEnv({ services: shop.urls, dbPath: shop.dbPath }),
    [LIVE_ENV]: "0",
    [STUCK_AFTER_ENV]: "0",
  };
}

/** The services' environment: free ports, and their databases inside the clone. */
export function drillServicesEnv(env: Env, dir: string): Env {
  return { ...drillBaseEnv(env), SERVICES_BASE_PORT: "0", SERVICES_DATA_DIR: join(dir, CREW_STATE_DIR, "services") };
}

/** The services' URLs from services/start-all.ts's `services_started` line, or undefined for any other line. */
export function parseServicesStarted(line: string): ServiceUrls | undefined {
  const entry = parseJsonLine(line);
  const services = entry?.services;
  if (entry?.event !== "services_started" || !isRecord(services)) {
    return undefined;
  }
  const urls: Partial<Record<ServiceName, string>> = {};
  for (const name of SERVICE_NAMES) {
    const url = services[name];
    if (typeof url !== "string" || url === "") {
      return undefined;
    }
    urls[name] = url;
  }
  return urls as ServiceUrls;
}

// ---------------------------------------------------------------------------
// The throwaway clone

export type ThrowawayClone = { dir: string; commit: string };

/** Remove the link at `path`, never what it points at. Nothing there is fine; anything but a link is refused. */
export function removeLink(path: string): void {
  let isLink: boolean;
  try {
    isLink = lstatSync(path).isSymbolicLink();
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!isLink) {
    throw new Error(`${path} is not a link, so the clone is left as it is`);
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isRecord(error) || (error.code !== "EPERM" && error.code !== "EISDIR")) {
      throw error;
    }
    // A directory junction on Windows: removing the directory entry removes only the link.
    rmdirSync(path);
  }
}

/** Delete the clone: its node_modules link first, so the checkout's node_modules is never followed. */
export function removeClone(dir: string): void {
  removeLink(join(dir, "node_modules"));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
}

/**
 * Clone `source` (its committed HEAD) into a new folder under `parent`, take
 * away its `origin` so nothing in it can push to `source`, and link its
 * node_modules to the source's: a junction on Windows, a symlink elsewhere.
 */
export async function makeThrowawayClone(source: string, parent: string = tmpdir(), exec: Exec = execCommand): Promise<ThrowawayClone> {
  const modules = resolve(source, "node_modules");
  if (!existsSync(modules)) {
    throw new Error(`${modules} is missing: run npm ci first`);
  }
  const dir = mkdtempSync(join(parent, CLONE_PREFIX));
  try {
    await mustSucceed(exec, "git", ["clone", "--quiet", resolve(source), dir]);
    await mustSucceed(exec, "git", ["remote", "remove", "origin"], { cwd: dir });
    symlinkSync(modules, join(dir, "node_modules"), "junction");
    const commit = (await mustSucceed(exec, "git", ["rev-parse", "--short", "HEAD"], { cwd: dir })).trim();
    return { dir, commit };
  } catch (error) {
    removeClone(dir);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The drill's parts

export type DrillOptions = DrillArgs & {
  /** The checkout to clone. */
  source: string;
  /** The environment every child starts from. */
  env: Env;
  /** Where the clone goes. Default: the OS temp folder. */
  tempDir?: string;
  timeouts?: Partial<DrillTimeouts>;
  platform?: NodeJS.Platform;
  /** Runs git, and taskkill on Windows. */
  exec?: Exec;
  /** Gets the report, a piece at a time. */
  print: (text: string) => void;
  /** Gets the modules' JSON log lines. */
  log: Logger;
  /** Hears of every child the drill starts, so a caller can kill them on Ctrl+C. */
  onChild?: (child: RunningChild) => void;
};

type DrillContext = {
  dir: string;
  night: string;
  step: NightStepId;
  stuckOrders: number;
  runsDir: string;
  jsonPath: string;
  historyPath: string;
  dbPath: string;
  env: Env;
  timeZone: string;
  timeouts: DrillTimeouts;
  platform: NodeJS.Platform;
  exec: Exec;
  print: (text: string) => void;
  log: Logger;
  children: RunningChild[];
  onChild: (child: RunningChild) => void;
};

function drillContext(dir: string, options: DrillOptions): DrillContext {
  const runsDir = join(dir, RUNS_DIR);
  return {
    dir,
    night: options.night,
    step: options.step,
    stuckOrders: options.stuckOrders,
    runsDir,
    jsonPath: nightLogPaths(runsDir).json,
    historyPath: nightPaths(dir, options.night).history,
    dbPath: join(dir, DEFAULT_SHOP_DB),
    env: options.env,
    timeZone: afterlifeTimeZone(options.env),
    timeouts: { ...DEFAULT_DRILL_TIMEOUTS, ...options.timeouts },
    platform: options.platform ?? process.platform,
    exec: options.exec ?? execCommand,
    print: options.print,
    log: options.log,
    children: [],
    onChild: options.onChild ?? (() => undefined),
  };
}

function launchChild(ctx: DrillContext, spec: ChildSpec): RunningChild {
  const running = startChild(spec, { runsDir: ctx.runsDir, platform: ctx.platform, nowMs: Date.now() });
  ctx.children.push(running);
  ctx.onChild(running);
  return running;
}

function hasExited(running: RunningChild): boolean {
  return running.child.exitCode !== null || running.child.signalCode !== null;
}

type Outcome<T> = { kind: "value"; value: T } | { kind: "exited"; exit: ChildExit } | { kind: "timeout" };

/** What happens first: `wanted`, the child's exit, or the end of `timeoutMs`. */
async function firstOf<T>(wanted: Promise<T>, running: RunningChild, timeoutMs: number): Promise<Outcome<T>> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      wanted.then((value): Outcome<T> => ({ kind: "value", value })),
      running.exited.then((exit): Outcome<T> => ({ kind: "exited", exit })),
      systemLoopClock.sleep(timeoutMs, timer.signal).then((): Outcome<T> => ({ kind: "timeout" })),
    ]);
  } finally {
    timer.abort();
  }
}

/** Start services/start-all.ts in the clone on free ports, and read their URLs from its first line. */
async function startDrillServices(ctx: DrillContext): Promise<ServiceUrls> {
  let announce: (urls: ServiceUrls) => void = () => undefined;
  const announced = new Promise<ServiceUrls>((resolveUrls) => {
    announce = resolveUrls;
  });
  const running = launchChild(ctx, {
    name: "services",
    label: "the services",
    args: [join(ctx.dir, "services", "start-all.ts")],
    env: drillServicesEnv(ctx.env, ctx.dir),
    cwd: ctx.dir,
    onLine: (line) => {
      const urls = parseServicesStarted(line);
      if (urls !== undefined) {
        announce(urls);
      }
    },
  });
  const outcome = await firstOf(announced, running, ctx.timeouts.servicesMs);
  if (outcome.kind === "value") {
    return outcome.value;
  }
  const what = outcome.kind === "exited" ? `they exited (${exitText(outcome.exit)})` : `no word within ${durationText(ctx.timeouts.servicesMs)}`;
  throw new Error(`the services did not start: ${what}; see ${childLogPath(ctx.runsDir, "services")}`);
}

/** The drill's outage number `index`: a kill at the next of DRILL_POINTS, and nothing else. */
export function drillOutage(index: number, seed: number = DRILL_SEED): OutagePlan {
  return {
    index,
    waitMs: 0,
    crash: { jobId: OUTAGE_JOB_ID, point: DRILL_POINTS[index % DRILL_POINTS.length], seed: outageSeed(seed, index) },
    disruption: { kind: "none" },
  };
}

/** The harness's kill, with the clone's legacy worker as the victim instead of this checkout's, writing no coverage. */
export function cloneCrash(
  dir: string,
  crash: (run: CrashPointRun) => Promise<CrashPointKill> = runToCrashPoint,
): (run: CrashPointRun) => Promise<CrashPointKill> {
  const worker = join(dir, "shop", "worker.ts");
  return (run) =>
    crash({
      ...run,
      command: {
        args: [worker, ...run.command.args.slice(1)],
        // An unset variable is not passed to the child.
        env: { ...run.command.env, [COVERAGE_ENV]: undefined },
      },
    });
}

/** The outage generator's log lines: to the drill's log, and the six that matter to the clone's night log, with role chaos. */
function outageLogger(ctx: DrillContext): Logger {
  const route = chaosRouter();
  const shift = nightLog({ night: ctx.night, dir: ctx.runsDir, timeZone: ctx.timeZone });
  return (entry) => {
    ctx.log(entry);
    const routed = route(entry);
    if (routed !== undefined) {
      shift(CHAOS_ROLE, routed.event, routed.message, routed.details);
    }
  };
}

/**
 * Leave `stuckOrders` orders stuck the way a night does: place one order, then
 * let chaos/outage.ts start a real legacy worker on it and SIGKILL it mid-job.
 * Throws when an outage leaves no stuck order.
 */
async function leaveStuckOrders(ctx: DrillContext, urls: ServiceUrls): Promise<StuckOrder[]> {
  ensureParentDir(ctx.dbPath);
  const db = openShopDb(ctx.dbPath);
  const next = orderStream(DRILL_SEED);
  const log = outageLogger(ctx);
  const stuck: StuckOrder[] = [];
  try {
    for (let index = 0; index < ctx.stuckOrders; index += 1) {
      placeNextOrder(db, next);
      const outage = drillOutage(index);
      const result = await causeOutage(outage, {
        services: urls,
        dbPath: ctx.dbPath,
        tagCharges: true,
        normalSearchLagMs: DEFAULT_SEARCH_LAG_MS,
        reachTimeoutMs: ctx.timeouts.reachMs,
        settleMs: 0,
        log,
        crash: cloneCrash(ctx.dir),
      });
      const order = result.order;
      if (order?.outcome !== "order_stuck") {
        throw new Error(`outage ${index} left no stuck order: ${result.error ?? order?.outcome ?? "no order"}`);
      }
      stuck.push({ orderId: order.id, point: outage.crash.point, planHash: result.planHash });
    }
  } finally {
    db.close();
  }
  return stuck;
}

function startCrew(ctx: DrillContext, urls: ServiceUrls): RunningChild {
  return launchChild(ctx, {
    name: "crew",
    label: "the crew",
    args: [join(ctx.dir, "crew", "run-night.ts"), "--night", ctx.night],
    env: drillCrewEnv(ctx.env, { dbPath: ctx.dbPath, urls }),
    cwd: ctx.dir,
  });
}

/** Read the night's log every POLL_MS until the crew is inside the step, or the wait is over some other way. */
async function waitUntilInside(ctx: DrillContext, crew: RunningChild): Promise<WaitStatus | "timeout"> {
  const giveUpAt = Date.now() + ctx.timeouts.stepMs;
  while (Date.now() < giveUpAt) {
    const status = classifyWait(readNightRecords(ctx.jsonPath, ctx.night), ctx.step, hasExited(crew));
    if (status !== undefined) {
      return status;
    }
    await delay(POLL_MS);
  }
  return "timeout";
}

const MISSED: Readonly<Record<Exclude<WaitStatus, "inside"> | "timeout", (ctx: DrillContext) => string>> = {
  ended: (ctx) =>
    `${ctx.step} started and finished between two looks at the log, so it could not be killed inside; try a slower step such as probe, or more stuck orders (--stuck)`,
  "night-ended": (ctx) => `the night ended before ${ctx.step} started; see ${ctx.jsonPath}`,
  "crew-exited": (ctx) => `the crew exited before it was inside ${ctx.step}; see ${childLogPath(ctx.runsDir, "crew")}`,
  timeout: (ctx) => `the crew was not inside ${ctx.step} within ${durationText(ctx.timeouts.stepMs)}`,
};

type Kill = { pid: number | undefined; at: string; beforeKill: NightLogRecord[]; checkpointsOnDisk: number };

/** SIGKILL the crew's whole process tree, wait for it to be gone, and read what it left on disk. */
async function pullThePlug(ctx: DrillContext, crew: RunningChild): Promise<Kill> {
  const at = new Date().toISOString();
  await killProcessTree(crew.child, ctx.platform, ctx.exec);
  await crew.exited;
  return {
    pid: crew.pid,
    at,
    beforeKill: readNightRecords(ctx.jsonPath, ctx.night),
    checkpointsOnDisk: readCheckpointLines(ctx.historyPath).length,
  };
}

async function waitForNight(ctx: DrillContext, crew: RunningChild): Promise<ChildExit> {
  const outcome = await firstOf(new Promise<never>(() => undefined), crew, ctx.timeouts.finishMs);
  if (outcome.kind === "exited") {
    return outcome.exit;
  }
  throw new Error(`the restarted crew did not finish the night within ${durationText(ctx.timeouts.finishMs)}`);
}

/** Every invariant on each order the drill left stuck, read from the clone's shop and the services. */
async function checkOrders(ctx: DrillContext, urls: ServiceUrls, stuck: readonly StuckOrder[]): Promise<OrderCheck[]> {
  const db = openShopDb(ctx.dbPath);
  try {
    const clients = createServiceClients(urls);
    const checks: OrderCheck[] = [];
    for (const order of stuck) {
      const snapshot = await takeSnapshot(order.orderId, db, clients);
      checks.push({ orderId: order.orderId, status: snapshot.order?.status ?? null, results: checkInvariants(snapshot) });
    }
    return checks;
  } finally {
    db.close();
  }
}

async function stopChildren(ctx: DrillContext): Promise<void> {
  for (const running of ctx.children) {
    if (!hasExited(running)) {
      await killProcessTree(running.child, ctx.platform, ctx.exec);
    }
    await running.exited;
  }
}

function stuckLines(stuck: readonly StuckOrder[]): string {
  const lines = stuck.map((order) => `  ${order.orderId}: its legacy worker was SIGKILLed at ${order.point} (plan ${order.planHash.slice(0, 12)})`);
  return `Left ${stuck.length} stuck orders the honest way, each by a real outage (chaos/outage.ts):\n${lines.join("\n")}\n`;
}

/** Everything after the clone is made: the services, the outages, the night, the kill, the restart and the proof. */
async function drillIn(ctx: DrillContext, clone: ThrowawayClone): Promise<DrillReport> {
  const urls = await startDrillServices(ctx);
  ctx.print(`The services are up: ${SERVICE_NAMES.map((name) => `${name} ${urls[name]}`).join(", ")}\n`);
  const stuck = await leaveStuckOrders(ctx, urls);
  ctx.print(stuckLines(stuck));
  const first = startCrew(ctx, urls);
  ctx.print(`Started a keyless night (${ctx.night}) with crew/run-night.ts, pid ${first.pid ?? "unknown"}; waiting until it is inside ${stepLabel(ctx.step)}...\n`);
  const status = await waitUntilInside(ctx, first);
  if (status !== "inside") {
    throw new Error(MISSED[status](ctx));
  }
  const kill = await pullThePlug(ctx, first);
  ctx.print(`Pulled the plug: SIGKILL to the crew's process tree (pid ${kill.pid ?? "unknown"}).\n`);
  const second = startCrew(ctx, urls);
  ctx.print(`Started the crew again, pid ${second.pid ?? "unknown"}; waiting for the night to finish...\n`);
  const finishExit = await waitForNight(ctx, second);
  const afterKill = readNightRecords(ctx.jsonPath, ctx.night).slice(kill.beforeKill.length);
  const checkpoints = countCheckpoints(readCheckpointLines(ctx.historyPath));
  const orders = await checkOrders(ctx, urls, stuck);
  const verdict = drillVerdict({ step: ctx.step, beforeKill: kill.beforeKill, afterKill, checkpoints, finishExit, orders });
  const report: DrillReport = {
    clone: clone.dir,
    commit: clone.commit,
    night: ctx.night,
    step: ctx.step,
    timeZone: ctx.timeZone,
    stuck,
    kill: { pid: kill.pid, at: kill.at, checkpointsOnDisk: kill.checkpointsOnDisk },
    restartPid: second.pid,
    beforeKill: kill.beforeKill,
    afterKill,
    counts: countStepLines([...kill.beforeKill, ...afterKill]),
    checkpoints,
    orders,
    verdict,
  };
  ctx.print(renderDrillReport(report));
  return report;
}

function closingNote(ctx: DrillContext, clean: boolean): string {
  if (clean) {
    try {
      removeClone(ctx.dir);
      return "\nDeleted the clone (--clean).\n";
    } catch (error) {
      return `\nCould not delete the clone (${errorMessage(error)}); it is still at ${ctx.dir}\n`;
    }
  }
  return [
    "",
    `The clone is kept for inspection: ${ctx.dir}`,
    `  its night log: ${join(ctx.dir, RUNS_DIR, "night-shift.log")}`,
    `  its Morning Report: ${join(ctx.dir, "morning", `${ctx.night}.md`)}`,
    "  Its node_modules is a link to this checkout's: to delete the clone by hand, remove that link first, or run the drill with --clean.",
    "",
  ].join("\n");
}

/**
 * Run the drill in a throwaway clone of `source` and print what it found.
 * Resolves with the report, whose verdict says whether it passed; throws when
 * the drill could not get as far as the kill and the restart. Every child it
 * started is stopped before it returns, and the clone is deleted when `clean`.
 */
export async function runDrill(options: DrillOptions): Promise<DrillReport> {
  // A bad AFTERLIFE_TZ stops the drill before it makes anything.
  afterlifeTimeZone(options.env);
  const clone = await makeThrowawayClone(options.source, options.tempDir, options.exec);
  const ctx = drillContext(clone.dir, options);
  ctx.print(
    `pull-the-plug: the drill runs in a throwaway clone of this checkout at commit ${clone.commit}:\n  ${clone.dir}\nThis checkout and its .afterlife state are not touched.\n`,
  );
  try {
    return await drillIn(ctx, clone);
  } finally {
    await stopChildren(ctx);
    ctx.print(closingNote(ctx, options.clean));
  }
}

// ---------------------------------------------------------------------------
// Ctrl+C

/** The exit code after Ctrl+C or SIGTERM: 128 plus SIGINT's number, as a shell reports it. */
export const SIGNAL_EXIT_CODE = 130;

/** What stopping on a signal needs: how to kill one child with whatever it started, how to exit, and where to log. */
export type SignalStop<T> = {
  kill: (child: T) => Promise<void>;
  exit: (code: number) => void;
  log: Logger;
};

/**
 * Kill every child the drill started, all at once, wait until every kill has
 * settled, then exit with SIGNAL_EXIT_CODE. A kill that fails is logged, and
 * the others still happen. The children are read when the signal comes, so a
 * child started after the handler was set up is killed too.
 */
export async function stopOnSignal<T>(children: Iterable<T>, stop: SignalStop<T>): Promise<void> {
  const kills = await Promise.allSettled([...children].map((child) => stop.kill(child)));
  for (const kill of kills) {
    if (kill.status === "rejected") {
      stop.log({ service: DRILL_NAME, event: "child_kill_failed", error: errorMessage(kill.reason) });
    }
  }
  stop.exit(SIGNAL_EXIT_CODE);
}

/**
 * The SIGINT and SIGTERM handler: stopOnSignal. Should that itself fail, the
 * failure is logged and the drill still exits with SIGNAL_EXIT_CODE, so Ctrl+C
 * always ends it.
 */
export function onStopSignal<T>(children: Iterable<T>, stop: SignalStop<T>): () => void {
  return () => {
    stopOnSignal(children, stop).catch((error: unknown) => {
      stop.log({ service: DRILL_NAME, event: "signal_stop_failed", error: errorMessage(error) });
      stop.exit(SIGNAL_EXIT_CODE);
    });
  };
}

async function main(): Promise<void> {
  const children = new Set<RunningChild>();
  const onSignal = onStopSignal(children, {
    kill: (running) => killProcessTree(running.child),
    exit: (code) => process.exit(code),
    log: stderrLog,
  });
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const print = (text: string): void => {
    process.stdout.write(text);
  };
  try {
    const args = parseDrillArgs(process.argv.slice(2));
    const report = await runDrill({ ...args, source: ROOT, env: process.env, print, log: stderrLog, onChild: (child) => children.add(child) });
    process.exitCode = report.verdict.ok ? 0 : 1;
  } catch (error) {
    stderrLog({ service: DRILL_NAME, event: "drill_failed", error: errorMessage(error) });
    print(`\nFAIL: the drill could not run: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
